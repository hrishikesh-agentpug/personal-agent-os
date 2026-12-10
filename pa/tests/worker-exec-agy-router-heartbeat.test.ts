import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeFile, mkdir, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import * as workerExec from '../src/worker-exec.js';
import type { WorkerConfig } from '../src/types.js';

/**
 * 2026-10-30 agy-freeze RCA (dispatch 4fd41fe89f55, 15:57:57Z).
 *
 * The defect: `agy-pool-router.js` — the ONE agy worker's wrapper since the
 * 2026-10-26 agy/agyc merge — buffers attempt 1 and emits a documented
 * liveness heartbeat `{"type":"agy-pool-attempt","at":...}` (immediately,
 * then every 30s): "a heartbeat line keeps pa's first-output deadline and
 * idle timer satisfied while it runs". worker-exec's stream parser NEVER
 * recognized those lines: agy steps stayed 0 and lastUsableOutputAt stayed
 * at spawn, so at the first no-progress fire the evidence digest showed
 * zero liveness evidence and the LLM evaluator killed a dispatch whose
 * router was demonstrably alive — 11 heartbeats on the wire, the last byte
 * pa received was the t+300s tick (lastActivityAgeMs 21101 at the close
 * row), agy's conversation db written at t+110s, tee at 0 bytes.
 *
 * The fix wires the heartbeat into worker-exec:
 *   1. the parser counts `agy-pool-attempt` lines and stamps the last one;
 *   2. the no-progress ladder earns a BOUNDED run of free extensions while
 *      the heartbeat is fresh (router alive, buffered attempt in progress);
 *   3. buildAgyEvidenceDigest surfaces the heartbeat, so a consulted judge
 *      never again reads a heartbeating run as "zero recorded activity".
 *
 * The cap keeps a genuinely wedged chain on the same agy-no-progress cap
 * kill; a STALE heartbeat (router died) buys nothing. Harness and stub
 * shapes mirror worker-exec-agy-liveness.test.ts.
 */
const we = workerExec as unknown as {
  agyRouterHeartbeatMaxExtends(): number;
};
// buildAgyEvidenceDigest reached through the same namespace (typed cast) so
// this file compiles against HEAD for the pre-change red run.
const buildAgyEvidenceDigestAny = (workerExec as unknown as {
  buildAgyEvidenceDigest(snap: Record<string, unknown>): string;
}).buildAgyEvidenceDigest;

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-agy-rhb-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  await rm(scriptDir, { recursive: true, force: true }).catch(() => {});
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'agy',
    command: process.platform === 'win32' ? 'cmd.exe' : 'sh',
    args: process.platform === 'win32' ? ['/d', '/c', 'type'] : ['-c', 'cat'],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'stdin-text',
    check_timeout: 5,
    output_format: 'stream-json',
    ...overrides,
  };
}

function heartbeatLine(): string {
  return JSON.stringify({ type: 'agy-pool-attempt', at: new Date().toISOString() });
}

/** Stub that emits heartbeat lines (immediately + every 50ms), holds one
 *  live child (so the paid ladder's process-tree check finds liveness and
 *  the run dies on the paid cap, not the no-signal kill), and never exits
 *  on its own. heartbeatsUntilMs bounds emission for the stale case. */
async function writeHeartbeatStub(name: string, heartbeatsUntilMs?: number): Promise<{ command: string; args: string[] }> {
  const path = join(scriptDir, `${name}.mjs`);
  const untilJson = heartbeatsUntilMs === undefined ? 'Infinity' : String(heartbeatsUntilMs);
  const content = `import { spawn } from 'node:child_process';\n`
    + `import { performance } from 'node:perf_hooks';\n`
    + `spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });\n`
    + `const line = ${JSON.stringify(heartbeatLine())};\n`
    + `process.stdout.write(line + '\\n');\n`
    + `const iv = setInterval(() => {\n`
    + `  if (performance.now() > ${untilJson}) { clearInterval(iv); return; }\n`
    + `  process.stdout.write(line + '\\n');`
    + `}, 50);\n`
    + `setInterval(() => {}, 1000);\n`;
  await writeFile(path, content, 'utf8');
  return { command: `"${process.execPath}"`, args: [path] };
}

