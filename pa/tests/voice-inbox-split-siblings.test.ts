// WP-S1 (2026-10-04) — the split-siblings module in isolation. Operator
// decision 2026-10-01 (requirement 6): a PWA split creates EVERY part as its
// own thread, not just the first.
//
// The ledger seam is a FAKE module (a recording db), so this file proves the
// module's own contract — the focus sentence, one createTask per rest part in
// part order, the verbatim operator words, the join's conversationId, and the
// never-throws skip — without touching a real ledger. The E2E
// (voice-inbox-split-e2e) is where a real temp ledger is written.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import {
  createSplitSiblings,
  focusSentence,
  labelOfPart,
  type SplitSibling,
  type SplitSiblingDeps,
} from '../src/lib/voice-inbox-split-siblings.js';
import type { BrainPlacementPart, ConversationCandidate } from '../src/lib/model-router/brain-placement.js';
import type { VoiceInboxModules } from '../src/lib/voice-inbox-transcribe.js';

const TEXT = 'Book the farm visit, renew the car insurance, and find a birthday gift';

// ---------------------------------------------------------------------------
// Fake ledger module
// ---------------------------------------------------------------------------

interface CreateTaskCall {
  tenantId: string;
  input: Record<string, unknown>;
}

/** A db good enough for the module: `transaction(fn)` returns the CALLABLE
 *  wrapper better-sqlite3 returns (the module invokes it), `close` is counted. */
function fakeLedger(opts: { throwOnIndex?: number } = {}): {
  modules: VoiceInboxModules;
  calls: CreateTaskCall[];
  opened: string[];
  closed: () => number;
} {
  const calls: CreateTaskCall[] = [];
  const opened: string[] = [];
  let closes = 0;
  const db = {
    transaction<T>(fn: () => T): () => T {
      return fn;
    },
    close(): void {
      closes += 1;
    },
  };
  const modules = {
    ledger: {
      openLedger(dbPath: string): unknown {
        opened.push(dbPath);
        return db;
      },
      createTask(_db: unknown, tenantId: string, input: Record<string, unknown>): { task_id: string } {
        const index = calls.length;
        calls.push({ tenantId, input });
        if (opts.throwOnIndex === index) throw new Error(`sibling ${index} refused`);
        return { task_id: `vi-0000000000${index}aa` };
      },
    },
  } as unknown as VoiceInboxModules;
  return { modules, calls, opened, closed: () => closes };
}

function depsFor(modules: VoiceInboxModules): SplitSiblingDeps {
  return { loadModules: async () => modules };
}

function input(parts: BrainPlacementPart[], over: Partial<Parameters<typeof createSplitSiblings>[0]> = {}) {
  return {
    rootTaskId: 'vi-0123456789ab',
    tenantId: 't-test',
    text: TEXT,
    source: 'text' as const,
    parts,
    labelOf: (part: BrainPlacementPart): string =>
      part.kind === 'place' ? part.areaKey : part.kind === 'join' ? part.conversationId : 'a new area',
    ...over,
  };
}

let tempDir = '';
beforeEach(async () => {
  tempDir = await createTempPaHome();
});
afterEach(async () => {
  await cleanup(tempDir);
});

// ---------------------------------------------------------------------------

describe('WP-S1 split siblings — the focus sentence', () => {
  it('SS1: focusSentence names the part and says the whole message rides along', () => {
    assert.equal(
      focusSentence('Farm'),
      ' Focus on the part belonging to "Farm". The whole message is delivered for context.'
    );
  });
});

describe('WP-S1 split siblings — labelOfPart', () => {
  const conversations: ConversationCandidate[] = [
    { id: 'vi-00000000000a', goal: 'farm visit plans', status: 'running', inflight: true, routedTo: '0_5' },
  ];
  const nameOf = (key: string): string => (key === '0_7' ? 'Insurance' : key);

  it('LP1: a join part labels with the joined conversation goal', () => {
    assert.equal(
      labelOfPart({ kind: 'join', conversationId: 'vi-00000000000a', routedTo: '0_5' }, { conversations, nameOf }),
      'farm visit plans'
    );
  });

  it('LP2: a join part with no candidate degrades to "an earlier conversation"', () => {
    assert.equal(
      labelOfPart({ kind: 'join', conversationId: 'vi-00000000000b', routedTo: '0_5' }, { conversations, nameOf }),
      'an earlier conversation'
    );
  });

  it('LP3: a place part labels with the area name', () => {
    assert.equal(labelOfPart({ kind: 'place', areaKey: '0_7' }, { conversations, nameOf }), 'Insurance');
  });

  it('LP4: a bucket part labels with "a new area"', () => {
    assert.equal(labelOfPart({ kind: 'bucket' }, { conversations, nameOf }), 'a new area');
  });
});

