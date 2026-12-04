/**
 * recall-member-brains.test.ts — account-isolation W3 / WP-6 (SPEC §3.8, X9, X10).
 *
 * C20: `indexTopicBrains` discovers ONLY operator-grammar topic dirs
 * (`OPERATOR_BRAIN_DIR_RE`); a member lane dir (`0_9.t-200`) or any unknown
 * shape (`0_9.bak`) is never discovered — and because it never enters
 * `seen`, the existing vanished-cursor sweep deletes anything a pre-wave
 * build already indexed for it (C13).
 *
 * C22: a trace row stamped `tenant_role: 'member'` (WP-18) yields no doc.
 *
 * X10: historical member content cannot be told apart by row shape, so
 * `purgeMemberTraceDocs` deletes `trace:%` docs whose text/ref_json carries a
 * member tenant id or one of that tenant's task ids as a WHOLE token (the
 * tenant-read-guard's `_has_token` boundary), and the `recall-index` job runs
 * that purge once per run as its own unit, with tokens read from the ledger
 * via the S18 seam. An unreadable ledger (or one without `tenants.role`)
 * skips the purge for that run with a warn.
 *
 * Red-first note (S1): the WP-6 exports are reached through a NON-LITERAL
 * dynamic import until the producing edit compiles; asserts on pre-existing
 * symbols stay static.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, statSync } from 'node:fs';
import { join, resolve as resolvePath, dirname } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { resetRedactCache } from '../src/lib/redact.js';
import {
  indexRecall,
  queryRecall,
  purgeMemberTraceDocs,
  prepareUpsertStmts,
  collectMemberTracePurgeTokens,
  purgeMemberTracesForRecallIndex,
  type RecallSources,
} from '../src/lib/recall-store.js';
import { recallIndexJob } from '../src/lib/maintenance/jobs/recall-index.js';

let dir: string;

beforeEach(async () => {
  dir = await createTempPaHome();
  resetRedactCache();
});

afterEach(async () => {
  resetRedactCache();
  await cleanup(dir);
});

// The WP-6 exports are imported statically (the red-first phase reached them
// through a non-literal dynamic import per S1; switched once the producing
// edit compiled).

// --- fixtures ---------------------------------------------------------------

function emptySources(): RecallSources {
  return { conversation: null, traces: null, topicBrains: null, kb: null, reviewDigest: null, decisions: null, profile: null };
}

function dbDocs(dbPath: string): Array<{ doc_id: string; source: string; title: string; text: string }> {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare('SELECT doc_id, source, title, text FROM docs').all() as Array<{
      doc_id: string;
      source: string;
      title: string;
      text: string;
    }>;
  } finally {
    db.close();
  }
}

function brainSources(): RecallSources {
  return { ...emptySources(), topicBrains: { dir: join(dir, 'topic-brains') } };
}

/** Seed one docs row + its FTS twin + (optionally) an md: cursor row — the
 *  exact writes a pre-wave build's upsertDoc/reindexOneFile/setCursor would
 *  have left behind for a member brain it indexed. FTS insert form follows
 *  the store's rekey state so deleteFtsForDoc finds the twin either way. */
function seedPreWaveBrainDoc(
  dbPath: string,
  docId: string,
  title: string,
  text: string,
  cursorKey: string | null
): void {
  const db = new Database(dbPath);
  try {
    db.prepare(
      `INSERT INTO docs (doc_id, source, ref_json, ts, thread_id, role, title, text)
       VALUES (@doc_id, @source, @ref_json, @ts, @thread_id, @role, @title, @text)`
    ).run({
      doc_id: docId,
      source: 'brain',
      ref_json: JSON.stringify({ file: cursorKey ? cursorKey.slice('md:'.length) : 'seeded', heading: title }),
      ts: '2026-01-01T00:00:00.000Z',
      thread_id: null,
      role: null,
      title,
      text,
    });
    const rekeyed =
      (db.prepare(`SELECT v FROM meta WHERE k = 'fts_rowid_rekey'`).get() as { v?: string } | undefined)?.v === '1';
    if (rekeyed) {
      db.prepare(
        `INSERT INTO docs_fts (rowid, doc_id, title, text)
         VALUES ((SELECT rowid FROM docs WHERE doc_id = ?), ?, ?, ?)`
      ).run(docId, title, text);
    } else {
      db.prepare(`INSERT INTO docs_fts (doc_id, title, text) VALUES (?, ?, ?)`).run(docId, title, text);
    }
    if (cursorKey) {
      const st = statSync(cursorKey.slice('md:'.length));
      db.prepare(`INSERT INTO cursors (source, cursor_json, updated_at) VALUES (?, ?, ?)`).run(
        cursorKey,
        JSON.stringify({ mtime: st.mtimeMs, size: st.size, sha256: 'pre-wave-seeded' }),
        '2026-01-01T00:00:00.000Z'
      );
    }
  } finally {
    db.close();
  }
}

