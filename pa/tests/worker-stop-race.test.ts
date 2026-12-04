import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { runWithFailover, clearRateLimitCache } from '../src/workers.js';
import { listWorkerPids } from '../src/worker-pids.js';

/**
 * AI-263 (pa side): the check→register stop window.
 *
 * runWithFailover polls the caller's isCancelled once per candidate BEFORE
 * the availability probe and the spawn. A stop landing between that poll and
 * the child's worker-pids registration is invisible to every in-cascade
 * check: the stopper's own kill-by-resource snapshots the registry BEFORE
 * the child registers (killed=0 — nothing to kill yet), and the child then
 * runs to completion. The fix is a registration-window watcher in
 * runWithFailover: when the cancellation flips inside the window, kill the
 * registered worker tree as soon as the registration is visible.
 *
 * Test pattern = S1 readiness-poll (projects/telegram-bot/src/tests/
 * steer-text-safety.test.ts): gate the stop delivery on the REAL registry
 * showing the child's entry, never a wall-clock guess.
 */

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  clearRateLimitCache();
  scriptDir = join(tmpdir(), `pa-test-scripts-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

/** S1 readiness: poll the REAL worker-pids registry until the child's entry
 *  for this resource is visible (spawned AND registered), or throw. */
async function waitForRegistration(resource: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entries = await listWorkerPids();
    if (entries.some((e) => e.skill === resource)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`worker-pids registration for ${resource} never appeared within ${timeoutMs}ms`);
}

describe('runWithFailover — registration-window stop race (AI-263)', () => {

  it('kills the registered worker when the stop lands mid-window; no output escapes', async () => {
    // The marker file is touched ONLY when the worker reaches its output
    // phase — after the kill should land. "Kill before first output."
    const markerFile = join(scriptDir, 'output-landed.txt');
    const escapedScript = await writeScript('escaped.js', `
      const fs = require('fs');
      setTimeout(() => {
        fs.writeFileSync(${JSON.stringify(markerFile)}, 'OUTPUT-LANDED');
        process.stdout.write('too late');
      }, 4000);
    `);
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [escapedScript], check: 'echo ok', priority: 1 },
    ]);

    const resource = 'topic-stop-race-1';
    let cancelled = false;
    const runP = runWithFailover('unused', {
      timeout: 60_000,
      resource,
      isCancelled: () => cancelled,
    });

    // S1 readiness: the stop lands only once the child is registered — the
    // exact race window the watcher owns (the stopper's own registry
    // snapshot would have returned killed=0 here).
    await waitForRegistration(resource);
    cancelled = true;

    const { result, worker } = await runP;
    assert.equal(worker, 'w1', 'the killed attempt is the one reported');
    assert.equal(result.success, false, 'a stopped run is not a success');
    const landed = existsSync(markerFile) ? await readFile(markerFile, 'utf8') : '';
    assert.equal(landed, '', 'the worker was killed before its output phase');
  });

  it('never kills when no stop lands — clean run delivers untouched', async () => {
    const script = await writeScript('clean.js', 'process.stdout.write("clean answer");');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1 },
    ]);
    const { result, worker } = await runWithFailover('unused', {
      timeout: 30_000,
      resource: 'topic-stop-race-2',
      isCancelled: () => false,
    });
    assert.equal(worker, 'w1');
    assert.equal(result.success, true);
    assert.ok(result.output.includes('clean answer'));
  });

  it('a stop already set before the candidate still aborts before spawn (pre-existing arm)', async () => {
    const script = await writeScript('never.js', 'process.stdout.write("should not run");');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1 },
    ]);
    const { result } = await runWithFailover('unused', {
      timeout: 30_000,
      resource: 'topic-stop-race-3',
      isCancelled: () => true,
    });
    assert.equal(result.success, false, 'cancelled before any candidate: the pre-spawn abort arm');
    assert.ok(!result.output.includes('should not run'));
  });
});

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}