describe('pool-router heartbeat contract (2026-10-30 agy-freeze RCA)', () => {
  it('agyRouterHeartbeatMaxExtends: unset/invalid falls back to 2; valid positive wins', () => {
    const prev = process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS;
    try {
      delete process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS;
      assert.equal(we.agyRouterHeartbeatMaxExtends(), 2);
      process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS = '3';
      assert.equal(we.agyRouterHeartbeatMaxExtends(), 3);
      process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS = '0';
      assert.equal(we.agyRouterHeartbeatMaxExtends(), 2, 'invalid 0 falls back to 2');
      process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS = 'abc';
      assert.equal(we.agyRouterHeartbeatMaxExtends(), 2, 'invalid abc falls back to 2');
    } finally {
      if (prev === undefined) delete process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS;
      else process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS = prev;
    }
  });

  it('buildAgyEvidenceDigest: heartbeat line present when heartbeats were seen, absent otherwise', () => {
    const base = {
      worker: 'agy',
      resource: 'skill-push',
      agyStepsSeen: 0,
      agyConsecutiveErrorSteps: 0,
      lastUsableOutputAt: Date.now() - 21_000,
      loopStreak: 0,
      loopToolName: '',
      loopKeyPreview: '',
      paidExtends: 0,
      maxPaidExtends: 3,
      stepTail: [],
    };
    const withHb = buildAgyEvidenceDigestAny({
      ...base,
      routerHeartbeatsSeen: 11,
      routerHeartbeatAgeSec: 21,
    });
    assert.match(withHb, /pool-router heartbeat 21s ago \(11 heartbeats, buffered attempt in progress\)/);
    const withoutHb = buildAgyEvidenceDigestAny(base);
    assert.doesNotMatch(withoutHb, /pool-router/, 'legacy digest shape must stay byte-compatible');
  });
});