function traceLine(runId: string, commands: string[], errors: string[]): string {
  return (
    JSON.stringify({
      v: 1,
      run_id: runId,
      ts_start: '2026-01-01T00:00:00.000Z',
      worker: 'agy',
      origin: 'skill',
      outcome: 'ok',
      exit_code: 0,
      thread_id: 7,
      tool_calls: [],
      commands,
      files: [],
      errors,
    }) + '\n'
  );
}

/** Seed the five historical-shape trace docs (f) pins: three victims (member
 *  lane-dir path, bare tenant token, member task-id command) and two keepers
 *  (longer ids that must NOT whole-token match). Operator-shaped rows — the
 *  purge exists precisely because historical rows cannot be told apart. */
async function seedTraceFixtures(dbPath: string): Promise<void> {
  const tracesLive = join(dir, 'turn-traces.jsonl');
  writeFileSync(
    tracesLive,
    [
      traceLine('wp6-path', ['cat topic-brains/0_9.t-200/BRAIN.md'], []),
      traceLine('wp6-tenant', [], ['tenant t-200 read denied']),
      traceLine('wp6-task', ['python task_telemetry.py --task vi-0000000002a1'], []),
      traceLine('wp6-keep-long-tenant', ['ls t-2000'], []),
      traceLine('wp6-keep-long-task', ['telemetry --task vi-0000000002a10'], []),
    ].join(''),
    'utf8'
  );
  const sources: RecallSources = {
    ...emptySources(),
    traces: { live: tracesLive, archiveDir: join(dir, 'archive') },
  };
  await indexRecall(dbPath, sources);
}

/** Minimal ledger fixture with the columns the token reader queries. */
function seedLedger(home: string, opts: { tenantsRoleColumn: boolean }): void {
  mkdirSync(join(home, 'voice-inbox'), { recursive: true });
  const db = new Database(join(home, 'voice-inbox', 'ledger.sqlite'));
  try {
    db.exec(
      opts.tenantsRoleColumn
        ? `CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT);
           CREATE TABLE tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT, state TEXT);`
        : `CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY);
           CREATE TABLE tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT, state TEXT);`
    );
    const t = db.prepare(`INSERT INTO tenants (tenant_id${opts.tenantsRoleColumn ? ', role' : ''}) VALUES (?${opts.tenantsRoleColumn ? ', ?' : ''})`);
    t.run('t-100', ...(opts.tenantsRoleColumn ? ['operator'] : []));
    t.run('t-200', ...(opts.tenantsRoleColumn ? ['member'] : []));
    const task = db.prepare('INSERT INTO tasks (task_id, tenant_id, state) VALUES (?, ?, ?)');
    task.run('vi-0000000001a1', 't-100', 'done');
    task.run('vi-0000000002a1', 't-200', 'done');
  } finally {
    db.close();
  }
}

// --- C20: member brains are never discovered ---------------------------------

