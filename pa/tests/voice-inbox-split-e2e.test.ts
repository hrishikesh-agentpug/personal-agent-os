// WP-S1 (2026-10-04) — the PWA split, end to end. Operator decision 2026-10-01
// (requirement 6): a brain split into 2-3 threads creates EVERY part as its own
// thread, not only the first.
//
// RP0a §7 harness choice: MODE=argv-seam. Every driver of the typed action
// injects `runScript` and asserts the captured argv; no post-E test exercises
// it against a real route_task.py. So this file pins the three argv lists.
//
// What is REAL here (no fakes in the decision path): the temp PA_HOME, the
// temp voice-inbox ledger (real dist `openLedger`/`createTask`/
// `transitionTask`/`setConversationMeta`), the registry file, the config file,
// the real `routeWorkItem` + `resolveBrainPlacement`, the real
// `voiceInboxPlacementCandidates` conversation read, and the real
// `createSplitSiblings` writing sibling rows into that temp ledger. The ONLY
// injected pieces are the ask (the judgment), the spawn seam, and — in E3 —
// the ledger module loader, so one sibling's createTask can be forced to fail.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTempPaHome, cleanup } from './helpers.js';
import { repoRootFromModule } from '../src/lib/git-root.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import { readVoiceInboxRoutingFileConfig } from '../src/lib/voice-inbox-routing-config.js';
import { routeWorkItem } from '../src/lib/model-router/brain.js';
import type { BrainConfig, BrainDecision, WorkItem } from '../src/lib/model-router/brain.js';
import { routeVoiceInboxTaskTyped, type TypedRouteContext, type TypedRouteDeps } from '../src/lib/voice-inbox-typed-route-action.js';
import {
  createSplitSiblings,
  focusSentence,
  type SplitSiblingInput,
} from '../src/lib/voice-inbox-split-siblings.js';
import { defaultLoadVoiceInboxModules, type VoiceInboxModules } from '../src/lib/voice-inbox-transcribe.js';
import type { AskOptions, TypeSafeAnswer, TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';
import type { ModelRouterPolicyRow, PaConfig } from '../src/types.js';
import type { TopicEventKind } from '../src/lib/topic-events.js';

// ---------------------------------------------------------------------------
// Voice-inbox dist loader (computed specifier — pa's strict tsc never resolves
// it; the package ships no .d.ts and is outside rootDir)
// ---------------------------------------------------------------------------

interface ViLedger {
  openLedger(path: string): any;
  createTask(db: any, tenantId: string, input: Record<string, unknown>): { task_id: string };
  transitionTask(db: any, tenantId: string, taskId: string, toState: string, input: Record<string, unknown>): unknown;
  setConversationMeta(db: any, tenantId: string, conversationId: string, patch: Record<string, unknown>, nowIso: string, options?: Record<string, unknown>): void;
}

async function loadViLedger(repoRoot: string): Promise<ViLedger> {
  const href = pathToFileURL(join(repoRoot, 'projects', 'voice-inbox', 'dist', 'ledger.js')).href;
  return (await import(href)) as unknown as ViLedger;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TENANT = 't-test';
const ROOT_TASK = 'vi-0123456789ab';
const CONVERSATION = 'vi-00000000000a';
const TEXT = 'Book the farm visit, renew the car insurance, and find a birthday gift';
const INBOX_TOPIC = '0_0';
const AREA_FARM = '0_5';
const AREA_INSURANCE = '0_7';
/** The proposal bucket: §4.3 Edit 3 requires one `recordAreaProposal` call per
 *  bucket SIBLING, which is only observable when a bucket lane exists. */
const BUCKET_LANE = '0_9';
const NOW = '2026-01-07T07:00:00.000Z';

const TABLE: ModelRouterPolicyRow[] = [
  { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
  { worker: 'wb', max_tier: 'standard', max_score: 3 },
];

function writeConfigYaml(home: string): void {
  writeFileSync(
    join(home, 'config.yaml'),
    [
      'workers:',
      '  - name: wa',
      '  - name: wb',
      'model_router:',
      '  table: []',
      'voice_inbox:',
      `  inbox_topic: "${INBOX_TOPIC}"`,
      '',
    ].join('\n'),
    'utf8'
  );
}

function writeRegistry(home: string): void {
  writeFileSync(
    join(home, 'telegram-topic-names.json'),
    JSON.stringify({
      '0': {
        '0': { name: 'Inbox', channel: 'pwa' },
        '5': { name: 'Farm', kind: 'standing' },
        '7': { name: 'Insurance', kind: 'standing' },
        '9': { name: 'Unsorted', kind: 'bucket' },
      },
    }),
    'utf8'
  );
}

function paConfig(): PaConfig {
  return {
    workers: [{ name: 'wa' }, { name: 'wb' }],
    model_router: { table: TABLE, shadow_path: join(home, 'model-router-shadow.jsonl') },
  } as unknown as PaConfig;
}

/** The spec's ask: placement split3 over [vi-00000000000a, 0_7, new_area],
 *  tier standard, score 2. `placementConfidence` below the brain's floor
 *  (DEFAULT_CONFIDENCE_FLOOR 0.9) makes the placement a close call, which is
 *  what makes the reason ORDER observable — see E5. */
function split3Ask(placementConfidence = 0.95): (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult> {
  return (_req: TypeSafeRequest, _opts: AskOptions): Promise<TypeSafeResult> => {
    const answers: Record<string, TypeSafeAnswer> = {
      tier: { type: 'choice', choice: 'standard', probabilities: {}, confidence: 0.95 },
      score: { type: 'choice', choice: '2', probabilities: {}, confidence: 0.95 },
      placement: { type: 'choice', choice: 'split3', probabilities: {}, confidence: placementConfidence },
      target: { type: 'choice', choice: CONVERSATION, probabilities: {}, confidence: 0.95 },
      target2: { type: 'choice', choice: AREA_INSURANCE, probabilities: {}, confidence: 0.95 },
      target3: { type: 'choice', choice: 'new_area', probabilities: {}, confidence: 0.95 },
      chain: { type: 'choice', choice: 'wb', probabilities: { wb: 0.7, wa: 0.3 }, confidence: 0.9 },
    };
    return Promise.resolve({
      ok: true,
      answers,
      usage: { inputTokens: 10, outputTokens: 5 },
      latencyMs: 1,
      status: 200,
      retries: 0,
    });
  };
}

function routeWorkItemWith(ask: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>) {
  return (item: WorkItem, config: BrainConfig): Promise<BrainDecision | undefined> =>
    routeWorkItem(item, config, {
      ask,
      availability: async () => true,
      readContext: () => undefined,
      readEffortHistory: () => [],
    });
}

function runScriptSpy() {
  const calls: Array<{ script: string; args: string[] }> = [];
  const fn = async (script: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> => {
    calls.push({ script, args });
    return { stdout: '', stderr: '', code: 0 };
  };
  return { calls, fn };
}

function topicEventSpy() {
  const calls: Array<{ chatId: number; threadId: number; ev: { kind: TopicEventKind; ref?: string | null } }> = [];
  const fn = async (
    chatId: number,
    threadId: number,
    ev: { kind: TopicEventKind; ref?: string | null }
  ): Promise<void> => {
    calls.push({ chatId, threadId, ev });
  };
  return { calls, fn };
}

function argAfter(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/** The focus sentence, taken from the MODULE UNDER TEST — the assertion that
 *  matters in E5 is the ORDER (base, then focus, then close), and building the
 *  fragment from the real function keeps the test from re-pinning its wording. */
function focusOf(label: string): string {
  return focusSentence(label);
}

let home = '';
let repoRoot = '';
let vi: ViLedger;

beforeEach(async () => {
  home = await createTempPaHome();
  repoRoot = await repoRootFromModule(__filename);
  vi = await loadViLedger(repoRoot);
  writeConfigYaml(home);
  writeRegistry(home);

  const db = vi.openLedger(voiceInboxLedgerPath());
  db.prepare(
    `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(TENANT, 999001, 0, 'S1 e2e', NOW);

  // An earlier conversation, already routed to Farm — the join target.
  const prior = vi.createTask(db, TENANT, { source: 'text', requestText: 'plan the farm visit', conversationId: CONVERSATION });
  vi.transitionTask(db, TENANT, prior.task_id, 'routed', { eventKind: 'task.routed', routedTo: AREA_FARM });
  vi.setConversationMeta(db, TENANT, CONVERSATION, { title: 'farm visit plans' }, NOW);

  // The root: a self-rooted received text task carrying three separable asks.
  db.prepare(
    `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, conversation_id, created_at, updated_at)
     VALUES (?, ?, 'text', NULL, ?, 'received', ?, ?, ?)`
  ).run(ROOT_TASK, TENANT, TEXT, ROOT_TASK, NOW, NOW);
  db.close();
});

afterEach(async () => {
  await cleanup(home);
});

function taskRows(): Array<{ task_id: string; request_text: string; state: string; conversation_id: string; routed_to: string | null }> {
  const db = vi.openLedger(voiceInboxLedgerPath());
  try {
    return db
      .prepare('SELECT task_id, request_text, state, conversation_id, routed_to FROM tasks ORDER BY created_at, task_id')
      .all() as never;
  } finally {
    db.close();
  }
}

function ctx(): TypedRouteContext {
  return {
    caller: 'voice-inbox-split-e2e',
    repoRoot,
    ledgerPath: voiceInboxLedgerPath(),
    fileConfig: readVoiceInboxRoutingFileConfig(join(home, 'config.yaml')),
  };
}

function baseDeps(over: TypedRouteDeps = {}): TypedRouteDeps {
  return {
    claimFn: async () => ({ release: async () => {} }),
    loadPaConfigFn: async () => paConfig(),
    routeWorkItemFn: routeWorkItemWith(split3Ask()),
    ...over,
  };
}

/** E3's forced failure: `createTask` throws on the Nth sibling, the rest run
 *  through the REAL createSplitSiblings and the real temp ledger. */
function failingOn(deps: TypedRouteDeps, index: number): TypedRouteDeps {
  return {
    ...deps,
    createSplitSiblingsFn: (input: SplitSiblingInput, inner) =>
      createSplitSiblings(input, {
        ...inner,
        loadModules: async (root: string): Promise<VoiceInboxModules> => {
          const modules = await defaultLoadVoiceInboxModules(root);
          const ledger = modules.ledger as unknown as {
            openLedger(p: string): unknown;
            createTask(db: unknown, tenantId: string, i: Record<string, unknown>): { task_id: string };
          };
          let seen = 0;
          return {
            ...modules,
            ledger: {
              ...(modules.ledger as object),
              openLedger: (p: string): unknown => ledger.openLedger(p),
              createTask(db: unknown, tenantId: string, i: Record<string, unknown>) {
                const at = seen++;
                if (at === index) throw new Error(`forced sibling failure at ${at}`);
                return ledger.createTask(db, tenantId, i);
              },
            },
          } as unknown as VoiceInboxModules;
        },
      }),
  };
}

// ---------------------------------------------------------------------------

describe('WP-S1 — a PWA split creates every part as its own thread', () => {
  it('E1: three tasks route — the root plus two new ledger tasks carrying the operator words verbatim', async () => {
    const script = runScriptSpy();
    const outcome = await routeVoiceInboxTaskTyped(ROOT_TASK, ctx(), baseDeps({ runScript: script.fn }));

    assert.equal(outcome.kind, 'placed');
    assert.equal(script.calls.length, 3, 'the root and BOTH siblings route (B-D9 is closed)');

    const rows = taskRows().filter((r) => r.request_text === TEXT);
    assert.equal(rows.length, 3, 'the root plus two sibling rows exist in the ledger');
    assert.equal(rows.filter((r) => r.task_id === ROOT_TASK).length, 1);
    const siblings = rows.filter((r) => r.task_id !== ROOT_TASK);
    assert.equal(siblings.length, 2);
    for (const row of siblings) {
      assert.equal(row.request_text, TEXT, "a sibling carries the operator's words byte-for-byte");
      assert.equal(row.state, 'received', 'a sibling starts as its own routable task');
    }
    const joinSibling = siblings.find((r) => r.conversation_id !== r.task_id);
    assert.ok(joinSibling === undefined, 'no sibling joins a conversation in this fixture (the join is part 0)');
  });

  it('E2: the three argv lists carry the join, the place and the default topic, each with its focus sentence', async () => {
    const script = runScriptSpy();
    await routeVoiceInboxTaskTyped(ROOT_TASK, ctx(), baseDeps({ runScript: script.fn }));

    assert.equal(script.calls.length, 3);

    const [rootArgs, placeArgs, bucketArgs] = script.calls.map((c) => c.args);
    assert.equal(argAfter(rootArgs, '--task'), ROOT_TASK);
    assert.equal(argAfter(rootArgs, '--topic'), AREA_FARM);
    assert.equal(argAfter(rootArgs, '--continues'), CONVERSATION, 'part 0 joins the earlier conversation');

    assert.equal(argAfter(placeArgs, '--topic'), AREA_INSURANCE, 'the second part places into Insurance');
    assert.equal(placeArgs.includes('--continues'), false);

    assert.equal(argAfter(bucketArgs, '--topic'), INBOX_TOPIC, 'the third part files to the default topic');
    assert.equal(bucketArgs.includes('--continues'), false);

    // Every argv list carries the full request text (the reason names it) and
    // the focus sentence for ITS OWN part.
    assert.ok(String(argAfter(rootArgs, '--reason')).includes('belonging to "farm visit plans"'));
    assert.ok(String(argAfter(placeArgs, '--reason')).includes('belonging to "Insurance"'));
    assert.ok(String(argAfter(bucketArgs, '--reason')).includes('belonging to "a new area"'));

    // One judgment for the whole work item: the root's carry rides every route.
    const carry = argAfter(rootArgs, '--decision-json');
    assert.ok(carry, 'the root carries the brain answer');
    assert.equal(argAfter(placeArgs, '--decision-json'), carry);
    assert.equal(argAfter(bucketArgs, '--decision-json'), carry);

    // Each argv list names a DISTINCT task.
    const ids = script.calls.map((c) => argAfter(c.args, '--task'));
    assert.equal(new Set(ids).size, 3);
  });

  it('E3a: a failing FIRST sibling never changes the root outcome and the other sibling still routes', async () => {
    const script = runScriptSpy();
    const events = topicEventSpy();
    const outcome = await routeVoiceInboxTaskTyped(
      ROOT_TASK,
      ctx(),
      failingOn(baseDeps({ runScript: script.fn, appendTopicEventFn: events.fn }), 0)
    );

    assert.equal(outcome.kind, 'placed', "a sibling failure never changes the root's outcome");
    assert.equal(outcome.kind === 'placed' && outcome.action.basis, 'brain-join');
    assert.equal(script.calls.length, 2, 'the root and the surviving sibling route');
    assert.equal(argAfter(script.calls[1].args, '--topic'), INBOX_TOPIC, 'the surviving sibling is the bucket part');
  });

  it('E3b: a failing SECOND sibling never changes the root outcome and the other sibling still routes', async () => {
    const script = runScriptSpy();
    const outcome = await routeVoiceInboxTaskTyped(
      ROOT_TASK,
      ctx(),
      failingOn(baseDeps({ runScript: script.fn }), 1)
    );

    assert.equal(outcome.kind, 'placed');
    assert.equal(script.calls.length, 2);
    assert.equal(argAfter(script.calls[1].args, '--topic'), AREA_INSURANCE, 'the surviving sibling is the place part');
  });

  it('E4: a bucket sibling files one area proposal, and only the bucket sibling does', async () => {
    const script = runScriptSpy();
    const events = topicEventSpy();
    await routeVoiceInboxTaskTyped(ROOT_TASK, ctx(), baseDeps({ runScript: script.fn, appendTopicEventFn: events.fn }));

    const proposals = events.calls.filter((c) => c.ev.kind === 'area_proposed');
    assert.equal(proposals.length, 1, 'exactly one area proposal — the bucket sibling');
    assert.equal(proposals[0].chatId, 0);
    assert.equal(proposals[0].threadId, 9);
    const bucketTaskId = argAfter(script.calls[2].args, '--task');
    assert.equal(proposals[0].ev.ref, bucketTaskId, 'the proposal references the sibling, not the root');
  });

  // WP-S1 verify (2026-10-04) — the ORDER requirement. §4.3 Edit 2 pins the
  // reason assembly as `<base sentence><focus sentence><close><suffix>`, but
  // with a high-confidence placement the close sentence is '' in every branch,
  // so the order is UNOBSERVABLE and a mutation that swaps focus and close
  // survives E1-E4 (proved in the verify report, M3). A low-confidence
  // placement (0.5 < DEFAULT_CONFIDENCE_FLOOR 0.9) makes `close` non-empty and
  // pins the order by exact string, in all three branches.
  it('E5: a close-call split assembles each reason as <base><focus><close><suffix> in all three branches', async () => {
    const script = runScriptSpy();
    await routeVoiceInboxTaskTyped(
      ROOT_TASK,
      ctx(),
      baseDeps({ runScript: script.fn, routeWorkItemFn: routeWorkItemWith(split3Ask(0.5)) })
    );

    assert.equal(script.calls.length, 3);
    const [rootArgs, placeArgs, bucketArgs] = script.calls.map((c) => c.args);
    const CLOSE = ' It was a close call.';
    const rootReason = argAfter(rootArgs, '--reason') ?? '';

    assert.equal(
      rootReason,
      `Sent to Farm automatically — it was a close call between conversations, so it started a new one here.${focusOf('farm visit plans')}`,
      'join: base (close sentence folded in, exactly one mention), THEN focus'
    );
    // Brief 01 fail-proof (c): the close-call join reason names the close call
    // EXACTLY ONCE — the old text said it in the body AND appended
    // " It was a close call." again (vi-af14fd8ccc77 rendered it twice).
    assert.equal(
      (rootReason.match(/close call/g) ?? []).length,
      1,
      `exactly one "close call" mention, got: ${rootReason}`
    );
    assert.equal(
      argAfter(placeArgs, '--reason'),
      `Sent to Insurance automatically — it belongs to that area.${focusOf('Insurance')}${CLOSE}`,
      'place: base, THEN focus, THEN the close sentence'
    );
    assert.equal(
      argAfter(bucketArgs, '--reason'),
      `Sent to Inbox automatically — no existing area fits yet, so it went to the default place.${focusOf('a new area')}${CLOSE}`,
      'bucket: base, THEN focus, THEN the close sentence'
    );
  });
});
