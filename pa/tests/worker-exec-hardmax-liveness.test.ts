import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm, readFile, utimes } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import { _setLadderLivenessForTest } from '../src/worker-exec.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig } from '../src/types.js';

/**
 * Hard-max signs-of-life extension (2026-11-26, operator ruling: "The one
 * hour limit should be indefinitely extendable if shown signs of life").
 *
 * The defect: worker-exec's hard max (options.timeout, default 1 h) allowed
 * at most 2 evaluator extensions and then killed outright — live evidence:
 * claude killed after 3 h while actively streaming (lastActivityAgeMs 422 ms),
 * devin/opencode killed at exactly 1 h while working. Now the hard-max fire
 * first checks SIGNS OF LIFE since its previous fire — child output
 * (lastActivityAtMs) or the PA_LANE_HEARTBEAT_FILE mtime (the lane engine's
 * tee, touched by task_telemetry.py progress events) — and if either shows
 * life within the last window it defers WITHOUT consulting the evaluator and
 * WITHOUT consuming an extension, indefinitely. Only a run silent on BOTH
 * channels reaches the existing evaluator/2-extension ladder.
 *
 * Tests use small option timeouts so the hard-max window is seconds (real
 * timers, no seam needed); stubs are node scripts. The silent stubs hold a
 * live child (the idle ladder's process-tree check extends instead of
 * killing — the idle timer is clamped to the hard window and must never be
 * the killer) and use timeout 1.5 so the hard-max fire lands BETWEEN the
 * 300 ms idle fires; the chatty/heartbeat stubs live 6.5 s so the deferral
 * floors survive a loaded machine.
 */

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-hardmax-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
  // The idle ladder's real process-tree query is a fresh OS snapshot — under
  // load it can outlast the gap between the (300 ms cadence, window-clamped)
  // idle fires and the hard-max fire, so the max fire lands inside
  // `evaluating` and pushes its recheck out the hardcoded 30 s (the
  // "sleeping minutes" class this suite must not race). Inject the seam's
  // deterministic answer (WP10/AI-406 pattern): the stubs DO hold a live
  // child, so `true` is truthful, and the instant ladder drains in
  // microtasks before the next timer callback — no race.
  _setLadderLivenessForTest({ hasChildProcesses: async () => true });
});

afterEach(async () => {
  _setLadderLivenessForTest(null);
  await flushLog();
  await cleanup(tempDir);
  await rm(scriptDir, { recursive: true, force: true }).catch(() => {});
});