describe('WP-6 C20: member topic brains are never discovered', () => {
  it('(a) indexing a home with 0_4 and 0_9.t-200 brains yields no member-brain doc', async () => {
    const dbPath = join(dir, 'recall.sqlite');
    mkdirSync(join(dir, 'topic-brains', '0_4'), { recursive: true });
    writeFileSync(
      join(dir, 'topic-brains', '0_4', 'BRAIN.md'),
      '# operator\n\n## Op Section\noperator brain body opsecA\n',
      'utf8'
    );
    mkdirSync(join(dir, 'topic-brains', '0_9.t-200'), { recursive: true });
    writeFileSync(
      join(dir, 'topic-brains', '0_9.t-200', 'BRAIN.md'),
      '# member\n\n## Member Secret\nmember brain body membersecA\n',
      'utf8'
    );

    const res = await indexRecall(dbPath, brainSources());

    const memberDocs = dbDocs(dbPath).filter((d) => d.doc_id.startsWith('brain:0_9.t-200:'));
    assert.equal(
      memberDocs.length,
      0,
      `member-brain docs must never be indexed, got ${JSON.stringify(memberDocs.map((d) => d.doc_id))}`
    );
    const q = await queryRecall(dbPath, brainSources(), { q: 'membersecA' });
    assert.equal(q.total, 0, 'member brain body must not be queryable through any source');
    assert.equal(res.sources.brain.added, 1, 'only the operator brain section may be added');
    assert.ok(
      dbDocs(dbPath).some((d) => d.doc_id.startsWith('brain:0_4:')),
      'the operator brain must still be indexed'
    );
  });

  it('(b) a pre-wave member brain doc + cursor is swept once the dir stops being discovered', async () => {
    const dbPath = join(dir, 'recall.sqlite');
    mkdirSync(join(dir, 'topic-brains', '0_4'), { recursive: true });
    writeFileSync(
      join(dir, 'topic-brains', '0_4', 'BRAIN.md'),
      '# operator\n\n## Op Section\noperator brain body opsecB\n',
      'utf8'
    );
    const sources = brainSources();
    await indexRecall(dbPath, sources); // real store + cursors for the operator brain

    // The member dir EXISTS on disk with content — but a WP-6 build must not
    // discover it, so the seeded pre-wave cursor is "vanished" by the C13
    // sweep (keyed on `seen` only, never on file existence).
    const memberBrain = join(dir, 'topic-brains', '0_9.t-200', 'BRAIN.md');
    mkdirSync(dirname(memberBrain), { recursive: true });
    writeFileSync(memberBrain, '# member\n\n## Legacy\npre-wave member body membersecB\n', 'utf8');
    seedPreWaveBrainDoc(dbPath, 'brain:0_9.t-200:legacy', 'Legacy', 'pre-wave member body membersecB', `md:${resolvePath(memberBrain)}`);

    const res = await indexRecall(dbPath, sources);

    const memberDocs = dbDocs(dbPath).filter((d) => d.doc_id.startsWith('brain:0_9.t-200:'));
    assert.equal(memberDocs.length, 0, `pre-wave member brain docs must be purged, got ${JSON.stringify(memberDocs.map((d) => d.doc_id))}`);
    assert.equal(res.sources.brain.deleted, 1, 'the vanished-cursor sweep must report the member doc as deleted');
    const q = await queryRecall(dbPath, sources, { q: 'membersecB' });
    assert.equal(q.total, 0, 'pre-wave member body must not stay queryable');
    const rdb = new Database(dbPath, { readonly: true });
    try {
      const cur = rdb.prepare('SELECT source FROM cursors WHERE source = ?').get(`md:${resolvePath(memberBrain)}`);
      assert.equal(cur, undefined, 'the member file cursor must be swept too');
    } finally {
      rdb.close();
    }
    assert.ok(
      dbDocs(dbPath).some((d) => d.doc_id.startsWith('brain:0_4:')),
      'the operator brain must survive the sweep'
    );
  });

  it('(c) operator brain docs are identical to a run without the member dir', async () => {
    const writeOperatorBrain = (root: string): void => {
      mkdirSync(join(root, 'topic-brains', '0_4'), { recursive: true });
      writeFileSync(
        join(root, 'topic-brains', '0_4', 'BRAIN.md'),
        '# operator\n\n## Shared Section\nshared operator body opsecC\n',
        'utf8'
      );
    };
    writeOperatorBrain(dir);
    const withMember = join(mkdtempSync(join(tmpdir(), 'pa-wp6-c-')), 'home');
    mkdirSync(withMember, { recursive: true });
    try {
      writeOperatorBrain(withMember);
      mkdirSync(join(withMember, 'topic-brains', '0_9.t-200'), { recursive: true });
      writeFileSync(
        join(withMember, 'topic-brains', '0_9.t-200', 'BRAIN.md'),
        '# member\n\n## Member Noise\nmember noise membersecC\n',
        'utf8'
      );

      const docIds = (root: string): string[] =>
        dbDocs(join(root, 'recall.sqlite'))
          .filter((d) => d.source === 'brain')
          .map((d) => d.doc_id)
          .sort();

      await indexRecall(join(dir, 'recall.sqlite'), {
        ...emptySources(),
        topicBrains: { dir: join(dir, 'topic-brains') },
      });
      await indexRecall(join(withMember, 'recall.sqlite'), {
        ...emptySources(),
        topicBrains: { dir: join(withMember, 'topic-brains') },
      });

      assert.deepEqual(docIds(withMember), docIds(dir), 'the member dir must not change the operator brain doc set');
    } finally {
      // no rm dependency needed — the sweep dir is scratch; leave for the OS tmp cleaner
      void withMember;
    }
  });

  it('(d) an unknown-shape dir (0_9.bak) is never discovered (C20)', async () => {
    const dbPath = join(dir, 'recall.sqlite');
    mkdirSync(join(dir, 'topic-brains', '0_4'), { recursive: true });
    writeFileSync(join(dir, 'topic-brains', '0_4', 'BRAIN.md'), '# op\n\n## Op Section\noperator brain body opsecD\n', 'utf8');
    mkdirSync(join(dir, 'topic-brains', '0_9.bak'), { recursive: true });
    writeFileSync(
      join(dir, 'topic-brains', '0_9.bak', 'BRAIN.md'),
      '# backup\n\n## Backup Section\nbackup brain body baksecD\n',
      'utf8'
    );

    const res = await indexRecall(dbPath, brainSources());

    const bakDocs = dbDocs(dbPath).filter((d) => d.doc_id.startsWith('brain:0_9.bak:'));
    assert.equal(bakDocs.length, 0, `unknown-shape dir docs must never be indexed, got ${JSON.stringify(bakDocs.map((d) => d.doc_id))}`);
    const q = await queryRecall(dbPath, brainSources(), { q: 'baksecD' });
    assert.equal(q.total, 0, 'backup dir body must not be queryable');
    assert.equal(res.sources.brain.added, 1, 'only the operator brain section may be added');
  });
});

