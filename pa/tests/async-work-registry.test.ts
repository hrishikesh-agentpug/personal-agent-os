// WP-1 of the async-work-visibility SPEC (2026-10-28): `readLiveAsyncWork`,
// the ONE queryable registry of live async work. Every fixture is written in
// the lane writer's exact `printf` format (§2.1) to the exact filename
// `writerForDispatch('lane-<laneId>')` resolves to (`dispatch-lane-<laneId>`,
// §3.3 Option A) — the reader and the writer must agree on both.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, utimes } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import type { AsyncWorkRow, LiveOwnerDeps } from '../src/lib/observations.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
/** A pid that is not alive — the same fixture pid `observations.test.ts` uses. */
const DEAD_PID = 99999998;
/** §4.1's render-time staleness derivation: the registry exposes
 *  `lastTransitionAt`, the consumers apply the 15 min threshold (§3.4: 3× the
 *  5 min heartbeat). */
const ASYNC_ROW_STALE_MS = 15 * MIN;

/** A `running` line 20 min old with no heartbeat is what a stalled row looks
 *  like to the consumers; a 5 min heartbeat keeps it fresh. */
function isStalled(row: AsyncWorkRow, now: number): boolean {
  return row.live && now - Date.parse(row.lastTransitionAt) > ASYNC_ROW_STALE_MS;
}

/** A row the fixture guarantees exists — narrows away the `undefined`. */
function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`fixture produced no row for ${what}`);
  return value;
}

