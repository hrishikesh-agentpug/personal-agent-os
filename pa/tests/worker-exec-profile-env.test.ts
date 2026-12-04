import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import type { WorkerConfig } from '../src/types.js';

// Profiles wave Phase 2, WP-03 (contract 8): the home config's `profile.cli_env`
// map is injected into every spawned worker's env at the single spawn seam
// (worker-exec.ts mergedEnv), so a profile's workers load THAT profile's CLI
// config dirs (e.g. CLAUDE_CONFIG_DIR) and never another context's globals.
//
// Pinned merge order inside mergedEnv:
//   process.env  <  profile.cli_env  <  options.env  <  options.getEnv(worker)
//   <  the PA_* stamps
// — an ambient/inherited key is overridden by the profile value (THE wall
// property, case 2), while dispatch-carried env (secrets, then hop identity)
// still wins on a collision (cases 3/4). The resolver
// (lib/profiles.ts resolveProfileCliEnvSync, default arg configPath() read at
// spawn time under the test's PA_HOME) is fail-open: absent/invalid profile
// block ⇒ {} — a malformed block must never gate a dispatch (case 7).
//
// Scaffold mirrors worker-exec-resource-env.test.ts: temp PA_HOME, temp
// scriptDir, `node <script>` workers printing process.env.X with an
// 'UNDEFINED' sentinel. pa/ compiles to CommonJS — the source-invariant case
// reads the TypeScript SOURCE file via ../../src from dist/tests (same
// precedent as that file).

let tempDir: string;
let scriptDir: string;
// Ambient-env saves made by a case (setAmbient / deleteAmbient) restore here.
const ambientSaved = new Map<string, string | undefined>();

function setAmbient(key: string, value: string): void {
  if (!ambientSaved.has(key)) ambientSaved.set(key, process.env[key]);
  process.env[key] = value;
}

function deleteAmbient(key: string): void {
  if (!ambientSaved.has(key)) ambientSaved.set(key, process.env[key]);
  delete process.env[key];
}