// --- C22: member trace rows yield no doc -------------------------------------

describe('WP-6 C22: member trace rows yield no doc', () => {
  it('(e) a trace row stamped tenant_role member is dropped at build time', async () => {
    const dbPath = join(dir, 'recall.sqlite');
    const tracesLive = join(dir, 'turn-traces.jsonl');
    writeFileSync(
      tracesLive,
      JSON.stringify({
        v: 1,
        run_id: 'run-member-1',
        ts_start: '2026-01-01T00:00:00.000Z',
        worker: 'agy',
        origin: 'member',
        outcome: 'ok',
        tenant_role: 'member',
        exit_code: 0,
        thread_id: 7,
        tool_calls: [],
        commands: ['python task_telemetry.py --task vi-0000000002a1'],
        files: [],
        errors: [],
      }) + '\n',
      'utf8'
    );
    const sources: RecallSources = {
      ...emptySources(),
      traces: { live: tracesLive, archiveDir: join(dir, 'archive') },
    };

    const res = await indexRecall(dbPath, sources);

    const memberTraceDocs = dbDocs(dbPath).filter((d) => d.doc_id === 'trace:run-member-1');
    assert.equal(memberTraceDocs.length, 0, 'a member-tenant trace row must yield no doc');
    const q = await queryRecall(dbPath, sources, { q: 'task_telemetry' });
    assert.equal(q.total, 0, 'member trace content must not be queryable');
  });
});

// --- X10: purgeMemberTraceDocs + token collection ----------------------------

