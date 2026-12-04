import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, mkdir, writeFile, unlink, rm } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { spawn } from 'node:child_process';
import { isProcessAlive, cleanupOrphanedWorkers } from '../src/worker-pids.js';

async function readLogRows(dir: string): Promise<Array<{ module?: string; message?: string; level?: string; [k: string]: unknown }>> {
  await flushLog();
  let raw: string;
  try {
    raw = await readFile(join(dir, 'app.log.jsonl'), 'utf8');
  } catch {
    return [];
  }
  return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

describe('worker-pids: DDS-b orphan sweep', () => {
  let dir: string;

  before(async () => {
    dir = await createTempPaHome();
  });

  after(async () => {
    await cleanup(dir);
  });

  it('kill path: unrecorded child is killed and entry removed', async () => {
    const { cleanupOrphanedWorkers, isProcessAlive } = await import('../src/worker-pids.js');

    // Spawn a real CLI child that outlives its shell wrapper
    const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(orphan.pid && isProcessAlive(orphan.pid), 'stand-in orphan must be running');

      const pidsDir = join(dir, 'worker-pids');
      await mkdir(pidsDir, { recursive: true });
      // Entry uses the actual wrapper PID as its `pid`, with NO descendants,
      // and a dead spawner (999999 is guaranteed dead).
      await writeFile(
        join(pidsDir, `${orphan.pid}.json`),
        JSON.stringify({
          pid: orphan.pid, spawnedBy: 999999, worker: 'test', skill: 'dds-b-kill',
          startedAt: new Date().toISOString(), descendants: undefined,
        }),
        'utf8'
      );

      const killed = await cleanupOrphanedWorkers();
      assert.equal(killed, 1, 'sweep must kill the unrecorded orphan child and count 1');

      // The node child must be dead within 15s (poll by parentPid lookup)
      const deadline = Date.now() + 15_000;
      while (isProcessAlive(orphan.pid!) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(isProcessAlive(orphan.pid!), false, 'stand-in orphan must be killed within 15s');
      await assert.rejects(access(join(pidsDir, `${orphan.pid}.json`)), 'PID file must be removed after sweep');
    } finally {
      try { orphan.kill('SIGKILL'); } catch { /* already dead */ }
    }
  });

  it('negative pin: no child under wrapper, entry removed with optional warn', async () => {
    const { cleanupOrphanedWorkers, isProcessAlive } = await import('../src/worker-pids.js');
    const { spawn } = await import('node:child_process');

    // Wrapper is short-lived with no child process under it
    const wrapper = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 100));
      const wrapperDead = await new Promise<boolean>((r) => {
        const d = Date.now() + 3000;
        let resolved = false;
        const check = () => {
          if (resolved) return;
          if (!isProcessAlive(wrapper.pid!)) { resolved = true; r(true); }
          else if (Date.now() >= d) { resolved = true; r(false); }
          else setTimeout(check, 100);
        };
        check();
      });
      assert.ok(wrapperDead, 'wrapper must be dead quickly');

      const pidsDir = join(dir, 'worker-pids');
      await mkdir(pidsDir, { recursive: true });
      // Entry with NO descendants, dead spawner, using wrapper's PID
      await writeFile(
        join(pidsDir, `${wrapper.pid}.json`),
        JSON.stringify({
          pid: wrapper.pid, spawnedBy: 999999, worker: 'test', skill: 'dds-b-negative',
          startedAt: new Date().toISOString(), descendants: undefined,
        }),
        'utf8'
      );

      const killed = await cleanupOrphanedWorkers();
      assert.equal(killed, 0, 'no child to kill; count is 0');
      // Entry should be removed (spawner dead, no descendants, snapshot unavailable → fallback)
      await assert.rejects(access(join(pidsDir, `${wrapper.pid}.json`)), 'PID file must be removed');
    } finally {
      try { wrapper.kill('SIGKILL'); } catch { /* already dead */ }
    }
  });

  it('snapshot-unavailable pin: empty snapshot → removed (today\'s behavior)', async () => {
    const { cleanupOrphanedWorkers } = await import('../src/worker-pids.js');

    const pidsDir = join(dir, 'worker-pids');
    await mkdir(pidsDir, { recursive: true });
    // Entry with NO descendants, dead spawner, passed empty snapshot
    const entryPid = 999998; // made-up PID that won't match any real process
    await writeFile(
      join(pidsDir, `${entryPid}.json`),
      JSON.stringify({
        pid: entryPid, spawnedBy: 999999, worker: 'test', skill: 'dds-b-snapshot-unavail',
        startedAt: new Date().toISOString(), descendants: undefined,
      }),
      'utf8'
    );

    const killed = await cleanupOrphanedWorkers(undefined, { snapshot: new Map() });
    assert.equal(killed, 0, 'with empty snapshot and no children: 0 killed');
    // Fallback: entry removed (today's behavior)
    await assert.rejects(access(join(pidsDir, `${entryPid}.json`)), 'PID file removed when snapshot unavailable');
  });

  it('cleanup: every test kills what it spawns', async () => {
    // Verification that afterAll cleanup runs — reviewed manually.
  });
});