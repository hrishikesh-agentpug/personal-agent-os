/**
 * Kaggle TPU family workers (kgzclaude / kgqclaude) — 2026-09-30 kgclaude
 * family split, plans/2026-09-30-kgclaude-family-split-SPEC.md §6.1.
 *
 * The suite is end-to-end on purpose: the family rule, the soft-wall
 * classification and the availability gate are proven through the REAL
 * loadConfig / runWithFailover / detectBusProvider / getCachedAvailability
 * seams with fake node "wrapper" scripts, not by calling internals. Nothing
 * here touches live state — every case runs under a temp PA_HOME.
 */
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'node:child_process';
import { runWithFailover, clearRateLimitCache, isWorkerCoolingDown, autoDispatchEligibility } from '../src/workers.js';
import { detectBusProvider } from '../src/lib/bus-queue.js';
import { getCachedAvailability, setAvailabilityIoForTests, resetAvailabilityCacheForTests } from '../src/lib/model-router/availability.js';
import {
  KAGGLE_FAMILY_WORKERS,
  KAGGLE_MANUAL_PROVIDER,
  KAGGLE_BUS_PROVIDERS,
  KAGGLE_WALL_PATTERNS,
  kaggleBusProvider,
} from '../src/lib/kaggle-workers.js';
import { loadConfig } from '../src/config.js';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  clearRateLimitCache();
  scriptDir = join(tmpdir(), `pa-kg-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** A fake kgclaude-resolve.py wrapper: stderr line(s), stdout, exit code. */
async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

function stderrScript(text: string, code: number, stdout = ''): string {
  return `process.stderr.write(${JSON.stringify(text)});${stdout ? `process.stdout.write(${JSON.stringify(stdout)});` : ''}process.exit(${code});`;
}

/** The §2.4 resolver wall lines, verbatim from the spec. */
const WALL_LINES: Array<{ id: string; worker: 'kgzclaude' | 'kgqclaude'; line: string; pattern: number }> = [
  { id: 'W1', worker: 'kgzclaude', line: 'kgclaude: no kaggle-tpu-lab session found - start one first:\n  kgtpu serve', pattern: 1 },
  { id: 'W2', worker: 'kgzclaude', line: 'kgclaude: could not parse C:\\Users\\example\\.kaggle-tpu-lab.json: Expecting value: line 1 column 1 (char 0)', pattern: 10 },
  { id: 'W3', worker: 'kgzclaude', line: 'kgclaude: C:\\Users\\example\\.kaggle-tpu-lab.json is missing a session topic - copy a fresh one from the machine that served the session, or start one:\n  kgtpu serve', pattern: 8 },
  { id: 'W4', worker: 'kgzclaude', line: 'kgclaude: could not poll session events (<urlopen error timed out>) - check internet, or re-run:\n  kgtpu status', pattern: 4 },
  { id: 'W5', worker: 'kgzclaude', line: 'kgclaude: the session (example/qwen38-tpu-serve) has posted no events yet - it may still be queued for a TPU slot, or it failed before starting. Check:\n  kgtpu status', pattern: 6 },
  { id: 'W6', worker: 'kgzclaude', line: 'kgclaude: the last kaggle-tpu-lab session has ended (state file is 11h old, past the ~9h session cap) - start a fresh one:\n  kgtpu serve', pattern: 2 },
  { id: 'W7', worker: 'kgzclaude', line: 'kgclaude: the last kaggle-tpu-lab session has ended - start a fresh one:\n  kgtpu serve', pattern: 2 },
  { id: 'W8', worker: 'kgzclaude', line: 'kgclaude: session is up but no endpoint published yet - still coming up. Watch:\n  kgtpu status', pattern: 3 },
  { id: 'W9', worker: 'kgzclaude', line: 'kgclaude: no API key for the session (state file and events have none) - start a fresh one:\n  kgtpu serve', pattern: 9 },
  { id: 'W10', worker: 'kgzclaude', line: 'kgclaude: session has an endpoint but has not reported its model yet - still warming up. Watch:\n  kgtpu status', pattern: 7 },
  { id: 'W11', worker: 'kgzclaude', line: 'kgclaude: endpoint https://example.trycloudflare.com is not reachable - the kernel may have died.\nCheck: kgtpu status   Restart: kgtpu serve', pattern: 5 },
  { id: 'W12', worker: 'kgzclaude', line: 'kgclaude: live session serves qwen3.8-27b, not the glm family', pattern: 11 },
  { id: 'W13', worker: 'kgqclaude', line: 'kgclaude: live session serves glm-5.3-flash, not the qwen family', pattern: 11 },
];

/** The §2.5 success-path warnings — a non-fatal note on an otherwise fine run. */
const SUCCESS_WARN_LINES = [
  'kgclaude: warning - could not refresh session state from user@example-host (scp timed out); using local copy',
  'kgclaude: warning - endpoint resolved but no READY event seen; server may still be warming up',
];

/**
 * The LIVE kgclaude-shim faults, verbatim (shim went live 2026-09-30, wresh-37 /
 * cli-settings eb6daa5) — §2.5's reserved slot, now filled. Every one is a
 * fault on THIS machine (a shim that never came up, a taken port, a stray pid,
 * a rejected env value), never a TPU-side condition, so none may read as a
 * soft wall: a wall cools the worker for the backoff ladder and hands the
 * operator a "rate limited" card for a dead local socket.
 */
const SHIM_FAULT_LINES = [
  'kgclaude: shim did not start - see C:/Users/x/.local/state/kgclaude/shim.log',
  'kgclaude-shim: failed to start (exit 1) - see C:/Users/x/.local/state/kgclaude/shim.out',
  'kgclaude-shim: not healthy after 20 s - see C:/Users/x/.local/state/kgclaude/shim.log',
  'kgclaude-shim: port 8123 is in use by another program - set KGCLAUDE_SHIM_PORT to a free port',
  'kgclaude-shim: pid 4242 did not stop - run: python kgclaude-shim.py stop',
  'kgclaude-shim: no usable upstream - no live session',
  'kgclaude: KGCLAUDE_SHIM_PORT must be a port number 1024-65535',
  "kgclaude: the session reported model id qwen3.8#27b, which contains '#' (reserved for the shim's tier tag)",
];

/** Every §2.5 line. A wall pattern that matches any of them is a false wall. */
const NOT_WALL_LINES = [...SUCCESS_WARN_LINES, ...SHIM_FAULT_LINES];

/** The §6.1 worker fixture. */
function kgWorker(over: Record<string, unknown>): Record<string, unknown> {
  return {
    command: 'node',
    check: 'echo ok',
    priority: 6,
    input_mode: 'arg',
    check_timeout: 5,
    manual_only: true,
    rate_limit_patterns: [...KAGGLE_WALL_PATTERNS],
    ...over,
  };
}

const NOOP_NOTIFY = async () => ({ sent: false, suppressed: true });

/** Config where `emitter`'s fake wrapper writes `line` to stderr and exits `code`;
 *  the other family's wrapper stays a success so a wrong-family hop is visible. */
async function wallConfig(tag: string, line: string, code: number, emitter: 'kgzclaude' | 'kgqclaude' = 'kgzclaude'): Promise<void> {
  const other = emitter === 'kgzclaude' ? 'kgqclaude' : 'kgzclaude';
  const scripts: Record<string, string> = {
    [emitter]: await writeScript(`${emitter}-${tag}.js`, stderrScript(line, code)),
    [other]: await writeScript(`${other}-${tag}.js`, stderrScript('', 0, `from ${other}`)),
  };
  const auto = await writeScript(`auto-${tag}.js`, stderrScript('', 0, 'from auto'));
  await createTempConfig(tempDir, [
    kgWorker({ name: 'kgzclaude', args: [scripts.kgzclaude] }),
    kgWorker({ name: 'kgqclaude', args: [scripts.kgqclaude], priority: 7 }),
    { name: 'auto', command: 'node', args: [auto], check: 'echo ok', priority: 8, input_mode: 'arg', check_timeout: 5 },
  ]);
}

describe('kaggle-workers — KAGGLE_WALL_PATTERNS hygiene', () => {
  it('T0a: no pattern is a bare kgclaude:/kgclaude, and no pattern matches a success-path warning', () => {
    for (const p of KAGGLE_WALL_PATTERNS) {
      const t = p.trim().toLowerCase();
      assert.notEqual(t, 'kgclaude:', `bare "kgclaude:" prefix is a wall pattern: ${p}`);
      assert.notEqual(t, 'kgclaude', `bare "kgclaude" is a wall pattern: ${p}`);
      for (const n of NOT_WALL_LINES) {
        assert.ok(!n.toLowerCase().includes(t), `wall pattern ${p} matches the success-path warning ${n}`);
      }
    }
  });

  it('T0b: every resolver wall line matches a pattern and every pattern is exercised by one', () => {
    for (const w of WALL_LINES) {
      const hit = KAGGLE_WALL_PATTERNS.findIndex((p) => w.line.toLowerCase().includes(p.toLowerCase()));
      assert.ok(hit >= 0, `${w.id} matches no pattern: ${w.line}`);
      assert.equal(hit, w.pattern - 1, `${w.id} must first match pattern #${w.pattern}`);
    }
    for (let i = 0; i < KAGGLE_WALL_PATTERNS.length; i++) {
      const p = KAGGLE_WALL_PATTERNS[i];
      const used = WALL_LINES.some((w) => w.line.toLowerCase().includes(p.toLowerCase()));
      assert.ok(used, `pattern #${i + 1} (${p}) is never exercised by a resolver wall line — a guessed pattern`);
    }
  });
});

