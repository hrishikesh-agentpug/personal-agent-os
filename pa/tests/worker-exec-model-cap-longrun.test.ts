// Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, chmod, readFile, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig } from '../src/types.js';

// 2026-11-08 devin incident: operator cap 1 on devin-swe-2-high, yet two runs
// overlapped. Two causes pinned here with REAL concurrent executeWorker calls
// over a REAL stub process that logs S(tart)/E(nd):
//  L1 a live claim older than PA_MODEL_CAP_STALE_SLOT_MS was reclaimed by the
//     next claimer (the slot ts was written once at claim, never refreshed);
//  L2 an operator row keyed by the CLI name caps ALL models of that CLI.

const ENV_KEYS = ['PA_MODEL_CONCURRENCY', 'PA_MODEL_CAP_WAIT_MS', 'PA_MODEL_CAP_DEFAULT', 'PA_MODEL_CAP_STALE_SLOT_MS'];
let tempDir: string;
let scriptDir: string;
let runLog: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-cap-longrun-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  await mkdir(scriptDir, { recursive: true });
  runLog = join(scriptDir, 'runs.log');
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  await flushLog();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'capw', command: 'capw', args: [], check: 'echo ok', rate_limit_patterns: [],
    priority: 1, input_mode: 'arg', check_timeout: 5,
    tunables: { model: { args: ['--model', '{value}'] } },
    ...overrides,
  };
}

/** Stub: append S, run ~6s, append E. */
async function writeLongStub(): Promise<string> {
  const path = join(scriptDir, 'capw.cmd');
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\necho S>>"${runLog}"\r\nping -n 7 127.0.0.1 >nul\r\necho E>>"${runLog}"\r\necho OUT\r\nexit /b 0\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\necho S>>"${runLog}"\nsleep 6\necho E>>"${runLog}"\necho OUT\nexit 0\n`, 'utf8');
    await chmod(path, 0o755);
  }
  return path;
}

async function setOperatorRows(rows: Record<string, number>): Promise<void> {
  const groups: Record<string, unknown> = {};
  for (const [tag, cap] of Object.entries(rows)) {
    groups[tag] = { cap, source: 'operator', lastRateLimitedAtMs: null, lastRaiseAtMs: null, successSinceDrop: 0, events: 0 };
  }
  await writeFile(join(tempDir, 'model-concurrency.json'), JSON.stringify({ version: 1, savedAtMs: Date.now(), groups }), 'utf8');
}

async function runSequence(): Promise<string> {
  const raw = existsSync(runLog) ? await readFile(runLog, 'utf8') : '';
  return raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join('');
}

describe('worker-exec: operator cap holds under real concurrency (devin 2026-11-08)', () => {
  it('L1: a LIVE claim older than the stale window is not stolen — second same-model run waits (S E S E)', async () => {
    process.env.PA_MODEL_CAP_STALE_SLOT_MS = '3000';
    process.env.PA_MODEL_CAP_WAIT_MS = '20000';
    await setOperatorRows({ 'capw-swe-2-high': 1 });
    const stub = await writeLongStub();
    const w = makeWorker({ command: stub });
    const first = executeWorker(w, 'L1 first', { timeout: 60, resource: 'topic-L1-a', extraArgs: ['--model', 'swe-2-high'] });
    await new Promise((r) => setTimeout(r, 3800)); // first is live and its claim is now older than the 3000ms stale window (ts has 1s resolution)
    const second = executeWorker(w, 'L1 second', { timeout: 60, resource: 'topic-L1-b', extraArgs: ['--model', 'swe-2-high'] });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.success, true);
    assert.equal(b.success, true);
    assert.equal(await runSequence(), 'SESE', 'runs never overlapped');
  });

  it('L2: operator row keyed by the CLI name caps ALL its models at 1 (different models serialize)', async () => {
    process.env.PA_MODEL_CAP_WAIT_MS = '20000';
    await setOperatorRows({ capw: 1 });
    const stub = await writeLongStub();
    const w = makeWorker({ command: stub });
    const first = executeWorker(w, 'L2 first', { timeout: 60, resource: 'topic-L2-a', extraArgs: ['--model', 'swe-2'] });
    await new Promise((r) => setTimeout(r, 800));
    const second = executeWorker(w, 'L2 second', { timeout: 60, resource: 'topic-L2-b', extraArgs: ['--model', 'swe-2-high'] });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.success, true);
    assert.equal(b.success, true);
    assert.equal(await runSequence(), 'SESE', 'different models did not overlap');
  });

  it('L3: with no CLI-scope row, different models still run concurrently (no behaviour change)', async () => {
    process.env.PA_MODEL_CAP_WAIT_MS = '20000';
    const stub = await writeLongStub();
    const w = makeWorker({ command: stub });
    const [a, b] = await Promise.all([
      executeWorker(w, 'L3 first', { timeout: 60, resource: 'topic-L3-a', extraArgs: ['--model', 'm1'] }),
      executeWorker(w, 'L3 second', { timeout: 60, resource: 'topic-L3-b', extraArgs: ['--model', 'm2'] }),
    ]);
    assert.equal(a.success && b.success, true);
    assert.equal((await runSequence()).startsWith('SS'), true, 'overlap allowed without a CLI row');
  });
});
