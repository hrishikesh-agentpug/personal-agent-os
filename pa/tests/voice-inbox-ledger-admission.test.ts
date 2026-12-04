import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'fs/promises';
import { join } from 'path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  voiceInboxLedgerPath,
  voiceInboxTerminalTaskIds,
  voiceInboxConversationAdmission,
  voiceInboxTaskConversationIds,
} from '../src/lib/voice-inbox-ledger.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

/** Single source of fixture ids — guarantees the `vi-<12 hex>` shape. */
const vid = (n: number): string => `vi-${n.toString(16).padStart(12, '0')}`;

interface AdmissionRow {
  task_id: string;
  conversation_id: string;
  state: string;
  /** Defaults to NOW: the staleness bound (AI-466) compares updated_at against
   *  real time, so absolute fixture timestamps are time bombs — every test
   *  that does not name an age gets a fresh row. */
  updated_at?: string;
}

/** Minimal tasks-table fixture carrying ONLY the columns the admission reader's
 *  SELECTs name (plus tenant_id, which the real table declares NOT NULL).
 *  Closes the handle before returning — a still-open handle on Windows turns
 *  the afterEach rm() into a silent no-op. */
async function buildAdmissionLedger(rows: AdmissionRow[]): Promise<void> {
  await mkdir(join(tempDir, 'voice-inbox'), { recursive: true });
  const db = new Database(voiceInboxLedgerPath());
  try {
    db.exec(`CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL,
      request_text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    const ins = db.prepare(
      `INSERT INTO tasks (task_id, tenant_id, conversation_id, state, request_text, created_at, updated_at)
       VALUES (?, 't-fixture', ?, ?, ?, ?, ?)`
    );
    const now = new Date().toISOString();
    for (const r of rows) {
      ins.run(r.task_id, r.conversation_id, r.state, `do ${r.task_id}`, now, r.updated_at ?? now);
    }
  } finally {
    db.close();
  }
}

describe('voiceInboxConversationAdmission — fixture freeze', () => {
  it('the seeded ledger is readable by the existing terminal-state reader', async () => {
    await buildAdmissionLedger([
      { task_id: vid(0x1), conversation_id: 'C', state: 'done' },
      { task_id: vid(0x2), conversation_id: 'C', state: 'routed' },
    ]);
    assert.deepEqual([...voiceInboxTerminalTaskIds([vid(0x1)])], [vid(0x1)]);
  });
});

describe('voiceInboxConversationAdmission — K5 serial admission read', () => {
  it('A1: a running sibling makes the conversation busy', async () => {
    await buildAdmissionLedger([
      { task_id: vid(0x1), conversation_id: 'C', state: 'running' },
      { task_id: vid(0x2), conversation_id: 'C', state: 'routed' },
    ]);
    const out = voiceInboxConversationAdmission([vid(0x2)]);
    assert.equal(out.size, 1);
    assert.deepEqual(out.get(vid(0x2)), { conversationId: 'C', busy: true });
  });

  it('A2: tasks in the admission set never make their OWN conversation busy', async () => {
    await buildAdmissionLedger([
      { task_id: vid(0x1), conversation_id: 'C', state: 'routed' },
      { task_id: vid(0x2), conversation_id: 'C', state: 'routed' },
    ]);
    const out = voiceInboxConversationAdmission([vid(0x1), vid(0x2)]);
    assert.equal(out.size, 2);
    assert.deepEqual(out.get(vid(0x1)), { conversationId: 'C', busy: false });
    assert.deepEqual(out.get(vid(0x2)), { conversationId: 'C', busy: false });
  });

  it('A3: an awaiting_input sibling is NOT busy (it is not running or routed)', async () => {
    await buildAdmissionLedger([
      { task_id: vid(0x1), conversation_id: 'C', state: 'awaiting_input' },
      { task_id: vid(0x2), conversation_id: 'C', state: 'routed' },
    ]);
    const out = voiceInboxConversationAdmission([vid(0x2)]);
    assert.deepEqual(out.get(vid(0x2)), { conversationId: 'C', busy: false });
  });

  it('A4: a missing ledger file fails open to an empty map', async () => {
    await mkdir(join(tempDir, 'voice-inbox'), { recursive: true });
    assert.equal(voiceInboxConversationAdmission([vid(0x2)]).size, 0);
  });

  it('A5: voiceInboxTaskConversationIds maps ids to conversations and drops malformed ids', async () => {
    await buildAdmissionLedger([
      { task_id: vid(0x1), conversation_id: 'C', state: 'running' },
      { task_id: vid(0x2), conversation_id: 'C', state: 'routed' },
    ]);
    const out = voiceInboxTaskConversationIds([vid(0x2), 'bad']);
    assert.deepEqual([...out.entries()], [[vid(0x2), 'C']]);
  });
});

describe('voiceInboxConversationAdmission — AI-466 staleness bound', () => {
  const daysAgo = (n: number): string => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

  it('AS1: a routed sibling with no updated_at movement for 15 days does NOT make the conversation busy (the dead-canary release)', async () => {
    await buildAdmissionLedger([
      { task_id: vid(0x1), conversation_id: 'C', state: 'routed', updated_at: daysAgo(15) },
      { task_id: vid(0x2), conversation_id: 'C', state: 'received' },
    ]);
    const out = voiceInboxConversationAdmission([vid(0x2)]);
    assert.deepEqual(out.get(vid(0x2)), { conversationId: 'C', busy: false });
  });

  it('AS2: a running sibling past the same bound is excluded too — the bound is the check, not the state', async () => {
    await buildAdmissionLedger([
      { task_id: vid(0x1), conversation_id: 'C', state: 'running', updated_at: daysAgo(2) },
      { task_id: vid(0x2), conversation_id: 'C', state: 'received' },
    ]);
    assert.deepEqual(voiceInboxConversationAdmission([vid(0x2)]).get(vid(0x2)), { conversationId: 'C', busy: false });
  });

  it('AS3: a FRESH routed sibling still makes the conversation busy (the hold keeps working)', async () => {
    await buildAdmissionLedger([
      { task_id: vid(0x1), conversation_id: 'C', state: 'routed', updated_at: daysAgo(0.25) },
      { task_id: vid(0x2), conversation_id: 'C', state: 'received' },
    ]);
    assert.deepEqual(voiceInboxConversationAdmission([vid(0x2)]).get(vid(0x2)), { conversationId: 'C', busy: true });
  });

  it('AS4: a sibling exactly at the 24h cutoff counts stale (<=, the lane-progress-watch direction)', async () => {
    await buildAdmissionLedger([
      { task_id: vid(0x1), conversation_id: 'C', state: 'routed', updated_at: daysAgo(1) },
      { task_id: vid(0x2), conversation_id: 'C', state: 'received' },
    ]);
    assert.deepEqual(voiceInboxConversationAdmission([vid(0x2)]).get(vid(0x2)), { conversationId: 'C', busy: false });
  });

  it('AS5: an unparseable updated_at still counts busy — fail safe toward holding', async () => {
    await buildAdmissionLedger([
      { task_id: vid(0x1), conversation_id: 'C', state: 'routed', updated_at: 'not-a-timestamp' },
      { task_id: vid(0x2), conversation_id: 'C', state: 'received' },
    ]);
    assert.deepEqual(voiceInboxConversationAdmission([vid(0x2)]).get(vid(0x2)), { conversationId: 'C', busy: true });
  });
});