describe('kaggle-workers — the family rule', () => {
  it('T1: kaggleBusProvider maps the marker matrix exactly (no trim, no case folding)', () => {
    const m = (env: Record<string, string>) => kaggleBusProvider(env as NodeJS.ProcessEnv) ?? undefined;
    assert.equal(m({}), undefined, 'no KGCLAUDE_SESSION = not a Kaggle session');
    assert.equal(m({ KGCLAUDE_SESSION: '1' }), KAGGLE_MANUAL_PROVIDER);
    assert.equal(m({ KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: 'glm' }), KAGGLE_FAMILY_WORKERS.glm);
    assert.equal(m({ KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: 'qwen' }), KAGGLE_FAMILY_WORKERS.qwen);
    for (const bad of ['GLM', ' glm', 'glm ', 'mistral', 'toString', 'constructor', '__proto__']) {
      assert.equal(m({ KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: bad }), KAGGLE_MANUAL_PROVIDER,
        `family ${JSON.stringify(bad)} must fall back to the manual kgclaude`);
    }
    assert.equal(m({ KGCLAUDE_FAMILY: 'glm' }), undefined, 'family marker alone is not a Kaggle session');
    assert.equal(m({ KGCLAUDE_SESSION: '', KGCLAUDE_FAMILY: 'glm' }), undefined, 'empty session marker is not a Kaggle session');
  });
});

