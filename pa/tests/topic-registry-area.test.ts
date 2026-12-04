// WP-D20 — area identity and the proposal bucket (PHASE-D SPEC §4.24; PLAN §2.9).
// RA1–RA4 are fail-first: against the unedited tree they cannot pass (the
// exports do not exist). RA3d is a documentation PIN on the parser's drop
// rule — the documented, bounded TS/python twin asymmetry (§2.9): a nameless
// or falsy registry row never reaches TS, so resolveProposalBucketKey falls
// through to the first thread-0 key where the python twin would return the
// bucket key. Any OTHER answer here means the parser's drop rule moved.

import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTopicRegistryJson,
  resolveAreaId,
  resolveProposalBucketKey,
  type TopicRegistryEntry,
} from '../src/lib/topic-registry.js';
import { recordAreaProposal, type TypedRouteDeps } from '../src/lib/voice-inbox-typed-route-action.js';

// §2.9 twin fixtures, verbatim.
const F1 = {
  '-1001234567890': { '0': { name: 'General' }, '7': { name: 'Reports' } },
  '0': { '0': { name: 'Inbox', channel: 'pwa', kind: 'ops' } },
};
const F2 = {
  '-1001234567890': { '7': { name: 'Reports' } },
  '0': { '0': { name: 'Inbox', channel: 'pwa', kind: 'ops' } },
};
const F3 = {
  '-1001234567890': { '0': { name: 'General' }, '42': { name: 'Miscellaneous', kind: 'bucket' } },
  '0': { '0': { name: 'Inbox' } },
};
const F4 = { '-1001234567890': { '7': { name: 'Reports' } } };

const TASK_ID = 'vi-0123456789ab';

describe('WP-D20 — parseTopicRegistryJson carries area_id (RA1)', () => {
  it('RA1: areaId is present only on the row whose area_id is a non-blank string', () => {
    const entries = parseTopicRegistryJson({
      '-1001234567890': {
        '5': { name: 'A', area_id: 'shopping' },
        '6': { name: 'B', area_id: '' },
        '7': { name: 'C', area_id: 5 },
      },
    });
    assert.equal(entries.length, 3, 'all three rows parse');
    const byThread = new Map(entries.map((e) => [e.threadId, e] as const));
    assert.equal(byThread.get(5)?.areaId, 'shopping');
    assert.equal('areaId' in (byThread.get(6) ?? {}), false, 'blank area_id drops (§2.9 absent rule)');
    assert.equal('areaId' in (byThread.get(7) ?? {}), false, 'non-string area_id drops');
  });
});

describe('WP-D20 — resolveAreaId (RA2, RA2b)', () => {
  it('RA2: explicit areaId wins, then seedId, then the row key', () => {
    assert.equal(
      resolveAreaId({ areaId: 'x', seedId: 'y', key: 'k', chatId: '0', threadId: 0, name: 'n', legacyString: false }),
      'x',
    );
    assert.equal(
      resolveAreaId({ seedId: 'y', key: 'k', chatId: '0', threadId: 0, name: 'n', legacyString: false }),
      'y',
    );
    assert.equal(
      resolveAreaId({ key: '-1001234567890_7', chatId: '-1001234567890', threadId: 7, name: 'n', legacyString: false }),
      '-1001234567890_7',
    );
  });

  it('RA2b: the §2.9 empty-string rule — present-but-blank is ABSENT, resolution continues', () => {
    // A bare ?? chain would return '' here — the WRONG answer the spec forbids.
    assert.equal(
      resolveAreaId({ areaId: '', seedId: 'y', key: 'k', chatId: '0', threadId: 0, name: 'n', legacyString: false }),
      'y',
      'blank areaId falls through to seedId',
    );
    assert.equal(
      resolveAreaId({ areaId: '  ', seedId: '', key: '-1001234567890_7', chatId: '-1001234567890', threadId: 7, name: 'n', legacyString: false }),
      '-1001234567890_7',
      'whitespace areaId and blank seedId both fall through to the key',
    );
    assert.equal(
      resolveAreaId({ areaId: 5 as unknown as string, seedId: '', key: '-1001234567890_7', chatId: '-1001234567890', threadId: 7, name: 'n', legacyString: false }),
      '-1001234567890_7',
      'non-string areaId falls through to the key',
    );
  });
});

