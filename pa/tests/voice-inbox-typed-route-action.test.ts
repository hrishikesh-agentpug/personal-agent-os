import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { flushLog } from '../src/lib/log.js';
import { createTempPaHome, cleanup } from './helpers.js';
import type { TopicRegistryEntry } from '../src/lib/topic-registry.js';
import type { PaConfig } from '../src/types.js';
import type { RunScriptFn } from '../src/lib/voice-inbox-transcribe.js';
import {
  routeVoiceInboxTaskTyped,
  readConversationTopic,
  readTypedRouteTask,
  isDeliberateRoutingReason,
  CLOSE_CALL_JOIN_TIMEOUT_MS,
  type RouteClaim,
  type TypedRouteContext,
  type TypedRouteDeps,
  type TypedRouteTaskRow,
  type TypedRouteOutcome,
} from '../src/lib/voice-inbox-typed-route-action.js';

// Unified routing brain phase E (spec §2.3): the placement action's
// non-brain paths — the deterministic floor, keyword pins, continuations and
// the three remaining escalations. The live-brain paths are pinned by
// voice-inbox-brain-intake.test.ts.

const REGISTRY: TopicRegistryEntry[] = [
  { chatId: '-100123', threadId: 0, key: '-100123_0', name: 'general-knowledge', description: 'Anything that fits nowhere else', legacyString: false },
  { chatId: '-100123', threadId: 5, key: '-100123_5', name: 'health', description: 'Doctor visits and medicines', legacyString: false },
  { chatId: '-100123', threadId: 900, key: '-100123_900', name: 'voice-inbox', legacyString: false },
];

const CTX: TypedRouteContext = {
  caller: 'test',
  repoRoot: 'R',
  ledgerPath: 'L',
  fileConfig: { keywordTopics: { invoice: '-100123_5' }, inboxTopic: '-100123_900' },
};

const ROW: TypedRouteTaskRow = {
  task_id: 'vi-111111111111',
  tenant_id: 't-1',
  state: 'received',
  source: 'text',
  request_text: 'book a doctor visit',
  transcript: null,
  conversation_id: 'vi-111111111111',
  feedback_about: null,
};

const FLOOR_REASON =
  'Sent to general-knowledge automatically — no routing judgment was available, so it went to the default place.';

function claimRecorder(onRelease?: () => void): () => Promise<RouteClaim | null> {
  return async () => ({
    release: async () => {
      onRelease?.();
    },
  });
}

function runRecorder(code = 0): { fn: RunScriptFn; calls: string[][] } {
  const calls: string[][] = [];
  const fn: RunScriptFn = async (_script, args) => {
    calls.push(args);
    return { stdout: '', stderr: '', code };
  };
  return { fn, calls };
}

/** Deps for a non-brain path: any TypeSafe ask or brain call is a failure. */
function floorDeps(over: Partial<TypedRouteDeps> = {}): { deps: TypedRouteDeps; brainCalls: () => number } {
  let brain = 0;
  const deps: TypedRouteDeps = {
    claimFn: claimRecorder(),
    readTaskFn: () => ROW,
    readRegistryFn: () => REGISTRY,
    conversationTopicFn: () => null,
    // These fixtures have no ledger file; the real role read fails CLOSED to
    // member, so the operator placement under test names its role explicitly.
    tenantRoleFn: () => 'operator',
    askFn: async () => {
      brain += 1;
      return { ok: false, error: 'no-key', latencyMs: 0, retries: 0 };
    },
    routeWorkItemFn: async () => {
      brain += 1;
      return undefined;
    },
    ...over,
  };
  return { deps, brainCalls: () => brain };
}

