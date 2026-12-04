// Account-isolation W3 (WP-8, SPEC §3.9.5): a member's placement offers ONLY
// her own areas — ensureMemberAreas runs at route time, the brain's area
// candidates are HER rows (display names, no operator rows), and a brain
// answer placing a key she was never offered floors to her inbox. The
// operator path is pinned byte-identical (the pre-wave golden below).
//
// Seams: real temp registry + REAL ensureMemberAreas (the default seam) for
// the minting cases; stubbed brain answers through the existing
// routeWorkItemDetailedFn seam; route_task.py captured through runScript.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import {
  readTopicRegistry,
  parseTopicRegistryJson,
  memberAreaCandidates,
  type TopicRegistryEntry,
} from '../src/lib/topic-registry.js';
import { ensureMemberAreas } from '../src/lib/conversation-mint.js';
import { loadMemberAreaTemplates } from '../src/lib/member-area-templates.js';
import {
  routeVoiceInboxTaskTyped,
  type TypedRouteContext,
  type TypedRouteDeps,
  type TypedRouteTaskRow,
} from '../src/lib/voice-inbox-typed-route-action.js';
import type { RunScriptFn } from '../src/lib/voice-inbox-transcribe.js';
import type { PaConfig } from '../src/types.js';

const MEMBER = 't-1700000000001';
const TASK_ID = 'vi-111111111111';
const INBOX_KEY = '0_0';
const OPS_KEY = '0_4';
const HER_HEALTH_NAME = 'Health';

let home = '';
beforeEach(async () => {
  home = await createTempPaHome();
});
afterEach(async () => {
  await cleanup(home);
});

const ROW: TypedRouteTaskRow = {
  task_id: TASK_ID,
  tenant_id: MEMBER,
  state: 'received',
  source: 'text',
  request_text: 'book a doctor visit',
  transcript: null,
  conversation_id: TASK_ID,
  feedback_about: null,
};

function ctx(): TypedRouteContext {
  return {
    caller: 'test',
    repoRoot: 'R',
    ledgerPath: join(home, 'absent-ledger.sqlite'),
    fileConfig: { keywordTopics: {}, inboxTopic: INBOX_KEY, pwaBrain: 'live' } as TypedRouteContext['fileConfig'],
  };
}

function paConfig(): PaConfig {
  return {
    workers: [{ name: 'wa' }],
    model_router: { table: [{ worker: 'wa', max_tier: 'rich_toolchain', max_score: 5 }] },
  } as unknown as PaConfig;
}

interface CapturedItem {
  candidates?: { areas?: Array<{ id: string; name: string; description?: string }> };
  ladderMode?: string;
}

/** Deps for the REAL-registry describe: no injected readRegistryFn (the route
 *  reads the REAL temp registry, post-ensure), no injected
 *  ensureMemberAreasFn on the minting cases (the DEFAULT seam — the real
 *  ensureMemberAreas — must run). The brain is the routeWorkItemDetailedFn
 *  stub answering `placement`. */
function liveDeps(
  role: 'operator' | 'member',
  placement: unknown,
  items: CapturedItem[],
  calls: string[][],
  over: Record<string, unknown> = {}
): TypedRouteDeps {
  const deps = {
    claimFn: async () => ({ release: async () => {} }),
    readTaskFn: () => ROW,
    tenantRoleFn: () => role,
    runScript: (async (_s: string, args: string[]) => {
      calls.push(args);
      return { stdout: '', stderr: '', code: 0 };
    }) as RunScriptFn,
    loadPaConfigFn: async () => paConfig(),
    placementCandidatesFn: () => [],
    routeWorkItemDetailedFn: async (item: CapturedItem) => {
      items.push(item);
      return {
        decision:
          placement === undefined
            ? undefined
            : { placement, carry: { tier: 'rich_toolchain', score: 3, chain: ['wa'], hops: [] }, confidenceLabel: 'high' },
      };
    },
    ...over,
  };
  return deps as unknown as TypedRouteDeps;
}

