/**
 * Conversation-notes digest carriage (WP-P): the TS prompt builders place the
 * digest right after the briefing (target text) or after the device segment
 * (lean entry); the digest is absent-safe and whole-or-nothing under the route
 * text ceiling. The python twin is covered by tests/test_thread_notes_prompt.py.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger, upsertTenant } from '../ledger.js';
import { buildLeanEntryText, buildTargetInjectionText } from '../bridge-writer.js';
import {
  ROUTE_TEXT_MAX,
  conversationBriefingFloor,
  buildTargetInjectionTextWithBriefing,
  ledgerPathOf,
} from '../conversation-briefing.js';
import { DIGEST_MAX } from '../thread-notes-store.js';

const CONVO = 'vi-aaaaaaaaaaaa';
const DIGEST = '\n## Conversation notes\n- The brief lives at plans/x/BRIEF.md\n';

function makeFixture(): { db: ReturnType<typeof openLedger>; tenant: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-notes-prompt-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const tenant = upsertTenant(db, { telegramUserId: 42, telegramChatId: -100042 }).tenant_id;
  return {
    db,
    tenant,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function putDigest(fx: ReturnType<typeof makeFixture>, text: string): void {
  fx.db
    .prepare(
      `INSERT INTO conversation_notes_state (tenant_id, conversation_id, digest_text, digest_updated_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(fx.tenant, CONVO, text, '2026-11-30T00:00:00.000Z');
}

const base = { taskId: 'vi-bbbbbbbbbbbb', requestText: 'Do the thing', reason: 'r', repoRoot: '<repo>' };

describe('digest slot in the target injection text', () => {
  it('sits right after the briefing and before the framing/task header', () => {
    const text = buildTargetInjectionText({ ...base, conversationBriefing: 'BRIEFING ', notesDigest: DIGEST });
    assert.ok(text.includes(`Do the thing. BRIEFING ${DIGEST}[Voice task vi-bbbbbbbbbbbb routed`), text.slice(0, 300));
  });

  it('absent or empty digest renders exactly the pre-notes text', () => {
    const plain = buildTargetInjectionText({ ...base, conversationBriefing: 'BRIEFING ' });
    assert.equal(buildTargetInjectionText({ ...base, conversationBriefing: 'BRIEFING ', notesDigest: '' }), plain);
    assert.ok(!plain.includes('Conversation notes'));
    assert.notEqual(buildTargetInjectionText({ ...base, conversationBriefing: 'BRIEFING ', notesDigest: DIGEST }), plain);
  });
});

describe('digest slot in the lean entry', () => {
  it('rides after the request and before the protocol suffix; absent renders unchanged', () => {
    const plain = buildLeanEntryText({ taskId: base.taskId, requestText: 'Do the thing', repoRoot: '<repo>' });
    const withNotes = buildLeanEntryText({ taskId: base.taskId, requestText: 'Do the thing', repoRoot: '<repo>', notesDigest: DIGEST });
    assert.ok(withNotes.indexOf(DIGEST) > withNotes.indexOf('Do the thing.'));
    assert.ok(withNotes.indexOf(DIGEST) < withNotes.indexOf('Same voice-task protocol'));
    assert.equal(withNotes.replace(DIGEST, ''), plain);
    assert.equal(buildLeanEntryText({ taskId: base.taskId, requestText: 'Do the thing', repoRoot: '<repo>', notesDigest: '' }), plain);
  });
});

describe('buildTargetInjectionTextWithBriefing digest handling', () => {
  it('includes the stored digest, and is unchanged when the conversation has none', () => {
    const fx = makeFixture();
    try {
      const input = { ...base, conversationId: CONVO };
      const plain = buildTargetInjectionTextWithBriefing(fx.db, fx.tenant, input);
      assert.ok(!plain.includes('Conversation notes'));
      putDigest(fx, DIGEST);
      const withNotes = buildTargetInjectionTextWithBriefing(fx.db, fx.tenant, input);
      assert.equal(withNotes.split(DIGEST).length - 1, 1);
      assert.equal(withNotes.replace(DIGEST, ''), plain);
    } finally {
      fx.cleanup();
    }
  });

  it('drops the digest whole when adding it would exceed the route text ceiling', () => {
    const fx = makeFixture();
    try {
      const big = '\n## Conversation notes\n' + '- ' + 'n'.repeat(DIGEST_MAX - 30) + '\n';
      putDigest(fx, big);
      const floor = conversationBriefingFloor(CONVO, ledgerPathOf(fx.db), 'operator', fx.tenant);
      const probe = buildTargetInjectionText({ ...base, requestText: 'y'.repeat(100) });
      const overhead = probe.length - 100;
      // Plain render sits exactly at the budget floor boundary, so no clamp fires.
      const requestText = 'y'.repeat(ROUTE_TEXT_MAX - floor - overhead);
      const input = { ...base, requestText, conversationId: CONVO };
      const out = buildTargetInjectionTextWithBriefing(fx.db, fx.tenant, input);
      assert.ok(out.length <= ROUTE_TEXT_MAX);
      assert.ok(out.length + big.length > ROUTE_TEXT_MAX, 'fixture must make the digest overflow');
      assert.ok(!out.includes('Conversation notes'));
    } finally {
      fx.cleanup();
    }
  });
});