describe('WP-S1 split siblings — one ledger task per rest part', () => {
  it('SS2: two rest parts (place, bucket) create two tasks in part order with the verbatim operator words', async () => {
    const fake = fakeLedger();
    const siblings = await createSplitSiblings(
      input([{ kind: 'place', areaKey: '0_5' }, { kind: 'bucket' }]),
      depsFor(fake.modules)
    );

    assert.deepEqual(
      siblings.map((s: SplitSibling) => s.part.kind),
      ['place', 'bucket']
    );
    assert.equal(siblings.length, 2);
    assert.equal(fake.calls.length, 2, 'exactly one createTask per rest part');
    for (const call of fake.calls) {
      assert.equal(call.tenantId, 't-test');
      assert.equal(call.input.source, 'text');
      assert.equal(call.input.requestText, TEXT, "the sibling carries the operator's words verbatim");
      assert.equal(call.input.conversationId, undefined, 'a non-join part joins no conversation');
    }
    assert.deepEqual(
      siblings.map((s: SplitSibling) => s.taskId),
      ['vi-00000000000aa', 'vi-00000000001aa'],
      'the new task ids come back in part order'
    );
    assert.deepEqual(fake.opened, [join(tempDir, 'voice-inbox', 'ledger.sqlite')], 'the ledger opens once, on the temp PA_HOME');
    assert.equal(fake.closed(), 1, 'the db is closed exactly once');
  });

  it('SS3: a rest part that joins an existing conversation carries its conversationId', async () => {
    const fake = fakeLedger();
    await createSplitSiblings(
      input([{ kind: 'join', conversationId: 'vi-0123456789ab', routedTo: '0_5' }]),
      depsFor(fake.modules)
    );

    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].input.conversationId, 'vi-0123456789ab');
    assert.equal(fake.calls[0].input.requestText, TEXT);
  });

  it('SS3b: device metadata rides the sibling when the caller has it', async () => {
    const fake = fakeLedger();
    await createSplitSiblings(input([{ kind: 'bucket' }], {
      device: { surface: 'phone', deviceOs: 'iOS', deviceInstall: 'app', deviceTimezone: 'Asia/Kolkata', deviceLocale: 'en-IN' },
    }), depsFor(fake.modules));

    assert.equal(fake.calls[0].input.surface, 'phone');
    assert.equal(fake.calls[0].input.deviceOs, 'iOS');
    assert.equal(fake.calls[0].input.deviceInstall, 'app');
    assert.equal(fake.calls[0].input.deviceTimezone, 'Asia/Kolkata');
    assert.equal(fake.calls[0].input.deviceLocale, 'en-IN');
  });

  it('SS4: a failing sibling is skipped and logged; the rest still create and nothing throws', async () => {
    const fake = fakeLedger({ throwOnIndex: 0 });
    const siblings = await createSplitSiblings(
      input([{ kind: 'place', areaKey: '0_5' }, { kind: 'bucket' }]),
      depsFor(fake.modules)
    );

    assert.equal(siblings.length, 1, 'only the second sibling survives');
    assert.equal(siblings[0].part.kind, 'bucket');
    assert.equal(fake.calls.length, 2, 'both parts were attempted');

    await flushLog();
    const lines = (await readFile(join(tempDir, 'app.log.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const warns = lines.filter((l) => l.message === 'typed-route-split-sibling-failed');
    assert.equal(warns.length, 1, 'exactly one sibling-failure warn');
    assert.equal(warns[0].level, 'warn');
    assert.equal(warns[0].part, 0, 'the warn carries the failing part index');
    assert.equal(warns[0].rootTaskId, 'vi-0123456789ab');
    assert.equal(fake.closed(), 1, 'a failure still closes the db');
  });

  it('SS5: an unbuildable voice-inbox package is logged and skipped, never thrown', async () => {
    const siblings = await createSplitSiblings(input([{ kind: 'bucket' }]), {
      loadModules: async () => {
        throw new Error('voice-inbox package is not built');
      },
    });

    assert.deepEqual(siblings, []);
    await flushLog();
    const lines = (await readFile(join(tempDir, 'app.log.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(lines.filter((l) => l.message === 'typed-route-split-sibling-failed').length, 1);
  });

  it('SS6: no rest parts means no ledger open at all', async () => {
    const fake = fakeLedger();
    const siblings = await createSplitSiblings(input([]), depsFor(fake.modules));

    assert.deepEqual(siblings, []);
    assert.deepEqual(fake.opened, [], 'an empty split never touches the ledger');
  });
});