describe('pool-router heartbeat E2E (replay of the 2026-10-30 freeze)', () => {
  // Capture [check] status lines — the free-extension message is a pinned
  // contract string.
  let checkLines: string[];
  let origWrite: any;
  const captureChecks = () => {
    const so = process.stdout as any;
    checkLines = [];
    origWrite = so.write.bind(process.stdout);
    so.write = (chunk: any, ...rest: any[]) => {
      checkLines.push(String(chunk));
      return origWrite(chunk, ...rest);
    };
  };
  const restoreChecks = () => { (process.stdout as any).write = origWrite; };

  it('fresh heartbeats buy free extensions, then the paid cap STILL kills (bounded rope)', async () => {
    const prevNp = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    const prevMax = process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '200';
    try {
      const stub = await writeHeartbeatStub('agy-rhb-fresh');
      const worker = makeWorker({ command: stub.command, args: stub.args });
      captureChecks();
      let result: Awaited<ReturnType<typeof executeWorker>>;
      try {
        result = await executeWorker(worker, 'test prompt', {
          timeout: 30,
          idleTimeout: 30,
        });
      } finally {
        restoreChecks();
      }
      assert.equal(result.success, false, 'a never-streaming chain must still die');
      assert.match(result.error ?? '', /agy-no-progress/, `cap kill must land, got: ${result.error}`);
      assert.match(result.error ?? '', /3 liveness extensions/, `expected the paid cap, got: ${result.error}`);
      const freeLines = checkLines.join('').split('pool-router heartbeat fresh').length - 1;
      assert.ok(freeLines >= 2, `expected >=2 heartbeat free-extension check lines, got ${freeLines} in: ${checkLines.join('').slice(-600)}`);
    } finally {
      if (prevNp === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS; else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevNp;
      if (prevMax === undefined) delete process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS; else process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS = prevMax;
    }
  });

  it('stale heartbeats buy NOTHING once the router dies (rope stops, paid cap kills)', async () => {
    // Timing contract (CI red 41519367636, windows): the ORIGINAL 200/150/150
    // schedule had zero margin against the stub's node cold-start on slow
    // machines (~0.6s on windows CI) — the first no-progress fire landed
    // before any heartbeat was RECEIVED and by the second fire the only
    // heartbeat was already past the fresh window, so the free line count
    // was 0, not 1. The receipt-anchored age makes this schedule
    // deterministic instead: fire 1 lands ~1.5s after spawn — after the stub
    // (cold start up to ~1.4s) has emitted its last heartbeat at
    // ~coldStart+1200ms — so the last receipt is ≤800ms old (FRESH) exactly
    // once; fire 2 at ~3.0s is ≥1.8s past the last receipt (STALE) for any
    // cold start under ~1s.
    const prevNp = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    const prevFresh = process.env.PA_AGY_ROUTER_HEARTBEAT_FRESH_MS;
    const prevMax = process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '1500';
    process.env.PA_AGY_ROUTER_HEARTBEAT_FRESH_MS = '800';
    process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS = '5';
    try {
      const stub = await writeHeartbeatStub('agy-rhb-stale', 1200);
      const worker = makeWorker({ command: stub.command, args: stub.args });
      captureChecks();
      let result: Awaited<ReturnType<typeof executeWorker>>;
      try {
        result = await executeWorker(worker, 'test prompt', {
          timeout: 30,
          idleTimeout: 30,
        });
      } finally {
        restoreChecks();
      }
      assert.equal(result.success, false);
      assert.match(result.error ?? '', /agy-no-progress/);
      assert.match(result.error ?? '', /3 liveness extensions/);
      const joined = checkLines.join('');
      const freeLines = joined.split('pool-router heartbeat fresh').length - 1;
      assert.ok(freeLines === 1, `expected EXACTLY 1 heartbeat free line (rope stops when the heartbeat goes stale), got ${freeLines} in: ${joined.slice(-600)}`);
    } finally {
      if (prevNp === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS; else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevNp;
      if (prevFresh === undefined) delete process.env.PA_AGY_ROUTER_HEARTBEAT_FRESH_MS; else process.env.PA_AGY_ROUTER_HEARTBEAT_FRESH_MS = prevFresh;
      if (prevMax === undefined) delete process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS; else process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS = prevMax;
    }
  });
});

/**
 * 2026-11-14 zero-byte outage RCA (three agy generations, 00:34–01:02Z):
 * dead generations produced ZERO bytes on both streams while the router's
 * buffered heartbeats kept every pa deadline satisfied — each hung ~16 min to
 * the worker-run ceiling. The router must fail a zero-byte attempt fast
 * (PA_AGY_ZEROBYTE_FAIL_MS, default 180 s) and fall through to the other pool
 * like the quota path — but a hang is NOT quota evidence, so neither pool may
 * be marked dead. Separately, a quota-killed attempt's text was discarded
 * (truncateTee + count-only markDead), leaving pool deaths undiagnosable:
 * markDead now persists a bounded one-line lastErrorText.
 *
 * These cases spawn the REAL standalone router script (pa/scripts/agy-pool-
 * router.js — no dist involvement, it is not compiled) against fake shims in
 * this file's own temp dir, with PA_HOME pointed at the scratch home — never
 * the operator's real ~/.pa (2026-10-30 lesson).
 */
const AGY_ROUTER_SCRIPT = join(__dirname, '..', '..', 'scripts', 'agy-pool-router.js');

/** Write a fake shim pair (.cmd entry + node script). The router dispatches on
 *  the pinned model: `gemini-*` runs the geminiBranch body verbatim, anything
 *  else runs the fallbackBranch body (the router's quota fallback rewrites the
 *  model to the other pool's first live catalog model, claude-sonnet-4-6 in
 *  seedAgyCatalog — not gemini-*). */
async function writeRouterShim(name: string, geminiBranch: string, fallbackBranch: string): Promise<string> {
  const script = join(scriptDir, `${name}.mjs`);
  const cmd = join(scriptDir, process.platform === 'win32' ? `${name}.cmd` : `${name}.sh`);
  const content = `const args = process.argv.slice(2);\n`
    + `const mi = args.indexOf('--model');\n`
    + `const model = mi >= 0 ? String(args[mi + 1] ?? '') : '';\n`
    + `if (model.startsWith('gemini-')) {\n${geminiBranch}\n} else {\n${fallbackBranch}\n}\n`;
  await writeFile(script, content, 'utf8');
  // The router runs the shim through `cmd /d /s /c "<SHIM> args"` — a .cmd
  // entry that re-executes node (same seam the heartbeat stubs solve for
  // worker-exec, adapted to the router's cmd-wrapper spawn shape).
  if (process.platform === 'win32') {
    await writeFile(cmd, `@"${process.execPath}" "${script}" %*\r\n`, 'utf8');
  } else {
    // POSIX: the router spawns the shim directly, so the entry is an executable sh script.
    await writeFile(cmd, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { encoding: 'utf8', mode: 0o755 });
  }
  return cmd;
}

function runRouter(args: string[], env: Record<string, string>, timeoutMs = 30000): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [AGY_ROUTER_SCRIPT, ...args], {
    env: { ...process.env, ...env },
    timeout: timeoutMs,
    encoding: 'utf8',
    windowsHide: true,
  });
}

