/**
 * recall-yield.test.ts — regression for the 2026-09-26 → 27 `recall-index`
 * stall.
 *
 * `recallIndexJob.run()` -> `runRecallEngine('index')` -> `indexRecall` ->
 * `runFullSourcePass` used to run one SYNCHRONOUS `db.transaction` per source
 * with no `await` anywhere inside, so a slow pass stopped the catchup loop's
 * heartbeat for its whole duration and the launcher VBS watchdog
 * (`buildCatchupWatchdogVbs`, 300 s) `taskkill`ed the loop every ~6 min.
 *
 * The mechanism the fix adds is an event-loop turn BETWEEN indexing units.
 * This test drives the REAL maintenance job over REAL source files in a temp
 * PA_HOME and counts event-loop turns that happen WHILE the pass is in
 * flight — a synchronous pass lets none happen (the job returns before the
 * check phase ever runs), which is exactly the pre-fix failure.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { resetRedactCache } from '../src/lib/redact.js';
import { recallIndexJob } from '../src/lib/maintenance/jobs/recall-index.js';
import { runRecallEngine } from '../src/commands/recall.js';

let dir: string;
let savedKb: string | undefined;
let savedProfile: string | undefined;

function turn(role: string, text: string, thread: number): string {
  return (
    JSON.stringify({
      role,
      text,
      thread_id: thread,
      timestamp: '2026-01-01T00:00:00.000Z',
      message_id: 1,
    }) + '\n'
  );
}

function trace(runId: string, text: string): string {
  return (
    JSON.stringify({
      run_id: runId,
      worker: 'test-worker',
      origin: 'skill',
      outcome: 'ok',
      ts_start: '2026-01-01T00:00:00.000Z',
      errors: [text],
      tool_calls: [],
      commands: [],
      thread_id: 7,
    }) + '\n'
  );
}

function seedDecisions(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec(`CREATE TABLE decisions (
      decision_id TEXT,
      refId TEXT,
      session_id TEXT,
      thread_id INTEGER,
      source TEXT,
      skill TEXT,
      request_excerpt TEXT,
      context_refs TEXT,
      decision TEXT,
      rationale TEXT,
      alternatives TEXT,
      outcome TEXT,
      reaction TEXT,
      chat_id INTEGER,
      message_id INTEGER,
      ts TEXT
    )`);
    const insert = db.prepare(
      `INSERT INTO decisions (decision_id, thread_id, source, skill, decision, rationale, alternatives, ts)
       VALUES (?, ?, 'bot', 'test', ?, ?, '[]', ?)`
    );
    insert.run('d-1', 7, 'ship the fix', 'it was blocking the loop', '2026-01-01T00:00:00.000Z');
    insert.run('d-2', 7, 'defer the rollout', 'wait for the quiet window', '2026-01-01T01:00:00.000Z');
  } finally {
    db.close();
  }
}

/**
 * Every source `buildSourcesConfig()` points at gets a real file, so the pass
 * walks conversation + trace + brain + kb + review + decisions + profile.
 */
function seedSources(home: string): void {
  mkdirSync(join(home, 'archive'), { recursive: true });
  mkdirSync(join(home, 'topic-brains', '111_222'), { recursive: true });
  mkdirSync(join(home, 'kb'), { recursive: true });

  writeFileSync(
    join(home, 'conversation-history.jsonl'),
    turn('user', 'alpha conversation line', 1) + turn('assistant', 'bravo conversation line', 1)
  );
  appendFileSync(
    join(home, 'archive', '2026-01-01-conversation-history.jsonl'),
    turn('user', 'charlie conversation shard line', 2)
  );

  writeFileSync(join(home, 'turn-traces.jsonl'), trace('run-alpha', 'delta trace failure'));
  appendFileSync(join(home, 'archive', '2026-01-01-turn-traces.jsonl'), trace('run-bravo', 'echo trace failure'));

  writeFileSync(
    join(home, 'topic-brains', 'INDEX.md'),
    '# INDEX\n\n## Overview\n\nfoxtrot index section about indexing.\n'
  );
  writeFileSync(
    join(home, 'topic-brains', '111_222', 'BRAIN.md'),
    '# Brain\n\n## Golf\n\ngolf brain section about the topic.\n'
  );

  writeFileSync(join(home, 'kb', 'Sources.md'), '# Sources\n\n## Hotel\n\nhotel kb section about booking.\n');

  writeFileSync(
    join(home, 'review-digest-pending.jsonl'),
    JSON.stringify({ id: 'r1', key: 'k', new_text: 'hotel conflict text', existing_text: 'old text' }) + '\n'
  );

  writeFileSync(
    join(home, 'profile.json'),
    JSON.stringify({ interests: ['india travel'], preferences: { tone: 'blunt' }, history: [] })
  );

  seedDecisions(join(home, 'decisions.sqlite'));
}