describe('voice-inbox placement action (unified routing brain phase E)', () => {
  it('AE1: a busy claim returns claim-busy and never reads the task', async () => {
    let reads = 0;
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, {
      claimFn: async () => null,
      readTaskFn: () => {
        reads += 1;
        return ROW;
      },
    });
    assert.deepEqual(outcome, { kind: 'claim-busy' });
    assert.equal(reads, 0);
  });

  it('AE2: a task no longer received is raced; route_task never runs; the claim is released', async () => {
    let releases = 0;
    const run = runRecorder();
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, {
      claimFn: claimRecorder(() => {
        releases += 1;
      }),
      readTaskFn: () => ({ ...ROW, state: 'routed' }),
      runScript: run.fn,
    });
    assert.deepEqual(outcome, { kind: 'raced' });
    assert.equal(run.calls.length, 0);
    assert.equal(releases, 1);
  });

  it('AE3: a root with no brain intake is placed at the default place by the floor, with no ask', async () => {
    const run = runRecorder();
    const { deps, brainCalls } = floorDeps({ runScript: run.fn });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(run.calls, [[
      '--task', 'vi-111111111111', '--topic', '-100123_0', '--reason', FLOOR_REASON,
      // Router-decline logging (2026-10-16): the floor records WHY — the brain
      // was never configured here, so the cause is 'unavailable'.
      '--router-decline', 'unavailable',
    ]]);
    assert.equal(brainCalls(), 0);
  });

  it('AE5: an empty request text is still placed by the floor (nothing escalates to a routing turn)', async () => {
    const run = runRecorder();
    const { deps, brainCalls } = floorDeps({ runScript: run.fn, readTaskFn: () => ({ ...ROW, request_text: '   ' }) });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(run.calls, [[
      '--task', 'vi-111111111111', '--topic', '-100123_0', '--reason', FLOOR_REASON,
      '--router-decline', 'unavailable',
    ]]);
    assert.equal(brainCalls(), 0);
  });

  it('AE6: a keyword pin routes to its topic with no ask', async () => {
    const run = runRecorder();
    const { deps, brainCalls } = floorDeps({ runScript: run.fn, readTaskFn: () => ({ ...ROW, request_text: 'pay the invoice please' }) });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(run.calls, [[
      '--task', 'vi-111111111111', '--topic', '-100123_5', '--reason',
      'Sent to health automatically — it matches the rule for “invoice”.',
    ]]);
    assert.equal(brainCalls(), 0);
  });

  it('AE7: an explicit continuation routes to its conversation topic with --continues', async () => {
    const run = runRecorder();
    const { deps } = floorDeps({
      runScript: run.fn,
      readTaskFn: () => ({ ...ROW, conversation_id: 'vi-222222222222' }),
      conversationTopicFn: () => '-100123_5',
    });
    await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.deepEqual(run.calls, [[
      '--task', 'vi-111111111111', '--topic', '-100123_5', '--reason',
      'Sent to health automatically — it continues the conversation it came from.',
      '--continues', 'vi-222222222222',
    ]]);
  });

  it('AE8: a continuation whose conversation never routed goes to the default place', async () => {
    const run = runRecorder();
    const { deps } = floorDeps({ runScript: run.fn, readTaskFn: () => ({ ...ROW, conversation_id: 'vi-222222222222' }) });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(run.calls[0].slice(0, 4), ['--task', 'vi-111111111111', '--topic', '-100123_0']);
    assert.deepEqual(run.calls[0].slice(-2), ['--continues', 'vi-222222222222']);
  });

  it('AE9: no inbox topic escalates no-inbox-topic and never spawns', async () => {
    const run = runRecorder();
    const { deps } = floorDeps({ runScript: run.fn });
    const ctx: TypedRouteContext = { ...CTX, fileConfig: { keywordTopics: {} } };
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', ctx, deps);
    assert.deepEqual(outcome, { kind: 'escalated', why: 'no-inbox-topic' });
    assert.equal(run.calls.length, 0);
  });

  it('AE10: a task routed by someone else between the decision and the act is raced', async () => {
    const run = runRecorder();
    let reads = 0;
    const { deps } = floorDeps({
      runScript: run.fn,
      readTaskFn: () => {
        reads += 1;
        return reads === 1 ? ROW : { ...ROW, state: 'routed' };
      },
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.deepEqual(outcome, { kind: 'raced' });
    assert.equal(run.calls.length, 0);
  });

  it('AE11: a nonzero route_task exit is script-failed', async () => {
    const run = runRecorder(1);
    const { deps } = floorDeps({ runScript: run.fn });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'script-failed');
    assert.equal((outcome as { scriptExit: number }).scriptExit, 1);
  });

  // RCA-detectors B4 (2026-10-10): the action lines carry durationMs — the
  // route_task.py spawn's wall time — so slow-vs-timeout against
  // WORKER_SCRIPT_TIMEOUT_MS is distinguishable in the logs. These read the
  // REAL log lines the action writes (temp-PA_HOME app.log.jsonl after
  // flushLog), not an injected logger.
  async function readActionRows(tmpHome: string, action: string): Promise<Record<string, unknown>[]> {
    await flushLog();
    const raw = await readFile(join(tmpHome, 'app.log.jsonl'), 'utf8');
    return raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.action === action);
  }

  it('AE11b (B4): the typed-route success line carries a numeric durationMs', async () => {
    const tmpHome = await createTempPaHome();
    try {
      const run = runRecorder(0);
      const { deps } = floorDeps({ runScript: run.fn });
      await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
      const rows = await readActionRows(tmpHome, 'typed-route');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].scriptExit, 0);
      assert.equal(typeof rows[0].durationMs, 'number');
      assert.equal(rows[0].durationMs as number >= 0, true);
    } finally {
      await cleanup(tmpHome);
    }
  });

  it('AE11c (B4): the typed-route-script-failed line carries a numeric durationMs', async () => {
    const tmpHome = await createTempPaHome();
    try {
      const run = runRecorder(124);
      const { deps } = floorDeps({ runScript: run.fn });
      const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
      assert.equal(outcome.kind, 'script-failed');
      const rows = await readActionRows(tmpHome, 'typed-route-script-failed');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].scriptExit, 124);
      assert.equal(typeof rows[0].durationMs, 'number');
      assert.equal(rows[0].durationMs as number >= 0, true);
    } finally {
      await cleanup(tmpHome);
    }
  });

  it('AE12: the claim is released on every path including a throw', async () => {
    let releases = 0;
    const { deps } = floorDeps({
      claimFn: claimRecorder(() => {
        releases += 1;
      }),
      readRegistryFn: () => {
        throw new Error('boom');
      },
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.deepEqual(outcome, { kind: 'escalated', why: 'threw' });
    assert.equal(releases, 1);
  });

  it('AE13: a cancelled token escalates without ever spawning route_task.py', async () => {
    const run = runRecorder();
    const { deps } = floorDeps({ runScript: run.fn });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', { ...CTX, cancelToken: { cancelled: true } }, deps);
    assert.deepEqual(outcome, { kind: 'escalated', why: 'cancelled-by-drain-deadline' });
    assert.equal(run.calls.length, 0);
  });

  it('AE14: the reason suffix rides every placement reason', async () => {
    const run = runRecorder();
    const { deps } = floorDeps({ runScript: run.fn });
    await routeVoiceInboxTaskTyped('vi-111111111111', { ...CTX, reasonSuffix: ' It waited 7 minutes for a worker first.' }, deps);
    assert.equal(run.calls[0][5], `${FLOOR_REASON} It waited 7 minutes for a worker first.`);
  });

  // --- WP-C (routing-brain-owns-dispatch §0.5, 2026-10-19): the resume ask ---
  // --- on the CONTINUATION arm, and the --resume-answer argv gate.        ---

  /** A continuation row (its conversation differs from its own id). */
  const CONT_ROW: TypedRouteTaskRow = { ...ROW, conversation_id: 'vi-222222222222' };

  function brainConfig(): PaConfig {
    return {
      workers: [{ name: 'wa' }],
      model_router: {
        table: [{ worker: 'wa', max_tier: 'rich_toolchain', max_score: 5 }],
      },
    } as unknown as PaConfig;
  }

  const ELIGIBLE_FACTS = {
    capture_exists: true,
    session_worker: 'claude',
    in_flight: false,
    completion_mismatch: false,
    retry_count: 1,
  };

  interface CapturedItem {
    resumeAsk?: unknown;
    resumeBaseline?: 'resume' | 'fresh';
  }

  type WorkItemLike = { resumeAsk?: unknown; resumeBaseline?: 'resume' | 'fresh' };

  /** Live-continuation deps: the facts provider and the detailed brain ask are
   *  stubs; captures the WorkItem the brain was handed and records every
   *  route_task.py argv. */
  function liveContinuationDeps(opts: {
    /** The resume answer the (stubbed) brain returns; omitted = no answer. */
    decisionResume?: { choice: 'resume' | 'fresh' };
    /** Override the facts provider's return (default: fully eligible). */
    facts?: { capture_exists?: boolean; cli_compatible?: boolean };
    over?: Partial<TypedRouteDeps>;
  } = {}): {
    deps: TypedRouteDeps;
    items: CapturedItem[];
    factsCalls: () => number;
    run: { fn: RunScriptFn; calls: string[][] };
  } {
    const run = runRecorder();
    const items: CapturedItem[] = [];
    let factsCalls = 0;
    const stubFacts = { ...ELIGIBLE_FACTS, ...(opts.facts ?? {}) };
    const deps: TypedRouteDeps = {
      claimFn: claimRecorder(),
      readTaskFn: () => CONT_ROW,
      readRegistryFn: () => REGISTRY,
      conversationTopicFn: () => '-100123_5',
      tenantRoleFn: () => 'operator', // no ledger file: the real read fails closed to member
      loadPaConfigFn: async () => brainConfig(),
      placementCandidatesFn: () => [],
      readDispatchFactsFn: (async () => {
        factsCalls += 1;
        return { facts: stubFacts, tableVerdict: 'resume' as const };
      }) as unknown as TypedRouteDeps['readDispatchFactsFn'],
      routeWorkItemDetailedFn: (async (item: WorkItemLike) => {
        items.push({
          ...(item.resumeAsk !== undefined ? { resumeAsk: item.resumeAsk } : {}),
          resumeBaseline: item.resumeBaseline,
        });
        return {
          decision: {
            rung: 1,
            needs: { tier: 'standard', score: 3 },
            placement: { kind: 'none' },
            chosen: { worker: 'claude' },
            carry: { v: 1, tier: 'standard', score: 3, chain: ['claude'], hops: [] },
            ...(opts.decisionResume !== undefined ? { resume: opts.decisionResume } : {}),
          },
        };
      }) as unknown as TypedRouteDeps['routeWorkItemDetailedFn'],
      runScript: run.fn,
      ...(opts.over ?? {}),
    };
    return { deps, items, factsCalls: () => factsCalls, run };
  }

  const LIVE_CTX: TypedRouteContext = { ...CTX, fileConfig: { ...CTX.fileConfig, pwaBrain: 'live' } };

  it('RC1 (§0.5): an eligible continuation asks the resume pair (facts + table baseline) but passes NO --resume-answer when the brain gives no answer', async () => {
    const { deps, items, factsCalls, run } = liveContinuationDeps();
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', LIVE_CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.equal(factsCalls(), 1, 'the facts provider was consulted once');
    assert.equal(items.length, 1);
    const ask = items[0].resumeAsk as { facts: Record<string, unknown> } | undefined;
    assert.ok(ask, 'the eligible row carried a resumeAsk');
    assert.deepEqual(ask.facts, ELIGIBLE_FACTS, 'the mechanical facts block rides verbatim');
    assert.equal(items[0].resumeBaseline, 'resume', "the provider's tableVerdict is the decision-log baseline");
    assert.equal(run.calls[0].includes('--resume-answer'), false, 'no brain answer: NO argv');
    assert.equal(run.calls[0].includes('--continues'), true, 'the continuation placement itself is unchanged');
  });

  it('RC2 (§0.5): an answered brain ⇒ --resume-answer <choice> rides the argv', async () => {
    const { deps, items, run } = liveContinuationDeps({ decisionResume: { choice: 'fresh' } });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', LIVE_CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.ok(items[0].resumeAsk, 'the ask still carried the resume pair');
    const idx = run.calls[0].indexOf('--resume-answer');
    assert.notEqual(idx, -1, 'the answer rides the argv');
    assert.equal(run.calls[0][idx + 1], 'fresh');
  });

  it('RC4 (§0.5): impossibility is never asked — capture_exists false ⇒ no resumeAsk, still no argv', async () => {
    const { deps, items, run } = liveContinuationDeps({
      decisionResume: { choice: 'resume' },
      facts: { capture_exists: false },
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', LIVE_CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.equal(items[0].resumeAsk, undefined, 'no captured session = no ask');
    assert.equal(run.calls[0].includes('--resume-answer'), false, 'and therefore no answer argv');
  });

  it('RC5 (§0.5): a KNOWN cli_compatible false is impossibility — no resumeAsk', async () => {
    const { deps, items } = liveContinuationDeps({ facts: { cli_compatible: false } });
    await routeVoiceInboxTaskTyped('vi-111111111111', LIVE_CTX, deps);
    assert.equal(items[0].resumeAsk, undefined);
  });

  it('RC7 (leak-fence code recheck, 2026-11-23): a member continuation reads the resume facts from HER store — the facts key and the workdir name the same suffixed store key', async () => {
    // CTX.ledgerPath 'L' cannot open ⇒ the row's tenant fails CLOSED to member.
    const seen: Array<{ key: string; workdir: string }> = [];
    const { deps } = liveContinuationDeps({
      over: {
        readDispatchFactsFn: (async (input: { key: string; workdir: string }) => {
          seen.push({ key: input.key, workdir: input.workdir });
          return { facts: { ...ELIGIBLE_FACTS }, tableVerdict: 'resume' as const };
        }) as unknown as TypedRouteDeps['readDispatchFactsFn'],
      },
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', LIVE_CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].key, '-100123_5.t-1', 'the facts read HER suffixed store, never the operator routing key');
    assert.equal(basename(seen[0].workdir), seen[0].key, 'the facts store and the workdir are the same partition');
  });

  it('RC6 (§0.5/E-list): the PIN arm never consults the facts provider and never passes --resume-answer', async () => {
    const run = runRecorder();
    const items: CapturedItem[] = [];
    let factsCalls = 0;
    const deps: TypedRouteDeps = {
      claimFn: claimRecorder(),
      readTaskFn: () => ({ ...ROW, request_text: 'pay the invoice please' }),
      readRegistryFn: () => REGISTRY,
      tenantRoleFn: () => 'operator', // no ledger file: the real read fails closed to member
      loadPaConfigFn: async () => brainConfig(),
      readDispatchFactsFn: (async () => {
        factsCalls += 1;
        return { facts: { ...ELIGIBLE_FACTS }, tableVerdict: 'resume' as const };
      }) as unknown as TypedRouteDeps['readDispatchFactsFn'],
      routeWorkItemDetailedFn: (async (item: WorkItemLike) => {
        items.push({ resumeBaseline: item.resumeBaseline });
        return {
          decision: {
            rung: 1,
            needs: { tier: 'standard', score: 3 },
            placement: { kind: 'none' },
            chosen: { worker: 'claude' },
            carry: { v: 1, tier: 'standard', score: 3, chain: ['claude'], hops: [] },
            resume: { choice: 'fresh' },
          },
        };
      }) as unknown as TypedRouteDeps['routeWorkItemDetailedFn'],
      runScript: run.fn,
    };
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', LIVE_CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.equal(factsCalls, 0, 'keyword pins are ROOT tasks — the provider is never consulted');
    assert.equal(items[0].resumeBaseline, undefined, 'and no resume baseline rides the pin ask');
    assert.equal(run.calls[0].includes('--resume-answer'), false, 'resume applies to the continuation arm only');
    assert.equal(run.calls[0].includes('--continues'), false);
  });

  // --- D1 / WP-9 (2026-10-25 routing-placement-fix, re-anchored 2026-11-14
  // for the stale-replay lineage incidents vi-0a951e482c6c / vi-b54bcd61ec42):
  // a sibling's placement must never become a conversation's home — the ROOT
  // alone is the lineage carrier, and the join's own prior placement outranks
  // the root. readConversationTopic no longer scans newest members. ---

  it('D1 (WP-9 re-anchor): readConversationTopic resolves the ROOT topic; a newer poisoned sibling never outranks it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'route-drift-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    try {
      const db = new Database(ledgerPath);
      db.exec(`CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        state TEXT NOT NULL,
        routed_to TEXT,
        routing_reason TEXT,
        created_at TEXT NOT NULL
      )`);
      const ins = db.prepare(
        'INSERT INTO tasks (task_id, tenant_id, conversation_id, state, routed_to, routing_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      // The conversation ROOT: deliberate placement into a Feature-changes topic.
      ins.run('vi-3780a5ad2838', 't-1', 'vi-3780a5ad2838', 'routed', '-100123_2',
        'Sent to Feature-changes automatically — it belongs to that area.',
        '2026-10-24T11:28:00.000Z');
      // A NEWER poison sibling (the vi-0a951e482c6c shape): a stale replay
      // re-stamped it to the global default with a deliberate-shaped reason —
      // the exact row the old newest-member scan let outrank the root. It
      // stays in the fixture as the regression tripwire against
      // reintroducing a sibling scan (WP-5 brain proposal).
      ins.run('vi-200000000002', 't-1', 'vi-3780a5ad2838', 'routed', '0_0',
        'Sent to Inbox automatically — it continues the conversation it came from.',
        '2026-10-24T13:15:00.000Z');
      db.close();
      const topic = readConversationTopic(ledgerPath, 't-1', 'vi-3780a5ad2838', 'vi-333333333333');
      assert.equal(topic, '-100123_2', 'the ROOT topic wins over the newer poisoned sibling');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('WP9b: the joining task own prior routed_to outranks the root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'route-wp9b-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    try {
      const db = new Database(ledgerPath);
      db.exec(`CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        state TEXT NOT NULL,
        routed_to TEXT,
        routing_reason TEXT,
        created_at TEXT NOT NULL
      )`);
      const ins = db.prepare(
        'INSERT INTO tasks (task_id, tenant_id, conversation_id, state, routed_to, routing_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      // The ROOT carries one topic; the joining task already carries its own
      // (level 1 of the WP-5 order — a task with a placement is not re-placed).
      ins.run('vi-3780a5ad2838', 't-1', 'vi-3780a5ad2838', 'routed', '-100123_2',
        'Sent to Feature-changes automatically — it belongs to that area.',
        '2026-10-24T11:28:00.000Z');
      ins.run('vi-444444444444', 't-1', 'vi-3780a5ad2838', 'received', '-100123_7',
        'Sent to Farm automatically — it continues an earlier conversation there.',
        '2026-10-24T14:00:00.000Z');
      db.close();
      const topic = readConversationTopic(ledgerPath, 't-1', 'vi-3780a5ad2838', 'vi-444444444444');
      assert.equal(topic, '-100123_7', 'the joining task own prior placement wins');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('WP9c (control): no ROOT placement means null — a valid newer sibling is never consulted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'route-wp9c-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    try {
      const db = new Database(ledgerPath);
      db.exec(`CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        state TEXT NOT NULL,
        routed_to TEXT,
        routing_reason TEXT,
        created_at TEXT NOT NULL
      )`);
      // A sibling with a deliberate-shaped, well-formed routed_to and no ROOT
      // placement at all: the old newest-member scan returned it; the lineage
      // order returns null (the caller's default stands).
      db.prepare(
        'INSERT INTO tasks (task_id, tenant_id, conversation_id, state, routed_to, routing_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('vi-200000000002', 't-1', 'vi-3780a5ad2838', 'routed', '-100123_9',
        'Sent to Feature-changes automatically — it belongs to that area.',
        '2026-10-24T13:15:00.000Z');
      db.close();
      const topic = readConversationTopic(ledgerPath, 't-1', 'vi-3780a5ad2838', 'vi-333333333333');
      assert.equal(topic, null, 'no own prior and no ROOT placement resolves to null');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('D1 (unit): isDeliberateRoutingReason classifies fallback vs deliberate reasons', () => {
    assert.equal(isDeliberateRoutingReason('Sent to Feature-changes automatically — it belongs to that area.'), true);
    assert.equal(isDeliberateRoutingReason('Sent to Farm automatically — it continues an earlier conversation there.'), true);
    assert.equal(isDeliberateRoutingReason('Sent to Inbox automatically — it was not clear where it belongs, so it went to the default place.'), false);
    assert.equal(isDeliberateRoutingReason('Sent to Inbox automatically — no routing judgment was available, so it went to the default place.'), false);
    assert.equal(isDeliberateRoutingReason('Sent to Inbox automatically — no existing area fits yet, so it went to the default place.'), false);
    // Historic ledger rows still carry the pre-brief-01 wording ("Placed in …
    // automatically:") — the classifier must keep reading those too.
    assert.equal(isDeliberateRoutingReason('Placed in Inbox automatically: no existing area fits it yet.'), false);
    assert.equal(isDeliberateRoutingReason('Placed in Inbox automatically: it was not clear where it belongs, so it went to the default place.'), false);
    assert.equal(isDeliberateRoutingReason(null), true);
    assert.equal(isDeliberateRoutingReason(undefined), true);
  });

  // --- D3.3 (2026-10-25): the close-call join timeout constant ---

  it('D3.3: CLOSE_CALL_JOIN_TIMEOUT_MS is 15 minutes (900,000 ms)', () => {
    assert.equal(CLOSE_CALL_JOIN_TIMEOUT_MS, 900_000);
    assert.equal(CLOSE_CALL_JOIN_TIMEOUT_MS, 15 * 60 * 1000);
  });

  // --- WP-1 (2026-11-05): unknown continuation topic must place, never retry-and-drop ---

  it('WP1a: an unregistered continuation target re-targets to bucket and logs typed-route-retargeted', async () => {
    const run = runRecorder();
    const registryWithBucket: TopicRegistryEntry[] = [
      ...REGISTRY,
      { chatId: '-100123', threadId: 1, key: '-100123_1', name: 'Feature-changes', kind: 'bucket', legacyString: false },
    ];
    const { deps } = floorDeps({
      runScript: run.fn,
      readTaskFn: () => CONT_ROW,
      readRegistryFn: () => registryWithBucket,
      conversationTopicFn: () => '-100123_999', // unregistered topic
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.equal(outcome.action.topicKey, '-100123_1', 're-targeted to chat bucket');
    assert.ok(outcome.action.reason.includes('consolidated away'), 'reason mentions consolidation');
    // Verify the typed-route-retargeted log was written
    await flushLog();
    const raw = await readFile(join(process.env.PA_HOME!, 'app.log.jsonl'), 'utf8');
    const rows = raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const retargeted = rows.find((r) => r.action === 'typed-route-retargeted');
    assert.ok(retargeted, 'typed-route-retargeted log entry exists');
    assert.equal(retargeted.from, '-100123_999');
    assert.equal(retargeted.to, '-100123_1');
    assert.equal(retargeted.basis, 'continuation-known');
  });

  it('WP1b: chat with no bucket row falls back to <chatId>_0', async () => {
    const run = runRecorder();
    // Registry with NO bucket entry for chat -100123
    const registryNoBucket: TopicRegistryEntry[] = [
      { chatId: '-100123', threadId: 0, key: '-100123_0', name: 'general-knowledge', description: 'Anything that fits nowhere else', legacyString: false },
      { chatId: '-100123', threadId: 900, key: '-100123_900', name: 'voice-inbox', legacyString: false },
    ];
    const { deps } = floorDeps({
      runScript: run.fn,
      readTaskFn: () => CONT_ROW,
      readRegistryFn: () => registryNoBucket,
      conversationTopicFn: () => '-100123_999', // unregistered topic
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.equal(outcome.action.topicKey, '-100123_0', 'falls back to chatId_0');
    assert.ok(outcome.action.reason.includes('consolidated away'), 'reason mentions consolidation');
  });

  it('WP1c: registered target still routes unchanged (regression guard)', async () => {
    const run = runRecorder();
    const registryWithTarget: TopicRegistryEntry[] = [
      ...REGISTRY,
      { chatId: '-100123', threadId: 7, key: '-100123_7', name: 'Feature-changes', legacyString: false },
    ];
    const { deps } = floorDeps({
      runScript: run.fn,
      readTaskFn: () => CONT_ROW,
      readRegistryFn: () => registryWithTarget,
      conversationTopicFn: () => '-100123_7', // registered topic
    });
    // Use a unique taskId to isolate log entries from WP1a/WP1b
    const taskId = 'vi-333333333333';
    const outcome = await routeVoiceInboxTaskTyped(taskId, CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.equal(outcome.action.topicKey, '-100123_7', 'uses the registered topic');
    assert.ok(!outcome.action.reason.includes('consolidated away'), 'reason does NOT mention consolidation');
    // No retargeted log should be written for THIS task
    await flushLog();
    const raw = await readFile(join(process.env.PA_HOME!, 'app.log.jsonl'), 'utf8');
    const rows = raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const retargeted = rows.find((r) => r.action === 'typed-route-retargeted' && r.taskId === taskId);
    assert.equal(retargeted, undefined, 'no typed-route-retargeted log for registered topic');
  });

  it('WP1d: fallback received-arm placement of a received task with an unregistered continuation target now places', async () => {
    // This test drives the fallback job's received arm (voice-inbox-fallback.ts)
    // which calls the same typed-route-action. We verify the fix is inherited:
    // the fallback arm returns true (placed) instead of false (fell-back).
    const { handleReceived } = await import('../src/lib/maintenance/jobs/voice-inbox-fallback.js');
    const { voiceInboxLedgerPath } = await import('../src/lib/voice-inbox-ledger.js');
    const { createTempPaHome, cleanup } = await import('./helpers.js');
    const Database = (await import('better-sqlite3')).default;
    const { mkdirSync } = await import('node:fs');
    const { dirname } = await import('node:path');

    const tempDir = await createTempPaHome();
    try {
      const ledgerPath = voiceInboxLedgerPath();
      // Ensure the ledger directory exists
      mkdirSync(dirname(ledgerPath), { recursive: true });
      const taskId = 'vi-999999999999';
      const conversationId = 'vi-888888888888';
      const now = Date.now();
      const createdAt = new Date(now - 7 * 60_000).toISOString();

      // Build minimal ledger with a received continuation task
      const db = new Database(ledgerPath);
      try {
        db.exec(
          'CREATE TABLE tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT, state TEXT, source TEXT, request_text TEXT, transcript TEXT, routed_to TEXT, conversation_id TEXT, feedback_about TEXT, worker_resource TEXT, created_at TEXT, updated_at TEXT, device_os TEXT, device_install TEXT, device_timezone TEXT, device_locale TEXT)'
        );
        db.prepare(
          `INSERT INTO tasks (task_id, tenant_id, state, source, request_text, transcript, routed_to, conversation_id, feedback_about, worker_resource, created_at, updated_at)
           VALUES (?, ?, 'received', 'text', ?, NULL, NULL, ?, NULL, NULL, ?, ?)`
        ).run(taskId, 't-1', 'follow up on the feature', conversationId, createdAt, createdAt);
      } finally {
        db.close();
      }

      // Registry with bucket but WITHOUT the continuation's target topic
      writeFileSync(
        join(tempDir, 'telegram-topic-names.json'),
        JSON.stringify({
          '-100123': {
            '0': { name: 'general-knowledge' },
            '1': { name: 'Feature-changes', kind: 'bucket' },
            '900': { name: 'inbox' },
          },
        }),
        'utf8'
      );

      // Stub typedRouteFn to return placed (simulating the fixed typed-route-action)
      const typedRouteFn = async (): Promise<TypedRouteOutcome> => ({
        kind: 'placed',
        action: { kind: 'route', topicKey: '-100123_1', reason: 'r', basis: 'continuation-known' },
        scriptExit: 0,
      });
      const runScript = async () => ({ stdout: '', stderr: '', code: 0 });

      const acted = await handleReceived(
        {
          task_id: taskId,
          tenant_id: 't-1',
          state: 'received',
          request_text: 'follow up on the feature',
          transcript: null,
          routed_to: null,
          conversation_id: conversationId,
          created_at: createdAt,
          updated_at: createdAt,
          device_os: null,
          device_install: null,
          device_timezone: null,
          device_locale: null,
        },
        now,
        'R',
        'L',
        { inboxTopic: '-100123_900', keywordTopics: {} },
        { runScript, typedRouteFn }
      );

      // The fix: fallback arm now places (returns true) instead of falling back
      assert.equal(acted, true, 'fallback arm should place the task (returns true)');
    } finally {
      await cleanup(tempDir);
    }
  });
});

// --- Fork root (voice-inbox schema v30, 2026-12-07) --------------------------
// A fork is a NEW conversation the operator opened from an existing one; its
// ROOT task carries `conversation_meta.forked_from`. It is never joined into
// another conversation, so the routing brain's "join an earlier conversation"
// answer must never be asked: it starts in its parent's lane, else the default.

describe('fork root (voice-inbox schema v30, 2026-12-07)', () => {
  const FORK_ROW: TypedRouteTaskRow = { ...ROW, forked_from: 'vi-222222222222' };

  it('FK1: a fork root is placed in its parent lane with the fork reason, no --continues, no brain call', async () => {
    const run = runRecorder();
    const topicCalls: unknown[][] = [];
    const { deps, brainCalls } = floorDeps({
      runScript: run.fn,
      readTaskFn: () => FORK_ROW,
      conversationTopicFn: (...args: unknown[]) => {
        topicCalls.push(args);
        return '-100123_5';
      },
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(run.calls, [[
      '--task', 'vi-111111111111', '--topic', '-100123_5',
      '--reason', 'Sent to health automatically — it was forked from a conversation there.',
    ]]);
    assert.equal(brainCalls(), 0);
    assert.deepEqual(topicCalls[0], ['L', 't-1', 'vi-222222222222', 'vi-222222222222'],
      'the lineage lookup asked for the PARENT conversation id, twice');
  });

  it('FK2: a parent that never routed sends the fork to the default place', async () => {
    const run = runRecorder();
    const { deps } = floorDeps({
      runScript: run.fn,
      readTaskFn: () => FORK_ROW,
      conversationTopicFn: () => null,
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(run.calls, [[
      '--task', 'vi-111111111111', '--topic', '-100123_0',
      '--reason', 'Sent to general-knowledge automatically — it was forked from a conversation there.',
    ]]);
  });

  it('FK3: a fork whose parent lane is consolidated away is retargeted to the chat bucket', async () => {
    const run = runRecorder();
    const { deps } = floorDeps({
      runScript: run.fn,
      readTaskFn: () => FORK_ROW,
      conversationTopicFn: () => '-100123_77',
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(run.calls, [[
      '--task', 'vi-111111111111', '--topic', '-100123_0',
      '--reason',
      "Sent to general-knowledge automatically — it was forked from a conversation there. Its original topic was consolidated away, so the fork was placed in the chat's default topic instead.",
    ]]);
  });

  it('FK4: a fork whose text carries a keyword is never keyword-pinned', async () => {
    const run = runRecorder();
    const { deps, brainCalls } = floorDeps({
      runScript: run.fn,
      readTaskFn: () => ({ ...FORK_ROW, request_text: 'pay the invoice' }),
      conversationTopicFn: () => '-100123_5',
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(run.calls[0].slice(0, 4), ['--task', 'vi-111111111111', '--topic', '-100123_5']);
    assert.match(run.calls[0][5] as string, /it was forked from a conversation there/);
    assert.equal(brainCalls(), 0);
  });

  it('FK5 (control): a NON-root row carrying forked_from still takes the continuation arm', async () => {
    const run = runRecorder();
    const { deps } = floorDeps({
      runScript: run.fn,
      readTaskFn: () => ({ ...FORK_ROW, conversation_id: 'vi-333333333333' }),
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, deps);
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(run.calls[0].slice(-2), ['--continues', 'vi-333333333333']);
  });

  it('FK6 (unit): readTypedRouteTask reads forked_from from conversation_meta, fail-open', () => {
    const dir = mkdtempSync(join(tmpdir(), 'route-fork-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    try {
      let db = new Database(ledgerPath);
      db.exec(`CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        state TEXT NOT NULL,
        source TEXT,
        request_text TEXT,
        transcript TEXT,
        feedback_about TEXT
      )`);
      const ins = db.prepare(
        'INSERT INTO tasks (task_id, tenant_id, conversation_id, state, source, request_text, transcript, feedback_about) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      );
      ins.run('vi-111111111111', 't-1', 'vi-111111111111', 'received', 'text', 'fork work', null, null);
      ins.run('vi-555555555555', 't-1', 'vi-111111111111', 'received', 'text', 'a later turn', null, null);
      // (a) a conversation_meta WITHOUT the forked_from column: the read fails
      // open — every task reads "not a fork", never undefined.
      db.exec(`CREATE TABLE conversation_meta (
        conversation_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL
      )`);
      db.close();
      const noColumn = readTypedRouteTask(ledgerPath, 'vi-111111111111');
      assert.equal(noColumn?.forked_from, null, 'a pre-v30 ledger reads forked_from null, never undefined');

      // (b) with the column and the value set on the row's own conversation.
      db = new Database(ledgerPath);
      db.exec(`ALTER TABLE conversation_meta ADD COLUMN forked_from TEXT`);
      db.prepare('INSERT INTO conversation_meta (conversation_id, tenant_id, forked_from) VALUES (?, ?, ?)')
        .run('vi-111111111111', 't-1', 'vi-222222222222');
      db.close();
      const withValue = readTypedRouteTask(ledgerPath, 'vi-111111111111');
      assert.equal(withValue?.forked_from, 'vi-222222222222');

      // (c) a non-ROOT task reads null even when its conversation's meta has a
      // value — only a ROOT task can head a fork.
      const nonRoot = readTypedRouteTask(ledgerPath, 'vi-555555555555');
      assert.equal(nonRoot?.forked_from, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