const topicOf = (argv: string[]): string => argv[argv.indexOf('--topic') + 1];
const reasonOf = (argv: string[]): string => argv[argv.indexOf('--reason') + 1];

/** The operator rows the temp registry starts with — her minted rows are
 *  ADDED by ensureMemberAreas beside them (chat '0' keys 0 and 4 taken, so
 *  her rows mint from 0_5 up). */
function operatorRegistryJson(): Record<string, unknown> {
  return {
    '-100123': {
      '0': { name: 'general-knowledge', description: 'Anything that fits nowhere else', channel: 'telegram' },
      '5': { name: 'health-and-doctor-visits', description: 'Doctor visits and medicines', kind: 'standing' },
    },
    '0': {
      '0': { name: 'Inbox', channel: 'pwa' },
      '4': { name: 'Ops side area', description: 'Operator-only ops desk', channel: 'pwa' },
    },
  };
}

describe('WP-8 member placement — her own areas only (real ensureMemberAreas, real temp registry)', () => {
  let mintedKeys: Record<string, string>;

  beforeEach(async () => {
    writeFileSync(join(home, 'telegram-topic-names.json'), JSON.stringify(operatorRegistryJson()), 'utf8');
    const mint = await ensureMemberAreas({ tenantId: MEMBER, templates: loadMemberAreaTemplates() });
    mintedKeys = mint.keys;
  });

  it('WP8-P1: a member root whose brain answer places HER OWN Health key routes there and names the display name', async () => {
    const herKey = mintedKeys['health'];
    assert.ok(herKey, 'the health template minted a key');
    const items: CapturedItem[] = [];
    const calls: string[][] = [];
    const outcome = await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      liveDeps('member', { kind: 'place', areaKey: herKey }, items, calls)
    );
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(calls[0].slice(0, 4), ['--task', TASK_ID, '--topic', herKey]);
    assert.equal(reasonOf(calls[0]), `Sent to ${HER_HEALTH_NAME} automatically — it belongs to that area.`);
  });

  it('WP8-P2: the candidates handed to the brain are her 16 rows with display names, ZERO operator rows', async () => {
    const items: CapturedItem[] = [];
    const calls: string[][] = [];
    await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      liveDeps('member', { kind: 'place', areaKey: mintedKeys['health'] }, items, calls)
    );
    const areas = items[0]?.candidates?.areas;
    assert.ok(Array.isArray(areas), 'the brain ask carried area candidates');
    const expected = memberAreaCandidates(readTopicRegistry(), MEMBER);
    assert.deepEqual(areas, expected, 'the offered areas are exactly memberAreaCandidates of the post-ensure registry');
    assert.equal(areas.length, 16, 'one row per standing template');
    const mintedKeySet = new Set(Object.values(mintedKeys));
    for (const area of areas) {
      assert.ok(mintedKeySet.has(area.id), `offered key ${area.id} is one of HER minted rows`);
      assert.equal(/\(t-/.test(area.name), false, `offered name '${area.name}' carries no tenant suffix`);
    }
    for (const operatorName of ['general-knowledge', 'health-and-doctor-visits', 'Ops side area', 'Inbox']) {
      assert.equal(
        areas.some((a) => a.name === operatorName || a.id === '-100123_5' || a.id === OPS_KEY),
        false,
        `operator row '${operatorName}' must never be offered`
      );
    }
    for (const operatorDescription of ['Anything that fits nowhere else', 'Operator-only ops desk']) {
      assert.equal(
        areas.some((a) => a.description === operatorDescription),
        false,
        `no offered area carries the operator description '${operatorDescription}'`
      );
    }
    const health = areas.find((a) => a.name === HER_HEALTH_NAME);
    assert.ok(health, 'her Health row is offered under its display name');
    const healthTemplate = loadMemberAreaTemplates().find((t) => t.templateId === 'health');
    assert.equal(health?.description, healthTemplate?.description, 'her Health row keeps the template description');
  });

  it('WP8-P3: a brain answer placing an operator key she was NEVER offered floors to her inbox', async () => {
    const items: CapturedItem[] = [];
    const calls: string[][] = [];
    const outcome = await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      liveDeps('member', { kind: 'place', areaKey: OPS_KEY }, items, calls)
    );
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(calls[0].slice(0, 4), ['--task', TASK_ID, '--topic', INBOX_KEY]);
    assert.equal(
      reasonOf(calls[0]),
      'Sent to your inbox automatically — it was not clear where it belongs, so it went to the default place.'
    );
  });

  it('WP8-P4: an ensureMemberAreas failure is contained — P5 behavior (inbox, no area candidates) plus the warn line', async () => {
    const items: CapturedItem[] = [];
    const calls: string[][] = [];
    const outcome = await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      liveDeps('member', { kind: 'place', areaKey: '-100123_5' }, items, calls, {
        ensureMemberAreasFn: async () => {
          throw new Error('mint unavailable');
        },
      })
    );
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(calls[0].slice(0, 4), ['--task', TASK_ID, '--topic', INBOX_KEY], 'P5: the inbox, never the operator area');
    assert.deepEqual(items[0]?.candidates?.areas, [], 'P5: no area candidates after the ensure failed');
    assert.match(reasonOf(calls[0]), /^Sent to your inbox automatically/);
    await flushLog();
    const logPath = join(home, 'app.log.jsonl');
    assert.ok(existsSync(logPath), 'the app log exists');
    const lines = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l) as Record<string, unknown>);
    const warnLines = lines.filter(
      (l) => l.level === 'warn' && l.module === 'voice-inbox-typed-route' && l.action === 'member-areas-unavailable' && l.taskId === TASK_ID
    );
    assert.equal(warnLines.length, 1, 'exactly one member-areas-unavailable warn line');
    assert.match(String(warnLines[0].error ?? ''), /mint unavailable/);
  });

  it('WP8-P5 control: an operator root keeps the buildAreaCandidates path — argv byte-equal to the pre-wave golden', async () => {
    const items: CapturedItem[] = [];
    const calls: string[][] = [];
    const outcome = await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      liveDeps('operator', { kind: 'place', areaKey: '-100123_5' }, items, calls)
    );
    assert.equal(outcome.kind, 'placed');
    // PRE-WAVE GOLDEN (captured against int/w2 952b119, pre-edit): the operator
    // path is byte-identical after WP-8 — the areaCandidates seam is passed
    // for members only, and the operator's areas still come from
    // buildAreaCandidates over the full registry.
    assert.deepEqual(
      calls[0].slice(0, 7),
      ['--task', TASK_ID, '--topic', '-100123_5', '--reason', 'Sent to health-and-doctor-visits automatically — it belongs to that area.', '--decision-json'],
      'exactly these argv entries through the decision-json flag'
    );
    const decisionJson = calls[0][7];
    assert.ok(decisionJson);
    assert.equal(JSON.parse(decisionJson).chain[0], 'wa');
    const areas = items[0]?.candidates?.areas ?? [];
    assert.ok(areas.some((a) => a.id === '-100123_5'), 'the operator brain still sees the operator standing area');
    assert.ok(areas.some((a) => a.id === OPS_KEY), 'the operator brain still sees the operator chat-0 area');
    assert.equal(areas.some((a) => mintedKeys['health'] === a.id), false, 'her minted rows (kind ops + hidden) are never operator candidates');
    assert.equal(items[0]?.ladderMode, 'full', 'the operator keeps the full ladder');
  });
});

