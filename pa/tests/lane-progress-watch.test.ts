import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import {
  selectStalledLanes,
  newestObservationMs,
  readOpenPromises,
  runLaneProgressWatch,
  defaultCardFn,
  parseLedgerTs,
  laneProgressWatchJob,
  CHECK_STALLED_LANES,
  CHECK_PROMISE_ORPHANS,
  DEFAULT_STALL_MINUTES,
  DEFAULT_OBSERVATION_STALE_MS,
  type LaneProgressWatchDeps,
  type CardRequest,
  type CardExecFn,
} from '../src/lib/maintenance/jobs/lane-progress-watch.js';
import type { TopicLaneStall } from '../src/lib/topic-lane-health.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  delete process.env.PA_LANE_PROGRESS_STALL_MIN;
});

afterEach(async () => {
  delete process.env.PA_LANE_PROGRESS_STALL_MIN;
  await cleanup(tempDir);
});

const NOW = Date.parse('2026-10-14T12:00:00.000Z');

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

function minutes(n: number): number {
  return n * 60_000;
}

/** Minimal tasks fixture — only the columns lane-progress-watch's SELECT names.
 *  Deliberately NOT a copy of the voice-inbox LEDGER_SCHEMA_SQL: this job is a
 *  read-only observer over five columns, so the fixture pins exactly those. */
function seedLedger(
  rows: Array<{
    task_id: string;
    state: string;
    updated_at: string;
    created_at?: string;
    routed_to?: string | null;
    conversation_id?: string;
    request_text?: string;
  }>
): string {
  const dir = join(tempDir, 'voice-inbox');
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'ledger.sqlite');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE tasks (
    task_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL DEFAULT 't',
    state TEXT NOT NULL,
    request_text TEXT NOT NULL DEFAULT '',
    conversation_id TEXT NOT NULL DEFAULT '',
    routed_to TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  const ins = db.prepare(
    `INSERT INTO tasks (task_id, tenant_id, state, request_text, conversation_id, routed_to, created_at, updated_at)
     VALUES (?, 't', ?, ?, ?, ?, ?, ?)`
  );
  for (const r of rows) {
    ins.run(
      r.task_id,
      r.state,
      r.request_text ?? 'do the thing',
      r.conversation_id ?? 'vi-000000000000',
      r.routed_to ?? null,
      r.created_at ?? r.updated_at,
      r.updated_at
    );
  }
  db.close();
  return dbPath;
}

function cardRecorder(): { cards: CardRequest[]; fn: LaneProgressWatchDeps['cardFn'] } {
  const cards: CardRequest[] = [];
  const fn = async (req: CardRequest) => {
    cards.push(req);
    return true;
  };
  return { cards, fn };
}

function ledgerDep(dbPath: string): LaneProgressWatchDeps {
  return {
    ledgerPathFn: () => dbPath,
    // Never let a check fall through to the REAL ~/.claude/open-promises.json
    // (this machine carries an open promise): tests point check 2 at an
    // absent file unless they seed one deliberately.
    openPromisesPathFn: () => join(tempDir, 'open-promises-absent.json'),
  };
}

function writeObservations(entries: Array<{ file: string; lastLine: object }>): string {
  const dir = join(tempDir, 'observations');
  mkdirSync(dir, { recursive: true });
  for (const e of entries) {
    writeFileSync(join(dir, e.file), `${JSON.stringify(e.lastLine)}\n`, 'utf8');
  }
  return dir;
}

function statePath(): string {
  return join(tempDir, 'lane-progress-watch.json');
}

