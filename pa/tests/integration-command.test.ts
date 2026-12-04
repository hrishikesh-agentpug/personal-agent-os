// Operational switch kept on purpose (operator 2026-12-01): PA_INTEGRATION_STUBS. Only rollout safety switches are retired.
import './test-env-guard.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { createPackageFixture, demoManifestYaml, demoPackageFiles, writeEntry, type PackageFixture } from './integration-fixture.js';
import { addIntegration, removeIntegration, type IntegrationDeps } from '../src/lib/integrations/install.js';
import { integrationCommand, type IntegrationCommandDeps } from '../src/commands/integration.js';
import { ENV_CATALOG_DIR, ENV_OVERLAY_DIR, ENV_STUBS } from '../src/lib/integrations/names.js';
import { mutateInstalled, packageDir, readInstalled } from '../src/lib/integrations/store.js';
import { loadSkill } from '../src/skills.js';

const tempRoots: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

after(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of tempRoots) await rm(d, { recursive: true, force: true });
});

function track(dir: string): string {
  tempRoots.push(dir);
  return dir;
}

interface Collector {
  out: string[];
  err: string[];
  deps: IntegrationCommandDeps;
}

function commandDeps(base?: IntegrationDeps): Collector {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    deps: {
      ...(base ?? {}),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    },
  };
}

interface Rig {
  root: string;
  overlay: string;
  syncCalls: { n: number };
  deps: IntegrationDeps;
  repo: string;
  fixture: PackageFixture;
  ref7: string;
}

async function rig(opts?: { manifestYaml?: string; files?: Record<string, string> }): Promise<Rig> {
  const paHome = await createTempPaHome();
  track(paHome);
  const root = track(await mkdtemp(join(tmpdir(), 'cmd-')));
  savedEnv[ENV_CATALOG_DIR] ??= process.env[ENV_CATALOG_DIR];
  savedEnv[ENV_OVERLAY_DIR] ??= process.env[ENV_OVERLAY_DIR];
  process.env[ENV_CATALOG_DIR] = join(root, 'public-catalog-absent');
  const overlay = join(root, 'overlay');
  process.env[ENV_OVERLAY_DIR] = overlay;
  const manifestYaml = opts?.manifestYaml ?? demoManifestYaml();
  const files = { ...demoPackageFiles(), 'manifest.yaml': manifestYaml, ...(opts?.files ?? {}) };
  const fixture = await createPackageFixture(root, files);
  const repo = fixture.bareDir.replace(/\\/g, '/');
  await writeEntry(overlay, manifestYaml, repo, fixture.sha);
  const syncCalls = { n: 0 };
  const deps: IntegrationDeps = {
    probeBinFn: async () => true,
    dispatchFn: async () => ({ result: { success: true, output: 'ADAPTED: wrote config', exitCode: 0 }, worker: 'test' }),
    syncStubsFn: async () => { syncCalls.n++; },
  };
  return { root, overlay, syncCalls, deps, repo, fixture, ref7: fixture.sha.slice(0, 7) };
}

function listRow(name: string, state: string, text: string): string {
  return `  ${name.padEnd(16)} ${state.padEnd(12)} ${text}`;
}

