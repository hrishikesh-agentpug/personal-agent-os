import './test-env-guard.js';
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { createPackageFixture, demoManifestYaml, writeEntry, type PackageFixture } from './integration-fixture.js';
import {
  installedPath,
  packageDir,
  readInstalled,
  mutateInstalled,
  sha256OfFile,
  runHealthCheck,
  probeBin,
  checkManifestRequires,
  checkSkillRequires,
  checkIntegration,
  checkAllIntegrations,
  listIndexEntries,
  integrationsForDoctor,
  isInstalledIntegrationSkill,
  type InstalledIntegration,
} from '../src/lib/integrations/store.js';
import {
  parseManifestYaml,
  type CatalogEntry,
  type IntegrationManifest,
} from '../src/lib/integrations/catalog.js';
import { renderSkillRoster, type SkillRosterEntry } from '../src/lib/skill-roster.js';

const SKILL_BODY = '---\ndescription: Demo skill.\nrequires: [integration:demo]\n---\n\nRun node ${PA_INTEGRATIONS}/demo/src/tool.js\n';

function demoManifest(): IntegrationManifest {
  const parsed = parseManifestYaml(demoManifestYaml());
  assert.equal(parsed.ok, true);
  return (parsed as { ok: true; manifest: IntegrationManifest }).manifest;
}

function mkRec(name: string, over?: Partial<InstalledIntegration>): InstalledIntegration {
  const now = '2026-09-25T00:00:00.000Z';
  return {
    name,
    repo: 'https://example.com/demo',
    ref: '1234567890abcdef1234567890abcdef12345678',
    origin: 'overlay',
    installedAt: now,
    updatedAt: now,
    skill: { name: `${name}-skill`, path: join(tmpdir(), 'unused', `${name}-skill`, 'skill.md'), sha256: '0'.repeat(64) },
    adapt: { mode: 'none', status: 'skipped', at: now, detail: 'not needed' },
    health: { status: 'healthy', checkedAt: now, detail: 'ok', consecutiveFailures: 0 },
    warnings: [],
    ...over,
  };
}

function mkEntry(over?: Partial<CatalogEntry>): CatalogEntry {
  return {
    ...demoManifest(),
    repo: 'https://example.com/demo',
    ref: '1234567890abcdef1234567890abcdef12345678',
    origin: 'overlay',
    file: join(tmpdir(), 'demo.md'),
    body: 'Demo integration provided by the test fixture.',
    ...over,
  };
}

const failingExec = ((cmd: unknown, args: unknown, opts: unknown, cb: (e: Error | null, o: string, s: string) => void) => {
  void cmd; void args; void opts;
  cb(Object.assign(new Error('command failed'), { code: 1 }), '', 'boom\n');
}) as unknown as typeof execFile;