describe('selectStalledLanes', () => {
  it('detects a running task stale past the window and skips fresh / terminal ones', () => {
    const dbPath = seedLedger([
      { task_id: 'vi-stale000001', state: 'running', updated_at: iso(minutes(120)) },
      { task_id: 'vi-fresh000001', state: 'running', updated_at: iso(minutes(5)) },
      { task_id: 'vi-done00000001', state: 'done', updated_at: iso(minutes(120)) },
      { task_id: 'vi-cancelled001', state: 'cancelled', updated_at: iso(minutes(120)) },
      { task_id: 'vi-stalerout01', state: 'routed', updated_at: iso(minutes(90)) },
      { task_id: 'vi-transcribing', state: 'transcribing', updated_at: iso(minutes(50)) },
    ]);
    const stalled = selectStalledLanes(dbPath, NOW, minutes(DEFAULT_STALL_MINUTES));
    assert.deepEqual(
      stalled.map((r) => r.task_id),
      ['vi-stale000001', 'vi-stalerout01', 'vi-transcribing'],
      'ordered oldest-first; fresh and terminal rows never selected'
    );
  });

  it('honors the stall window argument', () => {
    const dbPath = seedLedger([
      { task_id: 'vi-stale000001', state: 'running', updated_at: iso(minutes(120)) },
    ]);
    assert.equal(selectStalledLanes(dbPath, NOW, minutes(150)).length, 0);
    assert.equal(selectStalledLanes(dbPath, NOW, minutes(60)).length, 1);
  });

  it('excludes a task whose destination lane is under the watchdogs own active stall (never fires while a lane watchdog owns it)', () => {
    const dbPath = seedLedger([
      { task_id: 'vi-handled0001', state: 'routed', updated_at: iso(minutes(120)), routed_to: '-1001_7822' },
      { task_id: 'vi-unhandled1', state: 'routed', updated_at: iso(minutes(120)), routed_to: '-1001_42' },
    ]);
    const stall: TopicLaneStall = {
      stalledAt: iso(minutes(10)),
      stage: 'dispatch',
      updateId: 'u1',
    } as unknown as TopicLaneStall;
    const stalled = selectStalledLanes(dbPath, NOW, minutes(DEFAULT_STALL_MINUTES), {
      laneStallFor: (topic) => (topic === '-1001_7822' ? stall : undefined),
    });
    assert.deepEqual(stalled.map((r) => r.task_id), ['vi-unhandled1']);
  });

  it('fails open on a missing ledger', () => {
    assert.deepEqual(
      selectStalledLanes(join(tempDir, 'voice-inbox', 'nope.sqlite'), NOW, minutes(45)),
      []
    );
  });

  it('normalizes live timestamp shapes: microsecond ISO-Z, +00:00 offset and space-separated sqlite rows all compare on time, oldest-first', () => {
    // NOW = 12:00Z, 45-min cutoff = 11:15Z. All three shapes below are stale,
    // in this exact age order — a raw string compare would order them by text,
    // and miss nothing here, so the ORDER is part of the pin.
    const dbPath = seedLedger([
      { task_id: 'vi-spacesep001', state: 'running', updated_at: '2026-10-14 10:07:24' },
      { task_id: 'vi-microz000001', state: 'running', updated_at: '2026-10-14T10:07:11.733139Z' },
      { task_id: 'vi-offsetz00001', state: 'routed', updated_at: '2026-10-14T09:22:24.976819+00:00' },
      { task_id: 'vi-future000001', state: 'running', updated_at: '2026-10-20T00:00:00.000Z' },
    ]);
    const stalled = selectStalledLanes(dbPath, NOW, minutes(DEFAULT_STALL_MINUTES));
    assert.deepEqual(
      stalled.map((r) => r.task_id),
      ['vi-offsetz00001', 'vi-microz000001', 'vi-spacesep001'],
      'stale rows of every shape fire, ordered by real time; a future-dated row never fires'
    );
  });

  it('offset and space-separated rows inside the miss window fire; fresh ones never do (a raw compare misses +HH:MM and matches " "-spaced spuriously)', () => {
    const dbPath = seedLedger([
      // 11:40 +02:00 = 09:40Z — stale (95 min old); raw text compare said "15 > 11" and MISSED it.
      { task_id: 'vi-ist-stale001', state: 'running', updated_at: '2026-10-14T11:40:00.000+02:00' },
      // 14:00 +02:00 = 12:00Z — fresh (0 min old); must never fire.
      { task_id: 'vi-ist-fresh001', state: 'running', updated_at: '2026-10-14T14:00:00.000+02:00' },
      // 11:50Z, 10 min old — fresh; a raw string compare matched it spuriously (" " < "T").
      { task_id: 'vi-spacefresh01', state: 'running', updated_at: '2026-10-14 11:50:00' },
      // Unparseable updated_at yields NULL julianday — excluded, never a false stall.
      { task_id: 'vi-garbage0001', state: 'running', updated_at: 'not-a-timestamp' },
    ]);
    const stalled = selectStalledLanes(dbPath, NOW, minutes(DEFAULT_STALL_MINUTES));
    assert.deepEqual(
      stalled.map((r) => r.task_id),
      ['vi-ist-stale001']
    );
  });
});

