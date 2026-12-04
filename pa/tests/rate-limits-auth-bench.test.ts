// Auth-failure auto-bench (2026-10-16, infra-sweep finding 1 / backlog P1).
//
// Mirrors the quota bench's shape for the auth class: a dispatch whose error
// channel carries auth-refusal evidence (401 Unauthorized / Missing bearer)
// AUTO-BENCHES the worker — same rate-limit-state.json store, same
// cooling-skip demotion, self-expiring, cleared by a signed-in relogin —
// instead of re-burning retries on every dispatch (codex's auth died
// ~2026-10-10 and hourly dispatches kept paging for days).
//
// The three load-bearing behaviors, each pinned against the REAL failover
// loop or the REAL classifier over REAL producer output:
//   1. a 401 dispatch benches the worker   (E2E through runWithFailover)
//   2. a normal failure does not            (E2E control, same loop)
//   3. expiry un-benches                    (cooldown-store mechanics)
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import {
  runWithFailover,
  isAuthRefusal,
  clearRateLimitCache,
  isWorkerCoolingDown,
  recordRateLimit,
  getCooldownStatus,
} from '../src/workers.js';
import { classifyCodexError, CODEX_AUTH_BENCH_MINUTES } from '../src/rate-limits-codex.js';
import { clearWorkerCooldown } from '../src/rate-limits.js';
import type { WorkerConfig } from '../src/types.js';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  clearRateLimitCache();
  const { mkdtemp, mkdir } = await import('fs/promises');
  const { tmpdir } = await import('os');
  scriptDir = await mkdtemp(join(tmpdir(), 'pa-auth-bench-scripts-'));
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

