// Model-concurrency slot reaper: liveness + staleness contract, plus its
// maintenance-job wrapper (model-slot-reap, 2026-12-06).
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir as fspMkdir,
  readFile as fspReadFile,
  rename as fspRename,
  rm as fspRm,
  stat as fspStat,
  writeFile as fspWriteFile,
} from 'node:fs/promises';
import {
  claimModelSlot,
  reapStaleModelSlots,
  releaseModelSlotAsync,
  _setDepsForTest,
  _resetForTest,
} from '../src/lib/model-concurrency.js';
import { findJob } from '../src/lib/maintenance/registry.js';

const ORIGINAL_ENV = { ...process.env };

function cleanEnv(): void {
  for (const k of ['PA_MODEL_CAP_STALE_SLOT_MS', 'PA_MODEL_CONCURRENCY', 'PA_HOME']) {
    delete process.env[k];
  }
}

beforeEach(() => {
  cleanEnv();
  _resetForTest();
});

afterEach(() => {
  cleanEnv();
  _resetForTest();
  for (const k of Object.keys(process.env)) {
    if (!ORIGINAL_ENV.hasOwnProperty(k)) delete process.env[k];
  }
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) process.env[k] = v;
});

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), 'pa-model-slot-reap-'));
}

function slotsDir(home: string): string {
  return join(home, 'model-concurrency-slots');
}

/** Seed one slot dir shaped exactly like a live claim (pid + epoch-SECONDS ts). */
function seedSlot(home: string, name: string, opts: { pid?: number; tsSecs?: number; mtimeMs?: number }): string {
  const dir = join(slotsDir(home), name);
  mkdirSync(dir, { recursive: true });
  if (opts.pid !== undefined) writeFileSync(join(dir, 'pid'), String(opts.pid));
  if (opts.tsSecs !== undefined) writeFileSync(join(dir, 'ts'), String(opts.tsSecs));
  if (opts.mtimeMs !== undefined) utimesSync(dir, new Date(opts.mtimeMs), new Date(opts.mtimeMs));
  return dir;
}