describe('newestObservationMs', () => {
  it('takes the max parseable last-line ts across writer files, tolerating corrupt files', () => {
    const dir = join(tempDir, 'observations');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.jsonl'), `${JSON.stringify({ ts: iso(minutes(180)) })}\n`, 'utf8');
    writeFileSync(join(dir, 'b.jsonl'), `not json at all\n${JSON.stringify({ ts: iso(minutes(30)) })}\n`, 'utf8');
    writeFileSync(join(dir, 'c.jsonl'), 'garbage\n', 'utf8');
    const newest = newestObservationMs(dir, NOW);
    assert.ok(newest !== undefined);
    assert.equal(Math.abs(newest - Date.parse(iso(minutes(30)))) < 1000, true);
  });

  it('returns undefined for a missing or empty directory', () => {
    assert.equal(newestObservationMs(join(tempDir, 'observations'), NOW), undefined);
  });
});

describe('readOpenPromises', () => {
  it('reads the {promises: [...]} shape and keeps only status open', () => {
    const p = join(tempDir, 'open-promises.json');
    writeFileSync(
      p,
      JSON.stringify({
        promises: [
          { id: 'p1', status: 'open', armed_via: 'session ledger only' },
          { id: 'p2', status: 'fulfilled', armed_via: 'x' },
          { id: 'p3', status: 'open', armed_via: 'armed via condition-resume card' },
        ],
      }),
      'utf8'
    );
    const open = readOpenPromises(p);
    assert.equal(open.length, 2);
    assert.ok(open.some((e) => e.id === 'p1' && e.unguarded));
    assert.ok(open.some((e) => e.id === 'p3' && !e.unguarded), 'resume-armed promise is guarded');
  });

  it('returns empty for a missing or corrupt file', () => {
    assert.deepEqual(readOpenPromises(join(tempDir, 'absent.json')), []);
    const p = join(tempDir, 'bad.json');
    writeFileSync(p, '{not json', 'utf8');
    assert.deepEqual(readOpenPromises(p), []);
  });

  it('treats an array-armed_via with either marker as guarded', () => {
    const p = join(tempDir, 'open-promises.json');
    writeFileSync(
      p,
      JSON.stringify({
        promises: [
          { id: 'p1', status: 'open', armed_via: ['reminder', 'voice-inbox card'] },
          { id: 'p2', status: 'open', armed_via: [] },
        ],
      }),
      'utf8'
    );
    const open = readOpenPromises(p);
    assert.equal(open[0].unguarded, false);
    assert.equal(open[1].unguarded, true);
  });
});