async function writeScript(name: string, code: string): Promise<string> {
  const { writeFile } = await import('fs/promises');
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

async function readCooldownState(): Promise<Record<string, any>> {
  try {
    const raw = await readFile(join(tempDir, 'rate-limit-state.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const AUTH_401_STDERR =
  'Error: 401 Unauthorized: Missing bearer or basic authentication in header';

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'codex',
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

describe('isAuthRefusal — the gate (never the verdict)', () => {
  it('matches auth_patterns on the codex error channel', () => {
    const worker = makeWorker({ auth_patterns: ['missing bearer'] });
    const hit = isAuthRefusal(worker, { success: false, output: '', error: AUTH_401_STDERR, exitCode: 1 });
    assert.equal(hit.hit, true);
    assert.equal(hit.pattern, 'missing bearer');
    assert.ok(hit.snippet!.includes('401'));
  });

  it('never scans the agent output channel for codex-named workers', () => {
    const worker = makeWorker({ auth_patterns: ['missing bearer'] });
    const miss = isAuthRefusal(worker, { success: false, output: AUTH_401_STDERR, error: '', exitCode: 1 });
    assert.equal(miss.hit, false);
  });

  it('is inert without auth_patterns (backward compatible)', () => {
    const worker = makeWorker();
    const miss = isAuthRefusal(worker, { success: false, output: '', error: AUTH_401_STDERR, exitCode: 1 });
    assert.equal(miss.hit, false);
  });
});

describe('CODEX_AUTH_BENCH_MINUTES', () => {
  it('pins the 6h bench constant the classifier returns', () => {
    assert.equal(CODEX_AUTH_BENCH_MINUTES, 360);
  });
});

describe('classifyCodexError — auth-refusal evidence (Rule A1)', () => {
  it('classifies a 401 missing-bearer refusal as a terminal auth-error bench', () => {
    const result = classifyCodexError('', AUTH_401_STDERR);
    assert.ok(result, '401 refusal must classify, not fall through as null');
    assert.equal(result.classification, 'auth-error');
    // 6h bench — mirrors rate-limits-gemini.ts Rule A's auth-error minutes.
    assert.equal(result.minutes, 360);
    assert.ok(result.raw && result.raw.includes('401'), 'raw should carry the refusal evidence');
  });

  it('classifies an unauthorized-text refusal without a literal 401', () => {
    const result = classifyCodexError('', 'Error: Unauthorized — please log in and try again');
    assert.ok(result);
    assert.equal(result.classification, 'auth-error');
  });

  it('returns null for a normal (non-auth) failure — no bench evidence', () => {
    assert.equal(classifyCodexError('', 'Error: command not found: foo'), null);
    assert.equal(classifyCodexError('', 'Error: something broke'), null);
    assert.equal(classifyCodexError('', ''), null);
  });

  it('leaves usage-limit classification untouched (no auth false-positive)', () => {
    const result = classifyCodexError(
      '',
      'You hit your usage limit. Try again at Oct 20th, 2026 3:00 PM',
    );
    assert.ok(result);
    assert.equal(result.classification, 'usage-limit-session');
  });
});

describe('runWithFailover — auth-failure auto-bench', () => {
  it('a 401 dispatch benches the worker and fails over to the next', async () => {
    const authScript = await writeScript(
      'auth401.js',
      `process.stderr.write(${JSON.stringify(AUTH_401_STDERR)}); process.exit(1);`,
    );
    const backupScript = await writeScript('auth-backup.js', 'process.stdout.write("backup ok");');
    await createTempConfig(tempDir, [
      {
        name: 'codex',
        command: 'node',
        args: [authScript],
        check: 'echo ok',
        priority: 1,
        rate_limit_patterns: ['hit your usage limit'],
        auth_patterns: ['missing bearer', 'unauthorized'],
      },
      { name: 'backup', command: 'node', args: [backupScript], check: 'echo ok', priority: 2 },
    ]);

    const { result, worker } = await runWithFailover('unused', { timeout: 10 });
    assert.equal(result.success, true, 'dispatch should survive via failover');
    assert.equal(worker, 'backup');

    // The bench: same store family as the quota bench, classification auth-error.
    const state = await readCooldownState();
    const entry = state['codex'];
    assert.ok(entry, 'codex must be benched in rate-limit-state.json');
    assert.equal(entry.classification, 'auth-error');
    assert.ok(new Date(entry.cooldown_until) > new Date(), 'bench must be self-expiring in the future');

    // Same demotion semantics as the quota bench: cooling workers are skipped.
    assert.equal(await isWorkerCoolingDown('codex'), true);
  });

  it('a normal failure does not bench — even with auth_patterns configured', async () => {
    const plainScript = await writeScript(
      'plain-fail.js',
      'process.stderr.write("Error: something broke"); process.exit(1);',
    );
    const backupScript = await writeScript('plain-backup.js', 'process.stdout.write("backup ok");');
    await createTempConfig(tempDir, [
      {
        name: 'codex',
        command: 'node',
        args: [plainScript],
        check: 'echo ok',
        priority: 1,
        rate_limit_patterns: ['hit your usage limit'],
        auth_patterns: ['missing bearer', 'unauthorized'],
      },
      { name: 'backup', command: 'node', args: [backupScript], check: 'echo ok', priority: 2 },
    ]);

    const { result, worker } = await runWithFailover('unused', { timeout: 10 });
    assert.equal(result.success, true);
    assert.equal(worker, 'backup');

    const state = await readCooldownState();
    assert.equal(state['codex'], undefined, 'a normal failure must never bench the worker');
    assert.deepEqual(Object.keys(state), []);
  });

  it('the repair path clears an auth bench: a signed-in relogin (auth-error only)', async () => {
    // Seed a live auth-error bench the way the failover loop does.
    await recordRateLimit('codex', 360, '[auth-error] seeded by test', 'auth-error');
    assert.equal(await isWorkerCoolingDown('codex'), true);

    // `pa auth`'s signed-in outcome clears ONLY auth-error benches (2026-10-06).
    assert.equal(await clearWorkerCooldown('codex', { onlyClassification: 'auth-error' }), true);
    assert.equal(await isWorkerCoolingDown('codex'), false);
  });

  it('expiry un-benches the worker', async () => {
    await recordRateLimit('codex', 360, '[auth-error] seeded by test', 'auth-error');
    assert.equal(await isWorkerCoolingDown('codex'), true);

    // Age the bench past its cooldown_until the way time would (direct state
    // write + cache reset — the store's own expiry mechanics are under test).
    clearRateLimitCache();
    const path = join(tempDir, 'rate-limit-state.json');
    const state = JSON.parse(await readFile(path, 'utf8'));
    state['codex'].cooldown_until = new Date(Date.now() - 1000).toISOString();
    const { writeFile } = await import('fs/promises');
    await writeFile(path, JSON.stringify(state, null, 2), 'utf8');
    clearRateLimitCache();

    assert.equal(await isWorkerCoolingDown('codex'), false);
    const status = await getCooldownStatus();
    assert.equal(status['codex'], undefined, 'expired bench entry is evicted, not kept');
  });
});