describe('kaggle-workers — detectBusProvider end to end', () => {
  const KEYS = ['PA_BUS_PROVIDER', 'PA_WORKER', 'OPENCODE', 'KGCLAUDE_SESSION', 'KGCLAUDE_FAMILY',
    'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'CHISEL_SESSION_DB', 'CODEX_CLI_PATH', 'GEMINI_SESSION_ID', 'GEMINI_CLI_PATH'];
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k] as string;
    }
  });

  it('T1b: the Kaggle arm wins over CLAUDECODE and names the family', () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ KGCLAUDE_SESSION: '1', CLAUDECODE: '1' }, KAGGLE_MANUAL_PROVIDER],
      [{ KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: 'glm', CLAUDECODE: '1' }, KAGGLE_FAMILY_WORKERS.glm],
      [{ KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: 'qwen', CLAUDECODE: '1' }, KAGGLE_FAMILY_WORKERS.qwen],
      [{ KGCLAUDE_FAMILY: 'glm', CLAUDECODE: '1' }, 'claude'],
      [{ OPENCODE: '1', KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: 'glm' }, 'opencode'],
      [{ PA_WORKER: 'kgqclaude', KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: 'glm' }, 'kgqclaude'],
    ];
    for (const [env, want] of cases) {
      for (const k of KEYS) delete process.env[k];
      Object.assign(process.env, env);
      assert.equal(detectBusProvider(), want, `env ${JSON.stringify(env)} must detect ${want}`);
    }
  });
});

