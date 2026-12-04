/**
 * Sticky conversation summary lines — the write-path gates on
 * `setConversationMeta` (src/ledger.ts). Workers resend --title/--recap on
 * every completion; the gates refuse paraphrase-level rewrites (token
 * containment) and rate-limit genuine changes (age off the
 * title_updated_at/recap_updated_at stamps), with `force` overriding both.
 * Mirrors tests/test_sticky_conversation_meta.py (the python shared helper's
 * twin) — edit both together. The migration case drives the REAL openLedger
 * path over a pre-sticky ledger file.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getConversationMeta,
  openLedger,
  setConversationMeta,
  summaryContainment,
  summaryTokens,
  upsertTenant,
} from '../ledger.js';

const T_A = 't-111';
const CID = 'vi-aaaaaaaaaaaa';
const T0 = '2026-10-19T12:00:00.000Z';

const STORED_TITLE = 'Renew passport';
const TITLE_PARAPHRASE = 'Renew the passport today'; // containment 1.0 vs STORED_TITLE
const TITLE_DIFFERENT = 'Buy groceries'; // containment 0.0 vs STORED_TITLE

const STORED_RECAP = 'Refund confirmed and ticket closes today';
const RECAP_PARAPHRASE = 'The refund is confirmed; the ticket closes today.';
const RECAP_DIFFERENT = 'Switched to the premium plan after the trial.';

/** Hours (fractional) before T0, in the writers' ISO Z shape. */
function before(hours: number): string {
  return new Date(Date.parse(T0) - hours * 3_600_000).toISOString();
}

interface Fixture {
  db: ReturnType<typeof openLedger>;
  dir: string;
}