describe('WP-D20 — resolveProposalBucketKey (RA3, RA3d)', () => {
  it('RA3: the four §2.9 fixtures, verbatim', () => {
    assert.equal(resolveProposalBucketKey(parseTopicRegistryJson(F1)), '-1001234567890_0');
    assert.equal(resolveProposalBucketKey(parseTopicRegistryJson(F2)), '0_0');
    assert.equal(resolveProposalBucketKey(parseTopicRegistryJson(F3)), '-1001234567890_42');
    assert.equal(resolveProposalBucketKey(parseTopicRegistryJson(F4)), null);
  });

  it('RA3d: the twin-equality caveat — nameless/falsy rows never reach TS (documentation pin)', () => {
    // Rows without a non-empty name are DROPPED by parseTopicRegistryJson, so
    // the kind:'bucket' rows in this fixture are invisible to TS: the answer
    // is the first thread-0 key, NOT the bucket key the python twin returns.
    assert.equal(
      resolveProposalBucketKey(
        parseTopicRegistryJson({
          '-1001234567890': { '0': { name: 'General' }, '42': { kind: 'bucket' }, '7': { kind: 'bucket' } },
        }),
      ),
      '-1001234567890_0',
      'nameless bucket rows are invisible to TS — the documented asymmetry, not a defect',
    );
    // A falsy legacy string value is dropped too.
    assert.equal(
      resolveProposalBucketKey(
        parseTopicRegistryJson({ '-1001234567890': { '0': '' }, '0': { '0': { name: 'Inbox' } } }),
      ),
      '0_0',
    );
    // A truthy legacy string survives — the same key resolves.
    assert.equal(
      resolveProposalBucketKey(
        parseTopicRegistryJson({ '-1001234567890': { '0': 'Legacy Name' }, '0': { '0': { name: 'Inbox' } } }),
      ),
      '-1001234567890_0',
    );
  });
});

describe('WP-D20 — recordAreaProposal rides the proposal bucket (RA4)', () => {
  it('RA4: with no telegram default conversation, the proposal lands on the key consolidation reads', async () => {
    const calls: Array<{ chatId: number; threadId: number; ev: unknown }> = [];
    const deps: TypedRouteDeps = {
      appendTopicEventFn: async (chatId: number, threadId: number, ev): Promise<void> => {
        calls.push({ chatId, threadId, ev });
      },
    };
    await recordAreaProposal(TASK_ID, 'garden', parseTopicRegistryJson(F2), { channels: {} } as never, deps);
    assert.equal(calls.length, 1, 'exactly one proposal event');
    assert.equal(calls[0].chatId, 0);
    assert.equal(calls[0].threadId, 0);
    assert.deepEqual(calls[0].ev, {
      kind: 'area_proposed',
      ref: TASK_ID,
      detail: 'garden | brain new_area',
    });
  });

  it('RA4: with no bucket and no thread-0 row anywhere, it warns and skips', async () => {
    const calls: unknown[] = [];
    const deps: TypedRouteDeps = {
      appendTopicEventFn: async (): Promise<void> => {
        calls.push(1);
      },
    };
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...parts: unknown[]) => {
      errors.push(parts.map(String).join(' '));
    };
    try {
      await recordAreaProposal(TASK_ID, 'garden', parseTopicRegistryJson(F4), { channels: {} } as never, deps);
    } finally {
      console.error = origError;
    }
    assert.equal(calls.length, 0, 'nothing written');
    assert.equal(
      errors.some((line) => line.includes('area proposal skipped: no chat holds a bucket')),
      true,
      `the new warn fires (got: ${JSON.stringify(errors)})`,
    );
  });
});