describe('runLaneProgressWatch', () => {
  it('cards one stalled-lane finding, stamps the state file, and never cards twice the same UTC day', async () => {
    const dbPath = seedLedger([
      { task_id: 'vi-oldest000001', state: 'running', updated_at: iso(minutes(130)) },
      { task_id: 'vi-newer000001', state: 'routed', updated_at: iso(minutes(60)) },
    ]);
    const { cards, fn } = cardRecorder();
    const deps: LaneProgressWatchDeps = { ...ledgerDep(dbPath), cardFn: fn };
    const res1 = await runLaneProgressWatch({ now: NOW, everyMs: 1 }, deps);
    assert.equal(res1.touched, 1);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].title, 'Some background tasks are stalled');
    assert.ok(!cards[0].short.includes('vi-oldest000001'), 'short does not carry the raw task id');
    assert.ok(cards[0].short.includes('2.2'), 'short carries the oldest age in hours');
    const state = JSON.parse(readFileSync(statePath(), 'utf8'));
    assert.equal(state.lastCarded[CHECK_STALLED_LANES], '2026-10-14');

    // Same UTC day: the card fn is NOT invoked at all.
    const { cards: cards2, fn: fn2 } = cardRecorder();
    const res2 = await runLaneProgressWatch({ now: NOW + minutes(30), everyMs: 1 }, {
      ...ledgerDep(dbPath),
      cardFn: fn2,
    });
    assert.equal(res2.touched, 0);
    assert.equal(cards2.length, 0);

    // Next UTC day: it cards again.
    const { cards: cards3, fn: fn3 } = cardRecorder();
    const res3 = await runLaneProgressWatch({ now: NOW + minutes(24 * 60), everyMs: 1 }, {
      ...ledgerDep(dbPath),
      cardFn: fn3,
    });
    assert.equal(res3.touched, 1);
    assert.equal(cards3.length, 1);
  });

  it('a healthy run writes NOTHING anywhere', async () => {
    const dbPath = seedLedger([
      { task_id: 'vi-fresh000001', state: 'running', updated_at: iso(minutes(5)) },
    ]);
    const { cards, fn } = cardRecorder();
    const res = await runLaneProgressWatch({ now: NOW, everyMs: 1 }, {
      ...ledgerDep(dbPath),
      cardFn: fn,
    });
    assert.equal(res.touched, 0);
    assert.equal(cards.length, 0);
    assert.equal(existsSync(statePath()), false, 'no state file on a healthy pass');
  });

  it('PA_LANE_PROGRESS_STALL_MIN widens the window', async () => {
    const dbPath = seedLedger([
      { task_id: 'vi-stale000001', state: 'running', updated_at: iso(minutes(120)) },
    ]);
    process.env.PA_LANE_PROGRESS_STALL_MIN = '180';
    const { cards, fn } = cardRecorder();
    await runLaneProgressWatch({ now: NOW, everyMs: 1 }, { ...ledgerDep(dbPath), cardFn: fn });
    assert.equal(cards.length, 0);
  });

  it('cards an open promise with stale observations; fresh observations or a resume-armed promise never card', async () => {
    const promisesPath = join(tempDir, 'open-promises.json');
    writeFileSync(
      promisesPath,
      JSON.stringify({
        promises: [{ id: 'p1', status: 'open', armed_via: 'ledger only, nothing durable set up' }],
      }),
      'utf8'
    );
    const obsDir = writeObservations([{ file: 'w.jsonl', lastLine: { ts: iso(minutes(150)) } }]);
    const { cards, fn } = cardRecorder();
    const res = await runLaneProgressWatch(
      { now: NOW, everyMs: 1 },
      { cardFn: fn, openPromisesPathFn: () => promisesPath, observationsDirFn: () => obsDir }
    );
    assert.equal(res.touched, 1);
    assert.equal(cards[0].title, 'Open promises with no live orchestrator');
    const state = JSON.parse(readFileSync(statePath(), 'utf8'));
    assert.equal(state.lastCarded[CHECK_PROMISE_ORPHANS], '2026-10-14');

    // Fresh observation -> not orphaned.
    const freshDir = writeObservations([{ file: 'w2.jsonl', lastLine: { ts: iso(minutes(10)) } }]);
    const { cards: c2, fn: fn2 } = cardRecorder();
    await runLaneProgressWatch(
      { now: NOW, everyMs: 1 },
      { cardFn: fn2, openPromisesPathFn: () => promisesPath, observationsDirFn: () => freshDir }
    );
    assert.equal(c2.length, 0);

    // Resume-armed promise -> never counts, even with stale observations.
    writeFileSync(
      promisesPath,
      JSON.stringify({
        promises: [{ id: 'p1', status: 'open', armed_via: 'condition-resume card vi-abc' }],
      }),
      'utf8'
    );
    const { cards: c3, fn: fn3 } = cardRecorder();
    await runLaneProgressWatch(
      { now: NOW, everyMs: 1 },
      { cardFn: fn3, openPromisesPathFn: () => promisesPath, observationsDirFn: () => obsDir }
    );
    assert.equal(c3.length, 0);
  });

  it('cards both findings in one pass and stamps both check keys', async () => {
    const dbPath = seedLedger([
      { task_id: 'vi-stale000001', state: 'running', updated_at: iso(minutes(120)) },
    ]);
    const promisesPath = join(tempDir, 'open-promises.json');
    writeFileSync(
      promisesPath,
      JSON.stringify({ promises: [{ id: 'p1', status: 'open' }] }),
      'utf8'
    );
    const obsDir = writeObservations([{ file: 'w.jsonl', lastLine: { ts: iso(minutes(200)) } }]);
    const { cards, fn } = cardRecorder();
    await runLaneProgressWatch(
      { now: NOW, everyMs: 1 },
      { ...ledgerDep(dbPath), cardFn: fn, openPromisesPathFn: () => promisesPath, observationsDirFn: () => obsDir }
    );
    assert.equal(cards.length, 2);
    const state = JSON.parse(readFileSync(statePath(), 'utf8'));
    assert.equal(state.lastCarded[CHECK_STALLED_LANES], '2026-10-14');
    assert.equal(state.lastCarded[CHECK_PROMISE_ORPHANS], '2026-10-14');
  });

  it('no observations at all reads as no live orchestrator', async () => {
    const promisesPath = join(tempDir, 'open-promises.json');
    writeFileSync(
      promisesPath,
      JSON.stringify({ promises: [{ id: 'p1', status: 'open', armed_via: 'ledger only' }] }),
      'utf8'
    );
    const obsDir = join(tempDir, 'observations'); // never created
    const { cards, fn } = cardRecorder();
    const res = await runLaneProgressWatch(
      { now: NOW, everyMs: 1 },
      { cardFn: fn, openPromisesPathFn: () => promisesPath, observationsDirFn: () => obsDir }
    );
    assert.equal(res.touched, 1);
  });

  it('a card-fn failure still stamps the day (one attempt per day, never a retry storm)', async () => {
    const dbPath = seedLedger([
      { task_id: 'vi-stale000001', state: 'running', updated_at: iso(minutes(120)) },
    ]);
    const res = await runLaneProgressWatch(
      { now: NOW, everyMs: 1 },
      { ...ledgerDep(dbPath), cardFn: async () => { throw new Error('card failed'); } }
    );
    assert.equal(res.touched, 0);
    const state = JSON.parse(readFileSync(statePath(), 'utf8'));
    assert.equal(state.lastCarded[CHECK_STALLED_LANES], '2026-10-14');
  });
});