beforeEach(async () => {
  dir = await createTempPaHome();
  savedKb = process.env.PA_KB_SOURCES_PATH;
  savedProfile = process.env.PA_PROFILE_PATH;
  resetRedactCache();
  seedSources(dir);
  // Pin both knobs through the env so buildSourcesConfig() short-circuits
  // WITHOUT an async loadSecrets() read. A real await there would turn the
  // event loop before the pass starts and let this probe report a false
  // "the pass yielded" on the unfixed code.
  process.env.PA_KB_SOURCES_PATH = join(dir, 'kb', 'Sources.md');
  process.env.PA_PROFILE_PATH = join(dir, 'profile.json');
});

afterEach(async () => {
  if (savedKb === undefined) delete process.env.PA_KB_SOURCES_PATH;
  else process.env.PA_KB_SOURCES_PATH = savedKb;
  if (savedProfile === undefined) delete process.env.PA_PROFILE_PATH;
  else process.env.PA_PROFILE_PATH = savedProfile;
  resetRedactCache();
  await cleanup(dir);
});

describe('recall-index event-loop yield (incident 2026-09-26/27)', () => {
  it('gives the event loop a turn while a full source pass is in flight', async () => {
    let turns = 0;
    let inPass = false;
    let stop = false;
    const spin = (): void => {
      if (stop) return;
      if (inPass) turns++;
      setImmediate(spin);
    };
    setImmediate(spin);

    inPass = true;
    const out = await recallIndexJob.run({ now: Date.now(), everyMs: recallIndexJob.everyMs as number });
    inPass = false;
    stop = true;

    assert.ok(out.touched > 0, `expected the pass to index something, got touched=${out.touched}`);
    assert.ok(
      turns >= 3,
      `recall-index blocked the event loop for its entire source pass: ` +
        `only ${turns} event-loop turn(s) happened while it ran (expected >= 3). ` +
        `A synchronous pass returns before the check phase ever runs — that is the ` +
        `2026-09-26/27 catchup-loop stall.`
    );
  });

  it('keeps the same rows indexed across a repeated pass (cursor/transaction integrity)', async () => {
    const readCounts = (): Record<string, number> => {
      const dbPath = join(dir, 'recall.sqlite');
      const db = new Database(dbPath, { readonly: true });
      try {
        const out: Record<string, number> = {};
        for (const r of db.prepare('SELECT source, count(*) AS c FROM docs GROUP BY source').all() as Array<{
          source: string;
          c: number;
        }>) {
          out[r.source] = r.c;
        }
        return out;
      } finally {
        db.close();
      }
    };

    const first = await runRecallEngine('index');
    assert.equal(first.ok, true, JSON.stringify(first));
    const firstIndexed = (first.indexed ?? {}) as { added?: number };
    assert.ok(
      (firstIndexed.added ?? 0) > 0,
      `expected the first pass to add rows, got ${JSON.stringify(firstIndexed)}`
    );

    // Every source must have contributed — a per-unit transaction that
    // silently dropped a source would still leave a total-only assertion green.
    const sources = (first.sources ?? {}) as Record<string, unknown>;
    for (const key of ['conversation', 'trace', 'brain', 'kb', 'review', 'decisions', 'profile']) {
      assert.ok(key in sources, `source ${key} missing from indexRecall result: ${Object.keys(sources).join(',')}`);
    }

    const afterFirst = readCounts();
    for (const key of ['conversation', 'trace', 'brain', 'kb', 'review', 'decisions', 'profile']) {
      assert.ok((afterFirst[key] ?? 0) > 0, `source ${key} indexed zero rows: ${JSON.stringify(afterFirst)}`);
    }

    // Splitting the pass into per-unit transactions must not lose, duplicate or
    // resurrect rows: a second pass over unchanged sources leaves the same
    // per-source doc counts. (A rolled-back unit would silently drop its rows;
    // a cursor that did not commit would re-add and double-count.)
    const second = await runRecallEngine('index');
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.deepEqual(readCounts(), afterFirst, 'per-source doc counts changed across an unchanged second pass');

    // No partially-committed state that a later `pa recall` would misread.
    for (const [source, term] of [
      ['conversation', 'alpha'],
      ['trace', 'delta'],
      ['brain', 'golf'],
      ['kb', 'hotel'],
      ['review', 'hotel'],
      ['decisions', 'rollout'],
      ['profile', 'india'],
    ] as const) {
      const res = await runRecallEngine('query', { query: term, source });
      assert.equal(res.ok, true, `${source}: ${JSON.stringify(res)}`);
      assert.ok(
        ((res.hits ?? []) as unknown[]).length > 0,
        `no ${source} hit for ${JSON.stringify(term)} after two index passes`
      );
    }
  });
});