describe('pa integration command', () => {
  it('list prints the exact header, rows, footer and problems', async () => {
    const r = await rig();
    // beta = the rig's demo package renamed via a second entry? No — install the
    // rig's own `demo` as the healthy one, add `alpha` (installable, unclonable
    // repo) and `gamma` (installed degraded via a failing health script).
    await writeEntry(r.overlay, demoManifestYaml({ name: 'alpha' }), 'file:///alpha-absent', 'c'.repeat(40));
    const gammaManifest = demoManifestYaml({ name: 'gamma', skill: { name: 'gamma-skill', path: 'skill/skill.md' } });
    const gammaSkill = '---\ndescription: Gamma skill.\nrequires: [integration:gamma]\n---\n\nRun ${PA_INTEGRATIONS}/gamma/src/tool.js\n';
    const gammaFixture = await createPackageFixture(join(r.root, 'gamma-pkg'), {
      ...demoPackageFiles(),
      'manifest.yaml': gammaManifest,
      'skill/skill.md': gammaSkill,
      'src/health.js': "process.stdout.write('boom gamma\\n'); process.exit(1);\n",
    });
    await writeEntry(r.overlay, gammaManifest, gammaFixture.bareDir.replace(/\\/g, '/'), gammaFixture.sha);
    assert.equal((await addIntegration('demo', {}, r.deps)).exitCode, 0);
    assert.equal((await addIntegration('gamma', {}, r.deps)).exitCode, 3);
    // delta: an installed record with no catalog entry (orphaned).
    await mutateInstalled((f) => {
      const rec = f.integrations.demo;
      f.integrations.delta = { ...structuredClone(rec), name: 'delta', skill: { ...structuredClone(rec.skill), name: 'delta-skill' } };
    });

    const c = commandDeps(r.deps);
    const code = await integrationCommand(['list'], c.deps);
    assert.equal(code, 0);
    const whenToUse = 'A demo integration used by the test suite only.';
    const expected = [
      'Integrations — 3 in the catalog, 3 installed',
      listRow('alpha', 'installable', whenToUse),
      listRow('demo', 'healthy', whenToUse),
      listRow('gamma', 'unhealthy', whenToUse),
      listRow('delta', 'orphaned', '(not in the catalog)'),
      'Details: pa integration show <name>   Install: pa integration add <name>',
    ];
    assert.deepEqual(c.out.slice(0, expected.length), expected, `out: ${JSON.stringify(c.out)}`);
  });

  it('list with nothing prints the single empty line; list --json has the documented shape', async () => {
    // Empty catalog + nothing installed: point the env at absent dirs.
    const emptyHome = await createTempPaHome();
    track(emptyHome);
    const emptyRoot = track(await mkdtemp(join(tmpdir(), 'cmd-empty-')));
    process.env[ENV_CATALOG_DIR] = join(emptyRoot, 'cat-absent');
    process.env[ENV_OVERLAY_DIR] = join(emptyRoot, 'overlay-absent');
    const c = commandDeps();
    assert.equal(await integrationCommand(['list'], c.deps), 0);
    assert.deepEqual(c.out, ['No integrations in the catalog.']);

    // --json with a healthy install.
    const r = await rig();
    await addIntegration('demo', {}, r.deps);
    const c2 = commandDeps(r.deps);
    assert.equal(await integrationCommand(['list', '--json'], c2.deps), 0);
    const parsed = JSON.parse(c2.out.join('\n')) as {
      entries: Array<Record<string, unknown>>;
      problems: unknown[];
    };
    assert.equal(parsed.entries.length, 1);
    const e = parsed.entries[0];
    assert.equal(e.name, 'demo');
    assert.equal(e.origin, 'overlay');
    assert.equal(e.visibility, 'public');
    assert.equal(e.state, 'healthy');
    assert.equal(e.ref, r.fixture.sha);
    assert.equal(e.installedRef, r.fixture.sha);
    assert.ok(typeof e.health === 'object' && e.health !== null);
    assert.deepEqual(parsed.problems, []);
  });

  it('show prints the entry lines and body; installed adds the package lines', async () => {
    const r = await rig();
    const c = commandDeps(r.deps);
    assert.equal(await integrationCommand(['show', 'demo'], c.deps), 0);
    assert.deepEqual(c.out, [
      'demo — A demo integration used by the test suite only.',
      'state: installable',
      'visibility: public (tier 2)',
      `repo: ${r.repo}`,
      `ref: ${r.fixture.sha}`,
      'requires: none',
      'secrets: none',
      'skill: demo-skill',
      '',
      'Demo integration provided by the test fixture.',
    ]);

    await addIntegration('demo', {}, r.deps);
    const c2 = commandDeps(r.deps);
    assert.equal(await integrationCommand(['show', 'demo'], c2.deps), 0);
    const pkgPosix = packageDir('demo').replace(/\\/g, '/');
    assert.deepEqual(c2.out, [
      'demo — A demo integration used by the test suite only.',
      'state: healthy',
      'visibility: public (tier 2)',
      `repo: ${r.repo}`,
      `ref: ${r.fixture.sha}`,
      'requires: none',
      'secrets: none',
      'skill: demo-skill',
      '',
      'Demo integration provided by the test fixture.',
      '',
      `Package: ${pkgPosix}`,
      `Adaptation notes: ${pkgPosix}/INTEGRATION.md`,
      'Use it: pa integration show demo --skill',
    ]);

    // --json prints { entry, installed }.
    const c3 = commandDeps(r.deps);
    assert.equal(await integrationCommand(['show', 'demo', '--json'], c3.deps), 0);
    const parsed = JSON.parse(c3.out.join('\n')) as { entry: Record<string, unknown>; installed: Record<string, unknown> };
    assert.equal(parsed.entry.name, 'demo');
    assert.equal(parsed.installed.ref, r.fixture.sha);

    // Unknown name.
    const c4 = commandDeps(r.deps);
    assert.equal(await integrationCommand(['show', 'ghost'], c4.deps), 1);
    assert.deepEqual(c4.out, ["Unknown integration 'ghost'. See: pa integration list"]);
  });

  it('show --skill prints the interpolated body; not installed exits 1 with the exact line', async () => {
    const r = await rig();
    const c = commandDeps(r.deps);
    assert.equal(await integrationCommand(['show', 'demo', '--skill'], c.deps), 1);
    assert.deepEqual(c.out, ["'demo' is not installed. Install it: pa integration add demo"]);

    await addIntegration('demo', {}, r.deps);
    const c2 = commandDeps(r.deps);
    assert.equal(await integrationCommand(['show', 'demo', '--skill'], c2.deps), 0);
    const expected = (await loadSkill('demo-skill')).prompt;
    assert.equal(c2.out.join('\n'), expected);
    assert.ok(expected.includes('tool.js'), 'the skill body is printed');
  });

  it('check exits 0 when healthy and 1 when unhealthy, printing warnings', async () => {
    const r = await rig();
    await addIntegration('demo', {}, r.deps);
    const c = commandDeps(r.deps);
    assert.equal(await integrationCommand(['check', 'demo'], c.deps), 0);
    assert.deepEqual(c.out, ['demo: healthy — ok demo']);

    // A warning surfaces after a local skill edit.
    const skillPath = join(process.env.PA_HOME!, 'skills', 'demo-skill', 'skill.md');
    await writeFile(skillPath, '---\ndescription: edited\nrequires: [integration:demo]\n---\n\nEdited\n', 'utf8');
    const c2 = commandDeps(r.deps);
    assert.equal(await integrationCommand(['check', 'demo'], c2.deps), 0);
    assert.equal(c2.out[0], 'demo: healthy — ok demo');
    assert.ok(c2.out.some((l) => l === '  warning: skill-modified'), `out: ${JSON.stringify(c2.out)}`);

    // Bare `check` with nothing installed.
    const r2 = await rig();
    const c3 = commandDeps(r2.deps);
    assert.equal(await integrationCommand(['check'], c3.deps), 0);
    assert.deepEqual(c3.out, ['No integrations are installed.']);

    // Unhealthy exit 1, and a not-installed name.
    const r3 = await rig({ files: { 'src/health.js': "process.stdout.write('boom gamma\\n'); process.exit(1);\n" } });
    await addIntegration('demo', {}, r3.deps);
    const c4 = commandDeps(r3.deps);
    assert.equal(await integrationCommand(['check', 'demo'], c4.deps), 1);
    assert.equal(c4.out[0], 'demo: unhealthy — exit 1: boom gamma');

    const c5 = commandDeps(r3.deps);
    assert.equal(await integrationCommand(['check', 'ghost'], c5.deps), 1);
    assert.deepEqual(c5.out, ["'ghost' is not installed."]);
  });

  it('usage errors exit 2', async () => {
    const r = await rig();
    for (const args of [
      [],
      ['frobnicate'],
      ['add'],
      ['show'],
      ['remove'],
      ['update'],
      ['add', 'demo', '--unknown'],
      ['list', '--bogus'],
      ['show', 'demo', '--wat'],
    ]) {
      const c = commandDeps(r.deps);
      const code = await integrationCommand(args, c.deps);
      assert.equal(code, 2, `args: ${JSON.stringify(args)}`);
      assert.deepEqual(c.err, ['usage: pa integration <list|show|add|update|check|remove|sync> [args]'],
        `args: ${JSON.stringify(args)}`);
    }
  });

  it('add, remove and update verbs print lines and propagate exit codes', async () => {
    const r = await rig();
    const c = commandDeps(r.deps);
    assert.equal(await integrationCommand(['add', 'demo'], c.deps), 0);
    assert.equal(c.out[0], `Installed demo at ${r.ref7} — healthy. Skill: demo-skill. Instructions: pa integration show demo --skill`);

    const c2 = commandDeps(r.deps);
    assert.equal(await integrationCommand(['update', 'demo'], c2.deps), 0);
    assert.deepEqual(c2.out, [`'demo' is up to date (${r.ref7}).`]);

    const c3 = commandDeps(r.deps);
    assert.equal(await integrationCommand(['remove', 'demo'], c3.deps), 0);
    assert.equal(c3.out[0], 'Removed demo.');

    // Verb failure propagates exit 1 through out (lines, not err).
    const c4 = commandDeps(r.deps);
    assert.equal(await integrationCommand(['remove', 'demo'], c4.deps), 1);
    assert.deepEqual(c4.out, ["'demo' is not installed."]);
  });

  it('sync prints the summary and the switched-off line under PA_INTEGRATION_STUBS=0', async () => {
    const r = await rig();
    savedEnv[ENV_STUBS] ??= process.env[ENV_STUBS];
    savedEnv.PA_CLAUDE_SKILLS_DIR ??= process.env.PA_CLAUDE_SKILLS_DIR;
    const skills = track(await mkdtemp(join(tmpdir(), 'cmd-skl-')));
    process.env.PA_CLAUDE_SKILLS_DIR = skills;
    delete process.env[ENV_STUBS];
    const c = commandDeps(r.deps);
    assert.equal(await integrationCommand(['sync'], c.deps), 0);
    assert.deepEqual(c.out, ['Skill stubs: 1 written, 0 removed, 0 skipped (over the 1500-character budget or a user file in the way).']);
    assert.ok(await readFile(join(skills, 'pa-demo', 'SKILL.md'), 'utf8').then(
      (t) => t.includes('<!-- pa-integration-stub: demo -->'),
    ));

    process.env[ENV_STUBS] = '0';
    const c2 = commandDeps(r.deps);
    assert.equal(await integrationCommand(['sync'], c2.deps), 0);
    assert.deepEqual(c2.out, ['Skill stubs are switched off (PA_INTEGRATION_STUBS=0).']);
  });

  it('pa.ts wires the command and lists it in USAGE', async () => {
    const paTs = await readFile(join(__dirname, '..', '..', 'bin', 'pa.ts'), 'utf8');
    assert.ok(paTs.includes("case 'integration':"), "pa.ts dispatches 'integration'");
    assert.ok(paTs.includes('pa integration list [--json]'), 'pa.ts USAGE lists the integration lines');
  });

  it('remove cleans up fully after a real add (smoke over real producer output)', async () => {
    const r = await rig();
    await addIntegration('demo', {}, r.deps);
    assert.equal((await readInstalled()).integrations.demo.ref, r.fixture.sha);
    await removeIntegration('demo', {}, r.deps);
    assert.equal(await integrationCommand(['list'], commandDeps(r.deps).deps), 0);
  });
});