describe('WP-6 X10: purgeMemberTraceDocs whole-token purge', () => {
  it('(f) deletes victim tokens whole-token, keeps t-2000 / vi-0000000002a10, returns 3, idempotent', async () => {
    const dbPath = join(dir, 'recall.sqlite');
    await seedTraceFixtures(dbPath);

    const db = new Database(dbPath);
    try {
      const stmts = prepareUpsertStmts(db);
      const deleted = purgeMemberTraceDocs(db, stmts, ['t-200', 'vi-0000000002a1']);
      assert.equal(deleted, 3, `purge must report exactly the 3 victim docs, got ${deleted}`);
    } finally {
      db.close();
    }

    const after = new Map(dbDocs(dbPath).map((d) => [d.doc_id, d]));
    for (const victim of ['trace:wp6-path', 'trace:wp6-tenant', 'trace:wp6-task']) {
      assert.ok(!after.has(victim), `victim ${victim} must be deleted`);
    }
    for (const keeper of ['trace:wp6-keep-long-tenant', 'trace:wp6-keep-long-task']) {
      assert.ok(after.has(keeper), `keeper ${keeper} must survive (whole-token boundary)`);
    }

    // Idempotent: a second pass over the same store finds nothing left.
    const db2 = new Database(dbPath);
    try {
      const again = purgeMemberTraceDocs(db2, prepareUpsertStmts(db2), ['t-200', 'vi-0000000002a1']);
      assert.equal(again, 0, 'the purge must be idempotent');
    } finally {
      db2.close();
    }
  });

  it('(g) token read over a temp ledger yields exactly the member tenant + her task; a role-less ledger skips', async () => {
    seedLedger(dir, { tenantsRoleColumn: true });
    const tokens = collectMemberTracePurgeTokens();
    assert.deepEqual(
      (tokens ?? []).sort(),
      ['t-200', 'vi-0000000002a1'],
      `the member tenant and her task ids are the only purge tokens, got ${JSON.stringify(tokens)}`
    );

    // A ledger whose tenants table has no role column must SKIP (null), not
    // throw and not over-collect.
    const savedHome = process.env.PA_HOME;
    const home2 = join(mkdtempSync(join(tmpdir(), 'pa-wp6-g-')), 'home');
    mkdirSync(home2, { recursive: true });
    try {
      process.env.PA_HOME = home2;
      seedLedger(home2, { tenantsRoleColumn: false });
      const skipped = collectMemberTracePurgeTokens();
      assert.equal(skipped, null, 'a ledger without tenants.role must skip the purge (null), got token set');
    } finally {
      if (savedHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = savedHome;
    }
  });

  it('(h) the recall-index job purges member traces once per run as its own unit, idempotently', async () => {
    const dbPath = join(dir, 'recall.sqlite');
    await seedTraceFixtures(dbPath); // 5 operator-shaped historical trace docs
    seedLedger(dir, { tenantsRoleColumn: true }); // t-200 + vi-0000000002a1 tokens

    const savedKb = process.env.PA_KB_SOURCES_PATH;
    const savedProfile = process.env.PA_PROFILE_PATH;
    try {
      // Pin both knobs through the env so buildSourcesConfig() short-circuits
      // without an async secrets read (same discipline as recall-yield.test).
      process.env.PA_KB_SOURCES_PATH = join(dir, 'kb', 'Sources.md');
      process.env.PA_PROFILE_PATH = join(dir, 'profile.json');

      const first = await recallIndexJob.run({ now: Date.now(), everyMs: recallIndexJob.everyMs as number });
      const detail = (first.detail ?? {}) as Record<string, unknown>;
      assert.equal(
        detail.purgedMemberTraces,
        3,
        `the job must purge the 3 member-token trace docs on its first run, got ${JSON.stringify(detail)}`
      );

      const after = new Set(dbDocs(dbPath).map((d) => d.doc_id));
      for (const victim of ['trace:wp6-path', 'trace:wp6-tenant', 'trace:wp6-task']) {
        assert.ok(!after.has(victim), `victim ${victim} must be gone after the job run`);
      }
      assert.ok(after.has('trace:wp6-keep-long-tenant'), 'the long-tenant keeper must survive the job run');
      assert.ok(after.has('trace:wp6-keep-long-task'), 'the long-task keeper must survive the job run');

      const second = await recallIndexJob.run({ now: Date.now(), everyMs: recallIndexJob.everyMs as number });
      const detail2 = (second.detail ?? {}) as Record<string, unknown>;
      assert.equal(detail2.purgedMemberTraces, 0, 'a second job run must purge nothing (idempotent)');
    } finally {
      if (savedKb === undefined) delete process.env.PA_KB_SOURCES_PATH;
      else process.env.PA_KB_SOURCES_PATH = savedKb;
      if (savedProfile === undefined) delete process.env.PA_PROFILE_PATH;
      else process.env.PA_PROFILE_PATH = savedProfile;
    }
  });
});