describe('kaggle-workers — TS ↔ Python table parity', () => {
  it('T1c: _host_pid.py mirrors the family table, the bus list and the provider rule', () => {
    const hooksDir = join(__dirname, '..', '..', 'scripts', 'hooks');
    assert.ok(existsSync(join(hooksDir, '_host_pid.py')), 'hooks dir must exist for the parity probe');
    const matrix = [
      {},
      { KGCLAUDE_SESSION: '1' },
      { KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: 'glm' },
      { KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: 'qwen' },
      { KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: 'GLM' },
      { KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: ' glm' },
      { KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: 'mistral' },
      { KGCLAUDE_SESSION: '1', KGCLAUDE_FAMILY: 'toString' },
      { KGCLAUDE_FAMILY: 'glm' },
      { KGCLAUDE_SESSION: '', KGCLAUDE_FAMILY: 'glm' },
    ];
    const code = [
      'import sys, json',
      'sys.path.insert(0, sys.argv[1])',
      'import _host_pid',
      'matrix = json.load(sys.stdin)',
      'print(json.dumps({',
      '  "family": _host_pid.KAGGLE_FAMILY_PROVIDERS,',
      '  "bus": list(_host_pid.KAGGLE_BUS_PROVIDERS),',
      '  "images": {p: sorted(_host_pid.HOST_IMAGES.get(p, [])) for p in _host_pid.KAGGLE_BUS_PROVIDERS},',
      '  "results": [_host_pid.kaggle_provider(e) for e in matrix],',
      '}))',
    ].join('\n');
    const out = execFileSync(process.env.PA_TEST_PYTHON || 'python', ['-c', code, hooksDir], {
      input: JSON.stringify(matrix),
      encoding: 'utf8',
      windowsHide: true,
    });
    const got = JSON.parse(out);
    assert.deepEqual(got.family, { ...KAGGLE_FAMILY_WORKERS }, 'python KAGGLE_FAMILY_PROVIDERS drifted from TS');
    assert.deepEqual(got.bus, [...KAGGLE_BUS_PROVIDERS], 'python KAGGLE_BUS_PROVIDERS drifted (order included)');
    for (const p of KAGGLE_BUS_PROVIDERS) {
      assert.deepEqual(got.images[p], ['claude', 'claude.exe'], `${p} must map to the shared claude.exe host image`);
    }
    assert.deepEqual(got.results, matrix.map((e) => kaggleBusProvider(e as NodeJS.ProcessEnv) ?? null),
      'python kaggle_provider() disagrees with kaggleBusProvider() — the hook and the CLI would use different mailboxes');
  });
});