function makeLedger(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-sticky-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  upsertTenant(db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Tenant A' });
  return { db, dir };
}

function seedMeta(
  f: Fixture,
  fields: { title?: string; recap?: string; titleUpdatedAt?: string; recapUpdatedAt?: string }
): void {
  f.db
    .prepare(
      `INSERT INTO conversation_meta (conversation_id, tenant_id, title, recap, updated_at,
       title_updated_at, recap_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(CID, T_A, fields.title ?? null, fields.recap ?? null, T0, fields.titleUpdatedAt ?? null, fields.recapUpdatedAt ?? null);
}

function setMeta(
  f: Fixture,
  patch: { title?: string; recap?: string },
  options: { titleIfAbsent?: boolean; force?: boolean } = {}
): void {
  setConversationMeta(f.db, T_A, CID, patch, T0, options);
}

describe('sticky conversation meta — first write stamps', () => {
  it('a first title writes and stamps title_updated_at', () => {
    const f = makeLedger();
    try {
      setMeta(f, { title: STORED_TITLE });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, STORED_TITLE);
      assert.equal(meta?.title_updated_at, T0);
      assert.equal(meta?.updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('a first recap writes and stamps recap_updated_at', () => {
    const f = makeLedger();
    try {
      setMeta(f, { recap: STORED_RECAP });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.recap, STORED_RECAP);
      assert.equal(meta?.recap_updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe('sticky conversation meta — containment gate', () => {
  it('a paraphrase title is suppressed; stored title, stamp and updated_at unchanged', () => {
    const f = makeLedger();
    try {
      const stamp = before(48);
      seedMeta(f, { title: STORED_TITLE, titleUpdatedAt: stamp });
      setMeta(f, { title: TITLE_PARAPHRASE });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, STORED_TITLE);
      assert.equal(meta?.title_updated_at, stamp);
      assert.equal(meta?.updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('a paraphrase recap is suppressed', () => {
    const f = makeLedger();
    try {
      const stamp = before(48);
      seedMeta(f, { recap: STORED_RECAP, recapUpdatedAt: stamp });
      setMeta(f, { recap: RECAP_PARAPHRASE });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.recap, STORED_RECAP);
      assert.equal(meta?.recap_updated_at, stamp);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe('sticky conversation meta — age gates', () => {
  it('a different title inside the 6h window is suppressed', () => {
    const f = makeLedger();
    try {
      const stamp = before(1);
      seedMeta(f, { title: STORED_TITLE, titleUpdatedAt: stamp });
      setMeta(f, { title: TITLE_DIFFERENT });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, STORED_TITLE);
      assert.equal(meta?.title_updated_at, stamp);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('a different title after 6h is written and restamped', () => {
    const f = makeLedger();
    try {
      seedMeta(f, { title: STORED_TITLE, titleUpdatedAt: before(7) });
      setMeta(f, { title: TITLE_DIFFERENT });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, TITLE_DIFFERENT);
      assert.equal(meta?.title_updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('a different recap inside the 60min window is suppressed; after it, written and restamped', () => {
    const f = makeLedger();
    try {
      const fresh = before(0.5); // 30 min
      seedMeta(f, { recap: STORED_RECAP, recapUpdatedAt: fresh });
      setMeta(f, { recap: RECAP_DIFFERENT });
      let meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.recap, STORED_RECAP);
      assert.equal(meta?.recap_updated_at, fresh);

      const stale = before(2); // 2 hours
      f.db.prepare('UPDATE conversation_meta SET recap_updated_at = ? WHERE conversation_id = ?').run(stale, CID);
      setMeta(f, { recap: RECAP_DIFFERENT });
      meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.recap, RECAP_DIFFERENT);
      assert.equal(meta?.recap_updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe('sticky conversation meta — titleIfAbsent and force', () => {
  it('titleIfAbsent with a stored title writes nothing, even past the age window', () => {
    const f = makeLedger();
    try {
      const stamp = before(48);
      seedMeta(f, { title: STORED_TITLE, titleUpdatedAt: stamp });
      setMeta(f, { title: TITLE_DIFFERENT }, { titleIfAbsent: true });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, STORED_TITLE);
      assert.equal(meta?.title_updated_at, stamp);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('titleIfAbsent with no stored title writes and stamps', () => {
    const f = makeLedger();
    try {
      setMeta(f, { title: STORED_TITLE }, { titleIfAbsent: true });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, STORED_TITLE);
      assert.equal(meta?.title_updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('force overwrites a paraphrase title AND recap and restamps both', () => {
    const f = makeLedger();
    try {
      const fresh = before(5 / 60); // 5 minutes
      seedMeta(f, { title: STORED_TITLE, recap: STORED_RECAP, titleUpdatedAt: fresh, recapUpdatedAt: fresh });
      setMeta(f, { title: TITLE_PARAPHRASE, recap: RECAP_PARAPHRASE }, { force: true });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, TITLE_PARAPHRASE);
      assert.equal(meta?.recap, RECAP_PARAPHRASE);
      assert.equal(meta?.title_updated_at, T0);
      assert.equal(meta?.recap_updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe('sticky conversation meta — next_action regression', () => {
  it('the none-leading filler still normalizes to NULL', () => {
    const f = makeLedger();
    try {
      seedMeta(f, { title: STORED_TITLE });
      f.db.prepare('UPDATE conversation_meta SET next_action = ? WHERE conversation_id = ?').run('Approve the invoice', CID);
      setConversationMeta(f.db, T_A, CID, { next_action: 'None.' }, T0);
      assert.equal(getConversationMeta(f.db, T_A, CID)?.next_action, null);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

// --- 10. anti-flip guard (operator ruling 2026-10-30) ------------------------
// A complete subject flip (containment < TITLE_FLIP_MAX_OVERLAP 0.2 /
// RECAP_FLIP_MAX_OVERLAP 0.15 vs stored) on a conversation with >=
// FLIP_GUARD_MIN_CONVERSATION_TASKS 6 tasks is refused unless force
// (--revise-summary) — short conversations and first-ever writes are exempt.
// The guard arms only fire when the sticky containment/age arms did NOT
// already suppress. Silent in TS setConversationMeta (the library twin).

const TITLE_EDGE_STORED = 'alpha bravo charlie delta echo'; // 5 tokens
const TITLE_EDGE_CAND = 'alpha victor whiskey xray yankee'; // shares {alpha}: containment exactly 0.2
const TITLE_JUST_BELOW_STORED = 'alpha bravo charlie delta echo hotel'; // 6 tokens
const TITLE_JUST_BELOW_CAND = 'alpha victor whiskey xray yankee kilo'; // min(6,6)=6 -> 1/6 < 0.2

function seedTasks(f: Fixture, count: number): void {
  const stmt = f.db.prepare(
    `INSERT INTO tasks (task_id, tenant_id, source, request_text, state, created_at, updated_at, conversation_id)
     VALUES (?, ?, 'text', 'test request', 'done', ?, ?, ?)`
  );
  for (let i = 0; i < count; i++) {
    stmt.run(`vi-task-${i}-${Math.random().toString(36).slice(2, 8)}`, T_A, T0, T0, CID);
  }
}

describe('sticky conversation meta — anti-flip guard (operator ruling 2026-10-30)', () => {
  it('title flip refused on a 6-task conversation', () => {
    const f = makeLedger();
    try {
      seedTasks(f, 6);
      const stamp = before(48); // outside the 6h age window; containment arm passes
      seedMeta(f, { title: STORED_TITLE, titleUpdatedAt: stamp });
      setMeta(f, { title: TITLE_DIFFERENT });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, STORED_TITLE);
      assert.equal(meta?.title_updated_at, stamp);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('title flip accepted with revise_summary (force)', () => {
    const f = makeLedger();
    try {
      seedTasks(f, 6);
      seedMeta(f, { title: STORED_TITLE, titleUpdatedAt: before(48) });
      setMeta(f, { title: TITLE_DIFFERENT }, { force: true });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, TITLE_DIFFERENT);
      assert.equal(meta?.title_updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('title flip exempt on a 5-task conversation', () => {
    const f = makeLedger();
    try {
      seedTasks(f, 5);
      seedMeta(f, { title: STORED_TITLE, titleUpdatedAt: before(48) });
      setMeta(f, { title: TITLE_DIFFERENT });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, TITLE_DIFFERENT);
      assert.equal(meta?.title_updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('recap flip refused on a 6-task conversation', () => {
    const f = makeLedger();
    try {
      seedTasks(f, 6);
      const stamp = before(1.5); // 90 min; outside the 60min age window
      seedMeta(f, { recap: STORED_RECAP, recapUpdatedAt: stamp });
      setMeta(f, { recap: RECAP_DIFFERENT });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.recap, STORED_RECAP);
      assert.equal(meta?.recap_updated_at, stamp);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('recap flip accepted with revise_summary (force)', () => {
    const f = makeLedger();
    try {
      seedTasks(f, 6);
      seedMeta(f, { recap: STORED_RECAP, recapUpdatedAt: before(1.5) });
      setMeta(f, { recap: RECAP_DIFFERENT }, { force: true });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.recap, RECAP_DIFFERENT);
      assert.equal(meta?.recap_updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('paraphrase arm still fires before flip guard', () => {
    const f = makeLedger();
    try {
      seedTasks(f, 6);
      const stamp = before(48);
      seedMeta(f, { title: STORED_TITLE, titleUpdatedAt: stamp });
      setMeta(f, { title: TITLE_PARAPHRASE });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, STORED_TITLE);
      assert.equal(meta?.title_updated_at, stamp);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('first-ever title ignores flip guard', () => {
    const f = makeLedger();
    try {
      seedTasks(f, 6);
      setMeta(f, { title: STORED_TITLE });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, STORED_TITLE);
      assert.equal(meta?.title_updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('titleIfAbsent path ignores flip guard', () => {
    const f = makeLedger();
    try {
      seedTasks(f, 6);
      const stamp = before(48);
      seedMeta(f, { title: STORED_TITLE, titleUpdatedAt: stamp });
      setMeta(f, { title: TITLE_DIFFERENT }, { titleIfAbsent: true });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, STORED_TITLE);
      assert.equal(meta?.title_updated_at, stamp);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('title flip boundary exactly 0.2 is allowed', () => {
    const f = makeLedger();
    try {
      seedTasks(f, 6);
      seedMeta(f, { title: TITLE_EDGE_STORED, titleUpdatedAt: before(48) });
      assert.equal(
        summaryContainment(summaryTokens(TITLE_EDGE_CAND), summaryTokens(TITLE_EDGE_STORED)),
        0.2
      );
      setMeta(f, { title: TITLE_EDGE_CAND });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, TITLE_EDGE_CAND);
      assert.equal(meta?.title_updated_at, T0);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('title flip just below 0.2 is refused', () => {
    const f = makeLedger();
    try {
      seedTasks(f, 6);
      const stamp = before(48);
      seedMeta(f, { title: TITLE_JUST_BELOW_STORED, titleUpdatedAt: stamp });
      assert.ok(
        summaryContainment(summaryTokens(TITLE_JUST_BELOW_CAND), summaryTokens(TITLE_JUST_BELOW_STORED)) < 0.2
      );
      setMeta(f, { title: TITLE_JUST_BELOW_CAND });
      const meta = getConversationMeta(f.db, T_A, CID);
      assert.equal(meta?.title, TITLE_JUST_BELOW_STORED);
      assert.equal(meta?.title_updated_at, stamp);
    } finally {
      f.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe('sticky conversation meta — tokenization units', () => {
  it('summaryTokens drops stopwords and single-character tokens', () => {
    assert.deepEqual([...summaryTokens('The Refund is A-OK!')].sort(), ['ok', 'refund']);
    assert.equal(summaryTokens('').size, 0);
  });

  it('summaryContainment: empty sets are 0.0, overlap normalizes by the smaller set', () => {
    const cand = new Set(['refund', 'confirmed']);
    const stored = new Set(['refund', 'confirmed', 'ticket', 'closes', 'today']);
    assert.equal(summaryContainment(cand, stored), 1.0);
    assert.equal(summaryContainment(new Set(), stored), 0.0);
    assert.equal(summaryContainment(cand, new Set()), 0.0);
  });
});

describe('sticky conversation meta — migration', () => {
  it('openLedger adds the two stamp columns to a pre-sticky conversation_meta', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-sticky-migrate-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      const legacy = new Database(dbPath);
      legacy.exec(`CREATE TABLE conversation_meta (
        conversation_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        title TEXT,
        recap TEXT,
        next_action TEXT,
        updated_at TEXT NOT NULL,
        viewed_at TEXT
      )`);
      legacy.close();
    }
    const db = openLedger(dbPath);
    try {
      const cols = new Set(
        (db.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name)
      );
      assert.ok(cols.has('title_updated_at'), 'title_updated_at missing after migration');
      assert.ok(cols.has('recap_updated_at'), 'recap_updated_at missing after migration');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
