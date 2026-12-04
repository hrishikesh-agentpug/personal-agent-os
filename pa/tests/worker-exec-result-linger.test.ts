import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { tmpdir } from 'os';
import { writeFile, mkdir, rm } from 'fs/promises';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import { _setResultLingerGraceMsForTest } from '../src/worker-exec.js';
import type { WorkerConfig } from '../src/types.js';

/**
 * Incident class: a claude stream-json worker emits its final success `result`
 * event but the process never exits. Without a linger kill the run only ends
 * at the idle timer and is reported as FAILED (idle timeout).
 */
describe('worker-exec result-linger kill', () => {
  let tempDir: string;
  let scriptDir: string;

  beforeEach(async () => {
    tempDir = await createTempPaHome();
    await createTempSecrets(tempDir, '');
    scriptDir = join(tmpdir(), `pa-test-wexec-linger-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    await mkdir(scriptDir, { recursive: true });
    _setResultLingerGraceMsForTest(300);
  });

  afterEach(async () => {
    _setResultLingerGraceMsForTest(null);
    await cleanup(tempDir);
    await rm(scriptDir, { recursive: true, force: true }).catch(() => {});
  });

  async function stub(resultEvent: object, linger: boolean): Promise<WorkerConfig> {
    const path = join(scriptDir, 'stub.js');
    const lines = [
      `console.log(${JSON.stringify(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-linger-1' }))});`,
      `console.log(${JSON.stringify(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } }))});`,
      `console.log(${JSON.stringify(JSON.stringify(resultEvent))});`,
    ];
    if (linger) lines.push('setInterval(() => {}, 1000);');
    await writeFile(path, lines.join('\n'));
    return {
      name: 'claude',
      command: 'node',
      args: [path],
      check: 'echo ok',
      rate_limit_patterns: [],
      priority: 1,
      input_mode: 'stdin-json',
      output_format: 'stream-json',
      check_timeout: 5,
    };
  }

  const ok = { type: 'result', subtype: 'success', is_error: false, result: 'DONE-TEXT' };

  it('success result + lingering process: resolves success via linger kill, not idle timeout', async () => {
    const worker = await stub(ok, true);
    const t0 = Date.now();
    const r = await executeWorker(worker, 'hi', { timeout: 60, idleTimeout: 30 });
    assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0}ms`);
    assert.equal(r.success, true, JSON.stringify(r));
    assert.ok(r.output.includes('DONE-TEXT'), r.output);
    // Lane resume reads result.sessionId: the linger-kill path must return it like a clean exit.
    assert.equal(r.sessionId, 'sess-linger-1');
  });

  it('success result + immediate exit: resolves success promptly with output intact', async () => {
    const worker = await stub(ok, false);
    const t0 = Date.now();
    const r = await executeWorker(worker, 'hi', { timeout: 60, idleTimeout: 30 });
    assert.ok(Date.now() - t0 < 10_000);
    assert.equal(r.success, true, JSON.stringify(r));
    assert.ok(r.output.includes('DONE-TEXT'), r.output);
    assert.equal(r.sessionId, 'sess-linger-1');
  });

  // Timed stub: each step is emitted after `delay` ms; `linger` keeps the process alive at the end.
  async function timedStub(steps: Array<{ delay: number; event: object }>, linger: boolean): Promise<WorkerConfig> {
    const path = join(scriptDir, 'timed-stub.js');
    const src = [
      `const steps = ${JSON.stringify(steps)};`,
      `const linger = ${linger};`,
      `let i = 0;`,
      `function next() {`,
      `  if (i >= steps.length) { if (!linger) process.exit(0); setInterval(() => {}, 1000); return; }`,
      `  const s = steps[i++];`,
      `  setTimeout(() => { console.log(JSON.stringify(s.event)); next(); }, s.delay);`,
      `}`,
      `next();`,
    ].join('\n');
    await writeFile(path, src);
    return {
      name: 'claude', command: 'node', args: [path], check: 'echo ok', rate_limit_patterns: [],
      priority: 1, input_mode: 'stdin-json', output_format: 'stream-json', check_timeout: 5,
    };
  }

  const init = { type: 'system', subtype: 'init', session_id: 'sess-linger-1' };
  const assistant = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

  it('empty task-notification result then continued work: NOT killed at the first result (grace 300ms)', async () => {
    const emptyResult = { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0, origin: { kind: 'task-notification' } };
    const realResult = { type: 'result', subtype: 'success', is_error: false, result: 'REAL-ANSWER' };
    const worker = await timedStub([
      { delay: 0, event: init },
      { delay: 50, event: emptyResult },
      // keep the process active well past the 300ms grace, with no further assistant event for
      // 500ms after the empty result, so only the arm-guard (not the disarm) can save it
      { delay: 500, event: assistant('doing the real turn') },
      { delay: 200, event: realResult },
    ], false);
    const r = await executeWorker(worker, 'hi', { timeout: 60, idleTimeout: 30 });
    assert.equal(r.success, true, JSON.stringify(r));
    assert.ok(r.output.includes('REAL-ANSWER'), r.output);
    assert.ok(!r.output.includes('lingered'), `linger sentence leaked as the answer: ${r.output}`);
  });

  it('non-empty result then further assistant activity: armed kill is cancelled, later real result wins', async () => {
    const early = { type: 'result', subtype: 'success', is_error: false, result: 'EARLY-TEXT' };
    const realResult = { type: 'result', subtype: 'success', is_error: false, result: 'FINAL-TEXT' };
    const worker = await timedStub([
      { delay: 0, event: init },
      { delay: 50, event: early },
      { delay: 150, event: assistant('more work') }, // inside grace: must disarm
      { delay: 600, event: realResult },             // beyond the first grace window
    ], true);
    const r = await executeWorker(worker, 'hi', { timeout: 60, idleTimeout: 30 });
    assert.equal(r.success, true, JSON.stringify(r));
    assert.ok(r.output.includes('FINAL-TEXT'), r.output);
    assert.ok(!r.output.includes('EARLY-TEXT') || r.output.includes('FINAL-TEXT'));
    assert.ok(!r.output.includes('lingered'), r.output);
  });

  it('non-empty result then no activity: still killed after grace with the real result text', async () => {
    const worker = await timedStub([
      { delay: 0, event: init },
      { delay: 50, event: { type: 'result', subtype: 'success', is_error: false, result: 'QUIET-DONE' } },
    ], true);
    const t0 = Date.now();
    const r = await executeWorker(worker, 'hi', { timeout: 60, idleTimeout: 30 });
    assert.ok(Date.now() - t0 < 10_000);
    assert.equal(r.success, true, JSON.stringify(r));
    assert.ok(r.output.includes('QUIET-DONE'), r.output);
  });

  // AI-471 (2026-10-17, vi-f75115830a0a/vi-f65241541ebc): the linger kill's
  // captured result is the emitted result event's content — the answer — and
  // the kill note lives only in diagnostics (evaluatorSummary + the
  // result-linger-kill log line), never in the run's output. A lane capture
  // (armCompletionCards) writes output into the operator's result_summary.
  it('AI-471: linger kill captures the emitted result text as the output, never the kill note', async () => {
    const worker = await stub(ok, true);
    const r = await executeWorker(worker, 'hi', { timeout: 60, idleTimeout: 30 });
    assert.equal(r.success, true, JSON.stringify(r));
    assert.equal(r.output, 'DONE-TEXT', `output must be exactly the answer: ${r.output}`);
    assert.ok(!r.output.includes('lingered'), `kill note leaked into output: ${r.output}`);
    assert.equal(r.sessionId, 'sess-linger-1');
  });

  // The live incident shape: an empty notification-shaped result event armed
  // the kill (pre-guard code), the process was killed mid-work, and `stdout ||
  // summary` captured the bare kill note as the answer. Whatever resolves this
  // run, the kill note must never be the captured output.
  it('AI-471: empty notification result + hang never captures the kill note as the output', async () => {
    const emptyResult = { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0 };
    const worker = await stub(emptyResult, true);
    const r = await executeWorker(worker, 'hi', { timeout: 3, idleTimeout: 30 });
    assert.ok(!r.output.includes('lingered'), `kill note captured as the run's output: ${r.output}`);
  });

  it('no result event + crash: crash capture unchanged (failure, stdout preserved)', async () => {
    const path = join(scriptDir, 'crash-stub.js');
    const lines = [
      `console.log(${JSON.stringify(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-crash-1' }))});`,
      `console.log(${JSON.stringify(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial work' }] } }))});`,
      `process.exit(1);`,
    ];
    await writeFile(path, lines.join('\n'));
    const worker: WorkerConfig = {
      name: 'claude', command: 'node', args: [path], check: 'echo ok', rate_limit_patterns: [],
      priority: 1, input_mode: 'stdin-json', output_format: 'stream-json', check_timeout: 5,
    };
    const r = await executeWorker(worker, 'hi', { timeout: 30, idleTimeout: 30, suppressExitAlert: true });
    assert.equal(r.success, false);
    assert.ok(r.output.includes('partial work'), r.output);
    assert.ok(r.error, 'crash must carry an error');
  });

  it('error result + lingering process: linger grace does NOT fire', async () => {
    const worker = await stub({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'x' }, true);
    // timeout 3s ends the run; the linger kill (300ms) must not have resolved it earlier.
    const p = executeWorker(worker, 'hi', { timeout: 3, idleTimeout: 30 });
    const early = await Promise.race([p.then(() => 'resolved'), new Promise((res) => setTimeout(() => res('pending'), 1500))]);
    assert.equal(early, 'pending', 'linger kill fired for an error result');
    await p; // max timeout kills the stub, so no child outlives the test
  });
});

/**
 * AI-472 (2026-10-17): lane workers died silently ~3 min in with NO exit
 * trace anywhere — the close handler captured no exit signal, no
 * last-activity age, and clean exits captured no stderr at all, so an
 * OOM/resource kill was UNPROVABLE. Every close path (crash, runner kill,
 * clean exit) must log the same exit-context fields, read back here from the
 * real app.log.jsonl (the worker-exec-command B2 read-back pattern).
 */
describe('worker-exec close-capture observability (AI-472)', () => {
  let tempDir: string;
  let scriptDir: string;

  beforeEach(async () => {
    tempDir = await createTempPaHome();
    await createTempSecrets(tempDir, '');
    scriptDir = join(tmpdir(), `pa-test-wexec-closecap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    await mkdir(scriptDir, { recursive: true });
    _setResultLingerGraceMsForTest(300);
  });

  afterEach(async () => {
    _setResultLingerGraceMsForTest(null);
    await cleanup(tempDir);
    await rm(scriptDir, { recursive: true, force: true }).catch(() => {});
  });

  async function readLogEntries(): Promise<Array<Record<string, unknown>>> {
    const { readFile } = await import('fs/promises');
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

  /** The close row may land after executeWorker resolves (the killed child's
   *  stdio drains asynchronously, and the runner's kill path is async), so poll
   *  for the actual row against a generous wall-clock deadline. A fixed
   *  iteration count would stretch or shrink with each poll's own cost on a
   *  loaded runner; the deadline only bounds a row that never arrives. */
  async function waitForLogRow(pred: (e: Record<string, unknown>) => boolean, what: string): Promise<Record<string, unknown>> {
    const { flushLog } = await import('../src/lib/log.js');
    const deadline = Date.now() + 30_000;
    for (;;) {
      await flushLog();
      const hit = (await readLogEntries()).find(pred);
      if (hit) return hit;
      if (Date.now() >= deadline) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.fail(`no log row ${what}; log: ${JSON.stringify(await readLogEntries()).slice(0, 2000)}`);
  }

  function claudeStub(path: string): WorkerConfig {
    return {
      name: 'claude', command: 'node', args: [path], check: 'echo ok', rate_limit_patterns: [],
      priority: 1, input_mode: 'stdin-json', output_format: 'stream-json', check_timeout: 5,
    };
  }

  it('crash close (exit 1, no result): spawn-failed row carries exitSignal, lastActivityAgeMs, no runnerKillNote', async () => {
    const path = join(scriptDir, 'closecap-crash.js');
    // 2026-11-12 G3-tail test-isolation fix (RC3 triage): the loose
    // (module,message,exitCode) predicate matched the PREVIOUS test's late
    // close row (the 3s-ceiling linger kill lands after the next beforeEach
    // re-points PA_HOME, so its runner-killed row leaks into THIS test's
    // log window). This test's target IS a self-exit row — scope the
    // predicate to runnerKillNote === undefined so a leaked kill row is
    // never a candidate. (childPid binding is unavailable here: on Windows
    // the recorded child is the tee wrapper, not the node grandchild that
    // writes any in-stub pid.)
    await writeFile(path, [
      `console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'some work'}]}}));`,
      `process.exit(1);`,
    ].join('\n'));
    const r = await executeWorker(claudeStub(path), 'hi', { timeout: 30, idleTimeout: 30, suppressExitAlert: true });
    assert.equal(r.success, false);
    const row = await waitForLogRow(e => e.module === 'worker-exec' && e.message === 'spawn-failed' && e.exitCode === 1 && e.runnerKillNote === undefined,
      'spawn-failed exit-1 for the crash close');
    assert.equal(typeof row.lastActivityAgeMs, 'number', `lastActivityAgeMs missing: ${JSON.stringify(row)}`);
    assert.ok((row.lastActivityAgeMs as number) >= 0);
    assert.ok('exitSignal' in row, `exitSignal field missing: ${JSON.stringify(row)}`);
    assert.equal(row.runnerKillNote, undefined, 'a self-exited crash is not a runner kill');
  });

  it('clean exit with stderr noise: spawn-exited row carries exitSignal, lastActivityAgeMs, bounded stderrTail', async () => {
    const path = join(scriptDir, 'closecap-clean.js');
    await writeFile(path, [
      `console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'CLEAN-DONE'}));`,
      `console.error('some cleanup warning noise');`,
      `process.exit(0);`,
    ].join('\n'));
    const r = await executeWorker(claudeStub(path), 'hi', { timeout: 30, idleTimeout: 30, suppressExitAlert: true });
    assert.equal(r.success, true, JSON.stringify(r));
    const row = await waitForLogRow(e => e.module === 'worker-exec' && e.message === 'spawn-exited' && e.exitCode === 0,
      'spawn-exited row for the clean close');
    assert.equal(row.level, 'debug', 'success-path row must stay debug');
    assert.equal(typeof row.lastActivityAgeMs, 'number', `lastActivityAgeMs missing: ${JSON.stringify(row)}`);
    assert.ok('exitSignal' in row, `exitSignal field missing: ${JSON.stringify(row)}`);
    assert.equal(typeof row.stderrBytes, 'number');
    assert.ok((row.stderrBytes as number) > 0, 'stderrBytes must count the noise');
    assert.equal(typeof row.stderrTail, 'string', `stderrTail missing: ${JSON.stringify(row)}`);
    assert.ok((row.stderrTail as string).includes('cleanup warning noise'), String(row.stderrTail));
    // Bounded: the tail never carries more than the cap.
    assert.ok((row.stderrTail as string).length <= 1100, `stderrTail unbounded: ${(row.stderrTail as string).length}`);
  });

  it('linger-kill close: the crash-branch row names the runner kill note', async () => {
    const path = join(scriptDir, 'closecap-linger.js');
    await writeFile(path, [
      `console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'DONE-TEXT'}));`,
      `setInterval(() => {}, 1000);`,
    ].join('\n'));
    const r = await executeWorker(claudeStub(path), 'hi', { timeout: 30, idleTimeout: 30, suppressExitAlert: true });
    assert.equal(r.success, true, JSON.stringify(r));
    const row = await waitForLogRow(
      e => e.module === 'worker-exec' && e.message === 'spawn-failed' && typeof e.runnerKillNote === 'string' && String(e.runnerKillNote).includes('lingered'),
      'close row carrying the linger runnerKillNote');
    assert.equal(typeof row.lastActivityAgeMs, 'number', `lastActivityAgeMs missing: ${JSON.stringify(row)}`);
    assert.ok('exitSignal' in row, `exitSignal field missing: ${JSON.stringify(row)}`);
  });

  it('runner-kill close (silent hang, idle/max-timeout branch): the crash-branch row names the killWithMessage reason', async () => {
    const path = join(scriptDir, 'closecap-hang.js');
    await writeFile(path, `setInterval(() => {}, 1000);`);
    const p = executeWorker(claudeStub(path), 'hi', { timeout: 2, idleTimeout: 30, suppressExitAlert: true });
    const r = await Promise.race([p, new Promise<typeof undefined>(res => setTimeout(() => res(undefined), 20000))]);
    assert.ok(r !== undefined, 'the runner kill must resolve the run');
    assert.equal(r!.success, false, 'a runner kill is a failure');
    const row = await waitForLogRow(
      e => e.module === 'worker-exec' && e.message === 'spawn-failed' && typeof e.runnerKillNote === 'string' && String(e.runnerKillNote).startsWith('Killed:'),
      'close row carrying a Killed: runnerKillNote');
    assert.equal(typeof row.lastActivityAgeMs, 'number', `lastActivityAgeMs missing: ${JSON.stringify(row)}`);
    assert.ok('exitSignal' in row, `exitSignal field missing: ${JSON.stringify(row)}`);
  });
});
