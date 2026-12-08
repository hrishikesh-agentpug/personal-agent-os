// Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
import './test-env-guard.js';

// WP1 (2026-11-25): a model-cap slot whose `ts` file is blank, missing or
// unparseable was treated as held FOREVER — a process killed mid-write left a
// truncated `ts` and the model lost that slot permanently (live: agy's main
// model had ZERO usable slots for two days). The fix falls back to file age
// (ts mtime, else the slot dir's mtime) and makes every `ts` write atomic
// (ts.tmp + rename).

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claimModelSlot,
  releaseModelSlot,
  _setDepsForTest,
  _resetForTest,
  type ModelSlotClaim,
} from '../src/lib/model-concurrency.js';

const ORIGINAL_ENV = { ...process.env };

const STALE_MS = 600_000;
// The module reads `deps.clock()` for staleness and liveness bookkeeping; the
// loop between attempts needs a clock that ADVANCES in real time (a frozen
// injected clock would spin forever on the `while (clock < deadline)` guard).
// Offset real time so mtimes can be expressed relative to the same scale.
const CLOCK_OFFSET = 1_700_000_000_000 - Date.now();

function clock(): number {
  return Date.now() + CLOCK_OFFSET;
}

function cleanEnv(): void {
  for (const k of [
    'PA_MODEL_CONCURRENCY',
    'PA_MODEL_CAP_DEFAULT',
    'PA_MODEL_CAP_MAX',
    'PA_MODEL_CAP_WAIT_MS',
    'PA_MODEL_CAP_RAISE_QUIET_MS',
    'PA_MODEL_CAP_RAISE_MIN_RUNS',
    'PA_MODEL_CAP_LEARN_TTL_MS',
    'PA_MODEL_CAP_STALE_SLOT_MS',
    'PA_HOME',
  ]) delete process.env[k];
}

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), 'pa-model-cap-blank-ts-'));
}

function slotPath(home: string, tag: string, k: number): string {
  return join(home, 'model-concurrency-slots', `${tag}.${k}`);
}

/** A fake `stat`: mtimes come straight from the test's map, so staleness is
 *  provable without waiting out real file ages (a path absent from the map
 *  reads as "no such file"). */
function fakeStat(mtimes: Record<string, number>) {
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  const table: Record<string, number> = {};
  for (const [p, ms] of Object.entries(mtimes)) table[norm(p)] = ms;
  return async (p: string): Promise<{ mtimeMs: number } | null> => {
    const ms = table[norm(p)];
    return ms === undefined ? null : { mtimeMs: ms };
  };
}

/** Seed the slot dir exactly as a killed holder leaves it: a `pid`, a `ts`
 *  written by the caller ('' for the truncation case), a `writer`. */
function seedSlot(home: string, tag: string, k: number, tsContent: string | null): string {
  const dir = slotPath(home, tag, k);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pid'), '217495');
  writeFileSync(join(dir, 'writer'), 'killed-worder');
  if (tsContent !== null) writeFileSync(join(dir, 'ts'), tsContent);
  return dir;
}

