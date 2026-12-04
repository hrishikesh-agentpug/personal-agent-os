import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'fs/promises';
import { join } from 'path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  voiceInboxPlacementCandidates,
  voiceInboxAwaitingWithDispatch,
  voiceInboxLedgerPath,
} from '../src/lib/voice-inbox-ledger.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

function ledgerDir(): string {
  return join(tempDir, 'voice-inbox');
}

/** Single source of fixture ids — guarantees the `vi-<12 hex>` shape. */
const vid = (n: number): string => `vi-${n.toString(16).padStart(12, '0')}`;

interface TaskRow {
  conversation_id: string;
  state: string;
  updated_at: string;
  routed_to?: string | null;
  request_text?: string;
}

interface MetaRow {
  conversation_id: string;
  title?: string | null;
}

/** Build a v15-shaped fixture ledger (tasks + conversation_meta) with the
 *  columns `voiceInboxPlacementCandidates` reads. task_id = conversation_id
 *  (one row per entry unless several share a conversation_id). Closes the
 *  handle before returning — a still-open handle on Windows turns the
 *  afterEach rm() into a silent no-op (EBUSY), letting a stale fixture leak
 *  into the next test. */
async function buildLedger(tasks: TaskRow[], meta: MetaRow[] = []): Promise<void> {
  await mkdir(ledgerDir(), { recursive: true });
  const db = new Database(voiceInboxLedgerPath());
  try {
    db.exec(`CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL,
      routed_to TEXT,
      request_text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    db.exec(`CREATE TABLE conversation_meta (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      updated_at TEXT NOT NULL
    )`);
    const ins = db.prepare(
      `INSERT INTO tasks (task_id, conversation_id, state, routed_to, request_text, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    tasks.forEach((r, i) => {
      const taskId = tasks.length === new Set(tasks.map((t) => t.conversation_id)).size
        ? r.conversation_id
        : `${r.conversation_id}-${i}`; // disambiguate multi-row conversations; not read by the reader
      ins.run(taskId, r.conversation_id, r.state, r.routed_to ?? null, r.request_text ?? `ask for ${r.conversation_id}`, r.updated_at, r.updated_at);
    });
    const insMeta = db.prepare('INSERT INTO conversation_meta (conversation_id, title, updated_at) VALUES (?, ?, ?)');
    for (const m of meta) insMeta.run(m.conversation_id, m.title ?? null, '2026-09-18T00:00:00Z');
  } finally {
    db.close();
  }
}

describe('voiceInboxPlacementCandidates — candidate shape', async () => {
  it('returns newest row per conversation, newest-updated first, title folded from conversation_meta', async () => {
    // Conv A has TWO rows: the NEWEST (08:20) must supply every surfaced field.
    await buildLedger(
      [
        { conversation_id: vid(0xa), state: 'done', updated_at: '2026-09-18T08:20:00Z', routed_to: '100_5' },
        { conversation_id: vid(0xa), state: 'running', updated_at: '2026-09-18T08:00:00Z', routed_to: '100_1' },
        { conversation_id: vid(0xb), state: 'running', updated_at: '2026-09-18T08:10:00Z', routed_to: '200_9' },
      ],
      [{ conversation_id: vid(0xa), title: 'Farm bio-fence plan' }],
    );
    const out = voiceInboxPlacementCandidates(25);
    assert.deepEqual(
      out.map((c) => [c.conversationId, c.goal, c.status, c.routedTo, c.updatedAt]),
      [
        [vid(0xa), 'Farm bio-fence plan', 'done', '100_5', '2026-09-18T08:20:00Z'],
        [vid(0xb), `ask for ${vid(0xb)}`, 'running', '200_9', '2026-09-18T08:10:00Z'],
      ],
    );
    // Newest row is done -> conversation NOT inflight (the older running row must not leak).
    assert.equal(out[0].inflight, false);
    assert.equal(out[1].inflight, true);
  });

  it('goal falls back to newest request_text when title is NULL, empty, or meta row absent', async () => {
    await buildLedger(
      [
        { conversation_id: vid(0xc), state: 'done', updated_at: '2026-09-18T09:00:00Z', request_text: 'plan the fence gate' },
        { conversation_id: vid(0xd), state: 'done', updated_at: '2026-09-18T09:01:00Z', request_text: 'review the sketch' },
        { conversation_id: vid(0xe), state: 'done', updated_at: '2026-09-18T09:02:00Z', request_text: 'order wire rolls' },
      ],
      [
        { conversation_id: vid(0xc), title: null },
        { conversation_id: vid(0xd), title: '' },
      ],
    );
    const out = voiceInboxPlacementCandidates(25);
    assert.deepEqual(
      out.map((c) => c.goal),
      ['order wire rolls', 'review the sketch', 'plan the fence gate'],
    );
  });

  it('inflight is true exactly for the five in-flight states', async () => {
    const states = [
      'received',
      'transcribing',
      'routed',
      'running',
      'awaiting_input',
      'done',
      'failed',
      'cancelled',
      'transcribe_failed',
    ];
    await buildLedger(
      states.map((state, i) => ({ conversation_id: vid(0x10 + i), state, updated_at: `2026-09-18T08:${String(10 + i).padStart(2, '0')}:00Z` })),
    );
    const out = voiceInboxPlacementCandidates(25);
    const inflightStates = new Set(['received', 'transcribing', 'routed', 'running', 'awaiting_input']);
    for (let i = 0; i < states.length; i++) {
      const c = out.find((x) => x.conversationId === vid(0x10 + i));
      assert.ok(c, `candidate ${vid(0x10 + i)} (${states[i]}) missing`);
      assert.equal(c.inflight, inflightStates.has(states[i]), `state ${states[i]} misclassified`);
    }
  });
});

describe('voiceInboxPlacementCandidates — cap and m3 exemption', async () => {
  it('cap truncates oldest-updated-first; kept stay newest-updated first', async () => {
    await buildLedger(
      Array.from({ length: 5 }, (_, i) => ({
        conversation_id: vid(0x20 + i),
        state: 'done',
        updated_at: `2026-09-18T08:0${i}:00Z`,
      })),
    );
    const out = voiceInboxPlacementCandidates(2);
    assert.deepEqual(out.map((c) => c.conversationId), [vid(0x24), vid(0x23)]);
  });

  it('m3: the current conversation is swapped in and the OLDEST KEPT is evicted', async () => {
    await buildLedger(
      [0, 1, 2].map((i) => ({
        conversation_id: vid(0x30 + i),
        state: 'running',
        updated_at: `2026-09-18T08:0${i}:00Z`,
      })),
    );
    // Cap 2 without the exemption drops the oldest (08:00 = vid(0x30)).
    // currentConversationId = vid(0x30) -> swapped IN; the oldest KEPT
    // (08:01 = vid(0x31)) is evicted instead.
    const out = voiceInboxPlacementCandidates(2, vid(0x30));
    assert.deepEqual(out.map((c) => c.conversationId), [vid(0x32), vid(0x30)]);
    assert.equal(out.some((c) => c.conversationId === vid(0x31)), false);
  });

  it('m3: exemption is a no-op when the current conversation survives truncation', async () => {
    await buildLedger(
      [0, 1, 2].map((i) => ({
        conversation_id: vid(0x40 + i),
        state: 'done',
        updated_at: `2026-09-18T09:0${i}:00Z`,
      })),
    );
    // The current conversation is the NEWEST — already kept, nothing evicted.
    const out = voiceInboxPlacementCandidates(2, vid(0x42));
    assert.deepEqual(out.map((c) => c.conversationId), [vid(0x42), vid(0x41)]);
  });

  it('m3: an unknown or malformed current conversation id is ignored', async () => {
    await buildLedger(
      [0, 1, 2].map((i) => ({
        conversation_id: vid(0x50 + i),
        state: 'done',
        updated_at: `2026-09-18T10:0${i}:00Z`,
      })),
    );
    const unknown = voiceInboxPlacementCandidates(2, vid(0xff));
    assert.deepEqual(unknown.map((c) => c.conversationId), [vid(0x52), vid(0x51)]);
    const malformed = voiceInboxPlacementCandidates(2, 'not-an-id');
    assert.deepEqual(malformed.map((c) => c.conversationId), [vid(0x52), vid(0x51)]);
  });

  it('rows with empty conversation_id never appear (I-1 structural exclusion)', async () => {
    await buildLedger([
      { conversation_id: '', state: 'running', updated_at: '2026-09-18T11:00:00Z' },
      { conversation_id: vid(0x60), state: 'done', updated_at: '2026-09-18T11:01:00Z' },
    ]);
    const out = voiceInboxPlacementCandidates(25);
    assert.deepEqual(out.map((c) => c.conversationId), [vid(0x60)]);
  });

  it('cap 0 or negative returns []', async () => {
    await buildLedger([{ conversation_id: vid(0x61), state: 'done', updated_at: '2026-09-18T11:02:00Z' }]);
    assert.deepEqual(voiceInboxPlacementCandidates(0), []);
    assert.deepEqual(voiceInboxPlacementCandidates(-3), []);
  });
});

describe('voiceInboxPlacementCandidates — fail-open (each proven against a discriminating bad fixture)', async () => {
  it('missing ledger file -> []', async () => {
    await mkdir(ledgerDir(), { recursive: true });
    assert.deepEqual(voiceInboxPlacementCandidates(25), []);
  });

  it('schema without the columns the query names (pre-updated_at tasks) -> [] not a crash', async () => {
    // The GOOD path is proven by every test above returning rows from the same
    // call; this is the known-bad twin (2026-09-09 rule) that must take the
    // failure path.
    await mkdir(ledgerDir(), { recursive: true });
    const db = new Database(voiceInboxLedgerPath());
    try {
      db.exec('CREATE TABLE tasks (task_id TEXT PRIMARY KEY, state TEXT NOT NULL)');
      db.prepare('INSERT INTO tasks (task_id, state) VALUES (?, ?)').run(vid(0x62), 'running');
    } finally {
      db.close();
    }
    assert.deepEqual(voiceInboxPlacementCandidates(25), []);
  });
});

// WP-2 (2026-09-22 lost-followup incident): the fallback sweep's awaiting_input
// candidate reader — byte-twin of voiceInboxRunningWithDispatch with
// state='awaiting_input'. The dispatch-id clause is the same C4 rule: a
// standing auth task parks at awaiting_input with a NULL dispatch id and must
// never match.
interface AwaitingFixtureRow {
  task_id: string;
  state: string;
  worker_dispatch_id?: string | null;
  updated_at: string;
}

/** Minimal tasks-table fixture carrying ONLY the columns the awaiting reader's
 *  SELECT names (plus tenant_id, which the real table declares NOT NULL) —
 *  including the four v19 `device_*` columns the reader now carries for the
 *  fallback's replayed injection text (AI-404). */
async function buildDispatchLedger(rows: AwaitingFixtureRow[]): Promise<void> {
  await mkdir(ledgerDir(), { recursive: true });
  const db = new Database(voiceInboxLedgerPath());
  try {
    db.exec(`CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL,
      routed_to TEXT,
      request_text TEXT NOT NULL,
      worker_dispatch_id TEXT,
      updated_at TEXT NOT NULL,
      device_os TEXT,
      device_install TEXT,
      device_timezone TEXT,
      device_locale TEXT
    )`);
    const ins = db.prepare(
      `INSERT INTO tasks (task_id, tenant_id, conversation_id, state, routed_to, request_text, worker_dispatch_id, updated_at)
       VALUES (?, 't-fixture', ?, ?, '100_1', ?, ?, ?)`
    );
    for (const r of rows) {
      ins.run(r.task_id, r.task_id, r.state, `do ${r.task_id}`, r.worker_dispatch_id ?? null, r.updated_at);
    }
  } finally {
    db.close();
  }
}

describe('voiceInboxAwaitingWithDispatch — awaiting_input candidates (WP-2)', async () => {
  const CUTOFF = '2026-09-22T12:00:00Z';

  it('VI-A1: an awaiting_input task with a dispatch id, updated before the cutoff, is returned with the full row shape', async () => {
    await buildDispatchLedger([
      { task_id: vid(0x70), state: 'awaiting_input', worker_dispatch_id: 'd1', updated_at: '2026-09-22T11:00:00Z' },
      { task_id: vid(0x71), state: 'awaiting_input', worker_dispatch_id: 'd2', updated_at: '2026-09-22T11:30:00Z' },
    ]);
    const out = voiceInboxAwaitingWithDispatch(CUTOFF);
    assert.equal(out.length, 2);
    // Oldest-updated first, same ordering contract as the running reader.
    assert.equal(out[0].task_id, vid(0x70));
    assert.equal(out[0].worker_dispatch_id, 'd1');
    assert.equal(out[0].tenant_id, 't-fixture');
    assert.equal(out[0].conversation_id, vid(0x70));
    assert.equal(out[0].routed_to, '100_1');
    assert.equal(out[0].updated_at, '2026-09-22T11:00:00Z');
  });

  it('VI-A2 (C4 control): NULL/empty dispatch ids and a running task are never returned', async () => {
    await buildDispatchLedger([
      { task_id: vid(0x72), state: 'awaiting_input', worker_dispatch_id: null, updated_at: '2026-09-22T11:00:00Z' },
      { task_id: vid(0x73), state: 'awaiting_input', worker_dispatch_id: '', updated_at: '2026-09-22T11:00:00Z' },
      { task_id: vid(0x74), state: 'running', worker_dispatch_id: 'd3', updated_at: '2026-09-22T11:00:00Z' },
      { task_id: vid(0x75), state: 'awaiting_input', worker_dispatch_id: 'd4', updated_at: '2026-09-22T11:00:00Z' },
    ]);
    const out = voiceInboxAwaitingWithDispatch(CUTOFF);
    assert.deepEqual(out.map((r) => r.task_id), [vid(0x75)]);
  });

  it('VI-A3: an awaiting task updated AFTER the cutoff is absent', async () => {
    await buildDispatchLedger([
      { task_id: vid(0x76), state: 'awaiting_input', worker_dispatch_id: 'd5', updated_at: '2026-09-22T12:30:00Z' },
      { task_id: vid(0x77), state: 'awaiting_input', worker_dispatch_id: 'd6', updated_at: '2026-09-22T11:59:00Z' },
    ]);
    const out = voiceInboxAwaitingWithDispatch(CUTOFF);
    assert.deepEqual(out.map((r) => r.task_id), [vid(0x77)]);
  });

  it('VI-A3b: a missing ledger file fails open to []', async () => {
    await mkdir(ledgerDir(), { recursive: true });
    assert.deepEqual(voiceInboxAwaitingWithDispatch(CUTOFF), []);
  });
});

describe('voiceInboxPlacementCandidates — tenant scope (leak-fence code recheck, 2026-11-23)', () => {
  /** Two tenants' conversations in one ledger (the real schema carries
   *  tenant_id on every tasks row). */
  async function buildTenantLedger(): Promise<void> {
    await mkdir(ledgerDir(), { recursive: true });
    const db = new Database(voiceInboxLedgerPath());
    try {
      db.exec(`CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, routed_to TEXT,
        request_text TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
      db.exec(`CREATE TABLE conversation_meta (
        conversation_id TEXT PRIMARY KEY, title TEXT, updated_at TEXT NOT NULL)`);
      const ins = db.prepare(
        `INSERT INTO tasks (task_id, tenant_id, conversation_id, state, routed_to, request_text, created_at, updated_at)
         VALUES (?, ?, ?, 'done', '0_0', ?, ?, ?)`
      );
      ins.run(vid(0x1), 't-op', vid(0x1), 'the operator private ask', '2026-11-20T10:00:00Z', '2026-11-20T10:00:00Z');
      ins.run(vid(0x2), 't-member', vid(0x2), 'her own ask', '2026-11-20T09:00:00Z', '2026-11-20T09:00:00Z');
      ins.run(vid(0x3), 't-op', vid(0x3), 'another operator ask', '2026-11-20T08:00:00Z', '2026-11-20T08:00:00Z');
    } finally {
      db.close();
    }
  }
  // Called through a widened signature so the case compiles against any
  // arity — the assertion is behavioural.
  const candidates = voiceInboxPlacementCandidates as unknown as (
    cap: number, current?: string, tenantId?: string,
  ) => ReturnType<typeof voiceInboxPlacementCandidates>;

  it('VT1: a tenant id scopes the candidates to that tenant\'s conversations only', async () => {
    await buildTenantLedger();
    assert.deepEqual(candidates(25, undefined, 't-member').map((c) => c.conversationId), [vid(0x2)]);
    assert.deepEqual(candidates(25, undefined, 't-op').map((c) => c.conversationId), [vid(0x1), vid(0x3)]);
  });

  it('VT2: the truncation count and the current-conversation swap stay inside the tenant', async () => {
    await buildTenantLedger();
    // cap 1 for the operator: two operator conversations exist; the member's
    // never counts toward truncation and is never swapped in.
    const out = candidates(1, vid(0x2), 't-op');
    assert.deepEqual(out.map((c) => c.conversationId), [vid(0x1)], 'a foreign-tenant current conversation is never swapped in');
  });

  it('VT3: no tenant id keeps the unscoped read (legacy callers byte-identical)', async () => {
    await buildTenantLedger();
    assert.deepEqual(candidates(25).map((c) => c.conversationId), [vid(0x1), vid(0x2), vid(0x3)]);
  });
});