describe('integration store', () => {
  let tempHome = '';
  let fixture: PackageFixture;
  let fixtureRoot = '';

  before(async () => {
    fixtureRoot = await mkdtemp(join(tmpdir(), 'pa-store-fix-'));
    fixture = await createPackageFixture(fixtureRoot);
  });
  after(async () => {
    await rm(fixtureRoot, { recursive: true, force: true }).catch(() => {});
  });

  beforeEach(async () => {
    tempHome = await createTempPaHome();
  });
  afterEach(async () => {
    await cleanup(tempHome);
  });

  async function freshInstall(over?: { health?: 'healthy' | 'degraded'; warnings?: string[] }): Promise<string> {
    const pkg = packageDir('demo');
    await rm(pkg, { recursive: true, force: true });
    await cp(fixture.workDir, pkg, { recursive: true });
    const skillPath = join(tempHome, 'skills', 'demo-skill', 'skill.md');
    await mkdir(dirname(skillPath), { recursive: true });
    await writeFile(skillPath, SKILL_BODY, 'utf8');
    const sha256 = await sha256OfFile(skillPath);
    const now = '2026-09-25T00:00:00.000Z';
    await mutateInstalled((f) => {
      f.integrations['demo'] = {
        name: 'demo',
        repo: fixture.bareDir,
        ref: fixture.sha,
        origin: 'overlay',
        installedAt: now,
        updatedAt: now,
        skill: { name: 'demo-skill', path: skillPath, sha256 },
        adapt: { mode: 'none', status: 'skipped', at: now, detail: 'not needed' },
        health: {
          status: over?.health ?? 'healthy',
          checkedAt: now,
          detail: over?.health === 'degraded' ? 'exit 1: boom' : 'ok demo',
          consecutiveFailures: 0,
        },
        warnings: over?.warnings ?? [],
      };
    });
    return pkg;
  }

  const emptyCatalogDeps = { readCatalogFn: async () => ({ entries: [] as CatalogEntry[], problems: [] }) };

  it('readInstalled: absent → empty; corrupt JSON → empty, no throw', async () => {
    assert.deepEqual(await readInstalled(), { schema: 1, integrations: {} });
    await mkdir(dirname(installedPath()), { recursive: true });
    await writeFile(installedPath(), '{corrupt json', 'utf8');
    assert.deepEqual(await readInstalled(), { schema: 1, integrations: {} });
  });

  it('mutateInstalled: ten concurrent writers all land', async () => {
    await Promise.all(Array.from({ length: 10 }, (_, i) =>
      mutateInstalled((f) => { f.integrations[`int-${i}`] = mkRec(`int-${i}`); })));
    const f = await readInstalled();
    const names = new Set(Object.keys(f.integrations));
    assert.equal(names.size, 10);
    for (let i = 0; i < 10; i++) assert.ok(names.has(`int-${i}`));
  });

  it('runHealthCheck healthy, exit-1 detail, timeout detail, spawn-error detail', async () => {
    const pkg = await mkdtemp(join(tmpdir(), 'pa-health-'));
    try {
      await mkdir(join(pkg, 'src'), { recursive: true });
      await writeFile(join(pkg, 'src', 'health.js'), 'process.stdout.write(\'ok demo\\n\');\n', 'utf8');
      assert.deepEqual(
        await runHealthCheck(pkg, { health: { command: ['node', 'src/health.js'], timeout_s: 10 }, secrets: [] }),
        { status: 'healthy', detail: 'ok demo' },
      );

      await writeFile(join(pkg, 'src', 'health.js'), 'console.error(\'boom\'); process.exit(3);\n', 'utf8');
      assert.deepEqual(
        await runHealthCheck(pkg, { health: { command: ['node', 'src/health.js'], timeout_s: 10 }, secrets: [] }),
        { status: 'degraded', detail: 'exit 3: boom' },
      );

      assert.deepEqual(
        await runHealthCheck(pkg, { health: { command: ['node', '-e', 'setTimeout(function(){},5000)'], timeout_s: 1 }, secrets: [] }),
        { status: 'degraded', detail: 'timeout after 1s' },
      );

      assert.deepEqual(
        await runHealthCheck(pkg, { health: { command: ['pa-test-no-such-cmd-xyz', '--version'], timeout_s: 10 }, secrets: [] }),
        { status: 'degraded', detail: 'could not start pa-test-no-such-cmd-xyz: ENOENT' },
      );
    } finally {
      await rm(pkg, { recursive: true, force: true });
    }
  });

  it('runHealthCheck resolves {python} through the injected resolver', async () => {
    const pkg = await mkdtemp(join(tmpdir(), 'pa-health2-'));
    try {
      await mkdir(join(pkg, 'src'), { recursive: true });
      await writeFile(join(pkg, 'src', 'health.js'), 'process.stdout.write(\'ok demo\\n\');\n', 'utf8');
      assert.deepEqual(
        await runHealthCheck(
          pkg,
          { health: { command: ['{python}', 'src/health.js'], timeout_s: 10 }, secrets: [] },
          { resolvePython: () => 'node' },
        ),
        { status: 'healthy', detail: 'ok demo' },
      );
    } finally {
      await rm(pkg, { recursive: true, force: true });
    }
  });

  it('a missing declared secret degrades without spawning', async () => {
    let spawned = false;
    const spy = ((_cmd: unknown, _args: unknown, _opts: unknown, _cb: unknown) => {
      spawned = true;
      throw new Error('must not spawn');
    }) as unknown as typeof execFile;
    const res = await runHealthCheck(
      tempHome,
      { health: { command: ['node', 'src/health.js'], timeout_s: 10 }, secrets: ['DEMO_TOKEN'] },
      { execFileFn: spy, loadSecretsFn: async () => ({}) },
    );
    assert.deepEqual(res, { status: 'degraded', detail: 'missing secret DEMO_TOKEN' });
    assert.equal(spawned, false);
  });

  it('probeBin answers for a real command and not for a fake one', async () => {
    assert.equal(await probeBin('node'), true);
    assert.equal(await probeBin('pa-test-no-such-bin-xyz'), false);
  });

  it('checkManifestRequires: bin alternatives, missing and degraded integration dependencies', async () => {
    const base = demoManifest();

    const binFail = await checkManifestRequires(
      { ...base, requires: ['bin:a|b'] },
      { probe: async () => false },
    );
    assert.deepEqual(binFail, [{
      requirement: 'bin:a|b',
      message: "'demo' needs one of a, b on PATH, and none answered --version.",
    }]);

    assert.deepEqual(
      await checkManifestRequires({ ...base, requires: ['bin:a|b'] }, { probe: async (cmd) => cmd === 'b' }),
      [],
    );

    const emptyInstalled = { schema: 1 as const, integrations: {} };
    assert.deepEqual(
      await checkManifestRequires({ ...base, requires: ['integration:dep'] }, { installed: emptyInstalled }),
      [{ requirement: 'integration:dep', message: "'demo' needs the 'dep' integration. Install it first: pa integration add dep" }],
    );

    const degradedInstalled = {
      schema: 1 as const,
      integrations: { dep: mkRec('dep', { health: { status: 'degraded', checkedAt: 'x', detail: 'exit 1: boom', consecutiveFailures: 1 } }) },
    };
    assert.deepEqual(
      await checkManifestRequires({ ...base, requires: ['integration:dep'] }, { installed: degradedInstalled }),
      [{ requirement: 'integration:dep', message: "'demo' needs the 'dep' integration, which is unhealthy. Check it: pa integration check dep" }],
    );

    assert.deepEqual(
      await checkManifestRequires({ ...base, requires: ['integration:dep'] }, { installed: { schema: 1, integrations: { dep: mkRec('dep') } } }),
      [],
    );
  });

  it('checkSkillRequires: not-installed, degraded, healthy, non-integration entries ignored', async () => {
    const emptyInstalled = { schema: 1 as const, integrations: {} };
    assert.deepEqual(
      await checkSkillRequires('my-skill', ['integration:dep'], emptyInstalled),
      {
        ok: false,
        reason: 'not-installed',
        integration: 'dep',
        message: "Skill 'my-skill' requires the 'dep' integration, which is not installed. Install it: pa integration add dep",
      },
    );
    const degradedInstalled = {
      schema: 1 as const,
      integrations: { dep: mkRec('dep', { health: { status: 'degraded', checkedAt: 'x', detail: 'exit 1: boom', consecutiveFailures: 1 } }) },
    };
    assert.deepEqual(
      await checkSkillRequires('my-skill', ['integration:dep'], degradedInstalled),
      {
        ok: false,
        reason: 'degraded',
        integration: 'dep',
        message: "Skill 'my-skill' requires the 'dep' integration, which is unhealthy (exit 1: boom). Check it: pa integration check dep",
      },
    );
    assert.deepEqual(
      await checkSkillRequires('my-skill', ['integration:dep'], { schema: 1, integrations: { dep: mkRec('dep') } }),
      { ok: true },
    );
    assert.deepEqual(await checkSkillRequires('my-skill', ['bin:python3|python'], undefined), { ok: true });
    assert.deepEqual(await checkSkillRequires('my-skill', undefined, undefined), { ok: true });
  });

  it('checkIntegration records health, counts consecutive failures, and reports the warning set', async () => {
    const pkg = await freshInstall();

    // healthy; not-in-catalog because the (injected) catalog is empty
    const out1 = await checkIntegration('demo', { ...emptyCatalogDeps, now: () => 1_000 });
    assert.equal(out1.status, 'healthy');
    assert.equal(out1.detail, 'ok demo');
    assert.equal(out1.previousStatus, 'healthy');
    assert.deepEqual(out1.warnings, ['not-in-catalog']);
    let rec = (await readInstalled()).integrations['demo'];
    assert.equal(rec.health.checkedAt, new Date(1_000).toISOString());
    assert.equal(rec.health.consecutiveFailures, 0);

    // degraded counts consecutive failures
    const out2 = await checkIntegration('demo', { ...emptyCatalogDeps, execFileFn: failingExec, now: () => 2_000 });
    assert.equal(out2.status, 'degraded');
    assert.equal(out2.detail, 'exit 1: boom');
    assert.equal(out2.previousStatus, 'healthy');
    rec = (await readInstalled()).integrations['demo'];
    assert.equal(rec.health.consecutiveFailures, 1);

    const out3 = await checkIntegration('demo', { ...emptyCatalogDeps, execFileFn: failingExec, now: () => 3_000 });
    assert.equal(out3.previousStatus, 'degraded');
    rec = (await readInstalled()).integrations['demo'];
    assert.equal(rec.health.consecutiveFailures, 2);

    // healthy again resets the counter
    await checkIntegration('demo', { ...emptyCatalogDeps, now: () => 4_000 });
    rec = (await readInstalled()).integrations['demo'];
    assert.equal(rec.health.consecutiveFailures, 0);
    void pkg;
  });

  it('checkIntegration reports source-modified and skips adapter/ and data/', async () => {
    const pkg = await freshInstall();
    await writeFile(join(pkg, 'src', 'tool.js'), 'module.exports = 1;\n', 'utf8');
    await writeFile(join(pkg, 'src', 'new.js'), 'x\n', 'utf8');
    await writeFile(join(pkg, 'adapter', 'x.txt'), 'machine output\n', 'utf8');
    await writeFile(join(pkg, 'data', 'runtime.json'), '{}\n', 'utf8');
    const out = await checkIntegration('demo', emptyCatalogDeps);
    const sm = out.warnings.find((w) => w.startsWith('source-modified:'));
    assert.equal(sm, 'source-modified: src/tool.js, src/new.js');
  });

  it('checkIntegration reports catalog-drift when the entry differs, not-in-catalog when absent', async () => {
    await freshInstall();
    const outAbsent = await checkIntegration('demo', emptyCatalogDeps);
    assert.ok(outAbsent.warnings.includes('not-in-catalog'));

    const drifted = mkEntry({ when_to_use: 'Another completely different use line here.' });
    const outDrift = await checkIntegration('demo', {
      readCatalogFn: async () => ({ entries: [drifted], problems: [] }),
    });
    assert.ok(outDrift.warnings.includes('catalog-drift: when_to_use'));
    assert.ok(!outDrift.warnings.includes('not-in-catalog'));

    const same = mkEntry();
    const outSame = await checkIntegration('demo', {
      readCatalogFn: async () => ({ entries: [same], problems: [] }),
    });
    assert.ok(!outSame.warnings.some((w) => w.startsWith('catalog-drift')));
  });

  it('checkIntegration reports skill-modified and skill-missing', async () => {
    const pkg = await freshInstall();
    const skillPath = join(tempHome, 'skills', 'demo-skill', 'skill.md');
    await writeFile(skillPath, SKILL_BODY + '\nLocally edited.\n', 'utf8');
    let out = await checkIntegration('demo', emptyCatalogDeps);
    assert.ok(out.warnings.includes('skill-modified'));

    await rm(skillPath, { force: true });
    out = await checkIntegration('demo', emptyCatalogDeps);
    assert.ok(out.warnings.includes('skill-missing'));
    void pkg;
  });

  it('checkIntegration degrades on an invalid manifest without a health run', async () => {
    const pkg = await freshInstall();
    await writeFile(join(pkg, 'manifest.yaml'), 'schema: 2\n', 'utf8');
    let calls = 0;
    const spy = ((_cmd: unknown, _args: unknown, _opts: unknown, _cb: unknown) => { calls += 1; }) as unknown as typeof execFile;
    const out = await checkIntegration('demo', { ...emptyCatalogDeps, execFileFn: spy });
    assert.equal(out.status, 'degraded');
    assert.equal(out.detail, 'manifest invalid: schema: must be 1');
    assert.equal(calls, 0);
  });

  it('checkIntegration throws for an integration that is not installed', async () => {
    await assert.rejects(checkIntegration('ghost', emptyCatalogDeps), /not installed: ghost/);
  });

  it('checkAllIntegrations runs every installed integration sorted', async () => {
    await freshInstall();
    // a second package dir for demo-b (its manifest content is not name-checked by check)
    const pkgB = packageDir('demo-b');
    await cp(fixture.workDir, pkgB, { recursive: true });
    await mutateInstalled((f) => { f.integrations['demo-b'] = mkRec('demo-b'); });
    const outs = await checkAllIntegrations({ ...emptyCatalogDeps, execFileFn: failingExec });
    assert.deepEqual(outs.map((o) => o.name), ['demo', 'demo-b']);
  });

  it('listIndexEntries puts integrations first with the exact suffixes', async () => {
    const entry = mkEntry();
    const skills: SkillRosterEntry[] = [
      { name: 'demo-skill', frontmatter: { trigger_description: 'Demo skill.' } },
      { name: 'other', frontmatter: { trigger_description: 'Other skill.' } },
    ];

    // installable
    let res = await listIndexEntries(skills, {
      readCatalogFn: async () => ({ entries: [entry], problems: [] }),
      readInstalledFn: async () => ({ schema: 1, integrations: {} }),
    });
    assert.deepEqual(res[0], {
      name: 'demo',
      frontmatter: { trigger_description: 'A demo integration used by the test suite only. (installable: pa integration add demo)' },
    });
    assert.deepEqual(res.slice(1), skills);

    // installed + healthy: the installed skill's name and description carry the suffix,
    // and the covered skill is dropped from the tail
    res = await listIndexEntries(skills, {
      readCatalogFn: async () => ({ entries: [entry], problems: [] }),
      readInstalledFn: async () => ({ schema: 1, integrations: { demo: mkRec('demo', { skill: { name: 'demo-skill', path: 'x', sha256: '0'.repeat(64) } }) } }),
    });
    assert.deepEqual(res[0], {
      name: 'demo-skill',
      frontmatter: { trigger_description: 'Demo skill. (use: pa integration show demo --skill)' },
    });
    assert.deepEqual(res.slice(1), [skills[1]]);

    // installed + degraded
    res = await listIndexEntries(skills, {
      readCatalogFn: async () => ({ entries: [entry], problems: [] }),
      readInstalledFn: async () => ({
        schema: 1,
        integrations: {
          demo: mkRec('demo', {
            skill: { name: 'demo-skill', path: 'x', sha256: '0'.repeat(64) },
            health: { status: 'degraded', checkedAt: 'x', detail: 'exit 1: boom', consecutiveFailures: 1 },
          }),
        },
      }),
    });
    assert.deepEqual(res[0], {
      name: 'demo-skill',
      frontmatter: { trigger_description: 'Demo skill. (unavailable: pa integration check demo)' },
    });
  });

  it('listIndexEntries caps the integration slice at 600 chars and adds the overflow entry', async () => {
    const entries = Array.from({ length: 5 }, (_, i) =>
      mkEntry({ name: `inst${i}`, when_to_use: `${'a'.repeat(159)}${i}` }));
    const res = await listIndexEntries([], {
      readCatalogFn: async () => ({ entries, problems: [] }),
      readInstalledFn: async () => ({ schema: 1, integrations: {} }),
    });
    assert.equal(res.length, 3);
    assert.deepEqual(res.slice(0, 2).map((e) => e.name), ['inst0', 'inst1']);
    assert.deepEqual(res[2], {
      name: 'integrations',
      frontmatter: { trigger_description: '(+3 more — pa integration list)' },
    });
    const joined = res.slice(0, 2)
      .map((e) => `[${e.name}] ${e.frontmatter?.trigger_description}`)
      .join('\n').length;
    assert.ok(joined <= 600);
  });

  it('listIndexEntries returns the skills unchanged when the catalog read throws', async () => {
    const skills: SkillRosterEntry[] = [{ name: 'a', frontmatter: { description: 'x' } }];
    const res = await listIndexEntries(skills, {
      readCatalogFn: async () => { throw new Error('boom'); },
    });
    assert.equal(res, skills);
  });

  it('with 45 long skills the integration line still renders', async () => {
    const entry = mkEntry();
    const line = 'A demo integration used by the test suite only. (installable: pa integration add demo)';
    const skills: SkillRosterEntry[] = Array.from({ length: 45 }, (_, i) => ({
      name: `skl-${String(i).padStart(2, '0')}`,
      frontmatter: { trigger_description: 'd'.repeat(80) },
    }));
    const rendered = renderSkillRoster(await listIndexEntries(skills, {
      readCatalogFn: async () => ({ entries: [entry], problems: [] }),
      readInstalledFn: async () => ({ schema: 1, integrations: {} }),
    }));
    assert.ok(rendered.includes(`[demo] ${line}`));

    // KNOWN-BAD witness for C4: appended after the skills, the line never renders.
    const naive = renderSkillRoster([...skills, { name: 'demo', frontmatter: { trigger_description: line } }]);
    assert.ok(!naive.includes('[demo]'));
  });

  it('integrationsForDoctor maps records and returns [] on a corrupt file', async () => {
    await mutateInstalled((f) => {
      f.integrations['zdemo'] = mkRec('zdemo');
      f.integrations['ademo'] = mkRec('ademo', {
        health: { status: 'degraded', checkedAt: '2026-09-25T01:00:00.000Z', detail: 'boom', consecutiveFailures: 2 },
        warnings: ['skill-modified'],
      });
    });
    const rows = await integrationsForDoctor();
    assert.deepEqual(rows, [
      { name: 'ademo', status: 'degraded', ref: mkRec('ademo').ref, checkedAt: '2026-09-25T01:00:00.000Z', warnings: ['skill-modified'] },
      { name: 'zdemo', status: 'healthy', ref: mkRec('zdemo').ref, checkedAt: '2026-09-25T00:00:00.000Z', warnings: [] },
    ]);

    await mkdir(dirname(installedPath()), { recursive: true });
    await writeFile(installedPath(), 'garbage{', 'utf8');
    assert.deepEqual(await integrationsForDoctor(), []);
  });

  it('isInstalledIntegrationSkill matches any installed record skill', async () => {
    await mutateInstalled((f) => { f.integrations['demo'] = mkRec('demo'); });
    assert.equal(await isInstalledIntegrationSkill('demo-skill'), true);
    assert.equal(await isInstalledIntegrationSkill('other-skill'), false);
  });

  it('sha256OfFile hashes content and reads absent as empty', async () => {
    const p = join(tempHome, 'hash-me.txt');
    await writeFile(p, 'abc', 'utf8');
    assert.equal(await sha256OfFile(p), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(await sha256OfFile(join(tempHome, 'absent.txt')), '');
  });

  it('installed.json round-trips records written by mutateInstalled', async () => {
    await mutateInstalled((f) => { f.integrations['demo'] = mkRec('demo'); });
    const raw = JSON.parse(await readFile(installedPath(), 'utf8'));
    assert.equal(raw.schema, 1);
    assert.equal(raw.integrations.demo.name, 'demo');
  });
});
