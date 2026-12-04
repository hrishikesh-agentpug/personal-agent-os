import './test-env-guard.js';

// WP-B (plans/2026-10-19-open-items-closeout.md): the NATURAL spawn-exited
// close path must sweep the exited worker pid's MCP-wrapper descendants from
// ONE fresh process snapshot (AI-328 verified-membership recipe) and taskkill
// /T /F per verified root, with the reaped pids on the close row. Tests drive
// the REAL executeWorker close path over an injected snapshot + kill seam
// (_setOrphanSweepDepsForTest — the module seam the production sweep calls
// through), so the producer (snapshot) and consumer (sweep) cross the real
// seam. The real spawn functions only run the echo stub; nothing here
// taskkills a real process.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, chmod, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker, reapNaturalExitMcpTargets, _setOrphanSweepDepsForTest } from '../src/worker-exec.js';
import { listWorkerPids } from '../src/worker-pids.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig } from '../src/types.js';
import type { ProcessRecord } from '../src/process-tree.js';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-reaper-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  _setOrphanSweepDepsForTest(null);
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

function makeWorker(name: string, stubPath: string): WorkerConfig {
  return {
    name,
    command: stubPath,
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
  };
}

// Echo stub that exits 0 — a natural clean close, the exact path WP-B sweeps.
async function writeOkStub(baseName: string, marker: string): Promise<string> {
  const path = join(scriptDir, `${baseName}.cmd`);
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\necho ${marker}\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\necho ${marker}\n`, 'utf8');
    await chmod(path, 0o755);
  }
  return path;
}

function rec(parentPid: number, cmdline: string, createdMs: number): ProcessRecord {
  return { parentPid, cmdline, createdMs };
}

// Inject the module seam: killProcessTree records pids; getProcessSnapshot
// builds the fake snapshot at FETCH time (inside the close-path sweep) so
// createdMs stamps always postdate the run's spawn unless a test deliberately
// backdates one, and so the family can root at the worker's REAL shell pid —
// read from the worker-pids registry, which executeWorker fills at spawn and
// done() empties only AFTER the sweep has fetched.
function installSweepHarness(
  familyRoot: (rootPid: number) => Map<number, ProcessRecord>,
  snapshotDelayMs = 0,
): { killed: number[] } {
  const killed: number[] = [];
  _setOrphanSweepDepsForTest({
    killProcessTree: (pid: number) => { killed.push(pid); },
    getProcessSnapshot: async () => {
      // Optional delay stretches the sweep await — the window a due
      // runner-side kill timer could fire in (see the settlement-race test).
      if (snapshotDelayMs > 0) await new Promise(resolve => setTimeout(resolve, snapshotDelayMs));
      // A fast-exiting stub can reach the close-path sweep while the spawn-time
      // addWorkerPid write (tmp+rename, threadpool) is still in flight — under
      // a loaded CI runner the 3ms echo stubs beat the rename (CI ubuntu
      // 2026-11-01: "worker-pids registry must still hold this run's pid").
      // Poll briefly for THIS run's entry before declaring it missing; the
      // assert still fires if the registry genuinely never holds it.
      const deadline = Date.now() + 5_000;
      let mine: Awaited<ReturnType<typeof listWorkerPids>>[number] | undefined;
      do {
        const entries = await listWorkerPids();
        mine = entries.find(e => e.spawnedBy === process.pid);
        if (mine) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      } while (Date.now() < deadline);
      assert.ok(mine, 'worker-pids registry must still hold this run\'s pid when the close-path sweep fetches its snapshot');
      return familyRoot(mine.pid);
    },
  });
  return { killed };
}

async function readSpawnExitedRow(paHomeDir: string, workerName: string): Promise<Record<string, unknown>> {
  await flushLog();
  const raw = await readFile(join(paHomeDir, 'app.log.jsonl'), 'utf8');
  const rows: Array<Record<string, unknown>> = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as Record<string, unknown>;
      if (e.module === 'worker-exec' && e.message === 'spawn-exited' && e.worker === workerName) rows.push(e);
    } catch { /* interleaved partial line — skip */ }
  }
  assert.equal(rows.length, 1, `expected exactly one spawn-exited row for ${workerName}, got ${rows.length}`);
  return rows[0];
}

// Fixed high pids — never real processes; the kill seam only records them.
const W = 910_001; // the (already exited) worker pid — absent from every snapshot
const C = 910_010; // cmd /c <mcp wrapper>
const N = 910_011; // plain node child of the wrapper
const CHROME = 910_012; // chrome grandchild
const HOST = 910_020; // a LIVE interactive-session host (predates the run)
const HOST_MCP = 910_021; // its own MCP server — attached to a live parent
const IMPOSTOR = 910_030; // pid-reuse impostor: parentPid = W, created BEFORE the run

describe('worker natural-exit MCP reaper (WP-B)', () => {
  it('orphaned MCP subtree: one taskkill per verified root, reapedDescendants on the close row', async () => {
    const stubPath = await writeOkStub('reaporphan', 'MARKER_REAP_ORPHAN');
    const harness = installSweepHarness(root => {
      const snap = new Map<number, ProcessRecord>();
      // cmd wrapper directly under the dead worker — shape-matched root.
      snap.set(C, rec(root, 'cmd /c jev-browser-wingman with-chrome', Date.now()));
      // plain node child — rides the root's taskkill /T, never listed or killed separately.
      snap.set(N, rec(C, 'node server.js', Date.now()));
      snap.set(CHROME, rec(N, 'chrome.exe --remote-debugging-pipe', Date.now()));
      // an unrelated live process elsewhere on the machine — never in the family.
      snap.set(HOST, rec(4, 'node something-unrelated.js', Date.now()));
      return snap;
    });

    const result = await executeWorker(makeWorker('reaporphan', stubPath), 'test prompt', { timeout: 10, suppressExitAlert: true });
    assert.equal(result.success, true, `stub must succeed, got: ${JSON.stringify(result)}`);

    assert.deepEqual(harness.killed, [C], `exactly the verified root must be taskkilled, got: ${JSON.stringify(harness.killed)}`);

    const row = await readSpawnExitedRow(tempDir, 'reaporphan');
    assert.deepEqual(row.reapedDescendants, [C], `close row must carry the reaped root, row: ${JSON.stringify(row)}`);
  });

  it('live-session subtree untouched: an MCP server under a live host is never in the dead family', async () => {
    const stubPath = await writeOkStub('reaplive', 'MARKER_REAP_LIVE');
    const harness = installSweepHarness(root => {
      const snap = new Map<number, ProcessRecord>();
      // LIVE interactive-session host — predates the run, alive in the snapshot.
      snap.set(HOST, rec(4, 'node claude-interactive-host.js', Date.now() - 10 * 60_000));
      // ITS MCP server: shape-matched, but ancestry roots at the live host,
      // never at the dead worker — the ancestry rule must exclude it.
      snap.set(HOST_MCP, rec(HOST, 'cmd /c pa mcp serve', Date.now()));
      // the dead worker's own legitimate orphan — still reaped.
      snap.set(C, rec(root, 'cmd /c pa mcp serve', Date.now()));
      return snap;
    });

    const result = await executeWorker(makeWorker('reaplive', stubPath), 'test prompt', { timeout: 10, suppressExitAlert: true });
    assert.equal(result.success, true, `stub must succeed, got: ${JSON.stringify(result)}`);

    assert.deepEqual(harness.killed, [C], `only the dead worker's own orphan may be reaped, got: ${JSON.stringify(harness.killed)}`);
    assert.ok(!harness.killed.includes(HOST_MCP), 'live-session MCP server must never be touched');
    assert.ok(!harness.killed.includes(HOST), 'live session host must never be touched');
  });

  it('pid-reuse impostor untouched: a shape-matched process created before the run is never reaped', async () => {
    const stubPath = await writeOkStub('reapimpostor', 'MARKER_REAP_IMPOSTOR');
    const harness = installSweepHarness(root => {
      const snap = new Map<number, ProcessRecord>();
      // Windows ParentProcessId is immutable: this process recorded the dead
      // worker's pid as its parent, but it was created LONG before this run
      // spawned — a pid-reuse impostor, not a descendant (AI-328).
      snap.set(IMPOSTOR, rec(root, 'cmd /c pa mcp serve', Date.now() - 60_000));
      return snap;
    });

    const result = await executeWorker(makeWorker('reapimpostor', stubPath), 'test prompt', { timeout: 10, suppressExitAlert: true });
    assert.equal(result.success, true, `stub must succeed, got: ${JSON.stringify(result)}`);

    assert.deepEqual(harness.killed, [], `impostor must never be taskkilled, got: ${JSON.stringify(harness.killed)}`);

    const row = await readSpawnExitedRow(tempDir, 'reapimpostor');
    assert.ok(!('reapedDescendants' in row), `a sweep that kills nothing must add no field, row: ${JSON.stringify(row)}`);
  });

  it('pure target computation: empty snapshot reaps nothing; shape-descendant roots collapse to the topmost verified pid', () => {
    assert.deepEqual(reapNaturalExitMcpTargets(new Map(), W, Date.now() - 5_000), []);

    const notBefore = Date.now() - 1_000;
    const snap = new Map<number, ProcessRecord>();
    snap.set(C, rec(W, 'cmd /c jev-browser-wingman mcp', Date.now()));
    snap.set(N, rec(C, 'node mcp-server.js', Date.now()));
    assert.deepEqual(reapNaturalExitMcpTargets(snap, W, notBefore), [C],
      'the plain node child must ride the shaped root (one taskkill /T), so only the root is returned');

    // A shape-matched pid whose parent is a live FOREIGN pid (in-snapshot,
    // outside the family) must be excluded even while a legitimate family
    // orphan is still returned — the ancestry rule does the discriminating.
    const foreignLive = 910_040;
    const plainOrphan = 910_041;
    const snapForeign = new Map<number, ProcessRecord>();
    snapForeign.set(foreignLive, rec(4, 'cmd /c pa mcp serve', Date.now()));
    snapForeign.set(plainOrphan, rec(W, 'node plain-orphan.js', Date.now()));
    assert.deepEqual(reapNaturalExitMcpTargets(snapForeign, W, notBefore), [],
      'a plain-cmdline family orphan with no shaped ancestor is not a target — only the shape-matched foreign pid exists, and it must stay excluded');
  });

  it('settlement race: a kill timer due during the sweep await cannot steal a clean close', async () => {
    const stubPath = await writeOkStub('reaprace', 'MARKER_REAP_RACE');
    const harness = installSweepHarness(root => {
      const snap = new Map<number, ProcessRecord>();
      snap.set(C, rec(root, 'cmd /c pa mcp serve', Date.now()));
      return snap;
    }, 6_000);

    // timeout: 4 arms the max timer at 4s — DURING the 6s sweep await, which
    // starts when the stub closes (~1s). Before the disarm-at-close fix,
    // onMaxTimeout fired in that window with `resolved` still false and
    // killWithMessage settled done() first, scoring a clean exit as an
    // absolute-timeout kill (cooldown ladder + failover react to the phantom).
    const result = await executeWorker(makeWorker('reaprace', stubPath), 'test prompt', { timeout: 4, suppressExitAlert: true });
    assert.equal(result.success, true, `a clean exit must keep its own settlement despite the timer window, got: ${JSON.stringify(result)}`);
    assert.deepEqual(harness.killed, [C], 'the sweep itself must still run and reap the verified root');
  });
});
