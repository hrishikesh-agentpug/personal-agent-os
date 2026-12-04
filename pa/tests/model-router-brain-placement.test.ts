// Brain placement realization tests (unified routing brain phase B, WP-B4 -
// the PURE realization of the union placement answer). No I/O: the registry is
// built through `parseTopicRegistryJson` from a literal, and the ledger rows are
// a literal. Case ids are BP1..BP10 (plus BP11 for the two adapter helpers);
// the U1-U21 app-copy pins belong to WP-B19 and are a disjoint set.
//
// The ONE fixture is the spec's §4.3 registry. `5006` is the SAME-chat /
// `channel:'pwa'` canary that separates buildAreaCandidates' two telegram-only
// conditions (chat match vs channel match) from each other.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseTopicRegistryJson } from '../src/lib/topic-registry.js';
import type { TopicRegistryEntry } from '../src/lib/topic-registry.js';
import type { ClassifiedUnionPlacement } from '../src/lib/model-router/needs-classifier.js';
import {
  AREA_PROPOSAL_REASON,
  buildAreaCandidates,
  buildAreaProposalDetail,
  conversationCandidateViews,
  conversationCandidatesFromLedger,
  resolveBrainPlacement,
} from '../src/lib/model-router/brain-placement.js';
import type { ConversationCandidate, ResolveBrainPlacementCtx } from '../src/lib/model-router/brain-placement.js';

// The spec §4.3 fixture, byte-for-byte.
const REGISTRY_JSON = {
  '-1001234567890': {
    '5001': { name: 'Shopping', kind: 'standing' },
    '5002': { name: 'Farm' },
    '5003': { name: 'Ops', kind: 'ops' },
    '5004': { name: 'Old', hidden: true },
    '5006': { name: 'Mirror', channel: 'pwa' },
  },
  '-1009999999999': { '7001': { name: 'Other chat' } },
  '0': { '0': { name: 'Inbox', channel: 'pwa' }, '5': { name: 'Garden', channel: 'pwa' } },
};

// parseTopicRegistryJson's output order: '0' is a JS array-index key, so the
// 0_* lanes enumerate BEFORE both negative telegram chat ids.
const entries: TopicRegistryEntry[] = parseTopicRegistryJson(REGISTRY_JSON);

const CONVERSATIONS: ConversationCandidate[] = [
  { id: 'vi-0123456789ab', goal: 'fix the farm gate', status: 'running', inflight: true, routedTo: '-1001234567890_5002' },
  { id: 'vi-00000000000c', goal: 'old', status: 'done', inflight: false, routedTo: null },
];

const AREA_KEYS = new Set(['-1001234567890_5001', '-1001234567890_5002', '0_0', '0_5', '-1001234567890_5006', '-1009999999999_7001']);

function ctx(over: Partial<ResolveBrainPlacementCtx> = {}): ResolveBrainPlacementCtx {
  return { conversations: CONVERSATIONS, areaKeys: AREA_KEYS, hasOrigin: false, ...over };
}

function answer(over: Partial<ClassifiedUnionPlacement> & { choice: ClassifiedUnionPlacement['choice'] }): ClassifiedUnionPlacement {
  return { targets: [], confidence: 0.95, ...over };
}