describe('kaggle-workers — soft walls through the real failover loop', () => {
  it('T2: every resolver wall line is a soft wall (cooldown + rate-limit switch card)', async () => {
    for (const w of WALL_LINES) {
      // A fresh PA_HOME per line: recordRateLimit PERSISTS the cooldown, and
      // clearRateLimitCache() only drops the in-memory cache — sharing one home
      // would make line N+1 skip kgzclaude as "cooling down" and pass vacuously.
      await cleanup(tempDir);
      tempDir = await createTempPaHome();
      clearRateLimitCache();
      await wallConfig(w.id, w.line, 1, w.worker);
      const payloads: any[] = [];
      const preferred = w.worker;
      // The other family's wrapper is the fixture that MUST NOT be reached.
      const { result, worker } = await runWithFailover('unused', {
        timeout: 10,
        preferredWorker: preferred,
        onWorkerSwitch: async (p) => { payloads.push(p); },
        _bgTaskHooks: { notifyUser: NOOP_NOTIFY as any },
      });
      assert.equal(worker, 'auto', `${w.id}: must fail over to the automatic chain`);
      assert.ok(result.success, `${w.id}: the automatic worker must answer`);
      const wall = payloads.find((p) => p.from === preferred);
      assert.ok(wall, `${w.id}: no switch payload from ${preferred}; got ${JSON.stringify(payloads)}`);
      assert.equal(wall.kind, 'rate-limit', `${w.id}: ${w.line} must classify as a soft wall`);
      assert.equal(await isWorkerCoolingDown(preferred), true, `${w.id}: ${preferred} must be cooling down`);
      const other = preferred === 'kgzclaude' ? 'kgqclaude' : 'kgzclaude';
      assert.equal(await isWorkerCoolingDown(other), false, `${w.id}: the other family must stay untouched`);
    }
  });

  it('T3a: a success-path warning with exit 0 is never a wall', async () => {
    clearRateLimitCache();
    await wallConfig('warn-ok', SUCCESS_WARN_LINES.join('\n'), 0);
    const payloads: any[] = [];
    const { result, worker } = await runWithFailover('unused', {
      timeout: 10,
      preferredWorker: 'kgzclaude',
      onWorkerSwitch: async (p) => { payloads.push(p); },
      _bgTaskHooks: { notifyUser: NOOP_NOTIFY as any },
    });
    assert.equal(worker, 'kgzclaude');
    assert.equal(result.success, true);
    assert.equal(await isWorkerCoolingDown('kgzclaude'), false, 'a successful run must never cool the worker down');
    assert.equal(payloads.filter((p) => p.kind === 'rate-limit').length, 0);
  });

  it('T3b: a success-path warning on an ordinary non-zero exit stays a plain failure', async () => {
    clearRateLimitCache();
    await wallConfig('warn-fail', SUCCESS_WARN_LINES.join('\n'), 1);
    const payloads: any[] = [];
    const { worker } = await runWithFailover('unused', {
      timeout: 10,
      preferredWorker: 'kgzclaude',
      onWorkerSwitch: async (p) => { payloads.push(p); },
      _bgTaskHooks: { notifyUser: NOOP_NOTIFY as any },
    });
    assert.equal(worker, 'auto', 'an unrelated non-zero exit must fail over');
    const plain = payloads.find((p) => p.from === 'kgzclaude');
    assert.ok(plain, 'the failing hop must report a switch');
    assert.equal(plain.kind, 'failure', `a warning line must not read as a wall: ${JSON.stringify(plain)}`);
    assert.equal(payloads.filter((p) => p.kind === 'rate-limit').length, 0,
      'NO payload may claim rate-limit here — that is the whole point of never using a bare kgclaude: pattern');
    assert.equal(await isWorkerCoolingDown('kgzclaude'), false, 'a plain failure must not start a wall cooldown');
  });

  it('T3c: every live shim fault is a plain failure — a dead local socket is not a wall', async () => {
    for (const line of SHIM_FAULT_LINES) {
      // A fresh PA_HOME per line, for T2's reason: a cooldown left by line N
      // would otherwise decide line N+1's isWorkerCoolingDown assertion.
      await cleanup(tempDir);
      tempDir = await createTempPaHome();
      clearRateLimitCache();
      await wallConfig('shim', line, 1);
      const payloads: any[] = [];
      const { worker } = await runWithFailover('unused', {
        timeout: 10,
        preferredWorker: 'kgzclaude',
        onWorkerSwitch: async (p) => { payloads.push(p); },
        _bgTaskHooks: { notifyUser: NOOP_NOTIFY as any },
      });
      assert.equal(worker, 'auto', `a shim fault must fail over: ${line}`);
      assert.equal(payloads.filter((p) => p.kind === 'rate-limit').length, 0,
        `a LOCAL shim fault read as a soft wall: ${line}`);
      assert.equal(await isWorkerCoolingDown('kgzclaude'), false,
        `a LOCAL shim fault must not start a wall cooldown: ${line}`);
    }
  });

  it('T4: a wrong-family wall never hops to the other family', async () => {
    clearRateLimitCache();
    const w12 = WALL_LINES.find((w) => w.id === 'W12')!;
    await wallConfig('family', w12.line, 1);
    const payloads: any[] = [];
    const { result, worker } = await runWithFailover('unused', {
      timeout: 10,
      preferredWorker: 'kgzclaude',
      onWorkerSwitch: async (p) => { payloads.push(p); },
      _bgTaskHooks: { notifyUser: NOOP_NOTIFY as any },
    });
    assert.equal(worker, 'auto', 'family isolation: the other family is manual_only and must be skipped');
    assert.ok(!String(result.output).includes('from kgqclaude'),
      `kgqclaude must never run on a GLM wall: ${result.output}`);
    assert.equal(await isWorkerCoolingDown('kgqclaude'), false);
  });
});