describe('defaultCardFn args contract', () => {
  const req: CardRequest = {
    title: 'T',
    short: 'one-line verdict',
    long: 'full plain-language body',
  };

  function capturingExecFn(): { calls: Array<{ file: string; args: string[] }>; fn: CardExecFn } {
    const calls: Array<{ file: string; args: string[] }> = [];
    const fn: CardExecFn = (file, args, _opts, cb) => {
      calls.push({ file, args });
      cb(null, '', '');
      return undefined;
    };
    return { calls, fn };
  }

  it('spawns --create with a non-empty --long body (task_complete.py refuses --create without --long/--long-file) and keeps --short', async () => {
    process.env.PA_PYTHON = 'test-python-cmd';
    try {
      const { calls, fn } = capturingExecFn();
      const ok = await defaultCardFn(req, undefined, fn);
      assert.equal(ok, true);
      assert.equal(calls.length, 1);
      const { file, args } = calls[0];
      assert.equal(file, 'test-python-cmd', 'PA_PYTHON override is used verbatim');
      assert.ok(args[0].endsWith('task_complete.py'), 'script path at args[0] (spawn-seam: executable in file)');
      for (const flag of ['--create', '--quiet', '--title', '--short', '--long']) {
        assert.ok(args.includes(flag), `args include ${flag}`);
      }
      assert.equal(args[args.indexOf('--title') + 1], 'T');
      assert.equal(args[args.indexOf('--short') + 1], 'one-line verdict');
      const longIdx = args.indexOf('--long');
      assert.ok(longIdx !== -1, '--long present');
      assert.equal(args[longIdx + 1], 'full plain-language body', '--long carries the card body');
      assert.ok(String(args[longIdx + 1]).length > 0);
    } finally {
      delete process.env.PA_PYTHON;
    }
  });

  it('falls back to PYTHON via resolvePythonCommand when PA_PYTHON is unset', async () => {
    delete process.env.PA_PYTHON;
    process.env.PYTHON = 'env-python-cmd';
    try {
      const { calls, fn } = capturingExecFn();
      await defaultCardFn(req, undefined, fn);
      assert.equal(calls[0].file, 'env-python-cmd', 'resolvePythonCommand honors PYTHON');
    } finally {
      delete process.env.PYTHON;
    }
  });
});