// --- stubbed-registry describe: split siblings + the seam surfaces ----------

/** Member fixture rows: her Health row is the WP-7 §3.9.2 shape (chat '0',
 *  kind 'ops' + hidden, tenant + template_id stamped, ` (t-…)` name suffix);
 *  the inbox and the ops desk are operator rows. */
const STUB_ROWS: TopicRegistryEntry[] = parseTopicRegistryJson({
  '0': {
    '0': { name: 'Inbox', channel: 'pwa' },
    '3': {
      name: `Health (${MEMBER})`,
      description: 'Doctor visits and medicines',
      channel: 'pwa',
      kind: 'ops',
      hidden: true,
      tenant: MEMBER,
    },
    '4': { name: 'Ops side area', description: 'Operator-only ops desk', channel: 'pwa' },
  },
});

describe('WP-8 member placement — split siblings (stubbed registry, her Health row offered)', () => {
  function splitDeps(placement: unknown, items: CapturedItem[], calls: string[][], proposals: unknown[]) {
    const deps = {
      claimFn: async () => ({ release: async () => {} }),
      readTaskFn: () => ROW,
      readRegistryFn: () => STUB_ROWS,
      tenantRoleFn: () => 'member',
      runScript: (async (_s: string, args: string[]) => {
        calls.push(args);
        return { stdout: '', stderr: '', code: 0 };
      }) as RunScriptFn,
      loadPaConfigFn: async () => paConfig(),
      placementCandidatesFn: () => [],
      routeWorkItemDetailedFn: async (item: CapturedItem) => {
        items.push(item);
        return {
          decision: {
            placement,
            carry: { tier: 'rich_toolchain', score: 3, chain: ['wa'], hops: [] },
            confidenceLabel: 'high',
          },
        };
      },
      createSplitSiblingsFn: async (input: { parts: unknown[] }) =>
        input.parts.map((part: unknown, i: number) => ({ taskId: `vi-0000000000${i + 2}`, part })),
      appendTopicEventFn: async (_c: number, _t: number, ev: unknown) => {
        proposals.push(ev);
      },
      // The seam runs against the stubbed registry (no real mint needed).
      ensureMemberAreasFn: async () => ({ status: 'present', created: 0, keys: {} }),
    };
    return deps as unknown as TypedRouteDeps;
  }

  const SPLIT_CTX = (): TypedRouteContext => ctx();

  it('WP8-P6: a member split places the sibling part in HER OWN key and floors the foreign sibling to the inbox', async () => {
    const items: CapturedItem[] = [];
    const calls: string[][] = [];
    const proposals: unknown[] = [];
    const outcome = await routeVoiceInboxTaskTyped(
      TASK_ID,
      SPLIT_CTX(),
      splitDeps({ kind: 'split', parts: [{ kind: 'bucket' }, { kind: 'place', areaKey: '0_3' }, { kind: 'place', areaKey: OPS_KEY }] }, items, calls, proposals)
    );
    assert.equal(outcome.kind, 'placed');
    assert.equal(calls.length, 3, 'root + two siblings routed');
    assert.deepEqual(
      calls.map(topicOf),
      [INBOX_KEY, '0_3', INBOX_KEY],
      'the bucket root and the foreign sibling land in her inbox; her own Health key places'
    );
    assert.equal(reasonOf(calls[1]).startsWith(`Sent to ${HER_HEALTH_NAME} automatically — it belongs to that area.`), true, reasonOf(calls[1]));
    assert.equal(
      reasonOf(calls[2]).startsWith('Sent to your inbox automatically — no existing area fits yet, so it went to the default place.'),
      true,
      'the foreign sibling floors like a bucket part'
    );
    for (const argv of calls) {
      assert.equal(reasonOf(argv).includes('Ops side area'), false, `no operator area name in any member reason: ${reasonOf(argv)}`);
      assert.equal(reasonOf(argv).includes('(t-'), false, 'no tenant-suffixed raw name in any member reason');
    }
    assert.deepEqual(proposals, [], 'member text never reaches the operator area proposals');
  });
});