/** The router takes each pool's fallback model from the LIVE roster in
 *  <PA_HOME>/model-catalog.json (2026-12-04: no hardcoded fallback name). A
 *  scratch home without a catalog leaves the other pool with no model, so the
 *  fallthrough cases seed one live model per pool. */
async function seedAgyCatalog(paHome: string): Promise<void> {
  await writeFile(join(paHome, 'model-catalog.json'), JSON.stringify({
    version: 1,
    generatedAt: new Date().toISOString(),
    workers: { agy: { live: ['gemini-3.8-flash-high', 'claude-sonnet-4-6'] } },
  }), 'utf8');
}

function readHealthFile(paHome: string): any {
  return JSON.parse(readFileSync(join(paHome, 'agy-model-health.json'), 'utf8'));
}

describe('pool-router zero-byte fail-fast + losing-attempt error snippet (2026-11-14 RCA)', () => {
  it('zero-byte attempt is killed at PA_AGY_ZEROBYTE_FAIL_MS and falls through to the other pool WITHOUT marking either pool dead', () => {
    // gemini branch: emit NOTHING and hang (the dead generation) — bounded at
    // 60 s so a router defect cannot orphan an immortal node process.
    // fallback branch: answer immediately (the healthy other pool).
    const shimPromise = writeRouterShim(
      'agy-zb-silent',
      "setTimeout(() => process.exit(0), 60000); setInterval(() => {}, 1000);",
      "process.stdout.write('fallback-ok-stream\\n'); process.exit(0);",
    );
    return shimPromise.then(async (shim) => {
      await seedAgyCatalog(tempDir);
      const t0 = Date.now();
      const res = runRouter(['--model', 'gemini-3.8-flash-high', 'test prompt'], {
        PA_HOME: tempDir,
        AGY_SHIM_PATH: shim,
        PA_AGY_ZEROBYTE_FAIL_MS: '1500',
      });
      const wallMs = Date.now() - t0;
      assert.equal(res.status, 0, `router must exit 0 via the fallback pool; stderr: ${res.stderr}`);
      assert.ok(wallMs < 20000, `watchdog must fail the zero-byte attempt FAST (got ${wallMs}ms; the silent shim never exits on its own before 60s)`);
      assert.match(String(res.stdout), /fallback-ok-stream/, 'the fallback pool answer must be replayed through');
      assert.doesNotMatch(String(res.stdout) + String(res.stderr), /treating as a dead attempt/, 'the losing attempt is NOT replayed on the fallback path');
      const health = readHealthFile(tempDir);
      assert.equal(health.pools.gemini.fails, 0, 'a hang is NOT quota evidence — the failed pool must not be marked dead');
      assert.equal(health.pools.gemini.nextOkAt, 0);
      assert.equal(health.pools['3p'].fails, 0);
      assert.equal(health.pools['3p'].nextOkAt, 0);
      assert.equal(health.pools.gemini.lastErrorText, '');
      assert.equal(health.pools['3p'].lastErrorText, '');
    });
  });

  it('quota-killed attempt persists a bounded one-line lastErrorText on the failed pool (and markAlive clears the winner)', () => {
    // >500-char quota text proves BOTH the capture and the 500-char/one-line
    // bounds; the 3p fallback answers so the pool file also proves markAlive.
    const quotaBase = 'RESOURCE_EXHAUSTED: quota exceeded for gemini-3.8-flash-high. Please retry later. ';
    const quotaText = quotaBase.repeat(10); // ~840 chars
    const shimPromise = writeRouterShim(
      'agy-zb-quota',
      `process.stdout.write(${JSON.stringify(quotaText)}); process.exit(1);`,
      "process.stdout.write('fallback-ok-stream\\n'); process.exit(0);",
    );
    return shimPromise.then(async (shim) => {
      await seedAgyCatalog(tempDir);
      // Seed the OLD health shape (no lastErrorText field) to prove the
      // rebuild-style tolerant parser round-trips pre-existing entries.
      await writeFile(join(tempDir, 'agy-model-health.json'), JSON.stringify({
        pools: {
          gemini: { fails: 2, lastLimitAt: '2026-11-13T00:00:00.000Z', nextOkAt: 0 },
          '3p': { fails: 0, lastLimitAt: null, nextOkAt: 0 },
        },
        at: '2026-11-13T00:00:00.000Z',
      }), 'utf8');
      const res = runRouter(['--model', 'gemini-3.8-flash-high', 'test prompt'], {
        PA_HOME: tempDir,
        AGY_SHIM_PATH: shim,
      });
      assert.equal(res.status, 0, `fallback must answer after the quota death; stderr: ${res.stderr}`);
      const health = readHealthFile(tempDir);
      const gem = health.pools.gemini;
      assert.equal(gem.fails, 3, 'pre-existing fails (2) must survive the round-trip and increment');
      assert.ok(Number.isFinite(gem.nextOkAt) && gem.nextOkAt > Date.now(), 'the failed pool must be cooling down');
      assert.ok(!Number.isNaN(Date.parse(gem.lastLimitAt)) && gem.lastLimitAt !== '2026-11-13T00:00:00.000Z', 'markDead stamps lastLimitAt fresh (overwrites the seeded value)');
      const txt = String(gem.lastErrorText);
      assert.ok(txt.length > 0, 'lastErrorText must be persisted');
      assert.ok(txt.length <= 500, `lastErrorText must be bounded to 500 chars, got ${txt.length}`);
      assert.equal(txt.length, 500, `input ~840 chars must clip to exactly 500, got ${txt.length}`);
      assert.doesNotMatch(txt, /[\r\n]/, 'lastErrorText must be a single line');
      assert.match(txt, /RESOURCE_EXHAUSTED/);
      assert.match(txt, /^RESOURCE_EXHAUSTED: quota exceeded/, 'clipped text must start at the collapsed beginning');
      assert.equal(health.pools['3p'].lastErrorText, '', 'markAlive on the winning fallback must clear lastErrorText');
      assert.equal(health.pools['3p'].fails, 0);
    });
  });
});