describe('brain placement realization (WP-B4)', () => {
  it('registry fixture enumerates 0_* lanes before both telegram chats', () => {
    // Guard for the ordering note the id expectations below ride on.
    assert.deepEqual(entries.map((e) => e.key), [
      '0_0', '0_5',
      '-1001234567890_5001', '-1001234567890_5002', '-1001234567890_5003',
      '-1001234567890_5004', '-1001234567890_5006',
      '-1009999999999_7001',
    ]);
  });

  it('BP1 join realizes into the conversation\'s routed topic', () => {
    assert.deepEqual(
      resolveBrainPlacement(answer({ choice: 'join', targets: ['vi-0123456789ab'] }), ctx()),
      { kind: 'join', conversationId: 'vi-0123456789ab', routedTo: '-1001234567890_5002' },
    );
  });

  it('BP2 a join that points back at the origin is current (or none without an origin)', () => {
    const a = answer({ choice: 'join', targets: ['vi-0123456789ab'] });
    assert.deepEqual(
      resolveBrainPlacement(a, ctx({ hasOrigin: true, originConversationId: 'vi-0123456789ab' })),
      { kind: 'current' },
    );
    // Same self-pointing answer, no origin to fall back on: none, never a join
    // back into the conversation the item already belongs to.
    assert.deepEqual(
      resolveBrainPlacement(a, ctx({ hasOrigin: false, originConversationId: 'vi-0123456789ab' })),
      { kind: 'none' },
    );
  });

  it('BP3 a join into a conversation with no routed topic degrades to the fallback', () => {
    const a = answer({ choice: 'join', targets: ['vi-00000000000c'] });
    assert.deepEqual(resolveBrainPlacement(a, ctx({ hasOrigin: true })), { kind: 'current' });
    assert.deepEqual(resolveBrainPlacement(a, ctx({ hasOrigin: false })), { kind: 'none' });
  });

  it('BP4 place realizes into an offered area; the origin area means current', () => {
    const a = answer({ choice: 'place', targets: ['-1001234567890_5001'] });
    assert.deepEqual(resolveBrainPlacement(a, ctx()), { kind: 'place', areaKey: '-1001234567890_5001' });
    assert.deepEqual(
      resolveBrainPlacement(a, ctx({ hasOrigin: true, originKey: '-1001234567890_5001' })),
      { kind: 'current' },
    );
  });

  it('BP5 new_area files into the bucket', () => {
    assert.deepEqual(resolveBrainPlacement(answer({ choice: 'new_area' }), ctx()), { kind: 'bucket' });
  });

  it('BP6 splits validate, dedupe and degrade below two parts', () => {
    assert.deepEqual(
      resolveBrainPlacement(
        answer({ choice: 'split3', targets: ['vi-0123456789ab', '-1001234567890_5001', 'new_area'] }),
        ctx(),
      ),
      {
        kind: 'split',
        parts: [
          { kind: 'join', conversationId: 'vi-0123456789ab', routedTo: '-1001234567890_5002' },
          { kind: 'place', areaKey: '-1001234567890_5001' },
          { kind: 'bucket' },
        ],
      },
    );
    // split2 naming the SAME area twice dedupes to one part.
    assert.deepEqual(
      resolveBrainPlacement(
        answer({ choice: 'split2', targets: ['-1001234567890_5001', '-1001234567890_5001'] }),
        ctx(),
      ),
      { kind: 'place', areaKey: '-1001234567890_5001' },
    );
  });

  it('BP7 a degraded answer (absent choice / invalid target) falls back', () => {
    const absent = answer({ choice: 'join', targets: ['vi-0123456789ab'], absentChoice: true });
    assert.deepEqual(resolveBrainPlacement(absent, ctx({ hasOrigin: true })), { kind: 'current' });
    assert.deepEqual(resolveBrainPlacement(absent, ctx({ hasOrigin: false })), { kind: 'none' });
    const invalid = answer({ choice: 'join', targets: ['vi-0123456789ab'], invalidTarget: true });
    assert.deepEqual(resolveBrainPlacement(invalid, ctx({ hasOrigin: true })), { kind: 'current' });
    assert.deepEqual(resolveBrainPlacement(invalid, ctx({ hasOrigin: false })), { kind: 'none' });
  });

  it('BP8 telegram-origin candidates keep own-chat telegram rows, minus excludeKeys', () => {
    // The same-chat `channel:'pwa'` canary 5006 is dropped even though its chat matches.
    assert.deepEqual(
      buildAreaCandidates(entries, { originChannel: 'telegram', originChatId: '-1001234567890', excludeKeys: ['-1001234567890_5002'] }),
      [{ id: '-1001234567890_5001', name: 'Shopping' }],
    );
  });

  it('BP8b pwa-origin candidates keep every route candidate; 0_* lanes are not last', () => {
    assert.deepEqual(
      buildAreaCandidates(entries, { originChannel: 'pwa', excludeKeys: ['0_0'] }).map((c) => c.id),
      ['-1001234567890_5001', '0_5', '-1001234567890_5002', '-1001234567890_5006', '-1009999999999_7001'],
    );
  });

  it('BP9 candidate parity — the two origin flavours DIFFER (gate 11.1 / B-D4)', () => {
    const telegram = buildAreaCandidates(entries, { originChannel: 'telegram', originChatId: '-1001234567890', excludeKeys: [] });
    const pwa = buildAreaCandidates(entries, { originChannel: 'pwa', excludeKeys: [] });
    assert.deepEqual(telegram.map((c) => c.id), ['-1001234567890_5001', '-1001234567890_5002']);
    assert.deepEqual(pwa.map((c) => c.id), [
      '-1001234567890_5001', '0_0', '0_5',
      '-1001234567890_5002', '-1001234567890_5006', '-1009999999999_7001',
    ]);
    assert.notDeepEqual(telegram, pwa);
  });

  it('BP9b the chat guard is live in the other direction too', () => {
    assert.deepEqual(
      buildAreaCandidates(entries, { originChannel: 'telegram', originChatId: '-1009999999999', excludeKeys: [] }).map((c) => c.id),
      ['-1009999999999_7001'],
    );
  });

  it('BP10 the area-proposal detail is `<excerpt> | brain new_area`, excerpt capped at 120', () => {
    assert.equal(AREA_PROPOSAL_REASON, 'brain new_area');
    assert.equal(
      buildAreaProposalDetail('  Start tracking\n my  garden | plants '),
      'Start tracking my garden / plants | brain new_area',
    );
    const long = buildAreaProposalDetail('x'.repeat(300));
    const [excerpt, reason] = long.split(' | ');
    assert.equal(excerpt!.length, 120);
    assert.equal(reason, AREA_PROPOSAL_REASON);
  });

  it('BP11 the two adapter helpers map and cap without inventing fields', () => {
    const rows = [
      { conversationId: 'vi-0123456789ab', goal: 'fix the farm gate', status: 'running', inflight: true, routedTo: '-1001234567890_5002' },
      { conversationId: 'vi-00000000000c', goal: 'old', status: 'done', inflight: false, routedTo: null },
    ];
    assert.deepEqual(conversationCandidatesFromLedger(rows), CONVERSATIONS);
    assert.deepEqual(conversationCandidatesFromLedger(rows, 'vi-0123456789ab'), [CONVERSATIONS[1]]);
    assert.deepEqual(conversationCandidateViews(CONVERSATIONS, 80), [
      { id: 'vi-0123456789ab', goal: 'fix the farm gate', status: 'running', inflight: true },
      { id: 'vi-00000000000c', goal: 'old', status: 'done', inflight: false },
    ]);
    assert.deepEqual(conversationCandidateViews(CONVERSATIONS, 3), [
      { id: 'vi-0123456789ab', goal: 'fix', status: 'running', inflight: true },
      { id: 'vi-00000000000c', goal: 'old', status: 'done', inflight: false },
    ]);
  });
});