describe('readLiveAsyncWork', () => {
  let dir: string;
  let repoSlug: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    // The reader rides `readObserved`, which drops records whose `repo` differs
    // from THIS checkout's slug — so the fixture must carry this checkout's
    // slug, computed exactly as `appendObservation` computes it.
    const { busRepoSlug } = await import('../src/lib/observations.js');
    const { repoRootFromModule } = await import('../src/lib/git-root.js');
    repoSlug = busRepoSlug(await repoRootFromModule(__filename));
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  /** One line exactly as §2.1's `async_emit` printf emits it. */
  function laneLine(laneId: string, note: string, pid: number, ts: string): string {
    return (
      `{"ts":"${ts}","kind":"observed","source":"window","provider":"lane","session":"lane:${laneId}",` +
      `"repo":"${repoSlug}","pid":${pid},"dispatchId":"lane-${laneId}","note":"${note}",` +
      `"paths":["@dispatch:lane-${laneId}"]}\n`
    );
  }

  async function writeLaneFile(laneId: string, lines: string[]): Promise<string> {
    const { observationFilePath, writerForDispatch } = await import('../src/lib/observations.js');
    await mkdir(join(dir, 'observations'), { recursive: true });
    const file = observationFilePath(writerForDispatch(`lane-${laneId}`));
    await writeFile(file, lines.join(''), 'utf8');
    return file;
  }

  async function read(now: number, opts?: { windowMs?: number; deps?: LiveOwnerDeps }) {
    const { readLiveAsyncWork } = await import('../src/lib/observations.js');
    return readLiveAsyncWork(now, opts);
  }

  it('reads a live lane row: state, taskId, brief, startedAt, lastTransitionAt, pid, live', async () => {
    const now = Date.now();
    const startedTs = new Date(now - 10 * MIN).toISOString();
    const runningTs = new Date(now - 5 * MIN).toISOString();
    await writeLaneFile('01-lane-filelock', [
      laneLine('01-lane-filelock', 'started', process.pid, startedTs),
      laneLine('01-lane-filelock', 'running:vi-abcdef123456:14-transcription-resilience', process.pid, runningTs),
    ]);

    const rows = await read(now);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.laneId, '01-lane-filelock');
    assert.equal(row.state, 'running');
    assert.equal(row.taskId, 'vi-abcdef123456');
    assert.equal(row.brief, '14-transcription-resilience');
    assert.equal(row.startedAt, startedTs);
    assert.equal(row.lastTransitionAt, runningTs);
    assert.equal(row.pid, process.pid);
    assert.equal(row.live, true);
    assert.equal(row.note, 'running:vi-abcdef123456:14-transcription-resilience');
  });

  // -------------------------------------------------------------------------
  // CAN-FAIL PROOF (the spec names this one): the dead-lane detector must
  // discriminate. Identical fixture, one field differs — the pid.
  // -------------------------------------------------------------------------
  it('CAN-FAIL: a `running` line with a DEAD pid reads live:false; the same line with a LIVE pid reads live:true', async () => {
    const now = Date.now();
    const ts = new Date(now - MIN).toISOString();
    const file = await writeLaneFile('dead-lane', [laneLine('dead-lane', 'running:vi-deadbeef0000:07-brief', DEAD_PID, ts)]);

    const dead = (await read(now))[0];
    console.log(`CAN-FAIL  pid=${DEAD_PID} (dead) → live=${dead.live} state=${dead.state}`);
    assert.equal(dead.live, false, 'KNOWN-BAD witness: a dead pid must read live:false');

    // Mutate ONLY the pid, to this test process's own (live) pid.
    await writeFile(file, laneLine('dead-lane', 'running:vi-deadbeef0000:07-brief', process.pid, ts), 'utf8');

    const live = (await read(now))[0];
    console.log(`CAN-FAIL  pid=${process.pid} (live) → live=${live.live} state=${live.state}`);
    assert.equal(live.live, true, 'the same row with a live pid must read live:true');
    assert.equal(live.state, 'running');
  });

  it('a lane whose dispatch file mtime is >6 h old reads live:false (real file, widened window)', async () => {
    const now = Date.now();
    const old = new Date(now - 7 * HOUR).toISOString();
    const file = await writeLaneFile('stale-lane', [
      laneLine('stale-lane', 'started', process.pid, old),
      laneLine('stale-lane', 'running:vi-111122223333:03-brief', process.pid, old),
    ]);
    await utimes(file, new Date(now - 7 * HOUR), new Date(now - 7 * HOUR));

    const rows = await read(now, { windowMs: 8 * HOUR });
    assert.equal(rows.length, 1, 'the row is still discoverable inside the widened scan window');
    assert.equal(rows[0].state, 'running');
    assert.equal(rows[0].live, false, 'DISPATCH_FILE_STALE_MS (6 h) backstop: a 7 h-old file is not live');
  });

  it('a live pid does not rescue a >6 h-old dispatch file (statFn seam)', async () => {
    const now = Date.now();
    const ts = new Date(now - MIN).toISOString();
    await writeLaneFile('stale-stat', [laneLine('stale-stat', 'running', process.pid, ts)]);

    const fresh = await read(now);
    assert.equal(fresh[0].live, true, 'control: the same fixture with a real fresh file reads live');

    const stale = await read(now, { deps: { statFn: async () => ({ mtimeMs: now - 7 * HOUR }) } });
    assert.equal(stale[0].live, false, 'mtime 7 h old → live:false even though the pid is alive');
  });

  it('a lane launched without LANE_TASK_ID parses the empty middle field (`running::<brief>`)', async () => {
    const now = Date.now();
    await writeLaneFile('bare-lane', [
      laneLine('bare-lane', 'started', process.pid, new Date(now - 10 * MIN).toISOString()),
      laneLine('bare-lane', 'running::14-transcription-resilience', process.pid, new Date(now - MIN).toISOString()),
    ]);

    const row = (await read(now))[0];
    assert.equal(row.state, 'running');
    assert.equal(row.taskId, null, 'no LANE_TASK_ID → taskId null');
    assert.equal(row.brief, '14-transcription-resilience', 'the brief survives the empty task field');
  });

  it('parses every state-token shape: bare, full, bare-lane, escalate/halt sub-tokens, terminal', async () => {
    const now = Date.now();
    const ts = new Date(now - MIN).toISOString();
    const cases: Array<[string, string, string | null, string | null]> = [
      // note, expected state, expected taskId, expected brief
      ['started', 'started', null, null],
      ['running:vi-abcdef123456:14-brief', 'running', 'vi-abcdef123456', '14-brief'],
      ['blocked::07-brief', 'blocked', null, '07-brief'],
      ['failed:escalate:14-brief', 'failed', null, '14-brief'],
      ['failed:halt:14-brief', 'failed', null, '14-brief'],
      ['failed:halt', 'failed', null, null],
      ['done:vi-abcdef123456', 'done', 'vi-abcdef123456', null],
      ['escalated', 'escalated', null, null],
    ];
    for (const [i, c] of cases.entries()) {
      await writeLaneFile(`lane-${i}`, [laneLine(`lane-${i}`, c[0], process.pid, ts)]);
    }

    const rows = await read(now);
    assert.equal(rows.length, cases.length);
    const byLane = new Map(rows.map((r) => [r.laneId, r]));
    for (const [i, c] of cases.entries()) {
      const row = must(byLane.get(`lane-${i}`), `lane-${i} (note "${c[0]}")`);
      assert.equal(row.state, c[1], `state of "${c[0]}"`);
      assert.equal(row.taskId, c[2], `taskId of "${c[0]}"`);
      assert.equal(row.brief, c[3], `brief of "${c[0]}"`);
      assert.equal(row.note, c[0], 'the raw note is carried verbatim for the escalation router (§5.2)');
    }
    // §5.2's distinction survives: same state, different sub-token.
    const escalated = must(byLane.get('lane-3'), 'lane-3');
    const halted = must(byLane.get('lane-4'), 'lane-4');
    assert.equal(escalated.state, halted.state);
    assert.match(escalated.note, /escalate/);
    assert.match(halted.note, /halt/);
  });

  it('a line whose note carries no state token is ignored; a lane with no parseable line produces no row', async () => {
    const now = Date.now();
    await writeLaneFile('junk-lane', [
      laneLine('junk-lane', 'this-is-not-a-state', process.pid, new Date(now - MIN).toISOString()),
    ]);
    assert.equal((await read(now)).length, 0);
  });

  it('ignores records that are not lane records (wrong provider, wrong identity path)', async () => {
    const now = Date.now();
    const ts = new Date(now - MIN).toISOString();
    await mkdir(join(dir, 'observations'), { recursive: true });
    // provider != 'lane' — a dispatch-window worker that happens to use the
    // lane identity path.
    await writeFile(
      join(dir, 'observations', 'dispatch-lane-decoy.jsonl'),
      `{"ts":"${ts}","kind":"observed","source":"window","provider":"claude","session":"dispatch:skill-x","repo":"${repoSlug}","pid":${process.pid},"dispatchId":"lane-decoy","note":"running","paths":["@dispatch:lane-decoy"]}\n`,
      'utf8',
    );
    // provider == 'lane' but a non-lane identity path.
    await writeFile(
      join(dir, 'observations', 'dispatch-lane-decoy2.jsonl'),
      `{"ts":"${ts}","kind":"observed","source":"window","provider":"lane","session":"lane:decoy2","repo":"${repoSlug}","pid":${process.pid},"dispatchId":"lane-decoy2","note":"running","paths":["@dispatch:skill-y"]}\n`,
      'utf8',
    );
    assert.equal((await read(now)).length, 0);
  });

  it('aggregates candidate-level churn into ONE row per lane, with the newest state token', async () => {
    const now = Date.now();
    const at = (min: number) => new Date(now - min * MIN).toISOString();
    await writeLaneFile('churn-lane', [
      laneLine('churn-lane', 'started', process.pid, at(40)),
      laneLine('churn-lane', 'running:vi-abcdef123456:14-brief', process.pid, at(38)),
      laneLine('churn-lane', 'blocked:vi-abcdef123456:14-brief', process.pid, at(30)),
      laneLine('churn-lane', 'running:vi-abcdef123456:14-brief', process.pid, at(25)),
      laneLine('churn-lane', 'done:vi-abcdef123456:14-brief', process.pid, at(10)),
    ]);

    const rows = await read(now);
    assert.equal(rows.length, 1, 'five transitions, one row');
    assert.equal(rows[0].state, 'done');
    assert.equal(rows[0].startedAt, at(40), 'startedAt is the STARTUP line, not the newest one');
    assert.equal(rows[0].lastTransitionAt, at(10));
  });

  it('heartbeat staleness: a 5 min heartbeat keeps lastTransitionAt fresh; 20 min of silence reads stalled', async () => {
    const now = Date.now();
    const at = (min: number) => new Date(now - min * MIN).toISOString();
    // A long build that heartbeats (§3.4): `running` 90 min ago + a heartbeat
    // 2 min ago — the row must NOT read stalled.
    await writeLaneFile('beating-lane', [
      laneLine('beating-lane', 'started', process.pid, at(90)),
      laneLine('beating-lane', 'running:vi-abcdef123456:09-long-build', process.pid, at(90)),
      laneLine('beating-lane', 'running:vi-abcdef123456:09-long-build', process.pid, at(2)),
    ]);
    // The same lane shape with no heartbeat for 20 min.
    await writeLaneFile('silent-lane', [
      laneLine('silent-lane', 'started', process.pid, at(90)),
      laneLine('silent-lane', 'running:vi-abcdef123456:09-long-build', process.pid, at(20)),
    ]);

    const rows = await read(now);
    const byLane = new Map(rows.map((r) => [r.laneId, r]));
    const beating = must(byLane.get('beating-lane'), 'beating-lane');
    const silent = must(byLane.get('silent-lane'), 'silent-lane');
    assert.equal(beating.live, true);
    assert.equal(silent.live, true);
    assert.equal(isStalled(beating, now), false, 'a 5 min heartbeat keeps the row fresh');
    assert.equal(isStalled(silent, now), true, '20 min of silence reads stalled at the 15 min threshold');
    // The control that makes the flag discriminating: same state, same pid,
    // same liveness — only lastTransitionAt differs.
    assert.equal(beating.state, silent.state);
    assert.equal(beating.live, silent.live);
  });

  it('returns one row per lane, newest startedAt first', async () => {
    const now = Date.now();
    const at = (min: number) => new Date(now - min * MIN).toISOString();
    await writeLaneFile('old-lane', [laneLine('old-lane', 'running', process.pid, at(60))]);
    await writeLaneFile('new-lane', [laneLine('new-lane', 'started', process.pid, at(30))]);
    await writeLaneFile('mid-lane', [laneLine('mid-lane', 'started', process.pid, at(45))]);

    const rows = await read(now);
    assert.deepEqual(
      rows.map((r) => r.laneId),
      ['new-lane', 'mid-lane', 'old-lane'],
    );
  });

  // WP-I (2026-11-05): `lastStartedAt` — the NEWEST started-token record in the
  // window, the relaunch witness the adoption dedup reads. `startedAt` stays
  // the oldest in-window record; only a newer `started` line moves this field.
  it('lastStartedAt: the newest started token survives later transitions; a relaunch advances it', async () => {
    const now = Date.now();
    const at = (min: number) => new Date(now - min * MIN).toISOString();
    await writeLaneFile('wpi-lane', [
      laneLine('wpi-lane', 'started', process.pid, at(40)),
      laneLine('wpi-lane', 'running::09-brief.md', process.pid, at(30)),
      laneLine('wpi-lane', 'running::09-brief.md', process.pid, at(2)),
    ]);
    const first = (await read(now))[0];
    assert.equal(first.startedAt, at(40));
    assert.equal(first.lastStartedAt, at(40), 'single started token: both fields agree');

    // Relaunch: a second started token (a new pid, same lane dir).
    await writeLaneFile('wpi-lane', [
      laneLine('wpi-lane', 'started', process.pid, at(40)),
      laneLine('wpi-lane', 'running::09-brief.md', process.pid, at(30)),
      laneLine('wpi-lane', 'started', 424242, at(10)),
      laneLine('wpi-lane', 'running::09-brief.md', 424242, at(2)),
    ]);
    const relaunched = (await read(now))[0];
    assert.equal(relaunched.startedAt, at(40), 'startedAt stays the oldest in-window record');
    assert.equal(relaunched.lastStartedAt, at(10), 'lastStartedAt advances to the NEW started token');

    // A lane with no started record in the window at all.
    await writeLaneFile('wpi-nostart', [
      laneLine('wpi-nostart', 'running::09-brief.md', process.pid, at(5)),
    ]);
    const rows = await read(now);
    const noStart = rows.find((r) => r.laneId === 'wpi-nostart');
    assert.ok(noStart, 'the no-start lane still produces a row');
    assert.equal(noStart.lastStartedAt, null, 'no started record → null (never a relaunch witness)');
  });
});
