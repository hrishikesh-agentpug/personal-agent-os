import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseTopicRegistryJson,
  readTopicRegistry,
  resolveConversationChannel,
  isRouteCandidateEntry,
  resolveBucketKey,
  type TopicRegistryEntry,
} from '../src/lib/topic-registry.js';

describe('parseTopicRegistryJson', () => {
  it('parseTopicRegistryJson reads object and legacy string entries with keys', () => {
    const input = {
      '-1': {
        '0': 'General',
        '5': { name: 'health', description: 'd', guide_message_id: 42 },
      },
    };
    assert.deepEqual(parseTopicRegistryJson(input), [
      { chatId: '-1', threadId: 0, key: '-1_0', name: 'General', legacyString: true },
      {
        chatId: '-1',
        threadId: 5,
        key: '-1_5',
        name: 'health',
        description: 'd',
        guideMessageId: 42,
        legacyString: false,
      },
    ]);
  });

  it('parseTopicRegistryJson skips NaN thread ids, empty names and non-object chats', () => {
    const input = {
      '-1': { x: 'A', '1': '', '2': { name: '' }, '3': { name: 7 } },
      '-2': 'str',
      '-3': [1],
    };
    assert.deepEqual(parseTopicRegistryJson(input), []);
  });

  it('parses all six channel-wave fields on an object entry', () => {
    const input = {
      '0': {
        '3': {
          name: 'Inbox',
          channel: 'pwa',
          kind: 'standing',
          seed_id: 'seed-abc',
          lineage: { parent: '-100_4', splitAt: '2026-09-20T10:00:00Z' },
          tokens: ['inbox', 'tasks'],
          hidden: true,
        },
      },
    };
    assert.deepEqual(parseTopicRegistryJson(input), [
      {
        chatId: '0',
        threadId: 3,
        key: '0_3',
        name: 'Inbox',
        channel: 'pwa',
        kind: 'standing',
        seedId: 'seed-abc',
        lineage: { parent: '-100_4', splitAt: '2026-09-20T10:00:00Z' },
        tokens: ['inbox', 'tasks'],
        hidden: true,
        legacyString: false,
      },
    ]);
  });

  it('drops invalid-typed channel-wave fields to undefined', () => {
    const input = {
      '0': {
        '3': {
          name: 'Inbox',
          channel: 'matrix',        // closed enum
          kind: 'ephemeral',        // closed enum
          seed_id: 42,              // string only
          lineage: { parent: '0_1' }, // missing splitAt
          tokens: ['a', 7],         // non-string member
          hidden: 'yes',            // boolean only
        },
      },
    };
    const [entry] = parseTopicRegistryJson(input);
    assert.equal(entry.channel, undefined);
    assert.equal(entry.kind, undefined);
    assert.equal(entry.seedId, undefined);
    assert.equal(entry.lineage, undefined);
    assert.equal(entry.tokens, undefined);
    assert.equal(entry.hidden, undefined);
  });

  it('parses merged_into into mergedInto (lane librarian libn SPEC §2.1)', () => {
    const input = {
      '0': {
        '3': { name: 'Inbox', merged_into: '0_71' },
      },
    };
    assert.deepEqual(parseTopicRegistryJson(input), [
      { chatId: '0', threadId: 3, key: '0_3', name: 'Inbox', mergedInto: '0_71', legacyString: false },
    ]);
  });

  it('absent, non-string or blank merged_into keeps the golden shape exact (libn §2.1: absent ⇒ field omitted)', () => {
    const input = {
      '0': {
        '3': { name: 'Inbox', area_id: '-100_4' },  // absent merged_into → omitted
        '4': { name: 'Dup', merged_into: 42 },      // non-string → dropped
        '5': { name: 'Blank', merged_into: '' },    // blank string → dropped
      },
    };
    const entries = parseTopicRegistryJson(input);
    assert.deepEqual(entries[0], {
      chatId: '0', threadId: 3, key: '0_3', name: 'Inbox', areaId: '-100_4', legacyString: false,
    });
    assert.equal((entries[1] as { mergedInto?: unknown }).mergedInto, undefined);
    assert.equal((entries[2] as { mergedInto?: unknown }).mergedInto, undefined);
  });

  it('round-trips the new fields through a file write + parse', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pa-topic-registry-'));
    try {
      const path = join(tempDir, 'telegram-topic-names.json');
      const doc = {
        '0': {
          '0': { name: 'Lane', channel: 'pwa', kind: 'bucket', hidden: false, tokens: [] },
        },
      };
      writeFileSync(path, JSON.stringify(doc, null, 2), 'utf8');
      const [entry] = readTopicRegistry(path);
      assert.equal(entry.channel, 'pwa');
      assert.equal(entry.kind, 'bucket');
      assert.equal(entry.hidden, false);
      assert.deepEqual(entry.tokens, []);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('resolveConversationChannel', () => {
  const entries: TopicRegistryEntry[] = [
    {
      chatId: '-100', threadId: 7, key: '-100_7', name: 'T',
      channel: 'pwa', legacyString: false,
    },
  ];

  it('explicit channel field wins over the scope rule', () => {
    assert.deepEqual(resolveConversationChannel('-100_7', entries), {
      key: '-100_7', channel: 'pwa', entry: entries[0],
    });
  });

  it('0_x derives pwa, -100_x derives telegram', () => {
    assert.equal(resolveConversationChannel('0_9', entries).channel, 'pwa');
    assert.equal(resolveConversationChannel('-100_9', entries).channel, 'telegram');
  });

  it('absent key: 0_9 ⇒ pwa, 5_9 ⇒ telegram (no entry returned)', () => {
    const pwa = resolveConversationChannel('0_9', []);
    assert.equal(pwa.channel, 'pwa');
    assert.equal(pwa.entry, undefined);
    const tg = resolveConversationChannel('5_9', []);
    assert.equal(tg.channel, 'telegram');
    assert.equal(tg.entry, undefined);
  });

  it('never throws on a malformed key', () => {
    const r = resolveConversationChannel('garbage', []);
    assert.equal(r.channel, 'telegram'); // 'garbage' !== '0' ⇒ telegram
    const r0 = resolveConversationChannel('0', []);
    assert.equal(r0.channel, 'pwa'); // no '_' ⇒ whole key is the chat id
  });
});

describe('readTopicRegistry', () => {
  let tempDir: string;

  it('readTopicRegistry fails to an empty list on a missing or corrupt file', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'pa-topic-registry-'));
    try {
      const missingPath = join(tempDir, 'missing.json');
      assert.deepEqual(readTopicRegistry(missingPath), []);

      const corruptPath = join(tempDir, 'corrupt.json');
      writeFileSync(corruptPath, '{not json', 'utf8');
      assert.deepEqual(readTopicRegistry(corruptPath), []);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('isRouteCandidateEntry (phase 4 §4.1/§4.9)', () => {
  const entry = (over: Partial<TopicRegistryEntry>): TopicRegistryEntry => ({
    chatId: '-100',
    threadId: 1,
    key: '-100_1',
    name: 'T',
    legacyString: false,
    ...over,
  });

  it('truth table: ops excluded, hidden excluded, kind-absent included, bucket included', () => {
    assert.equal(isRouteCandidateEntry(entry({ kind: 'ops' })), false, 'ops excluded');
    assert.equal(isRouteCandidateEntry(entry({ kind: 'ops', hidden: true })), false, 'ops+hidden excluded');
    assert.equal(isRouteCandidateEntry(entry({ hidden: true })), false, 'hidden excluded');
    assert.equal(isRouteCandidateEntry(entry({})), true, 'kind absent ⇒ standing ⇒ candidate');
    assert.equal(isRouteCandidateEntry(entry({ kind: 'standing' })), true, 'standing included');
    assert.equal(isRouteCandidateEntry(entry({ kind: 'bucket' })), true, 'bucket included');
    assert.equal(isRouteCandidateEntry(entry({ kind: 'bucket', hidden: true })), false, 'bucket but hidden excluded');
    assert.equal(isRouteCandidateEntry(entry({ kind: 'bucket', hidden: false })), true, 'explicit hidden:false stays a candidate');
  });
});

// ---------------------------------------------------------------------------
// Member topic areas (account-isolation W1, WP-7 — SPEC §3.9.2)
// ---------------------------------------------------------------------------

/** A locally-declared widening of TopicRegistryEntry with the WP-7 fields —
 *  lets these tests compile (and run RED) against the pre-WP-7 tree, where
 *  the parsed interface does not carry them yet. */
type MemberTestEntry = TopicRegistryEntry & { tenant?: string; templateId?: string };

const memberEntry = (over: Partial<MemberTestEntry>): MemberTestEntry => ({
  chatId: '0',
  threadId: 7,
  key: '0_7',
  name: 'Health (t-200)',
  description: 'Medical care.',
  channel: 'pwa',
  kind: 'ops',
  hidden: true,
  legacyString: false,
  ...over,
});

/** SPEC S1: the WP-7 exports are reached through a NON-LITERAL dynamic
 *  import so this file compiles against the pre-WP-7 tree and the new tests
 *  run RED there (a missing export fails its call) instead of failing the
 *  build. */
interface MemberAreaExports {
  registryRowOwner: (e: TopicRegistryEntry) => string | null;
  MEMBER_AREA_NAME_SUFFIX_RE: RegExp;
  memberAreaDisplayName: (e: TopicRegistryEntry) => string;
  memberAreaCandidates: (
    entries: readonly TopicRegistryEntry[],
    tenantId: string,
  ) => Array<{ id: string; name: string; description?: string }>;
  topicOwnershipAllows: (
    entries: readonly TopicRegistryEntry[],
    topicKey: string,
    taskOwner: string | null,
    inboxKey: string,
  ) => boolean;
}

async function memberAreaExports(): Promise<MemberAreaExports> {
  const spec = '../src/lib/topic-registry.js';
  return await import(spec);
}

describe('member topic areas (WP-7 §3.9.2)', () => {
  it('parses tenant/template_id on a member row (exact golden shape)', () => {
    const input = {
      '0': {
        '7': {
          name: 'Health (t-200)',
          description: 'Medical care, symptoms.',
          channel: 'pwa',
          kind: 'ops',
          hidden: true,
          tenant: 't-200',
          template_id: 'health',
        },
      },
    };
    assert.deepEqual(parseTopicRegistryJson(input), [
      {
        chatId: '0',
        threadId: 7,
        key: '0_7',
        name: 'Health (t-200)',
        description: 'Medical care, symptoms.',
        channel: 'pwa',
        kind: 'ops',
        hidden: true,
        tenant: 't-200',
        templateId: 'health',
        legacyString: false,
      },
    ]);
  });

  it('present non-string/empty tenant maps to !invalid; absent keeps no own key', () => {
    const asRec = (e: TopicRegistryEntry) => e as MemberTestEntry;
    const [num] = parseTopicRegistryJson({ '0': { '1': { name: 'X', tenant: 42 } } });
    assert.equal(asRec(num).tenant, '!invalid', 'non-string tenant ⇒ !invalid');
    const [blank] = parseTopicRegistryJson({ '0': { '2': { name: 'X', tenant: '' } } });
    assert.equal(asRec(blank).tenant, '!invalid', 'empty-string tenant ⇒ !invalid');
    const [nul] = parseTopicRegistryJson({ '0': { '3': { name: 'X', tenant: null } } });
    assert.equal(asRec(nul).tenant, '!invalid', 'null tenant ⇒ !invalid');
    const [absent] = parseTopicRegistryJson({ '0': { '4': { name: 'X' } } });
    assert.equal('tenant' in absent, false, 'absent tenant ⇒ no own key (goldens stay exact)');
    const [tid] = parseTopicRegistryJson({ '0': { '5': { name: 'X', template_id: 'health' } } });
    assert.equal(asRec(tid).templateId, 'health');
    const [tidNum] = parseTopicRegistryJson({ '0': { '6': { name: 'X', template_id: 42 } } });
    assert.equal('templateId' in asRec(tidNum), false, 'non-string template_id ⇒ dropped');
    const [tidBlank] = parseTopicRegistryJson({ '0': { '8': { name: 'X', template_id: '' } } });
    assert.equal('templateId' in asRec(tidBlank), false, 'empty template_id ⇒ dropped');
  });

  it('registryRowOwner: absent ⇒ null, tenant ⇒ itself, !invalid ⇒ !invalid', async () => {
    const { registryRowOwner } = await memberAreaExports();
    assert.equal(registryRowOwner(memberEntry({ tenant: undefined })), null, 'no tenant ⇒ operator-owned');
    assert.equal(registryRowOwner(memberEntry({ tenant: 't-200' })), 't-200');
    assert.equal(registryRowOwner(memberEntry({ tenant: '!invalid' })), '!invalid');
  });

  it('MEMBER_AREA_NAME_SUFFIX_RE + memberAreaDisplayName strip only a trailing suffix', async () => {
    const { memberAreaDisplayName, MEMBER_AREA_NAME_SUFFIX_RE } = await memberAreaExports();
    assert.equal(memberAreaDisplayName(memberEntry({})), 'Health');
    assert.equal(memberAreaDisplayName(memberEntry({ name: 'Travel & Local (t-3)' })), 'Travel & Local');
    assert.equal(memberAreaDisplayName(memberEntry({ name: 'Health' })), 'Health', 'no suffix ⇒ unchanged');
    assert.equal(
      memberAreaDisplayName(memberEntry({ name: 'Health (t-2) (t-200)' })),
      'Health (t-2)',
      'only the TRAILING suffix strips',
    );
    assert.equal(MEMBER_AREA_NAME_SUFFIX_RE.test('Health (t-200)'), true);
    assert.equal(MEMBER_AREA_NAME_SUFFIX_RE.test('Health (t-a_b-C9)'), true);
    assert.equal(MEMBER_AREA_NAME_SUFFIX_RE.test('Health (t-)'), false, 'empty id does not match');
    assert.equal(MEMBER_AREA_NAME_SUFFIX_RE.test('Health (t-200'), false);
    assert.equal(MEMBER_AREA_NAME_SUFFIX_RE.test('Health (t-200) extra'), false, 'must be at the end');
  });

  it('memberAreaCandidates: only the tenant chat-0 rows, registry order, display names', async () => {
    const { memberAreaCandidates } = await memberAreaExports();
    const entries: MemberTestEntry[] = [
      memberEntry({ key: '0_0', threadId: 0, name: 'Inbox', tenant: undefined }),                        // operator chat-0
      memberEntry({ key: '0_4', threadId: 4, name: 'Health (t-200)', tenant: 't-200' }),                 // A health
      memberEntry({ key: '0_5', threadId: 5, name: 'Money (t-300)', tenant: 't-300' }),                  // B — never listed
      memberEntry({
        key: '-100_9', chatId: '-100', threadId: 9,
        name: 'Health (t-200)', tenant: 't-200', kind: 'standing', hidden: undefined,
      }),                                                                                                 // A, wrong chat
      memberEntry({ key: '0_6', threadId: 6, name: 'Money (t-200)', tenant: 't-200', description: 'Banking.' }),
    ];
    assert.deepEqual(memberAreaCandidates(entries, 't-200'), [
      { id: '0_4', name: 'Health', description: 'Medical care.' },
      { id: '0_6', name: 'Money', description: 'Banking.' },
    ]);
    // hidden/kind ignored: a visible standing t-200 row in chat 0 is still a candidate
    const visible = memberAreaCandidates(
      [memberEntry({ key: '0_9', threadId: 9, name: 'Z (t-200)', tenant: 't-200', kind: 'standing', hidden: undefined })],
      't-200',
    );
    assert.deepEqual(visible, [{ id: '0_9', name: 'Z', description: 'Medical care.' }]);
    // description absent ⇒ no own key
    const [noDesc] = memberAreaCandidates(
      [memberEntry({ key: '0_3', threadId: 3, name: 'Q (t-200)', tenant: 't-200', description: undefined })],
      't-200',
    );
    assert.equal('description' in noDesc, false);
  });

  it('topicOwnershipAllows truth table (§3.9.2)', async () => {
    const { topicOwnershipAllows } = await memberAreaExports();
    const entries: MemberTestEntry[] = [
      memberEntry({ key: '0_1', threadId: 1, name: 'Reports', tenant: undefined }),                      // operator row
      memberEntry({ key: '0_4', threadId: 4, name: 'Health (t-200)', tenant: 't-200' }),                 // A's own
      memberEntry({ key: '0_5', threadId: 5, name: 'Health (t-300)', tenant: 't-300' }),                 // B's
      memberEntry({ key: '0_6', threadId: 6, name: 'Corrupt (t-9)', tenant: '!invalid' }),               // !invalid
    ];
    const allows = (topicKey: string, taskOwner: string | null) =>
      topicOwnershipAllows(entries, topicKey, taskOwner, '0_0');
    // inbox key ⇒ true for anyone
    assert.equal(allows('0_0', null), true);
    assert.equal(allows('0_0', 't-200'), true);
    // unknown key ⇒ operator true, member false
    assert.equal(allows('0_99', null), true);
    assert.equal(allows('0_99', 't-200'), false);
    // operator row: operator true, member false
    assert.equal(allows('0_1', null), true);
    assert.equal(allows('0_1', 't-200'), false);
    // own row: member true, operator false
    assert.equal(allows('0_4', 't-200'), true);
    assert.equal(allows('0_4', null), false);
    // another member's row: false
    assert.equal(allows('0_5', 't-200'), false);
    assert.equal(allows('0_5', 't-300'), true);
    // !invalid row: false for everyone
    assert.equal(allows('0_6', null), false);
    assert.equal(allows('0_6', 't-200'), false);
  });

  it('isRouteCandidateEntry excludes a member row (kind ops + hidden)', () => {
    assert.equal(isRouteCandidateEntry(memberEntry({})), false);
  });
});

describe('resolveBucketKey (phase 4 §4.1)', () => {
  const entry = (over: Partial<TopicRegistryEntry>): TopicRegistryEntry => ({
    chatId: '-100',
    threadId: 0,
    key: '-100_0',
    name: 'Miscellaneous',
    legacyString: false,
    ...over,
  });

  it('returns the first bucket entry key in the chat', () => {
    const entries = [
      entry({ threadId: 5, key: '-100_5', name: 'Health', kind: 'standing' }),
      entry({ threadId: 9, key: '-100_9', name: 'Bucket Two', kind: 'bucket' }),
      entry({ threadId: 0, key: '-100_0', name: 'Bucket One', kind: 'bucket' }),
    ];
    assert.equal(resolveBucketKey(entries, '-100'), '-100_9', 'FIRST kind:bucket entry wins');
  });

  it('returns null when the chat has no bucket', () => {
    const entries = [
      entry({ threadId: 5, key: '-100_5', name: 'Health', kind: 'standing' }),
      entry({ threadId: 6, key: '-100_6', name: 'Legacy', legacyString: true }),
    ];
    assert.equal(resolveBucketKey(entries, '-100'), null);
  });

  it('returns null on an empty list', () => {
    assert.equal(resolveBucketKey([], '-100'), null);
  });

  it('another chat\'s bucket is not returned', () => {
    const entries = [entry({ chatId: '-200', threadId: 3, key: '-200_3', kind: 'bucket' })];
    assert.equal(resolveBucketKey(entries, '-100'), null);
    assert.equal(resolveBucketKey(entries, '-200'), '-200_3');
  });
});
