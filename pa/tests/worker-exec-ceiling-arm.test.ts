import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, chmod, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig } from '../src/types.js';

// Worker-run ceiling, runner side (2026-10-18, open-bugs P2): the lane
// watchdog's exemptWorker ceiling timer ends a hung run THROUGH the runner's
// own kill family, so the close row names the breach (runnerKillNote) and the
// cascade sees a plain worker failure (failover/session machinery unchanged).
// The contract: RunOptions.onCeilingArm fires once per attempt with a
// (reason) => void kill that behaves exactly like killWithMessage.

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-ceiling-arm-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await flushLog();
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'ceilingcli',
    command: 'ceilingcli',
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

async function writeStub(baseName: string, body: string): Promise<string> {
  const path = join(scriptDir, `${baseName}.cmd`);
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\n${body}\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\n${body}\n`, 'utf8');
    await chmod(path, 0o755);
  }
  return path;
}

/** Poll app.log.jsonl for the spawn-failed close row of the killed run —
 *  identified by its runnerKillNote (the row itself carries no prompt text). */
async function readCloseRow(): Promise<Record<string, unknown> | undefined> {
  await flushLog();
  const home = process.env.PA_HOME as string;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const raw = await readFile(join(home, 'app.log.jsonl'), 'utf8');
      const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
      const row = rows.find((r) => r.message === 'spawn-failed' && String(r.runnerKillNote ?? '').includes('lane worker ceiling breach'));
      if (row) return row;
    } catch { /* not written yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return undefined;
}

describe('worker-exec: lane ceiling kill handle (onCeilingArm)', () => {
  it('CA1: onCeilingArm fires once per attempt; the handed kill ends a hung run with the reason as its kill note', async () => {
    // A stub that prints the probe marker then hangs until killed.
    const stubPath = await writeStub('ceilingcli', 'echo CEILING_ARM_PROBE_START && (sleep 30 || ping -n 31 127.0.0.1 > NUL)');
    const worker = makeWorker({ command: stubPath, args: [] });
    const armed: Array<(reason: string) => void> = [];
    const run = executeWorker(worker, 'CEILING_ARM_PROBE hang run', {
      timeout: 60,
      idleTimeout: 29,
      onCeilingArm: (kill) => { armed.push(kill); },
    });
    // Wait for the arm (the child is up), then breach the ceiling.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && armed.length === 0) await new Promise((r) => setTimeout(r, 50));
    assert.equal(armed.length, 1, 'onCeilingArm must fire once the attempt starts (red on HEAD: option unknown)');
    const t0 = Date.now();
    armed[0]!('Killed: lane worker ceiling breach — dispatch-worker exceeded 2700s');
    const result = await run;
    assert.equal(result.success, false, 'a ceiling kill is a failed run for the cascade');
    assert.match(result.error ?? '', /ceiling breach/, 'the kill reason rides the error, failover-visible');
    assert.ok(Date.now() - t0 < 10000, 'the kill must end the run promptly, not after the idle timeout');
    const row = await readCloseRow();
    assert.ok(row, 'a close row exists for the killed run');
    assert.match(String(row!.runnerKillNote ?? ''), /lane worker ceiling breach/, 'the close row names WHO ended the run (AI-472 runnerKillNote)');
  });

  it('CA2: a run that settles under the ceiling is never killed — the arm alone changes nothing', async () => {
    const stubPath = await writeStub('ceilingcli', 'echo CEILING_ARM_PROBE done');
    const worker = makeWorker({ command: stubPath, args: [] });
    let armed = 0;
    const result = await executeWorker(worker, 'CEILING_ARM_PROBE clean run', {
      timeout: 30,
      onCeilingArm: () => { armed++; },
    });
    assert.equal(armed, 1, 'the arm fires even for a fast clean run');
    assert.equal(result.success, true);
    assert.ok(result.output.includes('CEILING_ARM_PROBE'), 'output delivered untouched');
  });
});