/** A genuinely DEAD pid: spawn a child, wait for its exit, reuse its pid. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(child, 'exit');
  return child.pid!;
}

describe('reapStaleModelSlots', () => {
  it('(a) dead pid + stale ts -> reaped, by NAME not path', async () => {
    const home = makeTempHome();
    try {
      const pid = await deadPid();
      const now = 1_800_000_000_000;
      seedSlot(home, 'dead-holder.1', { pid, tsSecs: Math.floor((now - 700_000) / 1000) });
      const reaped = await reapStaleModelSlots({ nowMs: now, home });
      assert.deepEqual(reaped, ['dead-holder.1']);
      assert.equal(existsSync(join(slotsDir(home), 'dead-holder.1')), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('(b) alive pid (this process) + fresh ts -> kept', async () => {
    const home = makeTempHome();
    try {
      const now = 1_800_000_000_000;
      seedSlot(home, 'live-holder.1', { pid: process.pid, tsSecs: Math.floor(now / 1000) });
      const reaped = await reapStaleModelSlots({ nowMs: now, home });
      assert.deepEqual(reaped, []);
      assert.equal(existsSync(join(slotsDir(home), 'live-holder.1')), true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('(c) dead pid + FRESH ts -> kept (staleness guards the pid race)', async () => {
    const home = makeTempHome();
    try {
      const pid = await deadPid();
      const now = 1_800_000_000_000;
      seedSlot(home, 'pid-reused.1', { pid, tsSecs: Math.floor(now / 1000) });
      const reaped = await reapStaleModelSlots({ nowMs: now, home });
      assert.deepEqual(reaped, []);
      assert.equal(existsSync(join(slotsDir(home), 'pid-reused.1')), true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('(d) missing pid file + old dir mtime -> reaped via the mtime fallback', async () => {
    const home = makeTempHome();
    try {
      const now = 1_800_000_000_000;
      seedSlot(home, 'pid-less.2', { mtimeMs: now - 700_000 });
      const reaped = await reapStaleModelSlots({ nowMs: now, home });
      assert.deepEqual(reaped, ['pid-less.2']);
      assert.equal(existsSync(join(slotsDir(home), 'pid-less.2')), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('(e) a healthy claimed dir with a heartbeat-fresh ts -> kept', async () => {
    const home = makeTempHome();
    const claim = await claimModelSlot('healthy-slot', { writer: 'test', waitMs: 1000, home, heartbeat: true });
    try {
      assert.ok(claim !== null);
      const reaped = await reapStaleModelSlots({ nowMs: Date.now(), home });
      assert.deepEqual(reaped, []);
      assert.equal(existsSync(claim!.dir), true);
    } finally {
      if (claim) await releaseModelSlotAsync(claim);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('NEGATIVE CONTROL: isAlive: () => true on the (a) fixture reaps NOTHING', async () => {
    const home = makeTempHome();
    try {
      // The SAME fixture where the default liveness reaps (case (a)).
      const pid = await deadPid();
      const now = 1_800_000_000_000;
      seedSlot(home, 'dead-holder.1', { pid, tsSecs: Math.floor((now - 700_000) / 1000) });
      const reaped = await reapStaleModelSlots({ nowMs: now, home, isAlive: () => true });
      assert.deepEqual(reaped, [], 'liveness forced alive must suppress the reap');
      assert.equal(existsSync(join(slotsDir(home), 'dead-holder.1')), true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a missing slots dir is a silent no-op []', async () => {
    const home = makeTempHome();
    try {
      assert.deepEqual(await reapStaleModelSlots({ nowMs: Date.now(), home }), []);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('non-directory entries are never touched', async () => {
    const home = makeTempHome();
    try {
      mkdirSync(slotsDir(home), { recursive: true });
      writeFileSync(join(slotsDir(home), 'stray.txt'), 'not a slot');
      const reaped = await reapStaleModelSlots({ nowMs: 1_800_000_000_000, home });
      assert.deepEqual(reaped, []);
      assert.equal(existsSync(join(slotsDir(home), 'stray.txt')), true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('claim-path dead-holder self-heal (2026-12-07 incident)', () => {
  const CAP = 3; // the default cap for a tag with no operator/learned row

  /** Occupy ALL cap slots of a tag with one holder pid and fresh ts files —
   *  the restart-orphan shape: every slot's holder is gone but each `ts` is
   *  heartbeat-fresh, so the stale window alone would starve the tag. */
  async function seedAllSlots(home: string, pid: number): Promise<void> {
    for (let k = 1; k <= CAP; k++) {
      const dir = join(slotsDir(home), `proof-tag.${k}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'pid'), String(pid));
      writeFileSync(join(dir, 'ts'), String(Math.floor(Date.now() / 1000)));
      writeFileSync(join(dir, 'writer'), 'restarted-server');
    }
  }

  it('a dead holder + fresh ts is reaped inline and the claim retries', async () => {
    const home = makeTempHome();
    try {
      await seedAllSlots(home, await deadPid());
      const claim = await claimModelSlot('proof-tag', { writer: 'proof', waitMs: 2000, home });
      assert.ok(claim !== null, 'a restart-orphaned claim must not starve the tag');
      assert.equal(claim.dir, join(slotsDir(home), 'proof-tag.1'), 'the first slot is freed for the claimer');
      assert.equal(readFileSync(join(claim.dir, 'pid'), 'utf8'), String(process.pid));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a MID-CREATION dir (no pid, fresh mtime) is HELD, never reaped (D1, 2026-12-07)', async () => {
    const home = makeTempHome();
    try {
      // Stand-in for a claimant between its mkdir and its pid write: the dir
      // exists with NO pid. Reaping it lets two claimants return claims on
      // one slot (the claimant's pending pid write lands in the reaper's
      // re-created dir).
      for (let k = 1; k <= CAP; k++) {
        const dir = join(slotsDir(home), `proof-tag.${k}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'ts'), String(Math.floor(Date.now() / 1000)));
      }
      const claim = await claimModelSlot('proof-tag', { writer: 'proof', waitMs: 400, home });
      assert.equal(claim, null, 'a dir that may be mid-creation must be held, not reaped');
      const dir = join(slotsDir(home), 'proof-tag.1');
      assert.equal(existsSync(dir), true, 'the mid-creation dir survived');
      assert.equal(existsSync(join(dir, 'pid')), false, 'its pid write is still pending — no pid file appeared');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a no-pid orphan past the creation grace (old mtime) is reclaimed', async () => {
    const home = makeTempHome();
    try {
      // Same shape, but demonstrably NOT mid-creation: the dir mtime is
      // older than CLAIM_CREATION_GRACE_MS (30 s) and the pid never appeared.
      for (let k = 1; k <= CAP; k++) {
        const dir = join(slotsDir(home), `proof-tag.${k}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'ts'), String(Math.floor(Date.now() / 1000)));
        const old = new Date(Date.now() - 60_000);
        utimesSync(dir, old, old);
      }
      const claim = await claimModelSlot('proof-tag', { writer: 'proof', waitMs: 2000, home });
      assert.ok(claim !== null, 'an abandoned mid-creation orphan must not wedge the tag');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('CONTROL: all slots held by a LIVE pid + fresh ts stay held', async () => {
    const home = makeTempHome();
    try {
      await seedAllSlots(home, process.pid);
      const claim = await claimModelSlot('proof-tag', { writer: 'proof', waitMs: 400, home });
      assert.equal(claim, null, 'live holders must keep the stale-window behaviour untouched');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// WP2e (2026-12-07): closure of the verifier-accepted residual — two reapers
// authorized on the same dead dir could serialize as B.re-read(dead) →
// [X: rename, rm, mkdir, pid-write] → B.rename, so B's rename moved X's LIVE
// fresh dir away and both held one slot. The closure is the staging-dir-then-
// rename creation idiom (a claim is built COMPLETE in a unique `.staging`
// sibling and atomically renamed onto the final path — a dir observable at the
// final path always carries a readable pid) PLUS move-verify reaping (a reaper
// renames the dir to its own `.reaping` sibling and re-checks the holder pid AT
// THE MOVED PATH before destroying it — a pid that turned up ALIVE at the moved
// path means the dir was replaced by a fresh claim inside the read→rename gap,
// and the reaper restores it instead of rm-ing it). Rename semantics these
// tests rely on (verified empirically on POSIX; Windows is stricter): onto an
// ABSENT path the rename is atomic and exclusive; onto a NON-EMPTY dir it
// fails ENOTEMPTY (a clean loss); onto an EMPTY dir POSIX silently replaces —
// so no code path ever renames onto an existing path, and the mkdir-exclusivity
// that makes the claim exclusive lives on the unique staging name.
describe('staging-rename claim creation + move-verify reaping (WP2e)', () => {
  let actorSeq = 0;

  /** Emulate a concurrent claimant of the FIXED binary: complete staging dir
   *  (pid → ts → writer), atomic rename onto the final slot path. */
  async function actorStageClaim(dir: string, writer: string): Promise<void> {
    const staging = `${dir}.actor${actorSeq++}.staging`;
    await fspMkdir(staging);
    await fspWriteFile(join(staging, 'pid'), String(process.pid));
    await fspWriteFile(join(staging, 'ts'), String(Math.floor(Date.now() / 1000)));
    await fspWriteFile(join(staging, 'writer'), writer);
    await fspRename(staging, dir);
  }

  /** Fire `actor` right AFTER the `n`th deps.readFile of `<dir>/pid` (the real
   *  content is still returned to the caller) — the deterministic stand-in for
   *  a concurrent actor acting INSIDE the caller's read→act gap. */
  function armActorOnPidRead(dir: string, n: number, actor: () => Promise<void>): void {
    let reads = 0;
    _setDepsForTest({
      readFile: async (p: string) => {
        let out: string | null;
        try { out = await fspReadFile(p, 'utf8'); } catch { out = null; }
        if (p === join(dir, 'pid') && ++reads === n) await actor();
        return out;
      },
    });
  }

  /** Same, keyed on the `n`th deps.stat of `dir` (for reaper TOCTOU gaps that
   *  end in a stat fallback rather than a pid re-read). */
  function armActorOnDirStat(dir: string, n: number, actor: () => Promise<void>): void {
    let stats = 0;
    _setDepsForTest({
      stat: async (p: string) => {
        let out: { mtimeMs: number } | null;
        try { out = { mtimeMs: (await fspStat(p)).mtimeMs }; } catch { out = null; }
        if (p === dir && ++stats === n) await actor();
        return out;
      },
    });
  }

  function assertNoReapSiblings(home: string): void {
    const leftovers = readdirSync(slotsDir(home)).filter((n) => n.includes('.reaping') || n.includes('.staging'));
    assert.deepEqual(leftovers, [], 'no .reaping/.staging siblings may survive a settled race');
  }

  it('two claimants race for one freed slot — exactly one claim lands', async () => {
    const home = makeTempHome();
    try {
      process.env.PA_MODEL_CAP_DEFAULT = '1';
      const a = await claimModelSlot('race-free', { writer: 'first', waitMs: 1000, home });
      assert.ok(a !== null);
      await releaseModelSlotAsync(a);
      const [c1, c2] = await Promise.all([
        claimModelSlot('race-free', { writer: 'first', waitMs: 2000, home }),
        claimModelSlot('race-free', { writer: 'second', waitMs: 2000, home }),
      ]);
      const winner = c1 ?? c2;
      assert.ok(winner !== null, 'one of the two claimants must win the freed slot');
      assert.ok(!(c1 !== null && c2 !== null), 'cap 1: both claimants must never hold the slot');
      assert.equal(winner.dir, join(slotsDir(home), 'race-free.1'));
      assert.equal(readFileSync(join(winner.dir, 'pid'), 'utf8'), String(process.pid));
      assert.ok(['first', 'second'].includes(readFileSync(join(winner.dir, 'writer'), 'utf8')));
      assertNoReapSiblings(home);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // THE RESIDUAL, RED on the committed ab9f0049 code: claimant B re-reads the
  // dead pid, reaper X completes its full re-claim INSIDE that gap, and B's
  // rename then moves X's LIVE dir away. The claimant must not double-book a
  // claimant whose staging rename already landed in its read→rename gap.
  it('two reapers on one dead dir: the loser must not move the winner\'s fresh claim', async () => {
    const home = makeTempHome();
    try {
      process.env.PA_MODEL_CAP_DEFAULT = '1';
      const dir = join(slotsDir(home), 'race-tag.1');
      mkdirSync(slotsDir(home), { recursive: true });
      mkdirSync(dir);
      writeFileSync(join(dir, 'pid'), String(await deadPid()));
      writeFileSync(join(dir, 'ts'), String(Math.floor(Date.now() / 1000)));
      // Arm on the claimant's SECOND pid read — the TOCTOU re-read that
      // authorizes its rename. Inside that gap, reaper X reaps the dead dir
      // and its claim lands complete at the final path.
      armActorOnPidRead(dir, 2, async () => {
        const xr = `${dir}.x.reaping`;
        await fspRename(dir, xr);
        await fspRm(xr, { recursive: true, force: true });
        await actorStageClaim(dir, 'reaper-X');
      });
      const claim = await claimModelSlot('race-tag', { writer: 'claimant-B', waitMs: 1500, home });
      assert.equal(claim, null, 'claimant B must not double-book reaper X, whose claim landed in B\'s read->rename gap');
      assert.equal(readFileSync(join(dir, 'writer'), 'utf8'), 'reaper-X', 'X\'s claim survives intact at the final path');
      assert.equal(readFileSync(join(dir, 'pid'), 'utf8'), String(process.pid));
      assertNoReapSiblings(home);
    } finally {
      _resetForTest();
      rmSync(home, { recursive: true, force: true });
    }
  });

  // RED on the committed code: the background reaper's authorization ends in a
  // stat-fallback TOCTOU (no ts file → dir mtime), so a REAPER-CLAIMANT (move
  // the dead dir away, rm it, staging-claim onto the vacated path — the only
  // way a live claim can appear in that gap, since claimants never rename onto
  // an occupied path) gets its LIVE dir renamed away and rm'd — the claimant
  // phantom-holds while the slot is free for the next claimant.
  it('background reaper vs reaper-claimant landing in its gap: live claim restored, never destroyed', async () => {
    const home = makeTempHome();
    try {
      process.env.PA_MODEL_CAP_DEFAULT = '1';
      const dir = join(slotsDir(home), 'race-tag.1');
      mkdirSync(slotsDir(home), { recursive: true });
      mkdirSync(dir);
      writeFileSync(join(dir, 'pid'), String(await deadPid()));
      const old = new Date(Date.now() - 700_000); // stale: past the 10 min window
      utimesSync(dir, old, old);
      // Arm on the reaper's SECOND stat(dir) — the freshTouch fallback that is
      // the last check before its rename. Inside that gap the reaper-claimant
      // reaps the same dead dir and its claim lands at the vacated path.
      armActorOnDirStat(dir, 2, async () => {
        const xr = `${dir}.x.reaping`;
        await fspRename(dir, xr);
        await fspRm(xr, { recursive: true, force: true });
        await actorStageClaim(dir, 'reaper-X');
      });
      const reaped = await reapStaleModelSlots({ nowMs: Date.now(), home });
      assert.deepEqual(reaped, [], 'a claim that landed in the reaper\'s gap must not be reaped');
      assert.equal(readFileSync(join(dir, 'writer'), 'utf8'), 'reaper-X', 'the live claim is restored intact at the final path');
      assert.equal(readFileSync(join(dir, 'pid'), 'utf8'), String(process.pid));
      assertNoReapSiblings(home);
    } finally {
      _resetForTest();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('claimant vs background reaper on the same dead dir — exactly one holder, both settle', async () => {
    const home = makeTempHome();
    try {
      process.env.PA_MODEL_CAP_DEFAULT = '1';
      const dir = join(slotsDir(home), 'race-tag.1');
      mkdirSync(slotsDir(home), { recursive: true });
      mkdirSync(dir);
      writeFileSync(join(dir, 'pid'), String(await deadPid()));
      const old = new Date(Date.now() - 700_000);
      utimesSync(dir, old, old);
      let reaped: string[] = [];
      // The background reaper runs inside the claimant's read→rename gap.
      armActorOnPidRead(dir, 2, async () => {
        reaped = await reapStaleModelSlots({ nowMs: Date.now(), home });
      });
      const claim = await claimModelSlot('race-tag', { writer: 'claimant-C', waitMs: 2000, home });
      assert.deepEqual(reaped, ['race-tag.1'], 'the reaper reaps the dead dir it moved');
      assert.ok(claim !== null, 'the claimant still lands the freed slot');
      assert.equal(claim.dir, dir);
      assert.equal(readFileSync(join(claim.dir, 'pid'), 'utf8'), String(process.pid));
      assert.equal(readFileSync(join(claim.dir, 'writer'), 'utf8'), 'claimant-C');
      assertNoReapSiblings(home);
    } finally {
      _resetForTest();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('staging siblings never wedge the reaper: a crashed one is collected, a live one untouched', async () => {
    const home = makeTempHome();
    try {
      mkdirSync(slotsDir(home), { recursive: true });
      // A claimant killed between mkdir(staging) and its pid write.
      const zombie = join(slotsDir(home), 'zombie.1.crash.staging');
      await fspMkdir(zombie);
      await fspWriteFile(join(zombie, 'pid'), String(await deadPid()));
      const old = new Date(Date.now() - 700_000);
      utimesSync(zombie, old, old);
      // A claimant mid-staging RIGHT NOW: pid already written, still staging.
      const liveStaging = join(slotsDir(home), 'live.1.active.staging');
      await fspMkdir(liveStaging);
      await fspWriteFile(join(liveStaging, 'pid'), String(process.pid));
      const reaped = await reapStaleModelSlots({ nowMs: Date.now(), home });
      assert.equal(existsSync(zombie), false, 'the crashed staging orphan is collected');
      assert.equal(existsSync(liveStaging), true, 'a live staging dir is never reaped');
      assert.ok(!reaped.some((n) => n.includes('active.staging')));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('model-slot-reap maintenance job', () => {
  it('run() counts reaped slot dirs over a temp PA_HOME', async () => {
    const job = findJob('model-slot-reap');
    assert.ok(job, 'model-slot-reap should be registered');
    const home = makeTempHome();
    const prevPaHome = process.env.PA_HOME;
    process.env.PA_HOME = home;
    try {
      const pid = await deadPid();
      const now = 1_800_000_000_000;
      seedSlot(home, 'dead-holder.1', { pid, tsSecs: Math.floor((now - 700_000) / 1000) });
      seedSlot(home, 'live-holder.1', { pid: process.pid, tsSecs: Math.floor(now / 1000) });
      const r = await job!.run({ now, everyMs: 300_000 });
      assert.equal(r.touched, 1, 'exactly the dead+stale slot is reaped');
      assert.equal(existsSync(join(slotsDir(home), 'dead-holder.1')), false);
      assert.equal(existsSync(join(slotsDir(home), 'live-holder.1')), true);
      const second = await job!.run({ now, everyMs: 300_000 });
      assert.equal(second.touched, 0, 'a repeated pass touches nothing');
    } finally {
      if (prevPaHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prevPaHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('run() is a silent no-op when the slots dir does not exist', async () => {
    const job = findJob('model-slot-reap');
    const home = makeTempHome();
    const prevPaHome = process.env.PA_HOME;
    process.env.PA_HOME = home;
    try {
      const r = await job!.run({ now: Date.now(), everyMs: 300_000 });
      assert.equal(r.touched, 0);
    } finally {
      if (prevPaHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prevPaHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
