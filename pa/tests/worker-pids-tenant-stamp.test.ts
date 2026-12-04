import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, chmod, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import { listWorkerPids, type WorkerPidEntry } from '../src/worker-pids.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig } from '../src/types.js';

// Member ancestry fence (2026-11-23): a dispatch's worker-pids entry records the
// member role + tenant from the REAL spawn env (the lane's getEnv hook), so
// condition_resume can prove a caller descends from a member worker even with
// its own env stripped. Operator dispatches gain nothing.
describe('worker-pids tenant stamp through executeWorker', () => {
  let tempDir: string;
  let scriptDir: string;
  beforeEach(async () => {
    tempDir = await createTempPaHome();
    await createTempSecrets(tempDir, '');
    scriptDir = join(tmpdir(), `pa-test-pids-tenant-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    await mkdir(scriptDir, { recursive: true });
  });
  afterEach(async () => {
    await flushLog();
    await cleanup(tempDir);
    try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
  });

  const worker = (command: string): WorkerConfig => ({
    name: 'tenantcli', command, args: [], check: 'echo ok', rate_limit_patterns: [],
    priority: 1, input_mode: 'arg', check_timeout: 5,
  });
  async function stub(body: string): Promise<string> {
    const path = join(scriptDir, 'tenantcli.cmd');
    if (process.platform === 'win32') await writeFile(path, ['@echo off', body, ''].join('\r\n'), 'utf8');
    else { await writeFile(path, ['#!/bin/sh', body, ''].join('\n'), 'utf8'); await chmod(path, 0o755); }
    return path;
  }
  const SLEEP = (n: number) => `(sleep ${n} || ping -n ${n + 1} 127.0.0.1 > NUL)`;

  async function seenEntry(run: Promise<unknown>): Promise<WorkerPidEntry | null> {
    let done = false;
    void run.then(() => { done = true; }, () => { done = true; });
    let found: WorkerPidEntry | null = null;
    while (!done) {
      const e = (await listWorkerPids()).find((x) => x.worker === 'tenantcli');
      if (e) found = e;
      await new Promise((r) => setTimeout(r, 100));
    }
    return found;
  }

  it('TS1: a member dispatch (getEnv member stamps) registers tenantRole + tenantId', async () => {
    const s = await stub(`${SLEEP(3)} && echo done`);
    const run = executeWorker(worker(s), 'TS1', {
      timeout: 60, idleTimeout: 59,
      getEnv: () => ({ PA_WORKER_TENANT_ROLE: 'member', PA_VOICE_INBOX_TENANT: 't-1700000000009' }),
    });
    const entry = await seenEntry(run);
    await run;
    assert.ok(entry, 'worker-pids entry observed while running');
    assert.equal(entry!.tenantRole, 'member');
    assert.equal(entry!.tenantId, 't-1700000000009');
  });

  it('TS2: an operator dispatch gains no tenant fields', async () => {
    const s = await stub(`${SLEEP(3)} && echo done`);
    const run = executeWorker(worker(s), 'TS2', { timeout: 60, idleTimeout: 59 });
    const entry = await seenEntry(run);
    await run;
    assert.ok(entry);
    assert.equal('tenantRole' in entry!, false);
    assert.equal('tenantId' in entry!, false);
  });
});