function slotsTmpFiles(home: string, tag: string, k: number): string[] {
  const dir = slotPath(home, tag, k);
  try {
    return readdirSync(dir).filter((n) => n.includes('.tmp'));
  } catch {
    return [];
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

describe('blank/missing ts reclaim (WP1)', () => {
  // (a) The live defect: a 0-byte `ts` (killed mid-write) with a dead holder
  //     wedged slot 1 forever — the next claim fell through to slot 2.
  it('(a) slot with EMPTY ts and stale ts mtime is reclaimed by the next claim', async () => {
    const home = makeTempHome();
    try {
      const dir = seedSlot(home, 'blank-ts', 1, '');
      // WP2e: the claim probes slot existence with stat(dir) — the fake must
      // map the dir itself, not just the ts file, or the slot reads as absent.
      _setDepsForTest({
        clock,
        stat: fakeStat({ [join(dir, 'ts')]: clock() - STALE_MS - 60_000, [dir]: clock() - STALE_MS - 60_000 }),
      });

      const claim = await claimModelSlot('blank-ts', { writer: 'next', waitMs: 5000, home });
      assert.ok(claim !== null, 'the model must not be wedged by a blank ts');
      assert.equal(claim!.dir, dir, 'slot 1 itself must be reclaimed, not skipped');
      assert.ok(/^\d+$/.test(readFileSync(join(dir, 'ts'), 'utf8').trim()), 'reclaimed slot carries a valid ts');
      assert.equal(readFileSync(join(dir, 'pid'), 'utf8'), String(process.pid), 'reclaimed slot carries the new holder pid');
      releaseModelSlot(claim!);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // (b) A holder killed between the mkdir and the ts write leaves no `ts` at
  //     all — the dir's own mtime is the only evidence of age.
  it('(b) slot with NO ts file falls back to the slot dir mtime', async () => {
    const home = makeTempHome();
    try {
      const dir = seedSlot(home, 'no-ts', 1, null);
      _setDepsForTest({
        clock,
        stat: fakeStat({ [dir]: clock() - STALE_MS - 60_000 }),
      });

      const claim = await claimModelSlot('no-ts', { writer: 'next', waitMs: 5000, home });
      assert.ok(claim !== null, 'a slot with no ts must not be held forever');
      assert.equal(claim!.dir, dir);
      assert.ok(/^\d+$/.test(readFileSync(join(dir, 'ts'), 'utf8').trim()));
      releaseModelSlot(claim!);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // (c) The fallback must not turn a LIVE slot into a reclamable one: a fresh
  //     mtime is still "held". (2026-12-07 WP2d re-anchor: the fixture used a
  //     hardcoded pid that is dead on most machines, which the new dead-holder
  //     rule legitimately reclaims — the invariant here is about a LIVE
  //     holder, so the slot is seeded with this test process's pid.)
  it('(c) slot with EMPTY ts but a FRESH mtime is NOT reclaimed', async () => {
    const home = makeTempHome();
    try {
      process.env.PA_MODEL_CAP_DEFAULT = '1';
      const dir = seedSlot(home, 'fresh-ts', 1, '');
      writeFileSync(join(dir, 'pid'), String(process.pid)); // LIVE holder overrides the seed pid
      _setDepsForTest({
        clock,
        stat: fakeStat({ [join(dir, 'ts')]: clock() - 1_000, [dir]: clock() - 1_000 }),
      });

      const claim = await claimModelSlot('fresh-ts', { writer: 'next', waitMs: 300, home });
      assert.equal(claim, null, 'a fresh slot must still be respected (cap 1, no second slot)');
      assert.equal(readFileSync(join(dir, 'ts'), 'utf8'), '', 'the fresh slot was not rewritten');
      assert.equal(readFileSync(join(dir, 'pid'), 'utf8'), String(process.pid), 'the live holder still owns it');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // (e) WP2d (2026-12-07): a PRESENT, parseable, DEAD pid is never
  //     legitimately held — a server restart orphans every slot its pid
  //     names, and the stale window must not delay the reclaim. The claim
  //     takes slot 1 itself despite the FRESH ts (cap 1 pins which slot).
  it('(e) slot with a DEAD pid pid-file and a FRESH ts IS reclaimed immediately', async () => {
    const home = makeTempHome();
    let dead = 0;
    const victim = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await once(victim, 'exit');
    dead = victim.pid!;
    try {
      process.env.PA_MODEL_CAP_DEFAULT = '1';
      const dir = seedSlot(home, 'dead-holder', 1, '');
      writeFileSync(join(dir, 'pid'), String(dead)); // dead holder overrides the seed pid
      _setDepsForTest({
        clock,
        // WP2e: the dir itself must map too (stat(dir) is the existence probe);
        // fresh — the stale window alone would hold it.
        stat: fakeStat({ [join(dir, 'ts')]: clock() - 1_000, [dir]: clock() - 1_000 }),
      });

      const claim = await claimModelSlot('dead-holder', { writer: 'next', waitMs: 2000, home });
      assert.ok(claim !== null, 'a dead-holder slot must be reclaimed without waiting out the stale window');
      assert.equal(claim!.dir, dir, 'slot 1 itself is freed for the claimer');
      assert.equal(readFileSync(join(dir, 'pid'), 'utf8'), String(process.pid), 'the claimer is the new holder');
      releaseModelSlot(claim!);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // (d) `ts` writes go through ts.tmp + rename, so a kill can never truncate
  //     the real file; the heartbeat keeps re-writing it.
  it('(d) after a claim and a heartbeat ts is a valid integer and no ts.tmp remains', async () => {
    const home = makeTempHome();
    let claim: ModelSlotClaim | null = null;
    try {
      // Short stale window => the heartbeat fires every max(100, 400/4)=100ms.
      process.env.PA_MODEL_CAP_STALE_SLOT_MS = '400';
      _setDepsForTest({ clock });

      claim = await claimModelSlot('hb-ts', { writer: 'hb', waitMs: 2000, home, heartbeat: true });
      assert.ok(claim !== null);
      const before = readFileSync(join(claim!.dir, 'ts'), 'utf8').trim();
      assert.ok(/^\d+$/.test(before), `claim wrote a valid ts, got ${JSON.stringify(before)}`);

      await new Promise((r) => setTimeout(r, 1_200));

      const after = readFileSync(join(claim!.dir, 'ts'), 'utf8').trim();
      assert.ok(/^\d+$/.test(after), `heartbeat left a valid ts, got ${JSON.stringify(after)}`);
      assert.ok(Number(after) >= Number(before), 'the heartbeat never moved ts backwards');
      assert.deepEqual(slotsTmpFiles(home, 'hb-ts', 1), [], 'no ts.tmp left behind');
    } finally {
      if (claim) releaseModelSlot(claim);
      rmSync(home, { recursive: true, force: true });
    }
  });
});