function restoreAmbient(): void {
  for (const [key, prior] of ambientSaved) {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
  ambientSaved.clear();
}

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-scripts-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  restoreAmbient();
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'test',
    command: 'echo',
    args: ['{prompt}'],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

// Prints the raw env value with a sentinel for "not present at all", so a
// test can distinguish an injected value from a missing key.
const printEnv = (key: string) =>
  `process.stdout.write(process.env.${key} === undefined ? "UNDEFINED" : process.env.${key});`;

// Worker config carrying a profile: block — written via createTempConfig's
// `extra` merge (yaml.stringify). 'malformed' writes the
// `cli_env: "not a map"` shape of case 7. ccDir() is the dir the brief's
// cases point CLAUDE_CONFIG_DIR at; it is only injected where the case's own
// cli_env carries it.
function ccDir(): string {
  return join(tempDir, 'cc');
}

async function configWithProfile(cliEnv: Record<string, string> | 'malformed'): Promise<void> {
  const profile: Record<string, unknown> = { name: 'work' };
  profile.cli_env = cliEnv === 'malformed' ? 'not a map' : cliEnv;
  await createTempConfig(tempDir, [], { profile });
}

describe('profile.cli_env injection into worker spawn (worker-exec.ts, profiles WP-03)', () => {
  it('case 1 (can-fail): injects cli_env.CLAUDE_CONFIG_DIR from the profile block', async () => {
    const dir = ccDir();
    await mkdir(dir, { recursive: true });
    await configWithProfile({ CLAUDE_CONFIG_DIR: dir });
    const script = await writeScript('profile-env-basic.js', printEnv('CLAUDE_CONFIG_DIR'));
    const worker = makeWorker({ command: 'node', args: [script] });
    // Ambient removed so the pre-WP dist prints the deterministic 'UNDEFINED'.
    deleteAmbient('CLAUDE_CONFIG_DIR');
    const result = await executeWorker(worker, 'unused', { timeout: 10, resource: 'wp03-case1' });
    assert.equal(result.success, true);
    assert.equal(result.output.trim(), dir);
  });

  it('case 2: the profile value overrides an ambient/inherited CLAUDE_CONFIG_DIR', async () => {
    const dir = ccDir();
    await mkdir(dir, { recursive: true });
    await configWithProfile({ CLAUDE_CONFIG_DIR: dir });
    const script = await writeScript('profile-env-ambient.js', printEnv('CLAUDE_CONFIG_DIR'));
    const worker = makeWorker({ command: 'node', args: [script] });
    setAmbient('CLAUDE_CONFIG_DIR', '/ambient');
    const result = await executeWorker(worker, 'unused', { timeout: 10, resource: 'wp03-case2' });
    assert.equal(result.success, true);
    assert.equal(result.output.trim(), dir, 'the wall: profile cli_env must beat the inherited ambient value');
  });

  it('case 3: options.env wins over the profile value', async () => {
    const dir = ccDir();
    await mkdir(dir, { recursive: true });
    await configWithProfile({ CLAUDE_CONFIG_DIR: dir });
    const script = await writeScript('profile-env-opt.js', printEnv('CLAUDE_CONFIG_DIR'));
    const worker = makeWorker({ command: 'node', args: [script] });
    const result = await executeWorker(worker, 'unused', {
      timeout: 10,
      resource: 'wp03-case3',
      env: { CLAUDE_CONFIG_DIR: '/from-secrets' },
    });
    assert.equal(result.success, true);
    assert.equal(result.output.trim(), '/from-secrets');
  });

  it('case 4: options.getEnv (hop identity) wins over everything', async () => {
    const dir = ccDir();
    await mkdir(dir, { recursive: true });
    await configWithProfile({ CLAUDE_CONFIG_DIR: dir });
    const script = await writeScript('profile-env-getenv.js', printEnv('CLAUDE_CONFIG_DIR'));
    const worker = makeWorker({ command: 'node', args: [script] });
    const result = await executeWorker(worker, 'unused', {
      timeout: 10,
      resource: 'wp03-case4',
      env: { CLAUDE_CONFIG_DIR: '/from-secrets' },
      getEnv: () => ({ CLAUDE_CONFIG_DIR: '/hop' }),
    });
    assert.equal(result.success, true);
    assert.equal(result.output.trim(), '/hop');
  });

  it('case 5: a config without profile: is byte-identical to pre-WP behavior', async () => {
    // Regression pin: ambient passthrough — an inherited key still reaches the
    // child, and a deleted one still prints UNDEFINED.
    await createTempConfig(tempDir, []);
    const script = await writeScript(
      'profile-env-absent.js',
      `process.stdout.write((process.env.CLAUDE_CONFIG_DIR === undefined ? "UNDEFINED" : process.env.CLAUDE_CONFIG_DIR) + "|" + (process.env.FOO === undefined ? "UNDEFINED" : process.env.FOO));`,
    );
    const worker = makeWorker({ command: 'node', args: [script] });
    setAmbient('CLAUDE_CONFIG_DIR', '/ambient');
    deleteAmbient('FOO');
    const result = await executeWorker(worker, 'unused', { timeout: 10, resource: 'wp03-case5' });
    assert.equal(result.success, true);
    assert.equal(result.output.trim(), '/ambient|UNDEFINED');
  });

  it('case 6: cli_env without the key — independent keys ride together', async () => {
    await configWithProfile({ FOO: 'bar' });
    const script = await writeScript(
      'profile-env-independent.js',
      `process.stdout.write((process.env.FOO === undefined ? "UNDEFINED" : process.env.FOO) + "|" + (process.env.CLAUDE_CONFIG_DIR === undefined ? "UNDEFINED" : process.env.CLAUDE_CONFIG_DIR));`,
    );
    const worker = makeWorker({ command: 'node', args: [script] });
    deleteAmbient('FOO');
    setAmbient('CLAUDE_CONFIG_DIR', '/ambient');
    const result = await executeWorker(worker, 'unused', { timeout: 10, resource: 'wp03-case6' });
    assert.equal(result.success, true);
    // FOO injected by the profile; CLAUDE_CONFIG_DIR untouched — the ambient
    // value passes through because no cli_env key claims it.
    assert.equal(result.output.trim(), 'bar|/ambient');
  });

  it('case 7: a malformed cli_env (string, not a map) is {} — never a dispatch gate', async () => {
    await configWithProfile('malformed');
    const script = await writeScript('profile-env-malformed.js', printEnv('CLAUDE_CONFIG_DIR'));
    const worker = makeWorker({ command: 'node', args: [script] });
    deleteAmbient('CLAUDE_CONFIG_DIR');
    const result = await executeWorker(worker, 'unused', { timeout: 10, resource: 'wp03-case7' });
    assert.equal(result.success, true, 'fail-open: a malformed cli_env must not fail the run');
    assert.equal(result.output.trim(), 'UNDEFINED');
  });

  it('merge order pinned in source: process.env < cli_env < options.env < getEnv', async () => {
    const src = await readFile(join(__dirname, '..', '..', 'src', 'worker-exec.ts'), 'utf8');
    const start = src.indexOf('const mergedEnv');
    assert.ok(start > 0, 'expected the mergedEnv literal in worker-exec.ts');
    const body = src.slice(start, start + 2500);
    const iProcess = body.indexOf('...process.env,');
    const iProfile = body.indexOf('...resolveProfileCliEnvSync(),');
    const iOptsEnv = body.indexOf('...(options.env || {}),');
    const iGetEnv = body.indexOf('...(options.getEnv?.(worker) ?? {}),');
    assert.ok(iProcess >= 0, 'mergedEnv must still spread process.env');
    assert.ok(iProfile >= 0, 'mergedEnv must spread resolveProfileCliEnvSync()');
    assert.ok(iOptsEnv >= 0, 'mergedEnv must still spread options.env');
    assert.ok(iGetEnv >= 0, 'mergedEnv must still spread options.getEnv(worker)');
    assert.ok(
      iProcess < iProfile && iProfile < iOptsEnv && iOptsEnv < iGetEnv,
      'merge order: process.env < profile.cli_env < options.env < options.getEnv'
    );
  });
});
