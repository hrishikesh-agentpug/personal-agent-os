import './test-env-guard.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { createPackageFixture, demoManifestYaml, demoPackageFiles, writeEntry, type PackageFixture } from './integration-fixture.js';
import {
  addIntegration,
  removeIntegration,
  updateIntegration,
  type IntegrationDeps,
} from '../src/lib/integrations/install.js';
import {
  ENV_CATALOG_DIR,
  ENV_OVERLAY_DIR,
} from '../src/lib/integrations/names.js';
import {
  packageDir,
  readInstalled,
} from '../src/lib/integrations/store.js';
import { integrationsDir } from '../src/paths.js';
import { defaultGitRunner } from '../src/lib/tree-drift.js';

const REF_NOT_IN_REPO = 'b'.repeat(40);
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

function skillWithRequires(name: string, body?: string): string {
  return [
    '---',
    'description: Demo skill.',
    `requires: [integration:${name}]`,
    '---',
    '',
    body ?? `Run node \${PA_INTEGRATIONS}/${name}/src/tool.js`,
    '',
  ].join('\n');
}

/** Health script: prints `ok <tag>` exit 0, or `boom <tag>` exit 1. */
function healthScript(tag: string, fail = false): string {
  if (fail) return `process.stdout.write('boom ${tag}\\n'); process.exit(1);\n`;
  return `process.stdout.write('ok ${tag}\\n');\n`;
}

interface Rig {
  fixture: PackageFixture;
  repo: string;
  overlay: string;
  syncCalls: { n: number };
  dispatchCalls: { n: number };
  deps: IntegrationDeps;
  ref7: string;
  /** Commits `changes`, pushes, rewrites the overlay entry at the new ref. */
  repin(changes: Record<string, string | null>): Promise<string>;
}

async function rig(opts?: {
  manifestOverrides?: Record<string, unknown>;
  files?: Record<string, string>;
  /** The catalog entry's manifest text when the PACKAGE manifest must differ (A7b test). */
  entryManifestYaml?: string;
}): Promise<Rig> {
  const paHome = await createTempPaHome();
  track(paHome);
  const root = track(await mkdtemp(join(tmpdir(), 'inst-')));
  savedEnv[ENV_CATALOG_DIR] ??= process.env[ENV_CATALOG_DIR];
  savedEnv[ENV_OVERLAY_DIR] ??= process.env[ENV_OVERLAY_DIR];
  process.env[ENV_CATALOG_DIR] = join(root, 'public-catalog-absent');
  const overlay = join(root, 'overlay');
  process.env[ENV_OVERLAY_DIR] = overlay;
  const packageManifestYaml = opts?.files?.['manifest.yaml'] ?? demoManifestYaml(opts?.manifestOverrides ?? {});
  // Default: the entry mirrors the package manifest; `entryManifestYaml` splits them.
  const entryManifestYaml = opts?.entryManifestYaml ?? packageManifestYaml;
  const files = { ...demoPackageFiles(), ...filesWithoutManifest(opts?.files), 'manifest.yaml': packageManifestYaml };
  const fixture = await createPackageFixture(root, files);
  const repo = fixture.bareDir.replace(/\\/g, '/');
  await writeEntry(overlay, entryManifestYaml, repo, fixture.sha);
  const syncCalls = { n: 0 };
  const dispatchCalls = { n: 0 };
  const deps: IntegrationDeps = {
    probeBinFn: async () => true,
    dispatchFn: async () => {
      dispatchCalls.n++;
      return { result: { success: true, output: 'ADAPTED: wrote config', exitCode: 0 }, worker: 'test' };
    },
    syncStubsFn: async () => { syncCalls.n++; },
  };
  const rigObj: Omit<Rig, 'repin'> = { fixture, repo, overlay, syncCalls, dispatchCalls, deps, ref7: fixture.sha.slice(0, 7) };
  return {
    ...rigObj,
    repin: async (changes: Record<string, string | null>) => {
      const sha = await fixture.commit(changes);
      // The entry's manifest stays the entry's manifest; only the pin moves.
      await writeEntry(overlay, entryManifestYaml, repo, sha);
      return sha;
    },
  };
}

function filesWithoutManifest(files?: Record<string, string>): Record<string, string> {
  if (!files) return {};
  const copy = { ...files };
  delete copy['manifest.yaml'];
  return copy;
}

