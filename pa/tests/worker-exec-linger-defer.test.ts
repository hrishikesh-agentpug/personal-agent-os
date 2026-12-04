import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { tmpdir } from 'os';
import { writeFile, mkdir, rm, readFile } from 'fs/promises';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import { _setResultLingerGraceMsForTest, _setResultLingerDeferBudgetMsForTest, countsAsBackgroundWork } from '../src/worker-exec.js';
import type { WorkerConfig } from '../src/types.js';

/**
 * 2026-11-23 push-supervisor-signoff incident (vi-b9effc1ba303): a claude
 * stream worker emits its final success `result` (sign-off) but stays alive
 * because REAL background tool work (its checks/scan subprocesses) is still
 * running. The old result-linger kill fired at grace, killed the whole tree
 * — destroying the live background work AND the future re-invocation the
 * worker expected — and recorded the run `success: true` with the early
 * result text. The push uploaded nothing for 6 nights while the supervisor
 * logged success.
 *
 * These tests drive REAL processes end-to-end: the stub's background child is
 * a real spawned node process, so the supervisor's OS-level grandchild probe
 * sees it exactly as it does in production.
 */
describe('worker-exec result-linger defer', () => {
  let tempDir: string;
  let scriptDir: string;

  beforeEach(async () => {
    tempDir = await createTempPaHome();
    await createTempSecrets(tempDir, '');
    scriptDir = join(tmpdir(), `pa-test-wexec-lingerdefer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    await mkdir(scriptDir, { recursive: true });
    _setResultLingerGraceMsForTest(300);
  });

  afterEach(async () => {
    _setResultLingerGraceMsForTest(null);
    _setResultLingerDeferBudgetMsForTest(null);
    await cleanup(tempDir);
    await rm(scriptDir, { recursive: true, force: true }).catch(() => {});
  });

  async function readLogEntries(): Promise<Array<Record<string, unknown>>> {
    let raw: string;
    try {
      raw = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    } catch {
      return []; // created lazily on first append — no rows yet
    }
    const out: Array<Record<string, unknown>> = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line) as Record<string, unknown>); } catch { /* interleaved partial line — skip */ }
    }
    return out;
  }

  /** The close row may land after executeWorker resolves — poll, don't race a fixed sleep. */
  async function waitForLogRow(pred: (e: Record<string, unknown>) => boolean, what: string): Promise<Record<string, unknown>> {
    const { flushLog } = await import('../src/lib/log.js');
    for (let i = 0; i < 12; i++) {
      await flushLog();
      const hit = (await readLogEntries()).find(pred);
      if (hit) return hit;
      await new Promise((res) => setTimeout(res, 300));
    }
    assert.fail(`no log row ${what}; log: ${JSON.stringify(await readLogEntries()).slice(0, 2000)}`);
  }

  function claudeStub(path: string): WorkerConfig {
    return {
      name: 'claude', command: 'node', args: [path], check: 'echo ok', rate_limit_patterns: [],
      priority: 1, input_mode: 'stdin-json', output_format: 'stream-json', check_timeout: 5,
    };
  }

  /**
   * Stub that signs off with an early result while holding a REAL background
   * child process, then optionally finishes later. All children self-terminate
   * after 30s so a pre-fix tree kill that orphans them cannot leak forever.
   */
  async function deferStub(opts: {
    earlyResult: string;
    child?: 'node-sleeper' | 'cmd-ping' | null;
    killChildAtMs?: number | null;   // kill the background child after this long
    exitAtMs?: number | null;        // exit 0 after this long
    finalResult?: string | null;     // emit a second result just before exiting
    finishAtMs?: number | null;      // INT-4v: final line + child kill + process exit in ONE tick (see test 1)
  }): Promise<WorkerConfig> {
    const path = join(scriptDir, `defer-stub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.js`);
    const spawnChild = opts.child === 'cmd-ping'
      // The Windows arm holds a literal `cmd /c ping` wrapper (a shell-host
      // image, structural — must NOT defer). POSIX equivalent: a two-command
      // `sh -c 'sleep 20; true'` — the trailing command keeps sh from
      // exec-collapsing, so sh stays alive as the wrapper, and its `sh` image
      // classifies structural exactly like `cmd` does on Windows.
      ? process.platform === 'win32'
        ? `const child = require('child_process').spawn('cmd', ['/c', 'ping -n 20 127.0.0.1'], { stdio: 'ignore' });`
        : `const child = require('child_process').spawn('/bin/sh', ['-c', 'sleep 20; true'], { stdio: 'ignore' });`
      : `const child = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(0),30000);setInterval(()=>{},1000)'], { stdio: 'ignore' });`;
    const lines = [
      `const { spawn } = require('child_process');`,
      spawnChild,
      `console.log(JSON.stringify({type:'system',subtype:'init',session_id:'sess-defer-1'}));`,
      `console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:${JSON.stringify(opts.earlyResult)}}));`,
    ];
    if (opts.killChildAtMs != null) lines.push(`setTimeout(() => { try { child.kill(); } catch {} }, ${opts.killChildAtMs});`);
    if (opts.finishAtMs != null) lines.push(`setTimeout(() => { console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:${JSON.stringify(opts.finalResult)}})); try { child.kill(); } catch {} process.exit(0); }, ${opts.finishAtMs});`);
    if (opts.exitAtMs != null) {
      const final = opts.finalResult
        ? `console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:${JSON.stringify(opts.finalResult)}}));`
        : '';
      lines.push(`setTimeout(() => { ${final} process.exit(0); }, ${opts.exitAtMs});`);
    } else {
      lines.push(`setInterval(() => {}, 1000);`);
    }
    await writeFile(path, lines.join('\n'));
    return claudeStub(path);
  }

  // Test 1 — the incident, fixed: sign-off while background checks live must
  // DEFER, then settle with the REAL final answer when the worker finishes.
  it('defer-then-finish: live background child defers the kill; the real final result wins', async () => {
    const worker = await deferStub({
      earlyResult: 'EARLY-TEXT', child: 'node-sleeper',
      // Brief says "~1200 ms"; raised to ~2400 ms after the first combined-gate
      // run flaked under 5-suite parallel load (the stub's own setTimeout ran
      // ~1.7x late and the single OS probe outlasted the stub, so the run
      // settled clean-exit with no defer row — correct behavior, no row).
      // Headroom here makes at least one probe land while the sleeper lives.
      // INT-4v hardening (2026-11-25, three rounds of full-gate evidence).
      // Windows' tail (killChild 2400, final+exit 2450) is a settlement race:
      // while background work keeps the defer loop alive, resultLingerTimer is
      // permanently pending, so armResultLingerKill's opening guard
      // (`if (resultLingerTimer || resolved) return`) SWALLOWS the final
      // result event — resultLingerResultText stays EARLY-TEXT — and any
      // kill-path settlement therefore records the first answer. The test can
      // only pass via CLEAN-EXIT settlement (output = full stdout). Under
      // load a post-drain kill probe (fires ≤300 ms after the last defer,
      // needs ~50-150 ms of OS queries) beat the stub's late exit timer:
      // EARLY-TEXT, the ONE new failing name of INT-4v pass 3 (1/5 full
      // runs); an emit-final-earlier variant still flaked (pass 4); an
      // early-final + late-exit variant failed DETERMINISTICALLY (the
      // swallow, proven). Fix: emit the final line and close the process in
      // the SAME stub tick (finishAtMs) — the close lands ~15 ms after the
      // drain, every probe in flight across it aborts on closeSeen/resolved,
      // and a kill tail would need to complete its whole OS-query chain
      // inside that window to lose. Same assertions; same red pre-fix
      // failure (kill at ~300 ms). Carry-back note for Windows: their tail
      // carries the identical race.
      // Raised 2450 -> 4850 ms (2026-11-27 Windows push-gate self-heal
      // fe806f6f, ported 2026-11-28): the 2026-11-26 AND 2026-11-27 full-gate
      // runs flaked the same way on the Windows twin of this fixture — the
      // stub died before the loaded-machine linger probe completed, so no
      // defer row landed. The tail doubles once more per the >=2x
      // loaded-delay headroom rule; the child sleeps 30 s, so sign-off still
      // lands while it lives.
      finishAtMs: 4850, finalResult: 'REAL-FINAL',
    });
    const t0 = Date.now();
    const r = await executeWorker(worker, 'hi', { timeout: 30, idleTimeout: 30, suppressExitAlert: true });
    assert.ok(Date.now() - t0 < 15_000, `took ${Date.now() - t0}ms`);
    assert.equal(r.success, true, JSON.stringify(r));
    // Red assertion: on pre-fix code the run resolves at ~300ms via the linger
    // kill with EARLY-TEXT — REAL-FINAL never happens (the worker was killed
    // before it could finish).
    assert.ok(r.output.includes('REAL-FINAL'), `output: ${r.output}`);
    assert.equal(r.sessionId, 'sess-defer-1');
    const row = await waitForLogRow(
      e => e.module === 'worker-exec' && e.message === 'result-linger-deferred',
      'result-linger-deferred for the live background child');
    assert.equal(row.worker, 'claude');
    assert.equal(row.graceMs, 300);
    assert.equal(typeof row.liveWork, 'number');
    assert.ok((row.liveWork as number) >= 1, `liveWork must count the sleeper: ${JSON.stringify(row)}`);
  });

  // Test 2 — deferral hands settlement back to the close path: the worker
  // drains its background child and exits cleanly, no kill at all.
  it('defer then quiet exit: clean-exit success carries the result text, no linger kill', async () => {
    const worker = await deferStub({
      earlyResult: 'QUIET-DONE', child: 'node-sleeper', killChildAtMs: 800, exitAtMs: 850,
    });
    const r = await executeWorker(worker, 'hi', { timeout: 30, idleTimeout: 30, suppressExitAlert: true });
    assert.equal(r.success, true, JSON.stringify(r));
    assert.ok(r.output.includes('QUIET-DONE'), r.output);
    assert.ok(!r.output.includes('lingered'), `kill note leaked as output: ${r.output}`);
    assert.equal(r.sessionId, 'sess-defer-1');
  });

  // Test 3 — bounded deferral: past the budget, exhaustion is a FAILURE
  // (killWithMessage), never a recorded success.
  it('budget exhaustion: work live past the budget is killed as a FAILURE with the marker', async () => {
    _setResultLingerDeferBudgetMsForTest(700);
    const worker = await deferStub({ earlyResult: 'BUDGET-TEXT', child: 'node-sleeper' });
    const r = await executeWorker(worker, 'hi', { timeout: 30, idleTimeout: 30, suppressExitAlert: true });
    assert.equal(r.success, false, `must not settle success on exhaustion: ${JSON.stringify(r)}`);
    assert.ok(r.error && r.error.includes('result-linger-defer-exhausted'), `error: ${r.error}`);
    await waitForLogRow(
      e => e.module === 'worker-exec' && e.message === 'result-linger-defer-exhausted',
      'result-linger-defer-exhausted warn row');
  });

  // Test 4b — the refinement, E2E: a wrapper/shell-shaped child is structural,
  // NOT background work — it must NOT defer; the old kill path runs unchanged.
  it('wrapper-shaped child only: still linger-killed at grace, no deferral', async () => {
    const worker = await deferStub({ earlyResult: 'WRAPPER-TEXT', child: 'cmd-ping' });
    const t0 = Date.now();
    const r = await executeWorker(worker, 'hi', { timeout: 30, idleTimeout: 30, suppressExitAlert: true });
    assert.ok(Date.now() - t0 < 15_000, `took ${Date.now() - t0}ms — a shell child must not defer the kill`);
    assert.equal(r.success, true, JSON.stringify(r));
    assert.equal(r.output, 'WRAPPER-TEXT', `output must be exactly the retained answer: ${r.output}`);
    await waitForLogRow(
      e => e.module === 'worker-exec' && e.message === 'result-linger-kill',
      'result-linger-kill row (no deferral expected)');
    const deferRows = (await readLogEntries()).filter(e => e.message === 'result-linger-deferred');
    assert.equal(deferRows.length, 0, `shell-shaped child must not defer: ${JSON.stringify(deferRows)}`);
  });
});

// Test 4a — the pure classifier (unit): only REAL work cmdlines count.
describe('countsAsBackgroundWork classifier', () => {
  it('undefined/blank → false (never a liveness proof on its own)', () => {
    assert.equal(countsAsBackgroundWork(undefined), false);
    assert.equal(countsAsBackgroundWork(''), false);
    assert.equal(countsAsBackgroundWork('   '), false);
  });
  it('MCP-server wrapper shapes → false', () => {
    // SPEC GAP note (WP1 report 2026-11-23): the brief's example
    // `node pa/dist/bin/pa.js mcp serve` does NOT match the pinned
    // MCP_WRAPPER_SHAPE_RE (which matches the literal `pa mcp serve`, as
    // spawned via the installed shim: `cmd /c pa mcp serve`), so the fixture
    // uses RE-matching shapes; the classifier is pinned to the RE verbatim.
    assert.equal(countsAsBackgroundWork('pa mcp serve'), false);
    assert.equal(countsAsBackgroundWork('cmd /c pa mcp serve'), false);
    assert.equal(countsAsBackgroundWork('node jev-browser-wingman with-chrome'), false);
    assert.equal(countsAsBackgroundWork('node C:/host/node_modules/@playwright/mcp/cli.js'), false);
  });
  it('shell/terminal host images → false', () => {
    assert.equal(countsAsBackgroundWork('cmd /c foo'), false);
    assert.equal(countsAsBackgroundWork('C:\\Windows\\system32\\cmd.exe /d /s /c "node x.js"'), false);
    assert.equal(countsAsBackgroundWork('conhost.exe 0xffffffff -ForceV1'), false);
    assert.equal(countsAsBackgroundWork('powershell -command "exit"'), false);
    assert.equal(countsAsBackgroundWork('pwsh -NoProfile -c ls'), false);
    assert.equal(countsAsBackgroundWork('/bin/bash -c echo'), false);
    assert.equal(countsAsBackgroundWork('sh -c ls'), false);
    assert.equal(countsAsBackgroundWork('wsl.exe bash'), false);
  });
  it('real work cmdlines → true', () => {
    assert.equal(countsAsBackgroundWork('node -e "setInterval(()=>{},1000)"'), true);
    assert.equal(countsAsBackgroundWork('C:\\Program Files\\nodejs\\node.exe D:\\tools\\scan.js'), true);
    assert.equal(countsAsBackgroundWork('python scan.py'), true);
    assert.equal(countsAsBackgroundWork('ping -n 20 127.0.0.1'), true);
    assert.equal(countsAsBackgroundWork('npm test'), true);
  });
});