describe('card long bodies', () => {
  it('the stalled-lane card body names the stalled task ids, states and ages', async () => {
    const dbPath = seedLedger([
      { task_id: 'vi-longstale01', state: 'running', updated_at: iso(minutes(120)) },
      { task_id: 'vi-longstale02', state: 'routed', updated_at: iso(minutes(60)) },
    ]);
    const { cards, fn } = cardRecorder();
    await runLaneProgressWatch({ now: NOW, everyMs: 1 }, { ...ledgerDep(dbPath), cardFn: fn });
    assert.equal(cards.length, 1);
    assert.ok(cards[0].long.includes('vi-longstale01'), 'long names the oldest task id');
    assert.ok(cards[0].long.includes('vi-longstale02'), 'long names the second task id');
    assert.ok(cards[0].long.includes('running') && cards[0].long.includes('routed'), 'long carries states');
    assert.ok(cards[0].long.includes('Resend'), 'long says what to do');
  });

  it('the promise-orphan card body names the unguarded promise ids', async () => {
    const promisesPath = join(tempDir, 'open-promises.json');
    writeFileSync(
      promisesPath,
      JSON.stringify({ promises: [{ id: 'p-long-1', status: 'open' }, { id: 'p-long-2', status: 'open' }] }),
      'utf8'
    );
    const obsDir = join(tempDir, 'observations'); // never created -> stale
    const { cards, fn } = cardRecorder();
    await runLaneProgressWatch(
      { now: NOW, everyMs: 1 },
      { cardFn: fn, openPromisesPathFn: () => promisesPath, observationsDirFn: () => obsDir }
    );
    assert.equal(cards.length, 1);
    assert.ok(cards[0].long.includes('p-long-1') && cards[0].long.includes('p-long-2'));
    assert.ok(cards[0].long.includes('Reopen'), 'long says what to do');
  });

  it('a space-separated sqlite updated_at renders the CORRECT age (UTC, not local) in the card', () => {
    // 10:07:24 UTC — Date.parse would read it as the machine's local time and
    // misreport the age. Expected = the same instant written in ISO-T+Z.
    const parsed = parseLedgerTs('2026-10-14 10:07:24');
    const expected = Date.parse('2026-10-14T10:07:24Z');
    assert.equal(parsed, expected);
    const microZ = parseLedgerTs('2026-10-14T10:07:24.976819Z');
    assert.ok(Math.abs(microZ - expected) < 1000, 'microsecond ISO-Z parses to the same instant');
  });
});

describe('registry declaration', () => {
  it('lane-progress-watch is declared for pa at 30m, non-destructive, never holding targets', () => {
    assert.equal(laneProgressWatchJob.name, 'lane-progress-watch');
    assert.equal(laneProgressWatchJob.host, 'pa');
    assert.equal(laneProgressWatchJob.everyMs, 30 * 60_000);
    assert.equal(laneProgressWatchJob.destructive, false);
    assert.equal(laneProgressWatchJob.shedWhenDegraded, true);
    assert.deepEqual(laneProgressWatchJob.targets, []);
  });
});