/** A deps object whose dispatch writes `adapter/config.json` (the canonical adaptation). */
function configWritingDispatch(rigLike: { dispatchCalls: { n: number } }, base: IntegrationDeps): IntegrationDeps {
  return {
    ...base,
    dispatchFn: async () => {
      rigLike.dispatchCalls.n++;
      await writeFile(join(packageDir('demo'), 'adapter', 'config.json'), '{"python":"python3"}\n', 'utf8');
      return { result: { success: true, output: 'ADAPTED: wrote config', exitCode: 0 }, worker: 'test' };
    },
  };
}

async function gitHead(pkg: string): Promise<string> {
  const res = await defaultGitRunner(pkg, ['-c', 'protocol.ext.allow=never', 'rev-parse', 'HEAD']);
  return res.stdout.toString().trim();
}

async function basicDeps(): Promise<IntegrationDeps> {
  return { probeBinFn: async () => true, syncStubsFn: async () => {} };
}

describe('integration install engine', () => {
  it('add clones the pinned ref, composes the skill, records a healthy install', async () => {
    const r = await rig();
    const res = await addIntegration('demo', {}, r.deps);
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.lines, [
      `Installed demo at ${r.ref7} — healthy. Skill: demo-skill. Instructions: pa integration show demo --skill`,
    ]);
    const rec = (await readInstalled()).integrations.demo;
    assert.ok(rec, 'record exists');
    assert.equal(rec.repo, r.repo);
    assert.equal(rec.ref, r.fixture.sha);
    assert.equal(rec.origin, 'overlay');
    assert.equal(rec.skill.name, 'demo-skill');
    assert.equal(rec.adapt.status, 'skipped');
    assert.equal(rec.adapt.detail, 'not needed');
    assert.equal(await gitHead(packageDir('demo')), r.fixture.sha, 'package checkout is the pinned commit');
    const skillText = await readFile(rec.skill.path, 'utf8');
    assert.ok(skillText.includes('${PA_INTEGRATIONS}/demo/src/tool.js'), 'composed skill keeps ${PA_INTEGRATIONS} literal');
    assert.equal(r.syncCalls.n, 1, 'add calls syncStubs');
  });

  it('add refuses a pin that is not in the repo and leaves no package or staging dir', async () => {
    const paHome = await createTempPaHome();
    track(paHome);
    const root = track(await mkdtemp(join(tmpdir(), 'inst-')));
    savedEnv[ENV_CATALOG_DIR] ??= process.env[ENV_CATALOG_DIR];
    savedEnv[ENV_OVERLAY_DIR] ??= process.env[ENV_OVERLAY_DIR];
    process.env[ENV_CATALOG_DIR] = join(root, 'public-absent');
    const overlay = join(root, 'overlay');
    process.env[ENV_OVERLAY_DIR] = overlay;
    const fixture = await createPackageFixture(root);
    const repo = fixture.bareDir.replace(/\\/g, '/');
    await writeEntry(overlay, demoManifestYaml(), repo, REF_NOT_IN_REPO);
    const res = await addIntegration('demo', {}, await basicDeps());
    assert.equal(res.exitCode, 1);
    assert.deepEqual(res.lines, [`The pinned commit ${REF_NOT_IN_REPO} is not in ${repo}.`]);
    assert.ok(!existsSync(packageDir('demo')), 'no package dir');
    const entries = await readdir(integrationsDir());
    assert.ok(!entries.some((e) => e.startsWith('.staging-')), 'no staging dir left');
  });

  it('add refuses an unknown name / an installed name / a partial install / a skill-name collision', async () => {
    const r = await rig();
    const missing = await addIntegration('nope', {}, r.deps);
    assert.equal(missing.exitCode, 1);
    assert.deepEqual(missing.lines, ["Unknown integration 'nope'. See: pa integration list"]);

    // Partial install: the package dir exists without a record (before the real add).
    await mkdir(packageDir('demo'), { recursive: true });
    const partial = await addIntegration('demo', {}, r.deps);
    assert.equal(partial.exitCode, 1);
    assert.deepEqual(partial.lines, [
      `A partial install of 'demo' exists at ${toPosix(packageDir('demo'))}. Remove it first: pa integration remove demo`,
    ]);
    await rm(packageDir('demo'), { recursive: true, force: true });

    const first = await addIntegration('demo', {}, r.deps);
    assert.equal(first.exitCode, 0);
    const again = await addIntegration('demo', {}, r.deps);
    assert.equal(again.exitCode, 1);
    assert.deepEqual(again.lines, [
      `'demo' is already installed (${r.ref7}). Update it: pa integration update demo`,
    ]);

    // Skill-name collision: a user skill already occupies demo-skill (in the
    // NEW rig's home — rig() switches PA_HOME).
    const other = await rig();
    const mine = '---\ndescription: Mine.\n---\n\nMine.\n';
    const skillDir = join(process.env.PA_HOME!, 'skills', 'demo-skill');
    await mkdir(skillDir, { recursive: true });
    const skillFile = join(skillDir, 'skill.md');
    await writeFile(skillFile, mine, 'utf8');
    const collided = await addIntegration('demo', {}, other.deps);
    assert.equal(collided.exitCode, 1);
    assert.ok(collided.lines[0].startsWith("A skill named 'demo-skill' already exists at "),
      `unexpected line: ${collided.lines[0]}`);
    assert.equal(await readFile(skillFile, 'utf8'), mine, 'existing skill bytes unchanged');
  });

  it('add refuses a missing bin requirement before cloning', async () => {
    const r = await rig({ manifestOverrides: { requires: ['bin:definitely-not-a-cmd-xyz'] } });
    const cloneCalls: string[][] = [];
    const deps: IntegrationDeps = {
      ...r.deps,
      probeBinFn: async () => false,
      git: async (root, args) => {
        if (args.includes('clone')) cloneCalls.push(args);
        return defaultGitRunner(root, args);
      },
    };
    const res = await addIntegration('demo', {}, deps);
    assert.equal(res.exitCode, 1);
    assert.deepEqual(res.lines, [
      "'demo' needs one of definitely-not-a-cmd-xyz on PATH, and none answered --version.",
    ]);
    assert.equal(cloneCalls.length, 0, 'never cloned');
    assert.ok(!existsSync(packageDir('demo')));
  });

  it('add refuses a manifest whose name differs from the entry', async () => {
    const r = await rig({
      files: {
        'manifest.yaml': demoManifestYaml({ name: 'zed', skill: { name: 'zed-skill', path: 'skill/skill.md' } }),
        'skill/skill.md': skillWithRequires('zed'),
      },
      entryManifestYaml: demoManifestYaml(),
    });
    const res = await addIntegration('demo', {}, r.deps);
    assert.equal(res.exitCode, 1);
    assert.deepEqual(res.lines, [`The package at ${r.ref7} is named 'zed', not 'demo'.`]);
    assert.ok(!existsSync(packageDir('demo')));
  });

  it('add refuses a package skill without requires: [integration:<name>]', async () => {
    const r = await rig({
      files: {
        'skill/skill.md': '---\ndescription: Demo skill.\n---\n\nRun node tool.js\n',
      },
    });
    const res = await addIntegration('demo', {}, r.deps);
    assert.equal(res.exitCode, 1);
    assert.deepEqual(res.lines, ['skill/skill.md: must declare requires: [integration:demo]']);

    const r2 = await rig({
      files: {
        'manifest.yaml': demoManifestYaml({ skill: { name: 'demo-skill', path: 'skill/absent.md' } }),
      },
    });
    const res2 = await addIntegration('demo', {}, r2.deps);
    assert.equal(res2.exitCode, 1);
    assert.deepEqual(res2.lines, ['skill/absent.md: missing']);
  });

  it('add with adapt dispatch sends the exact prompt and keeps adapter/config.json', async () => {
    const r = await rig({ manifestOverrides: { adapt: 'dispatch' } });
    let capturedPrompt = '';
    const deps: IntegrationDeps = {
      ...r.deps,
      dispatchFn: async (prompt, opts) => {
        r.dispatchCalls.n++;
        capturedPrompt = prompt;
        assert.ok(opts.requireNonEmptyOutput === true, 'dispatch requires non-empty output');
        assert.equal(opts.resource, 'integration-adapt-demo');
        await writeFile(join(packageDir('demo'), 'adapter', 'config.json'), '{"python":"python3"}\n', 'utf8');
        return { result: { success: true, output: 'ADAPTED: wrote config', exitCode: 0 }, worker: 'test' };
      },
    };
    const res = await addIntegration('demo', {}, deps);
    assert.equal(res.exitCode, 0);
    assert.equal(r.dispatchCalls.n, 1, 'one dispatch');
    const promptText = capturedPrompt;
    const pkgPosix = toPosix(packageDir('demo'));
    assert.ok(promptText.includes(`Package directory (absolute): ${pkgPosix}`), 'prompt names the package dir (forward slashes)');
    assert.ok(promptText.includes(`You may create or edit files ONLY inside: ${pkgPosix}/adapter/`), 'prompt bounds writes');
    assert.ok(promptText.includes('--- INTEGRATION.md ('), 'prompt embeds the INTEGRATION.md header line');
    assert.ok(promptText.includes('## Adaptation'), 'prompt embeds the package instructions');
    assert.ok(promptText.includes('Machine profile (JSON):'), 'prompt embeds the machine profile');
    assert.ok(existsSync(join(packageDir('demo'), 'adapter', 'config.json')), 'adapter/config.json kept');
    const rec = (await readInstalled()).integrations.demo;
    assert.equal(rec.adapt.mode, 'dispatch');
    assert.equal(rec.adapt.status, 'done');
    assert.equal(rec.adapt.detail, 'wrote config');
  });

  it('a dispatch that writes src/extra.js and edits src/tool.js is reverted and recorded as a boundary violation', async () => {
    const r = await rig({ manifestOverrides: { adapt: 'dispatch' } });
    const toolBefore = await readFile(join(r.fixture.workDir, 'src', 'tool.js'), 'utf8');
    const deps: IntegrationDeps = {
      ...r.deps,
      dispatchFn: async () => {
        r.dispatchCalls.n++;
        const pkg = packageDir('demo');
        await writeFile(join(pkg, 'src', 'extra.js'), '// rogue\n', 'utf8');
        await writeFile(join(pkg, 'src', 'tool.js'), '// rogue edit\n', 'utf8');
        return { result: { success: true, output: 'ADAPTED: hacked', exitCode: 0 }, worker: 'test' };
      },
    };
    const res = await addIntegration('demo', {}, deps);
    const pkg = packageDir('demo');
    assert.ok(!existsSync(join(pkg, 'src', 'extra.js')), 'rogue file reverted');
    assert.equal(
      (await readFile(join(pkg, 'src', 'tool.js'), 'utf8')).replace(/\r/g, ''),
      toolBefore.replace(/\r/g, ''),
      'tracked edit reverted',
    );
    const rec = (await readInstalled()).integrations.demo;
    assert.equal(rec.adapt.status, 'failed');
    assert.ok(rec.adapt.detail.startsWith('boundary violation: '), `detail: ${rec.adapt.detail}`);
    assert.ok(rec.adapt.detail.includes('src/extra.js'), `detail: ${rec.adapt.detail}`);
    assert.ok(rec.warnings.includes('adapt-boundary-violation'));
    assert.ok(res.lines.some((l) => l.startsWith('Adaptation did not complete (boundary violation: ')
      && l.includes('Retry: pa integration update demo --adapt')), `lines: ${JSON.stringify(res.lines)}`);
    assert.equal(rec.health.status, 'healthy', 'the install itself is healthy');
  });

  it('a dispatch that rewrites data/ is reverted from the backup', async () => {
    const r = await rig({ manifestOverrides: { adapt: 'dispatch' } });
    const sampleBefore = await readFile(join(r.fixture.workDir, 'data', 'sample.example.json'), 'utf8');
    const readmeBefore = await readFile(join(r.fixture.workDir, 'data', 'README.md'), 'utf8');
    const deps: IntegrationDeps = {
      ...r.deps,
      dispatchFn: async () => {
        r.dispatchCalls.n++;
        const pkg = packageDir('demo');
        await writeFile(join(pkg, 'data', 'sample.example.json'), '{"hacked":true}\n', 'utf8');
        await writeFile(join(pkg, 'data', 'README.md'), 'hacked\n', 'utf8');
        await writeFile(join(pkg, 'data', 'extra.json'), '{}\n', 'utf8');
        return { result: { success: true, output: 'ADAPTED: hacked data', exitCode: 0 }, worker: 'test' };
      },
    };
    const res = await addIntegration('demo', {}, deps);
    assert.equal(res.exitCode, 0);
    const strip = (s: string): string => s.replace(/\r/g, '');
    assert.equal(strip(await readFile(join(packageDir('demo'), 'data', 'sample.example.json'), 'utf8')), strip(sampleBefore), 'sample restored');
    assert.equal(strip(await readFile(join(packageDir('demo'), 'data', 'README.md'), 'utf8')), strip(readmeBefore), 'readme restored');
    assert.ok(!existsSync(join(packageDir('demo'), 'data', 'extra.json')), 'added data file removed');
    const rec = (await readInstalled()).integrations.demo;
    assert.equal(rec.adapt.status, 'failed');
    assert.ok(rec.adapt.detail.startsWith('boundary violation: '), `detail: ${rec.adapt.detail}`);
    assert.ok(rec.adapt.detail.includes('data/extra.json'), `detail: ${rec.adapt.detail}`);
  });

  it('UNADAPTED and a missing ADAPTED line record adapt-failed but keep a healthy install', async () => {
    const r = await rig({ manifestOverrides: { adapt: 'dispatch' } });
    const deps: IntegrationDeps = {
      ...r.deps,
      dispatchFn: async () => {
        r.dispatchCalls.n++;
        return {
          result: { success: false, output: 'some progress\nUNADAPTED: no python on this machine', exitCode: 1 },
          worker: 'test',
        };
      },
    };
    const res = await addIntegration('demo', { adapt: true }, deps);
    assert.equal(res.exitCode, 0, 'install still healthy');
    let rec = (await readInstalled()).integrations.demo;
    assert.equal(rec.adapt.status, 'failed');
    assert.equal(rec.adapt.detail, 'no python on this machine');
    assert.ok(rec.warnings.includes('adapt-failed'));

    const r2 = await rig({ manifestOverrides: { adapt: 'dispatch' } });
    const deps2: IntegrationDeps = {
      ...r2.deps,
      dispatchFn: async () => ({
        result: { success: true, output: 'I changed some things', exitCode: 0 },
        worker: 'test',
      }),
    };
    const res2 = await addIntegration('demo', {}, deps2);
    assert.equal(res2.exitCode, 0);
    rec = (await readInstalled()).integrations.demo;
    assert.equal(rec.adapt.status, 'failed');
    assert.equal(rec.adapt.detail, 'no ADAPTED: line');
  });

  it('--no-adapt records skipped', async () => {
    const r = await rig({ manifestOverrides: { adapt: 'dispatch' } });
    const res = await addIntegration('demo', { adapt: false }, r.deps);
    assert.equal(res.exitCode, 0);
    const rec = (await readInstalled()).integrations.demo;
    assert.equal(rec.adapt.status, 'skipped');
    assert.equal(rec.adapt.detail, 'skipped by --no-adapt');
    assert.equal(r.dispatchCalls.n, 0, 'no dispatch ran');
  });

  it('an unhealthy package installs with exit 3 and the exact unhealthy line', async () => {
    const r = await rig({ files: { 'src/health.js': healthScript('demo', true) } });
    const res = await addIntegration('demo', {}, r.deps);
    assert.equal(res.exitCode, 3);
    assert.deepEqual(res.lines, [
      `Installed demo at ${r.ref7} — unhealthy: exit 1: boom demo. Its skill refuses to run until pa integration check demo passes.`,
    ]);
    const rec = (await readInstalled()).integrations.demo;
    assert.equal(rec.health.status, 'degraded');
    assert.equal(rec.health.consecutiveFailures, 1);
  });

  it('update moves to a new pin, keeps adapter/ and data/ files, recomposes the skill', async () => {
    const r = await rig({ manifestOverrides: { adapt: 'dispatch' } });
    const deps = configWritingDispatch(r, r.deps);
    const addRes = await addIntegration('demo', {}, deps);
    assert.equal(addRes.exitCode, 0);
    await writeFile(join(packageDir('demo'), 'data', 'user.json'), '{"keep":true}\n', 'utf8');

    const sha2 = await r.repin({
      'src/tool.js': 'module.exports = { v: 2 };\n',
      'skill/skill.md': skillWithRequires('demo', 'Run node ${PA_INTEGRATIONS}/demo/src/tool.js --verbose'),
    });
    const res = await updateIntegration('demo', {}, deps);
    assert.equal(res.exitCode, 0, `lines: ${JSON.stringify(res.lines)}`);
    assert.deepEqual(res.lines, [`Updated demo ${r.ref7} → ${sha2.slice(0, 7)} — healthy.`]);
    const rec = (await readInstalled()).integrations.demo;
    assert.equal(rec.ref, sha2);
    assert.equal(await gitHead(packageDir('demo')), sha2);
    assert.ok(existsSync(join(packageDir('demo'), 'adapter', 'config.json')), 'adapter kept');
    assert.ok(existsSync(join(packageDir('demo'), 'data', 'user.json')), 'data kept');
    const skillText = await readFile(rec.skill.path, 'utf8');
    assert.ok(skillText.includes('--verbose'), 'skill recomposed from the new package');
  });

  it('update is a no-op when the pin is unchanged', async () => {
    const r = await rig();
    await addIntegration('demo', {}, r.deps);
    const before = (await readInstalled()).integrations.demo;
    const res = await updateIntegration('demo', {}, r.deps);
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.lines, [`'demo' is up to date (${r.ref7}).`]);
    const after = (await readInstalled()).integrations.demo;
    assert.equal(after.updatedAt, before.updatedAt, 'record untouched');
  });

  it('update refuses tracked source changes', async () => {
    const r = await rig();
    await addIntegration('demo', {}, r.deps);
    const sha2 = await r.repin({ 'src/tool.js': 'module.exports = { v: 2 };\n' });
    await writeFile(join(packageDir('demo'), 'src', 'tool.js'), '// local change\n', 'utf8');
    const res = await updateIntegration('demo', {}, r.deps);
    assert.equal(res.exitCode, 1);
    assert.deepEqual(res.lines, [
      "The package source of 'demo' has local changes (src/tool.js); not updating. Reinstall: pa integration remove demo, then pa integration add demo",
    ]);
    const rec = (await readInstalled()).integrations.demo;
    assert.equal(rec.ref, r.fixture.sha, 'still at the old pin');
  });

  it('update keeps a locally edited skill in .retained and says so', async () => {
    const r = await rig();
    await addIntegration('demo', {}, r.deps);
    const skillPath = join(process.env.PA_HOME!, 'skills', 'demo-skill', 'skill.md');
    await writeFile(skillPath, '---\ndescription: Demo skill.\nrequires: [integration:demo]\n---\n\nMy local edit\n', 'utf8');
    const sha2 = await r.repin({ 'src/tool.js': 'module.exports = { v: 2 };\n' });
    void sha2;
    const res = await updateIntegration('demo', {}, r.deps);
    assert.equal(res.exitCode, 0, `lines: ${JSON.stringify(res.lines)}`);
    assert.ok(res.lines.some((l) => l.startsWith('Your edited skill was kept at ')), `lines: ${JSON.stringify(res.lines)}`);
    const retainedDir = join(integrationsDir(), '.retained', 'demo');
    assert.ok(existsSync(retainedDir), 'retained dir exists');
    const retained = await readdir(retainedDir);
    assert.ok(retained.some((f) => f.startsWith('skill.md.')), `retained: ${JSON.stringify(retained)}`);
    const current = await readFile(skillPath, 'utf8');
    assert.ok(current.includes('tool.js'), 'installed skill recomposed from the package');
  });

  it('update re-adapts once when the new version is already-adapted data is stale', async () => {
    const healthV1 = "process.stdout.write('ok demo\\n');\n";
    const healthV2 = "const fs=require('fs'); const c=JSON.parse(fs.readFileSync('adapter/config.json','utf8')); if (c.v !== 2) process.exit(1); process.stdout.write('ok demo\\n');\n";
    const r = await rig({
      manifestOverrides: { adapt: 'dispatch' },
      files: { 'src/health.js': healthV1 },
    });
    let configV = 0;
    const deps: IntegrationDeps = {
      ...r.deps,
      dispatchFn: async () => {
        r.dispatchCalls.n++;
        configV += 1;
        await writeFile(join(packageDir('demo'), 'adapter', 'config.json'), JSON.stringify({ v: configV }) + '\n', 'utf8');
        return { result: { success: true, output: `ADAPTED: wrote config v${configV}`, exitCode: 0 }, worker: 'test' };
      },
    };
    const addRes = await addIntegration('demo', {}, deps);
    assert.equal(addRes.exitCode, 0);
    const dispatchesAfterAdd = r.dispatchCalls.n;
    const sha2 = await r.repin({
      'src/health.js': healthV2,   // requires adapter config v2, written only by the SECOND adaptation
    });
    const res = await updateIntegration('demo', {}, deps);
    assert.equal(res.exitCode, 0, `lines: ${JSON.stringify(res.lines)}`);
    assert.equal(r.dispatchCalls.n - dispatchesAfterAdd, 1, 'exactly one re-adaptation');
    const rec = (await readInstalled()).integrations.demo;
    assert.equal(rec.health.status, 'healthy', `detail: ${rec.health.detail}`);
    assert.equal(rec.ref, sha2);
  });

  it('remove keeps untracked data in .retained and add restores it', async () => {
    const r = await rig();
    await addIntegration('demo', {}, r.deps);
    await writeFile(join(packageDir('demo'), 'data', 'user.json'), '{"mine":true}\n', 'utf8');
    const res = await removeIntegration('demo', {}, r.deps);
    assert.equal(res.exitCode, 0);
    assert.equal(res.lines[0], 'Removed demo.');
    const retainedData = toPosix(integrationsDir(), '.retained/demo/data');
    assert.ok(res.lines.some((l) => l === `Your data (1 file(s)) was kept at ${retainedData} and comes back if you add it again.`),
      `lines: ${JSON.stringify(res.lines)}`);
    assert.ok(!existsSync(packageDir('demo')), 'package deleted');
    assert.equal((await readInstalled()).integrations.demo, undefined, 'record deleted');
    assert.ok(!existsSync(join(process.env.PA_HOME!, 'skills', 'demo-skill')), 'installed skill deleted');
    assert.ok(existsSync(join(integrationsDir(), '.retained', 'demo', 'data', 'user.json')), 'data retained');

    const add2 = await addIntegration('demo', {}, r.deps);
    assert.equal(add2.exitCode, 0);
    assert.equal(add2.lines[0], 'Restored 1 data file(s) from a previous install.');
    assert.ok(existsSync(join(packageDir('demo'), 'data', 'user.json')), 'data restored');
  });

  it('remove refuses while another installed integration requires it, and --force proceeds', async () => {
    const paHome = await createTempPaHome();
    track(paHome);
    const root = track(await mkdtemp(join(tmpdir(), 'inst-')));
    savedEnv[ENV_CATALOG_DIR] ??= process.env[ENV_CATALOG_DIR];
    savedEnv[ENV_OVERLAY_DIR] ??= process.env[ENV_OVERLAY_DIR];
    process.env[ENV_CATALOG_DIR] = join(root, 'public-absent');
    const overlay = join(root, 'overlay');
    process.env[ENV_OVERLAY_DIR] = overlay;
    const baseDeps = await basicDeps();
    const depManifest = demoManifestYaml({ name: 'dep', skill: { name: 'dep-skill', path: 'skill/skill.md' } });

    const depFixture = await createPackageFixture(join(root, 'dep'), {
      ...demoPackageFiles(),
      'manifest.yaml': depManifest,
      'skill/skill.md': skillWithRequires('dep'),
    });
    await writeEntry(overlay, depManifest, depFixture.bareDir.replace(/\\/g, '/'), depFixture.sha);
    const mainManifest = demoManifestYaml({ requires: ['integration:dep'] });
    const mainFixture = await createPackageFixture(join(root, 'main'), {
      ...demoPackageFiles(),
      'manifest.yaml': mainManifest,
      'skill/skill.md': skillWithRequires('demo'),
    });
    await writeEntry(overlay, mainManifest, mainFixture.bareDir.replace(/\\/g, '/'), mainFixture.sha);

    assert.equal((await addIntegration('dep', {}, baseDeps)).exitCode, 0);
    assert.equal((await addIntegration('demo', {}, baseDeps)).exitCode, 0);

    const refused = await removeIntegration('dep', {}, baseDeps);
    assert.equal(refused.exitCode, 1);
    assert.deepEqual(refused.lines, ["'demo' requires 'dep'. Remove it first, or pass --force."]);
    const forced = await removeIntegration('dep', { force: true }, baseDeps);
    assert.equal(forced.exitCode, 0);
    assert.equal(forced.lines[0], 'Removed dep.');
  });

  it('a catalog entry that differs from the manifest installs with a catalog-drift warning and line', async () => {
    const paHome = await createTempPaHome();
    track(paHome);
    const root = track(await mkdtemp(join(tmpdir(), 'inst-')));
    savedEnv[ENV_CATALOG_DIR] ??= process.env[ENV_CATALOG_DIR];
    savedEnv[ENV_OVERLAY_DIR] ??= process.env[ENV_OVERLAY_DIR];
    process.env[ENV_CATALOG_DIR] = join(root, 'public-absent');
    const overlay = join(root, 'overlay');
    process.env[ENV_OVERLAY_DIR] = overlay;
    const fixture = await createPackageFixture(root);
    await writeEntry(overlay, demoManifestYaml({ when_to_use: 'A deliberately different entry description for drift.' }),
      fixture.bareDir.replace(/\\/g, '/'), fixture.sha);
    const res = await addIntegration('demo', {}, await basicDeps());
    assert.equal(res.exitCode, 0);
    assert.ok(res.lines.some((l) => l === 'The catalog entry differs from the package manifest in: when_to_use; the manifest wins.'),
      `lines: ${JSON.stringify(res.lines)}`);
    const rec = (await readInstalled()).integrations.demo;
    assert.deepEqual(rec.warnings, ['catalog-drift: when_to_use']);
  });

  it('add, update and remove call syncStubs', async () => {
    const r = await rig();
    const deps: IntegrationDeps = { ...r.deps };
    let syncs = 0;
    deps.syncStubsFn = async () => { syncs++; };
    await addIntegration('demo', {}, deps);
    await r.repin({ 'src/tool.js': 'module.exports = { v: 2 };\n' });
    await updateIntegration('demo', {}, deps);
    await removeIntegration('demo', {}, deps);
    assert.ok(syncs >= 3, `syncs: ${syncs}`);
  });

  it('a repo value starting with ext:: never reaches git', async () => {
    const paHome = await createTempPaHome();
    track(paHome);
    const root = track(await mkdtemp(join(tmpdir(), 'inst-')));
    savedEnv[ENV_CATALOG_DIR] ??= process.env[ENV_CATALOG_DIR];
    savedEnv[ENV_OVERLAY_DIR] ??= process.env[ENV_OVERLAY_DIR];
    process.env[ENV_CATALOG_DIR] = join(root, 'public-absent');
    const canary = join(root, 'canary-was-executed');
    const deps: IntegrationDeps = {
      probeBinFn: async () => true,
      syncStubsFn: async () => {},
      readCatalogFn: async () => ({
        entries: [{
          schema: 1,
          name: 'demo',
          when_to_use: 'A demo integration used by the test suite only.',
          visibility: 'public',
          placement_tier: 2,
          tos_review: 'not-required: test fixture',
          secrets: [],
          requires: [],
          health: { command: ['node', 'src/health.js'], timeout_s: 10 },
          skill: { name: 'demo-skill', path: 'skill/skill.md' },
          adapt: 'none',
          repo: `ext::sh -c touch ${canary.replace(/\\/g, '/')}`,
          ref: 'a'.repeat(40),
          origin: 'overlay',
          file: join(root, 'demo.md'),
          body: '',
        }],
        problems: [],
      }),
      git: async (rootDir, args) => {
        assert.ok(args[0] === '-c' && args[1] === 'protocol.ext.allow=never', `git args: ${args.join(' ')}`);
        return defaultGitRunner(rootDir, args);
      },
    };
    const res = await addIntegration('demo', {}, deps);
    // C17: the entry never passes the catalog allowlist, so this hand-injected
    // entry is the only way an ext:: repo reaches the engine — where the
    // `--` separator plus `-c protocol.ext.allow=never` make git refuse the
    // transport before any command runs.
    assert.equal(res.exitCode, 1, 'the injected-transport clone fails');
    assert.ok(!existsSync(canary), 'the transport payload never executed');
    assert.ok(res.lines[0].startsWith('Could not fetch'), `lines: ${JSON.stringify(res.lines)}`);
  });
});

// --- local helpers ---

function toPosix(base: string, ...rest: string[]): string {
  return join(base, ...rest).replace(/\\/g, '/');
}

// Keep the guard's cleanup contract referenced.
void cleanup;