function makeWorker(scriptPath: string, overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'stubmax',
    command: `"${process.execPath}"`,
    args: [scriptPath],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

async function writeStub(name: string, body: string): Promise<string> {
  const path = join(scriptDir, `${name}.mjs`);
  await writeFile(path, body, 'utf8');
  return path;
}

// Silent stub that holds a live child (so the idle ladder's process-tree
// check extends instead of killing — the idle timer is clamped to the hard
// window here and must never be the killer).
const SILENT_WITH_CHILD = `import { spawn } from 'node:child_process';
spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
setInterval(() => {}, 1000);
`;

// Poll the app log for rows naming a message, until the deadline.
async function logRows(message: string, timeoutMs = 8000): Promise<Array<Record<string, unknown>>> {
  const home = process.env.PA_HOME as string;
  const logFile = join(home, 'app.log.jsonl');
  const deadline = Date.now() + timeoutMs;
  let found: Array<Record<string, unknown>> = [];
  while (Date.now() < deadline) {
    await flushLog();
    try {
      const raw = await readFile(logFile, 'utf8');
      const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
      found = rows.filter((r) => r.message === message);
      if (found.length > 0) return found;
    } catch {
      /* not written yet */
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return found;
}

describe('worker-exec hard max: signs-of-life extension', () => {
  it('HARD1: a run printing every 200 ms with timeout 1 s survives 4+ windows and exits 0 on its own (not killed)', async () => {
    // Stub lives 6.5 s: ~6 hard-max windows fit before its own exit, so the
    // >=3 deferral-row floor below survives a loaded machine's cold-start and
    // timer delay (rows counted only up to the stub's own exit).
    const path = await writeStub('hardmax-chatty.mjs', `setInterval(() => { process.stdout.write('tick-' + Date.now() + '\\n'); }, 200);
setTimeout(() => process.exit(0), 6500);
`);
    const started = Date.now();
    const result = await executeWorker(makeWorker(path), 'test prompt', {
      timeout: 1,
      idleTimeout: 30, // every stdout byte resets it — must not be the killer
    });
    const wallMs = Date.now() - started;

    assert.equal(result.success, true, `a streaming run must never be hard-max killed; got: ${result.error}`);
    assert.ok(result.output.includes('tick-'), `expected stub output, got: ${JSON.stringify(result.output)}`);
    assert.doesNotMatch(result.error ?? '', /max timeout/);
    assert.ok(wallMs >= 6200, `the run must survive 4+ hard-max windows on its own; wall=${wallMs}ms`);

    // The deferrals are logged with the liveness evidence, and more than one
    // fire deferred (the run crossed 4 windows).
    const rows = await logRows('hard-max deferred: signs of life');
    assert.ok(rows.length >= 3, `expected >=3 deferral rows, got ${rows.length}`);
    for (const row of rows) {
      assert.ok(typeof row.lastActivityAgeMs === 'number' && (row.lastActivityAgeMs as number) < 1000,
        `deferral rows must show fresh output, got ${JSON.stringify(row)}`);
    }
  });

  it('HARD2: a silent stub with timeout 1.5 s is still killed with the max-timeout note (unchanged negative path)', async () => {
    const path = await writeStub('hardmax-silent.mjs', SILENT_WITH_CHILD);
    const result = await executeWorker(makeWorker(path), 'test prompt', {
      // The idle ladder is clamped to the window; the injected instant
      // liveness seam (beforeEach) keeps its extension out of the hard-max
      // fire's way, and the live child keeps it extending, never killing.
      timeout: 1.5,
      idleTimeout: 0.3,
    });

    assert.equal(result.success, false, 'a fully silent run must still die');
    assert.match(result.error ?? '', /exceeded max timeout/, `expected the max-timeout kill, got: ${result.error}`);
    assert.doesNotMatch(result.error ?? '', /idle timeout/, 'the idle ladder must extend past a live child, not kill');
  });

  it('HARD3a: a silent stub whose PA_LANE_HEARTBEAT_FILE is touched every 300 ms survives 4+ windows and exits 0', async () => {
    // Same 6.5 s stub life as HARD1 — the >=3 deferral-row floor must
    // survive a loaded machine's cold-start and timer delay.
    const path = await writeStub('hardmax-hb-exit.mjs', `import { spawn } from 'node:child_process';
spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
setInterval(() => {}, 1000);
setTimeout(() => process.exit(0), 6500);
`);
    const hbPath = join(scriptDir, 'heartbeat-teed.out');
    await writeFile(hbPath, '', 'utf8');
    // The test touches the heartbeat file every 300 ms — the role
    // task_telemetry.py plays for a real lane dispatch.
    const touchIv = setInterval(() => {
      utimes(hbPath, new Date(), new Date()).catch(() => {});
    }, 300);
    const started = Date.now();
    try {
      const result = await executeWorker(makeWorker(path), 'test prompt', {
        timeout: 1,
        idleTimeout: 0.3,
        getEnv: () => ({ PA_LANE_HEARTBEAT_FILE: hbPath }),
      });
      const wallMs = Date.now() - started;

      assert.equal(result.success, true, `a heartbeating silent run must never be hard-max killed; got: ${result.error}`);
      assert.doesNotMatch(result.error ?? '', /max timeout/);
      assert.ok(wallMs >= 6200, `the run must survive 4+ hard-max windows on its own; wall=${wallMs}ms`);
      // The deferral rows name the heartbeat channel, not the output channel.
      const rows = await logRows('hard-max deferred: signs of life');
      assert.ok(rows.length >= 3, `expected >=3 deferral rows, got ${rows.length}`);
      for (const row of rows) {
        assert.ok(typeof row.heartbeatAgeMs === 'number' && (row.heartbeatAgeMs as number) < 1000,
          `deferral rows must show a fresh heartbeat, got ${JSON.stringify(row)}`);
      }
    } finally {
      clearInterval(touchIv);
    }
  });

  it('HARD3b: the same stub is killed once the heartbeat touching stops', async () => {
    const path = await writeStub('hardmax-hb-stop.mjs', SILENT_WITH_CHILD);
    const hbPath = join(scriptDir, 'heartbeat-stopped.out');
    await writeFile(hbPath, '', 'utf8');
    // Touch every 300 ms for ~2 s, then stop — the next stale fire must kill.
    const stopAt = Date.now() + 2000;
    const touchIv = setInterval(() => {
      if (Date.now() >= stopAt) { clearInterval(touchIv); return; }
      utimes(hbPath, new Date(), new Date()).catch(() => {});
    }, 300);
    const started = Date.now();
    try {
      const result = await executeWorker(makeWorker(path), 'test prompt', {
        timeout: 1.5, // mid-cycle fire, see HARD2
        idleTimeout: 0.3,
        getEnv: () => ({ PA_LANE_HEARTBEAT_FILE: hbPath }),
      });
      const wallMs = Date.now() - started;
      assert.equal(result.success, false, 'a run whose heartbeat stopped must die');
      assert.match(result.error ?? '', /exceeded max timeout/, `expected the max-timeout kill, got: ${result.error}`);
      assert.ok(wallMs >= 2000, `the run must survive WHILE the heartbeat was fresh (>=2 s), died at ${wallMs}ms: ${result.error}`);
      const rows = await logRows('hard-max deferred: signs of life');
      assert.ok(rows.length >= 1, `expected deferral rows while the heartbeat was fresh, got ${rows.length}`);
    } finally {
      clearInterval(touchIv);
    }
  });
});