describe('kaggle-workers — availability through the real config loader', () => {
  let savedTtl: string | undefined;
  beforeEach(() => {
    savedTtl = process.env.PA_MODEL_ROUTER_AVAILABILITY_TTL_MS;
    process.env.PA_MODEL_ROUTER_AVAILABILITY_TTL_MS = '0';
    setAvailabilityIoForTests(undefined);
    resetAvailabilityCacheForTests();
  });
  afterEach(() => {
    if (savedTtl === undefined) delete process.env.PA_MODEL_ROUTER_AVAILABILITY_TTL_MS;
    else process.env.PA_MODEL_ROUTER_AVAILABILITY_TTL_MS = savedTtl;
    setAvailabilityIoForTests(undefined);
    resetAvailabilityCacheForTests();
  });

  it('T5: both Kaggle names are manual-only: unavailable to auto-dispatch, eligible when picked', async () => {
    await createTempConfig(tempDir, [
      { name: 'kgzclaude', command: 'node', args: ['x'], check: 'echo ok', priority: 6, input_mode: 'arg', check_timeout: 5, manual_only: true, rate_limit_patterns: [...KAGGLE_WALL_PATTERNS] },
      { name: 'kgqclaude', command: 'node', args: ['x'], check: 'echo ok', priority: 7, input_mode: 'arg', check_timeout: 5, manual_only: true, rate_limit_patterns: [...KAGGLE_WALL_PATTERNS] },
      { name: 'codex', command: 'codex', args: ['x'], check: 'echo ok', priority: 8, input_mode: 'arg', check_timeout: 5, rate_limit_patterns: [] },
    ]);
    const names = ['kgzclaude', 'kgqclaude', 'codex'];
    assert.equal(await getCachedAvailability('kgzclaude', names), false, 'kgzclaude is manual_only');
    assert.equal(await getCachedAvailability('kgqclaude', names), false, 'kgqclaude is manual_only');
    assert.equal(await getCachedAvailability('codex', names), true, 'an automatic worker stays available');

    const cfg = await loadConfig();
    for (const name of ['kgzclaude', 'kgqclaude']) {
      const w = cfg.workers.find((x) => x.name === name);
      assert.ok(w, `${name} must be in the parsed config`);
      assert.deepEqual(await autoDispatchEligibility(w!, { preferredWorker: name }), { eligible: true },
        `${name} must be eligible when the dispatch names it`);
      assert.deepEqual(await autoDispatchEligibility(w!, {}), { eligible: false, reason: 'manual_only' },
        `${name} must be ineligible for automatic dispatch`);
    }
  });
});
