/**
 * Voice-inbox placement action (2026-09-17; unified routing brain phase E,
 * 2026-09-29) — the ONE placement path for a received voice-inbox task,
 * shared by both route drains' gate (voice-inbox-typed-route-drain.ts) and the
 * pa fallback job's received arm (the backstop). It acts ONLY through
 * route_task.py's argv (--task --topic --reason [--continues]
 * [--decision-json]); no --title (the destination's task_complete.py sets
 * it) and no request cleanup.
 *
 * Every attempt: blackboard claim voice-inbox-route:<task_id> (both callers
 * take it, so they never place one task twice) → live row read (state
 * received) → placement → cancel-token check → live-state recheck →
 * route_task.py. Placement: an explicit continuation routes to its
 * conversation's lineage topic (its own prior routed_to, else the ROOT's —
 * readConversationTopic; never a newest-sibling scan), else the default
 * place; a keyword pin
 * routes to its topic; a root goes to the routing brain whenever a
 * model_router block exists (phase B/C: brain answer, else rung 3),
 * otherwise to the default place (the deterministic floor — rung 3's
 * placement half). There is no LLM routing turn any more: the only
 * escalations are no-inbox-topic, cancelled-by-drain-deadline and threw, and
 * the caller retries them. Never throws; the claim is released on every path.
 *
 * Cancel token (2026-09-17, R18): ctx.cancelToken is a plain {cancelled}
 * object the drain shares with an attempt and flips at its derived deadline.
 * It is checked once, immediately before route_task.py would be spawned, so a
 * late attempt never places a task after the drain moved on (its retry does).
 * The fallback's received arm passes no token.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { blackboard } from '../blackboard.js';
import { log } from './log.js';
import { askSystemOne } from './typesafe-client.js';
import { readTopicRegistry, resolveBucketKey, resolveProposalBucketKey, memberAreaCandidates, memberAreaDisplayName, type TopicRegistryEntry } from './topic-registry.js';
import {
  TOPIC_KEY_RE,
  resolveVoiceInboxDefaultTopic,
  type VoiceInboxRoutingFileConfig,
} from './voice-inbox-routing-config.js';
import { capReason, matchKeywordPin, type TypedRoutingPlacement } from './voice-inbox-typed-routing.js';
import { WORKER_SCRIPT_TIMEOUT_MS, defaultRunScript, openReadonly, type RunScriptFn } from './voice-inbox-transcribe.js';
import { loadConfig } from '../config.js';
import type { PaConfig } from '../types.js';
import { appendTopicEvent } from './topic-events.js';
import { voiceInboxPlacementCandidates, voiceInboxTenantRole } from './voice-inbox-ledger.js';
import { ensureMemberAreas } from './conversation-mint.js';
import { loadMemberAreaTemplates } from './member-area-templates.js';
import { laneStoreKeyFor } from './lane-engine/lane-key.js';
import { routeWorkItem, serializeBrainCarry } from './model-router/brain.js';
import type { BrainConfig, BrainDeps, WorkItem } from './model-router/brain.js';
import { routeWorkItemDetailed } from './model-router/brain.js';
import {
  buildAreaCandidates,
  buildAreaProposalDetail,
  conversationCandidatesFromLedger,
  type BrainPlacementPart,
  type ConversationCandidate,
} from './model-router/brain-placement.js';
import { createSplitSiblings, focusSentence, labelOfPart, type SplitSiblingInput } from './voice-inbox-split-siblings.js';
import { floorPlacementKey, type LadderMode } from './model-router/ladder.js';
import type { RoutingDeclineCause } from './routing-provenance.js';
import { readLaneDispatchFacts } from './lane-engine/dispatch-facts.js';
import { paHome } from '../paths.js';
import type { ResumeAsk } from './model-router/needs-classifier.js';
import { runGlancePreCheck, recordGlanceAnswer, type GlanceOutcome } from './model-router/glance.js';
import { redactSecrets } from './redact.js';

const MODULE = 'voice-inbox-typed-route';
export const ROUTE_CLAIM_AGENT = 'voice-inbox-typed-route';
export const CLOSE_CALL_JOIN_TIMEOUT_MS = 15 * 60 * 1000;

/** Phase E-D1: a routing reason that names a deliberate placement (router,
 *  brain-join, brain-place, keyword pin) vs. a fallback/bucket placement
 *  ("no routing judgment", "not clear where it belongs", "default place",
 *  "no existing area fits it yet"). Fallback reasons never update the topic
 *  later turns inherit. */
const FALLBACK_REASON_RE = /(no routing judgment|not clear where it belongs|default place|no existing area fits)/i;
export function isDeliberateRoutingReason(reason: string | null | undefined): boolean {
  return !FALLBACK_REASON_RE.test(reason ?? '');
}

export function routeClaimResource(taskId: string): string {
  return `voice-inbox-route:${taskId}`;
}

export interface RouteClaim {
  release(): Promise<void>;
}

/** Try-once blackboard claim on one task's routing (the transcription-claim shape). */
export async function acquireRouteClaim(taskId: string): Promise<RouteClaim | null> {
  const resource = routeClaimResource(taskId);
  const contextId = randomUUID();
  const ok = await blackboard.acquireLock(resource, ROUTE_CLAIM_AGENT, process.pid, 0, contextId);
  if (!ok) return null;
  return {
    release: () => blackboard.releaseLock(resource, ROUTE_CLAIM_AGENT, contextId, { pid: process.pid }),
  };
}

export interface TypedRouteTaskRow {
  task_id: string;
  tenant_id: string;
  state: string;
  source: string;
  request_text: string | null;
  transcript: string | null;
  conversation_id: string;
  feedback_about: string | null;
  /** Schema v30 (2026-12-07): `conversation_meta.forked_from` of the conversation this task heads — set only on a ROOT task that opens a fork of another conversation. */
  forked_from?: string | null;
}

export type TypedRouteOutcome =
  | { kind: 'placed'; action: TypedRoutingPlacement; scriptExit: 0;
      /** Glance pre-check (brief 01-glance-core): the ping was completed by
       *  task_complete.py --glance and route_task.py NEVER ran — the `action`
       *  is the placement that WOULD have happened, carried for telemetry
       *  shape only; callers must not treat it as executed. */
      noRoute?: { reason: string } }
  | { kind: 'escalated'; why: string }
  | { kind: 'raced' }
  | { kind: 'claim-busy' }
  | { kind: 'script-failed'; action: TypedRoutingPlacement; scriptExit: number };

export interface TypedRouteContext {
  /** Log label of the calling module. */
  caller: string;
  repoRoot: string;
  ledgerPath: string;
  fileConfig: VoiceInboxRoutingFileConfig;
  /** Appended to the reason, e.g. how long the task waited. */
  reasonSuffix?: string;
  /** Set by the caller's deadline (drain only; R18). Checked once, right
   *  before route_task.py would be spawned. */
  cancelToken?: { cancelled: boolean };
  /** Unified routing brain phase C: 'full' (default) lets the brain run the
   *  backup judge (rung 2); 'no-judge' = rungs 1 and 3 only (the fallback
   *  job's backstop — phase-C spec C-D8). */
  ladderMode?: LadderMode;
}

export interface TypedRouteDeps {
  claimFn?: (taskId: string) => Promise<RouteClaim | null>;
  readTaskFn?: (ledgerPath: string, taskId: string) => TypedRouteTaskRow | undefined;
  conversationTopicFn?: (ledgerPath: string, tenantId: string, conversationId: string, joinTaskId: string) => string | null;
  readRegistryFn?: () => TopicRegistryEntry[];
  askFn?: typeof askSystemOne;
  runScript?: RunScriptFn;
  /** Test seam: replaces recordGlanceAnswer (default: glance.ts). */
  recordGlanceAnswerFn?: typeof recordGlanceAnswer;
  /** Unified routing brain phase B seams (defaults: pa loadConfig, routeWorkItem,
   *  voiceInboxPlacementCandidates, appendTopicEvent). */
  loadPaConfigFn?: () => Promise<PaConfig>;
  routeWorkItemFn?: typeof routeWorkItem;
  /** Router-decline logging (2026-10-16): the decline-aware variant — WINS over
   *  routeWorkItemFn when both are set, so a stubbed routeWorkItemFn test keeps
   *  its old shape while a live-intake test can still observe the decline. */
  routeWorkItemDetailedFn?: typeof routeWorkItemDetailed;
  placementCandidatesFn?: typeof voiceInboxPlacementCandidates;
  appendTopicEventFn?: typeof appendTopicEvent;
  /** WP-S1 (2026-10-04): how a split's non-first parts become their own ledger
   *  tasks. Defaults to the real `createSplitSiblings`; a test injects a wrapper
   *  to force one sibling's create to fail. */
  createSplitSiblingsFn?: typeof createSplitSiblings;
  /** routing-brain-owns-dispatch WP-C (2026-10-19): the §0.2 mechanical facts
   *  provider behind the resume ask. Defaults to the real `readLaneDispatchFacts`;
   *  tests inject a stub to pin eligibility without a lane store. */
  readDispatchFactsFn?: typeof readLaneDispatchFacts;
  /** Member gates (2026-11-23, item 3): the task row's tenant role. Default:
   *  `voiceInboxTenantRole` — the ledger's role, failing CLOSED to member on an
   *  absent or unreadable ledger (the fence rule; never an operator default). */
  tenantRoleFn?: (ledgerPath: string, tenantId: string) => 'operator' | 'member';
  /** Account-isolation W3 (WP-8, SPEC §3.9.5): instantiate the member's own
   *  template areas (idempotent) before her candidates are read. Default:
   *  `ensureMemberAreas` over the row's tenant id and the standing templates.
   *  A throw is contained (one `member-areas-unavailable` warn): the route
   *  continues with NO member candidates — the P5 behavior. */
  ensureMemberAreasFn?: typeof ensureMemberAreas;
}

/** The reason-text name for ANY place a member task lands: never an operator
 *  area/topic name (member gates, item 3). */
const MEMBER_PLACE_NAME = 'your inbox';

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Same ref-id convention as the fallback job's logAction. */
export function logTypedRouteAction(
  level: 'info' | 'warn',
  caller: string,
  taskId: string,
  action: string,
  detail: Record<string, unknown>
): void {
  const refId = `s-${randomBytes(6).toString('hex')}`;
  log(level, MODULE, `typed routing: ${action}`, { refId, caller, taskId, action, ...detail });
}

/** Wave 2 capture (2026-11-10, S1): bounded, redacted tails of a script run.
 *  route_task.py's fail() and guarded_main print their {"ok": false, "error"}
 *  line on STDOUT; argparse errors and tracebacks go to STDERR - the failure
 *  cause needs both. */
export const SCRIPT_TAIL_CHARS = 600;
export function scriptFailureTails(result: { stdout?: string; stderr?: string; timedOut?: boolean }): {
  stdoutTail: string;
  stderrTail: string;
  timedOut: boolean;
} {
  // Redact BEFORE cutting: a cut first could split a secret so the pattern no
  // longer matches and half of it leaks.
  const tail = (s: string | undefined): string => String(redactSecrets(s ?? '')).slice(-SCRIPT_TAIL_CHARS);
  return { stdoutTail: tail(result.stdout), stderrTail: tail(result.stderr), timedOut: result.timedOut === true };
}

/** The routing columns of one task, read-only. undefined on any failure. */
export function readTypedRouteTask(ledgerPath: string, taskId: string): TypedRouteTaskRow | undefined {
  let db: Database.Database | undefined;
  try {
    db = openReadonly(ledgerPath);
    const row = db
      .prepare(
        'SELECT task_id, tenant_id, state, source, request_text, transcript, conversation_id, feedback_about FROM tasks WHERE task_id = ?'
      )
      .get(taskId) as TypedRouteTaskRow | undefined;
    if (row === undefined) return undefined;
    // Schema v30: a fork's lineage lives in conversation_meta. Only a ROOT
    // task can head a fork, and the read is fail-open — a ledger older than
    // v30 has no such column, and every task then reads "not a fork".
    if (row.task_id !== row.conversation_id) return { ...row, forked_from: null };
    try {
      const meta = db
        .prepare('SELECT forked_from FROM conversation_meta WHERE conversation_id = ? AND tenant_id = ?')
        .get(row.conversation_id, row.tenant_id) as { forked_from: string | null } | undefined;
      return { ...row, forked_from: meta?.forked_from ?? null };
    } catch {
      return { ...row, forked_from: null };
    }
  } catch (err) {
    log('warn', MODULE, 'task read failed; not routing it', { taskId, error: errText(err) });
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
}

/** A join's lineage topic, in the amended fallback order (WP-5/WP-9,
 *  2026-11-14 stale-replay incidents vi-0a951e482c6c / vi-b54bcd61ec42):
 *  (1) the joining task's OWN prior `routed_to` (a task already carrying a
 *  placement is not re-placed by the join), (2) the conversation ROOT task's
 *  `routed_to` (`task_id == conversation_id` — the ROOT alone is the stable
 *  lineage carrier), else null (the caller's default stands). The previous
 *  newest-deliberate-member scan is DELETED: in the incident a stale replay
 *  parked a newer sibling on the global default and the newest-member
 *  ordering let that poisoned row outrank the root's real routed topic for
 *  every later join. Mirrors `resolve_conversation_topic`
 *  (projects/voice-inbox/scripts/route_task.py) — no routing_reason consult,
 *  only a topic-key shape check (malformed values fall through). null on
 *  none or failure. */
export function readConversationTopic(
  ledgerPath: string,
  tenantId: string,
  conversationId: string,
  joinTaskId: string
): string | null {
  let db: Database.Database | undefined;
  try {
    db = openReadonly(ledgerPath);
    const stmt = db.prepare(
      `SELECT routed_to FROM tasks
       WHERE tenant_id = ? AND task_id = ? AND routed_to IS NOT NULL AND routed_to != ''`
    );
    for (const candidateId of [joinTaskId, conversationId]) {
      const row = stmt.get(tenantId, candidateId) as { routed_to: string } | undefined;
      if (row && TOPIC_KEY_RE.test(row.routed_to)) {
        return row.routed_to;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
}

/** The words to judge: a voice task's transcript, a text task's request. */
export function typedRoutingText(row: TypedRouteTaskRow): string {
  if (row.source === 'voice') return (row.transcript ?? '').trim();
  return (row.request_text ?? '').trim();
}

/** Place one received task (the routing brain when pwaBrain is live, else the
 *  deterministic floor), or say why not. Never throws. */
export async function routeVoiceInboxTaskTyped(
  taskId: string,
  ctx: TypedRouteContext,
  deps: TypedRouteDeps = {}
): Promise<TypedRouteOutcome> {
  const claimFn = deps.claimFn ?? acquireRouteClaim;
  let claim: RouteClaim | null;
  try {
    claim = await claimFn(taskId);
  } catch (err) {
    log('warn', MODULE, 'route claim failed; leaving the task for the next attempt', { taskId, error: errText(err) });
    return { kind: 'claim-busy' };
  }
  if (!claim) return { kind: 'claim-busy' };
  try {
    return await routeClaimed(taskId, ctx, deps);
  } catch (err) {
    log('warn', MODULE, 'placement attempt threw; leaving the task for a retry', { taskId, caller: ctx.caller, error: errText(err) });
    return { kind: 'escalated', why: 'threw' };
  } finally {
    try {
      await claim.release();
    } catch {
      /* already released or purged */
    }
  }
}

async function routeClaimed(taskId: string, ctx: TypedRouteContext, deps: TypedRouteDeps): Promise<TypedRouteOutcome> {
  const brainMode = ctx.fileConfig.pwaBrain;
  const readTaskFn = deps.readTaskFn ?? readTypedRouteTask;
  const row = readTaskFn(ctx.ledgerPath, taskId);
  if (!row || row.state !== 'received') return { kind: 'raced' };
  const text = typedRoutingText(row);
  const inboxTopic = ctx.fileConfig.inboxTopic;
  const resolvedDefault = resolveVoiceInboxDefaultTopic({
    inboxTopic,
    configDefault: ctx.fileConfig.defaultTopic,
    // (channels died from the resolver with the telegram-default rung at WP-12)
  });
  if (!inboxTopic || !resolvedDefault) return { kind: 'escalated', why: 'no-inbox-topic' };
  const registry = (deps.readRegistryFn ?? (() => readTopicRegistry()))();
  // Member gates (2026-11-23, item 3): a member's root task is never filed into
  // the operator's topic areas — no area candidates, no keyword-pin match, and
  // no operator topic NAME in any reason the member can read.
  const memberRow = row.tenant_id ? (deps.tenantRoleFn ?? voiceInboxTenantRole)(ctx.ledgerPath, row.tenant_id) !== 'operator' : false;
  const areaRegistry: TopicRegistryEntry[] = memberRow ? [] : registry;
  // A member's default place is the inbox lane (the member's own suffixed store) — never the operator's configured default topic.
  const defaultTopic = memberRow ? inboxTopic : resolvedDefault.topic;
  const topicNames = new Map(registry.map((e) => [e.key, e.name] as const));
  const suffix = ctx.reasonSuffix ?? '';
  const conversationTopicFn = deps.conversationTopicFn ?? readConversationTopic;
  // Member gates (verifier 2026-11-23): a member's request text never reaches
  // the rung-2 backup judge — a fleet worker with the operator's secrets and
  // tools, held back only by a prompt line. Members skip to the floor (their
  // place is the inbox either way).
  const ladderMode: LadderMode = memberRow ? 'no-judge' : (ctx.ladderMode ?? 'full');

  // Account-isolation W3 (WP-8, SPEC §3.9.5): a member's OWN areas are
  // instantiated (idempotently) before her candidates are read, and only HER
  // rows are offered to the brain or named in a reason. The ensure is
  // contained: a throw (templates unreadable, malformed tenant id) logs one
  // `member-areas-unavailable` warn and the route continues with NO member
  // candidates — the P5 behavior (inbox floor, no operator names) unchanged.
  let memberCandidates: Array<{ id: string; name: string; description?: string }> = [];
  const memberKeys = new Set<string>();
  let memberRegistry: TopicRegistryEntry[] | undefined;
  if (memberRow) {
    let ensured = false;
    try {
      await (deps.ensureMemberAreasFn ?? ensureMemberAreas)({
        tenantId: row.tenant_id,
        templates: loadMemberAreaTemplates(),
      });
      ensured = true;
    } catch (err) {
      logTypedRouteAction('warn', ctx.caller, taskId, 'member-areas-unavailable', { error: errText(err) });
    }
    // Re-read AFTER the ensure — her minted rows must be visible to the
    // candidate build in the same attempt that minted them. A FAILED ensure
    // continues with NO member candidates at all (P5 behavior), even if a
    // previous attempt left rows behind.
    if (ensured) {
      memberRegistry = (deps.readRegistryFn ?? (() => readTopicRegistry()))();
      memberCandidates = memberAreaCandidates(memberRegistry, row.tenant_id);
      for (const c of memberCandidates) memberKeys.add(c.id);
    }
  }
  // Member names (§3.9.5 step 3): the inbox by its member place name, HER OWN
  // keys (members of `memberKeys` — never a bare registry lookup, which would
  // name an operator row) by display name, anything else by the member place
  // name. Never an operator name.
  const nameOf = (key: string): string => {
    if (!memberRow) return topicNames.get(key) ?? key;
    if (key === inboxTopic || !memberKeys.has(key)) return MEMBER_PLACE_NAME;
    const entry = memberRegistry?.find((e) => e.key === key);
    return entry !== undefined ? memberAreaDisplayName(entry) : MEMBER_PLACE_NAME;
  };

  let action: TypedRoutingPlacement;
  /** WP-S1: a split's non-first parts, present only when the brain split. */
  let splitPlan: SplitSiblingPlan | undefined;
  /** §0.5: the intake brain's resume answer, present ONLY when the ask asked
   *  the resume pair — then it rides the argv as `--resume-answer <choice>`
   *  and route_task.py writes it on the line. Otherwise undefined: today's
   *  deterministic table decides. */
  let resumeAnswer: 'resume' | 'fresh' | undefined;
  if (row.conversation_id !== row.task_id) {
    // Explicit continuation (created with `continues`): its lineage topic —
    // own prior routed_to, else the ROOT's (readConversationTopic; never a
    // newest-sibling scan) — else the default place (rung 3's placement half).
    let topicKey =
      conversationTopicFn(ctx.ledgerPath, row.tenant_id, row.conversation_id, row.task_id) ?? defaultTopic;

    // WP-1 (2026-11-05): if the continuation target topic was folded/retired,
    // it will not be in the live registry. Re-target to the chat's bucket
    // so the task is placed instead of failing and looping forever.
    const registryEntries = registry;
    const topicExists = registryEntries.some((e) => e.key === topicKey);
    if (!topicExists) {
      const sep = topicKey.lastIndexOf('_');
      const chatId = sep === -1 ? topicKey : topicKey.slice(0, sep);
      const bucketKey = resolveBucketKey(registryEntries, chatId) ?? `${chatId}_0`;
      logTypedRouteAction('info', ctx.caller, taskId, 'typed-route-retargeted', {
        from: topicKey,
        to: bucketKey,
        basis: 'continuation-known',
      });
      topicKey = bucketKey;
    }

    action = {
      kind: 'route',
      topicKey,
      continues: row.conversation_id,
      basis: 'continuation-known',
      reason: capReason(
        `Sent to ${nameOf(topicKey)} automatically — it continues the conversation it came from.` +
          (topicExists ? '' : ` Its original topic was consolidated away, so this turn was placed in the chat's default topic instead.`) +
          suffix
      ),
    };
    // GLANCE PRE-CHECK HOOK (continuation arm only, per brief 01-glance-core)
    // Glance-first (2026-11-08): runs BEFORE the brain's routing ask and before
    // route_task.py, so an eligible status question is answered at once and
    // never reaches steer, fold, serial-batch or queue-behind-incumbent
    // (those all live downstream of route_task.py's queue line).
    // If glance answers/acks, we complete the ping and return placed without
    // invoking route_task.py — no worker spawn. runGlancePreCheck never throws
    // and never answers a dispatch verdict; any null/`dispatch` outcome falls
    // through to the placement above, unchanged. An empty text cannot be a
    // status question — glance steps aside without a judge call.
    if (row.conversation_id !== row.task_id && text.trim() !== '') {
      const glanceInput = { taskId, conversationId: row.conversation_id, requestText: text };
      const glanceOutcome = await runGlancePreCheck(glanceInput);
      if (glanceOutcome && (glanceOutcome.verdict === 'answer' || glanceOutcome.verdict === 'ack')) {
        // Double-answer guard: if the ping itself was completed meanwhile (the
        // target-task race is checked inside glance.ts, immediately before the
        // answer is composed), do not complete it again — fall through.
        const pingRow = readTaskFn(ctx.ledgerPath, taskId);
        if (pingRow && ['done', 'failed', 'result_ready'].includes(pingRow.state)) {
          logTypedRouteAction('info', ctx.caller, taskId, 'glance-raced', { targetState: pingRow.state });
        } else {
          // Complete the ping task via task_complete.py --glance (Addendum 2 §6:
          // exit ≠ 0 ⇒ fall through to normal placement — the ping is never
          // left unanswered and never left placed-with-no-worker).
          const completeScript = join(ctx.repoRoot, 'projects', 'voice-inbox', 'scripts', 'task_complete.py');
          const completeArgs = [
            '--task', taskId,
            '--glance',
            '--summary', glanceOutcome.answerSummary ?? 'Acknowledged.',
            '--short', glanceOutcome.answerShort ?? 'Acknowledged.',
            ...(typeof glanceOutcome.glanceFor === 'string' ? ['--glance-for', glanceOutcome.glanceFor] : []),
          ];
          const runScript = deps.runScript ?? defaultRunScript;
          const completeResult = await runScript(completeScript, completeArgs, process.env, WORKER_SCRIPT_TIMEOUT_MS);
          if (completeResult.code === 0) {
            // G10: remember an answer only after it was delivered.
            if (glanceOutcome.verdict === 'answer') {
              try {
                await (deps.recordGlanceAnswerFn ?? recordGlanceAnswer)({ conversationId: row.conversation_id, tenantId: row.tenant_id, question: text, answer: glanceOutcome.answerSummary ?? '' });
              } catch (err) {
                // The answer is already delivered; a failed memory write must not undo it.
                logTypedRouteAction('warn', ctx.caller, taskId, 'glance-record-failed', { error: err instanceof Error ? err.message : String(err) });
              }
            }
            logTypedRouteAction('info', ctx.caller, taskId, 'glance-answered', { verdict: glanceOutcome.verdict, glanceFor: glanceOutcome.glanceFor ?? null });
            return { kind: 'placed', action, scriptExit: 0, noRoute: { reason: `glance-${glanceOutcome.verdict}` } };
          }
          logTypedRouteAction('warn', ctx.caller, taskId, 'glance-complete-failed', { code: completeResult.code, ...scriptFailureTails(completeResult) });
        }
      }
      // verdict === 'dispatch' or null, or completion failed → normal placement
    }
    // Phase B (B-D5): placement is decided; under the live brain intake the
    // brain still asks tier/score/chain ONCE so the destination never re-asks.
    if (brainMode === 'live' && text !== '') {
      // §0.5: the resume ask rides the CONTINUATION arm only (keyword pins are
      // ROOT tasks with no conversation — impossibility is never asked there).
      // The lane key is the destination topic itself; the workdir mirrors the
      // adapter's convention (`<paHome>/topic-brains/<key>`). member-tenant
      // leak fence (WP-3, 2026-11-18, spec §6 WP-3.3): a member task's
      // brain-continuation consult runs in HER lane brain dir (today it ran
      // inside the operator's — the exact scratch-into-operator-dir class the
      // tee evidenced). Operator rows keep the bare key byte-identically; role
      // resolves through voiceInboxTenantRole (fail-closed to member); a
      // falsy tenant id keeps the legacy default.
      const carryStoreKey = laneStoreKeyFor(
        topicKey,
        row.tenant_id || null,
        row.tenant_id ? voiceInboxTenantRole(ctx.ledgerPath, row.tenant_id) === 'operator' : true,
      );
      const carried = await brainCarryWithoutPlacement(taskId, row, text, topicKey, inboxTopic, deps, ladderMode, {
        // Leak-fence code recheck (2026-11-23): the resume facts read the
        // SAME partition as the workdir — her suffixed store. The routing key
        // read the operator's store, so a member continuation never found
        // its own captured session and was never asked the resume question.
        key: carryStoreKey,
        conversationId: row.conversation_id,
        workdir: join(paHome(), 'topic-brains', carryStoreKey),
      });
      if (carried !== undefined) {
        action = { ...action, basis: 'brain-continuation', carryJson: carried.carryJson };
        resumeAnswer = carried.resumeAnswer;
      }
    }
  } else if (typeof row.forked_from === 'string' && row.forked_from !== '') {
    // Fork root (schema v30, 2026-12-07): the operator opened a NEW conversation
    // from an existing one (POST /tasks with fork_of). It is never joined into
    // another conversation, so the placement question is never asked: it starts
    // in its parent's lane (the parent ROOT's routed_to — readConversationTopic),
    // else the default place (the continuation arm's lineage rule).
    const forkOf = row.forked_from;
    let topicKey =
      conversationTopicFn(ctx.ledgerPath, row.tenant_id, forkOf, forkOf) ?? defaultTopic;
    const topicExists = registry.some((e) => e.key === topicKey);
    if (!topicExists) {
      // Same retarget as the continuation arm (WP-1): a folded or retired lane
      // sends the fork to the chat's bucket so it is placed, never failed.
      const sep = topicKey.lastIndexOf('_');
      const chatId = sep === -1 ? topicKey : topicKey.slice(0, sep);
      const bucketKey = resolveBucketKey(registry, chatId) ?? `${chatId}_0`;
      logTypedRouteAction('info', ctx.caller, taskId, 'typed-route-retargeted', {
        from: topicKey,
        to: bucketKey,
        basis: 'fork',
      });
      topicKey = bucketKey;
    }
    action = {
      kind: 'route',
      topicKey,
      basis: 'fork',
      reason: capReason(
        `Sent to ${nameOf(topicKey)} automatically — it was forked from a conversation there.` +
          (topicExists
            ? ''
            : ` Its original topic was consolidated away, so the fork was placed in the chat's default topic instead.`) +
          suffix
      ),
    };
    if (brainMode === 'live' && text !== '') {
      // The PIN arm's shape: the carry alone (the worker choice), never a
      // placement or resume question — a fork never resumes its parent's session.
      const carried = await brainCarryWithoutPlacement(taskId, row, text, topicKey, inboxTopic, deps, ladderMode);
      if (carried !== undefined) action = { ...action, basis: 'brain-fork', carryJson: carried.carryJson };
    }
  } else {
    const pin = text === '' || memberRow ? undefined : matchKeywordPin(text, ctx.fileConfig.keywordTopics);
    if (pin) {
      action = {
        kind: 'route',
        topicKey: pin.topicKey,
        basis: 'keyword',
        reason: capReason(`Sent to ${nameOf(pin.topicKey)} automatically — it matches the rule for “${pin.keyword}”.${suffix}`),
      };
      if (brainMode === 'live') {
        // The PIN arm: no resume context (keyword pins are ROOT tasks with no
        // conversation — §0.5/E-list: resume applies to the continuation arm
        // only), so the returned resumeAnswer is always undefined here.
        const carried = await brainCarryWithoutPlacement(taskId, row, text, pin.topicKey, inboxTopic, deps, ladderMode);
        if (carried !== undefined) action = { ...action, basis: 'brain-keyword', carryJson: carried.carryJson };
      }
    } else if (brainMode === 'live' && text !== '') {
      const placed = await brainPlaceRoot(taskId, row, text, ctx, deps, {
        registry: areaRegistry,
        member: memberRow,
        inboxTopic,
        defaultTopic,
        nameOf,
        suffix,
        // §3.9.5 (WP-8): members only — the brain is offered HER rows and the
        // place floor keys off the same set. Operator calls pass nothing, so
        // their buildAreaCandidates path is byte-identical.
        ...(memberRow ? { areaCandidates: memberCandidates, memberKeys } : {}),
      });
      if (placed.kind === 'escalated') return { kind: 'escalated', why: placed.why };
      action = placed.action;
      splitPlan = placed.split;
    } else {
      // Unified routing brain phase E (E-D2): no brain intake, or nothing to
      // judge — the deterministic floor places the root at the default place.
      action = floorRootAction({ defaultTopic, nameOf, suffix }, 'no-judgment', undefined, 'unavailable');
    }
  }

  // Cancel-token check (R18): the drain's deadline may have fired while the
  // brain's ask and the DB reads above were running. Escalate instead of
  // spawning — the drain retries; a late attempt never places the task.
  if (ctx.cancelToken?.cancelled) return { kind: 'escalated', why: 'cancelled-by-drain-deadline' };

  // Re-check as late as possible: the other caller may have routed the task
  // meanwhile.
  if (readTaskFn(ctx.ledgerPath, taskId)?.state !== 'received') return { kind: 'raced' };

  const args = ['--task', taskId, '--topic', action.topicKey, '--reason', action.reason];
  if (action.kind === 'route' && action.continues !== undefined) args.push('--continues', action.continues);
  if (action.kind === 'route' && action.carryJson !== undefined) args.push('--decision-json', action.carryJson);
  // Router-decline logging (2026-10-16): the cause rides the argv so
  // route_task.py records it on the ledger row in the SAME transition.
  if (action.kind === 'route' && action.decline !== undefined) args.push('--router-decline', action.decline);
  if (action.kind === 'route' && action.closeCall === true) args.push('--close-call');
  // §0.5: the resume answer rides the argv when the brain answered the resume
  // pair (resolved inside brainCarryWithoutPlacement); route_task.py (WP-D) writes it as the
  // line's `resume` key for the drain's wake/spawn consult.
  if (resumeAnswer !== undefined) args.push('--resume-answer', resumeAnswer);
  const runScript = deps.runScript ?? defaultRunScript;
  const script = join(ctx.repoRoot, 'projects', 'voice-inbox', 'scripts', 'route_task.py');
  // RCA-detectors B4 (2026-10-10): the action lines previously carried only the
  // exit code, so slow-vs-timeout against WORKER_SCRIPT_TIMEOUT_MS was
  // indistinguishable in the logs. durationMs is wall time around the spawn;
  // it rides both the success and the script-failed action line below.
  const scriptStartedMs = Date.now();
  const result = await runScript(script, args, process.env, WORKER_SCRIPT_TIMEOUT_MS);
  const detail = {
    target: action.topicKey,
    placement: action.kind,
    basis: action.basis,
    continues: action.kind === 'route' ? (action.continues ?? null) : null,
    carried: action.kind === 'route' && action.carryJson !== undefined,
    scriptExit: result.code,
    durationMs: Date.now() - scriptStartedMs,
  };
  // WP-S1 (Edit 3): the split's remaining parts become their OWN threads, after
  // the root's own route has completed and whatever its outcome. A sibling
  // failure is logged and skipped; the root's returned outcome never changes.
  if (splitPlan !== undefined) {
    await routeSplitSiblings(splitPlan, { taskId, row, text, ctx, deps, nameOf, defaultTopic, member: memberRow, memberKeys });
  }
  if (result.code === 0) {
    logTypedRouteAction('info', ctx.caller, taskId, 'typed-route', detail);
    return { kind: 'placed', action, scriptExit: 0 };
  }
  logTypedRouteAction('warn', ctx.caller, taskId, 'typed-route-script-failed', { ...detail, ...scriptFailureTails(result) });
  return { kind: 'script-failed', action, scriptExit: result.code };
}

// ---------------------------------------------------------------------------
// Unified routing brain phase B — the voice-inbox intake adapter (PLAN §2.5).
// ---------------------------------------------------------------------------

/** The brain's inputs for one voice-inbox work item; undefined when the brain
 *  is not configured (model_router absent or no table). Area
 *  candidates are CROSS-channel for a PWA origin (B-D3/B-D4). */
async function buildPwaBrainInput(
  taskId: string,
  row: TypedRouteTaskRow,
  text: string,
  topicKey: string,
  deps: TypedRouteDeps,
  opts: { askPlacement: boolean; registry: readonly TopicRegistryEntry[]; inboxTopic: string; ladderMode: LadderMode;
    /** §0.5: the resume ask + its deterministic-table baseline, present only
     *  on an ELIGIBLE continuation row (impossibility is never asked). */
    resume?: { ask: ResumeAsk; baseline: 'resume' | 'fresh' };
    /** Account-isolation W3 (WP-8, SPEC §3.9.5): a member's OWN area
     *  candidates — used INSTEAD of `buildAreaCandidates(...)` when present,
     *  so the brain is offered only her rows. Operator calls pass nothing ⇒
     *  byte-identical. */
    areaCandidates?: Array<{ id: string; name: string; description?: string }> }
): Promise<{ item: WorkItem; config: BrainConfig; paConfig: PaConfig } | undefined> {
  const paConfig = await (deps.loadPaConfigFn ?? loadConfig)();
  const mr = paConfig.model_router;
  if (!mr || !mr.table || mr.table.length === 0) return undefined;
  const conversations = opts.askPlacement
    ? conversationCandidatesFromLedger(
        // Leak-fence code recheck (2026-11-23): the routing task's own
        // tenant's conversations only — never another tenant's (a join is
        // refused by route_task.py; a member must never see the operator's).
        (deps.placementCandidatesFn ?? voiceInboxPlacementCandidates)(mr.placement?.candidate_cap ?? 25, undefined, row.tenant_id || undefined),
        row.conversation_id
      )
    : [];
  const areas = opts.askPlacement
    ? (opts.areaCandidates ?? buildAreaCandidates(opts.registry, { originChannel: 'pwa', excludeKeys: [opts.inboxTopic] }))
    : [];
  const sep = topicKey.lastIndexOf('_');
  const baselineWorker = paConfig.workers.find((w) => w.manual_only !== true)?.name ?? 'none';
  return {
    item: {
      id: taskId,
      kind: 'operator-turn',
      origin: { channel: 'pwa', conversationId: row.conversation_id },
      text,
      textSource: 'ledger-request',
      askPlacement: opts.askPlacement,
      hasOrigin: false,
      candidates: { conversations, areas },
      store: 'voice-inbox',
      topicKey,
      threadId: sep >= 0 ? topicKey.slice(sep + 1) : topicKey,
      conversationKey: row.conversation_id,
      baselineWorker,
      now: new Date(),
      ladderMode: opts.ladderMode,
      ...(opts.resume !== undefined
        ? { resumeAsk: opts.resume.ask, resumeBaseline: opts.resume.baseline }
        : {}),
    },
    config: { model_router: mr, ...(paConfig.cost_tier ? { cost_tier: paConfig.cost_tier } : {}), workers: paConfig.workers },
    paConfig,
  };
}

/** The carry the pre-ask-placed arms consume, plus (continuation arm) the
 *  brain's resume answer. */
interface BrainCarryOutcome {
  carryJson: string;
  /** §0.5: the brain's resume choice — present only when the resume pair was
   *  asked and answered. Absent ⇒ the caller passes no `--resume-answer`
   *  (today's table decides). */
  resumeAnswer?: 'resume' | 'fresh';
}

/** Pre-ask-placed item (continuation / keyword pin): the carry alone, plus
 *  §0.5's resume ask when `resume` context is supplied and the row is
 *  ELIGIBLE (WP-B's provider says a usable captured session exists and the
 *  CLI is not incompatible — impossibility is never asked). The answer is
 *  returned to the caller and rides the argv (the comparison baseline in the
 *  decision log is the provider's `tableVerdict` — today's pure table on the
 *  same facts). */
async function brainCarryWithoutPlacement(
  taskId: string,
  row: TypedRouteTaskRow,
  text: string,
  topicKey: string,
  inboxTopic: string,
  deps: TypedRouteDeps,
  ladderMode: LadderMode,
  resume?: { key: string; conversationId: string; workdir: string }
): Promise<BrainCarryOutcome | undefined> {
  try {
    let resumeAsk: ResumeAsk | undefined;
    let resumeBaseline: 'resume' | 'fresh' | undefined;
    if (resume !== undefined) {
      const prov = await (deps.readDispatchFactsFn ?? readLaneDispatchFacts)({
        key: resume.key,
        conversationId: resume.conversationId,
        voiceTaskIds: [taskId],
        workdir: resume.workdir,
      });
      // The eligible window (§0.1): no captured session, or a session the
      // turn's CLI cannot resume ⇒ NO resumeAsk at all. An UNKNOWN
      // compatibility (no chain head at intake) still asks — only a KNOWN
      // false is impossibility.
      if (prov.facts.capture_exists && prov.facts.cli_compatible !== false) {
        resumeAsk = { facts: prov.facts };
        resumeBaseline = prov.tableVerdict;
      }
    }
    const built = await buildPwaBrainInput(taskId, row, text, topicKey, deps, {
      askPlacement: false,
      registry: [],
      inboxTopic,
      ladderMode,
      ...(resumeAsk !== undefined && resumeBaseline !== undefined ? { resume: { ask: resumeAsk, baseline: resumeBaseline } } : {}),
    });
    if (!built) return undefined;
    const askDeps = deps.askFn ? { ask: deps.askFn } : {};
    const asked = deps.routeWorkItemDetailedFn
      ? await deps.routeWorkItemDetailedFn(built.item, built.config, askDeps)
      : { decision: await (deps.routeWorkItemFn ?? routeWorkItem)(built.item, built.config, askDeps) };
    const d = asked.decision;
    if (!d) return undefined;
    // §0.5: the answer rides the argv. An answer is only honored when the
    // resume pair was ACTUALLY ASKED — a resume word from an ask that never
    // carried the question is noise, never a verdict.
    const resumeAnswer = resumeAsk !== undefined && d.resume !== undefined ? d.resume.choice : undefined;
    return { carryJson: serializeBrainCarry(d.carry), ...(resumeAnswer !== undefined ? { resumeAnswer } : {}) };
  } catch (err) {
    log('warn', MODULE, 'brain carry unavailable; routing without it', { taskId, error: errText(err) });
    return undefined;
  }
}

/** WP-S1 (Edit 3): a split's non-first parts, carried out of `brainPlaceRoot`
 *  (which only realizes part 0 on the root task) to the execution site in
 *  `routeClaimed`, where the root's own route has already run. */
interface SplitSiblingPlan {
  parts: BrainPlacementPart[];
  labelOf: (part: BrainPlacementPart) => string;
  /** One judgment per work item: the root's carry is reused for every sibling. */
  carryJson: string;
  close: string;
  registry: TopicRegistryEntry[];
  paConfig: PaConfig;
}

/**
 * The ONE realization of a single brain part (join / place / bucket) — the
 * root's part 0 and every sibling alike, so a part is never placed two ways.
 * `focus` is the WP-S1 focus sentence, empty unless this task is one part of a
 * split; it concatenates immediately BEFORE the branch's existing trailing
 * close-sentence + suffix, i.e. `<base><focus><close><suffix>` — except the
 * close-call join branch, where the close sentence is IN the base text (brief
 * 01: exactly one "close call" mention, never two).
 */
function buildBrainPartAction(
  part: BrainPlacementPart,
  opts: {
    taskId: string;
    close: string;
    suffix: string;
    focus: string;
    nameOf: (key: string) => string;
    defaultTopic: string;
    carryJson: string;
  }
): TypedRoutingPlacement {
  if (part.kind === 'join') {
    if (opts.close !== '') {
      return {
        kind: 'route',
        topicKey: part.routedTo,
        basis: 'brain-join',
        carryJson: opts.carryJson,
        closeCall: true,
        reason: capReason(
          `Sent to ${opts.nameOf(part.routedTo)} automatically — it was a close call between conversations, so it started a new one here.${opts.focus}${opts.suffix}`
        ),
      };
    }
    return {
      kind: 'route',
      topicKey: part.routedTo,
      continues: part.conversationId,
      basis: 'brain-join',
      carryJson: opts.carryJson,
      reason: capReason(
        `Sent to ${opts.nameOf(part.routedTo)} automatically — it continues an earlier conversation there.${opts.focus}${opts.close}${opts.suffix}`
      ),
    };
  }
  if (part.kind === 'place') {
    return {
      kind: 'route',
      topicKey: part.areaKey,
      basis: 'brain-place',
      carryJson: opts.carryJson,
      reason: capReason(
        `Sent to ${opts.nameOf(part.areaKey)} automatically — it belongs to that area.${opts.focus}${opts.close}${opts.suffix}`
      ),
    };
  }
  return {
    kind: 'route',
    topicKey: opts.defaultTopic,
    basis: 'brain-bucket',
    carryJson: opts.carryJson,
    reason: capReason(
      `Sent to ${opts.nameOf(opts.defaultTopic)} automatically — no existing area fits yet, so it went to the default place.${opts.focus}${opts.close}${opts.suffix}`
    ),
  };
}

/** WP-S1 (Edit 3): one ledger task + one route_task.py run per rest part, each
 *  built by the same `buildBrainPartAction` the root's part 0 uses and each
 *  carrying its own focus sentence. Best-effort end to end. */
async function routeSplitSiblings(
  plan: SplitSiblingPlan,
  args: {
    taskId: string;
    row: TypedRouteTaskRow;
    text: string;
    ctx: TypedRouteContext;
    deps: TypedRouteDeps;
    nameOf: (key: string) => string;
    defaultTopic: string;
    /** Member gates (2026-11-23, item 3): a member's split part is never filed
     *  into an operator area and never feeds the operator's area proposals. */
    member?: boolean;
    /** Account-isolation W3 (WP-8, SPEC §3.9.5): the same set routeClaimed
     *  built after the ensure — a sibling 'place' into one of HER keys
     *  places; any other key floors to the bucket (the inbox). */
    memberKeys?: ReadonlySet<string>;
  }
): Promise<void> {
  const { taskId, row, text, ctx, deps, nameOf, defaultTopic } = args;
  const member = args.member === true;
  const createFn = deps.createSplitSiblingsFn ?? createSplitSiblings;
  const runScript = deps.runScript ?? defaultRunScript;
  const script = join(ctx.repoRoot, 'projects', 'voice-inbox', 'scripts', 'route_task.py');
  let siblings: Awaited<ReturnType<typeof createSplitSiblings>>;
  try {
    siblings = await createFn({
      rootTaskId: taskId,
      tenantId: row.tenant_id,
      text,
      source: row.source === 'voice' ? 'voice' : 'text',
      parts: plan.parts,
      labelOf: plan.labelOf,
    });
  } catch (err) {
    log('warn', MODULE, 'typed-route-split-sibling-failed', { taskId, part: -1, error: errText(err) });
    return;
  }
  for (const sibling of siblings) {
    try {
      if (sibling.part.kind === 'bucket' && !member) {
        void recordAreaProposal(sibling.taskId, text, plan.registry, plan.paConfig, deps);
      }
      // A member's 'place' part floors to the default place — the member's own
      // inbox — like the root's part 0 (brainPlaceRoot), UNLESS the key is one
      // of HER own areas (§3.9.5 step 5, WP-8): that places.
      const part: BrainPlacementPart =
        member && sibling.part.kind === 'place' && !(args.memberKeys?.has(sibling.part.areaKey) ?? false)
          ? { kind: 'bucket' }
          : sibling.part;
      const action = buildBrainPartAction(part, {
        taskId: sibling.taskId,
        close: plan.close,
        suffix: ctx.reasonSuffix ?? '',
        focus: focusSentence(plan.labelOf(sibling.part)),
        nameOf,
        defaultTopic,
        carryJson: plan.carryJson,
      });
      const argv = ['--task', sibling.taskId, '--topic', action.topicKey, '--reason', action.reason];
      if (action.kind === 'route' && action.continues !== undefined) argv.push('--continues', action.continues);
      if (action.kind === 'route' && action.carryJson !== undefined) argv.push('--decision-json', action.carryJson);
      const res = await runScript(script, argv, process.env, WORKER_SCRIPT_TIMEOUT_MS);
      if (res.code !== 0) {
        log('warn', MODULE, 'typed-route-split-sibling-failed', {
          taskId,
          partTaskId: sibling.taskId,
          scriptExit: res.code,
          ...scriptFailureTails(res),
        });
      }
    } catch (err) {
      log('warn', MODULE, 'typed-route-split-sibling-failed', {
        taskId,
        partTaskId: sibling.taskId,
        error: errText(err),
      });
    }
  }
}

/** A root voice-inbox task, placed by the brain (live). */
async function brainPlaceRoot(
  taskId: string,
  row: TypedRouteTaskRow,
  text: string,
  ctx: TypedRouteContext,
  deps: TypedRouteDeps,
  opts: { registry: TopicRegistryEntry[]; inboxTopic: string; defaultTopic: string; nameOf: (key: string) => string; suffix: string; member?: boolean;
    /** Account-isolation W3 (WP-8, SPEC §3.9.5): HER area candidates passed
     *  through to the brain input; `memberKeys` backs the place floor below. */
    areaCandidates?: Array<{ id: string; name: string; description?: string }>;
    memberKeys?: ReadonlySet<string> }
): Promise<
  | { kind: 'placed-action'; action: TypedRoutingPlacement; split?: SplitSiblingPlan }
  | { kind: 'escalated'; why: string }
> {
  let built: Awaited<ReturnType<typeof buildPwaBrainInput>>;
  try {
    built = await buildPwaBrainInput(taskId, row, text, opts.inboxTopic, deps, {
      askPlacement: true,
      registry: opts.registry,
      inboxTopic: opts.inboxTopic,
      ladderMode: opts.member === true ? 'no-judge' : (ctx.ladderMode ?? 'full'),
      ...(opts.areaCandidates !== undefined ? { areaCandidates: opts.areaCandidates } : {}),
    });
  } catch (err) {
    log('warn', MODULE, 'brain intake input failed; placing by the floor', { taskId, error: errText(err) });
    return { kind: 'placed-action', action: floorRootAction(opts, 'no-judgment', undefined, 'unavailable') };
  }
  if (!built) return { kind: 'placed-action', action: floorRootAction(opts, 'no-judgment', undefined, 'unavailable') };
  const askDeps: BrainDeps = deps.askFn ? { ask: deps.askFn } : {};
  const asked = deps.routeWorkItemDetailedFn
    ? await deps.routeWorkItemDetailedFn(built.item, built.config, askDeps)
    : deps.routeWorkItemFn
      ? { decision: await deps.routeWorkItemFn(built.item, built.config, askDeps) }
      : await routeWorkItemDetailed(built.item, built.config, askDeps);
  const d = asked.decision;
  if (!d) return { kind: 'placed-action', action: floorRootAction(opts, 'no-judgment', undefined, asked.decline ?? 'unavailable') };
  let p = d.placement;
  let splitRest: BrainPlacementPart[] = [];
  let isSplit = false;
  let focus = '';
  if (p.kind === 'split') {
    // WP-S1 (2026-10-04), closing B-D9: part 0 is realized on THIS task and
    // parts 1..n-1 become their own threads (routed after this task's own
    // route, in routeClaimed). The focus sentence names which part is whose.
    const parts = p.parts;
    p = parts[0];
    splitRest = parts.slice(1);
    isSplit = true;
    logTypedRouteAction('info', ctx.caller, taskId, 'typed-route-split', { parts: parts.length });
    focus = focusSentence(labelOfPart(p, { conversations: built.item.candidates?.conversations ?? [], nameOf: opts.nameOf }));
  }
  const close = d.confidenceLabel === 'low' ? ' It was a close call.' : '';
  const carryJson = serializeBrainCarry(d.carry);
  const partOpts = { close, suffix: opts.suffix, focus, nameOf: opts.nameOf, defaultTopic: opts.defaultTopic, carryJson };
  const split: SplitSiblingPlan | undefined =
    isSplit && splitRest.length > 0
      ? {
          parts: splitRest,
          labelOf: (part: BrainPlacementPart) =>
            labelOfPart(part, { conversations: built.item.candidates?.conversations ?? [], nameOf: opts.nameOf }),
          carryJson,
          close,
          registry: opts.registry,
          paConfig: built.paConfig,
        }
      : undefined;
  const part = p;
  if (part.kind === 'join' || part.kind === 'place' || part.kind === 'bucket') {
    if (part.kind === 'place' && opts.member === true && !(opts.memberKeys?.has(part.areaKey) ?? false)) {
      // A member is never filed into an operator area — and never into a key
      // she was not OFFERED: her own rows were the only area candidates (so
      // this floors a hallucinated or foreign key; §3.9.5 step 5, WP-8). A
      // key in `memberKeys` places — it is one of her own areas.
      return { kind: 'placed-action', action: floorRootAction(opts, 'unclear', carryJson, 'below-confidence'), split };
    }
    if (part.kind === 'bucket' && opts.member !== true) {
      void recordAreaProposal(taskId, text, opts.registry, built.paConfig, deps);
    }
    return { kind: 'placed-action', action: buildBrainPartAction(part, { taskId, ...partOpts }), split };
  }
  return { kind: 'placed-action', action: floorRootAction(opts, 'unclear', carryJson, 'below-confidence') };
}

/** Phase C rung 3 (placement half) for a voice-inbox root: the default place
 *  (floorPlacementKey's last rung — a root reaching here has no continuation,
 *  pin or origin topic). `carryJson` rides when the brain did answer but
 *  placed the task nowhere. */
function floorRootAction(
  opts: { defaultTopic: string; nameOf: (key: string) => string; suffix: string },
  why: 'no-judgment' | 'unclear',
  carryJson?: string,
  decline?: RoutingDeclineCause,
): TypedRoutingPlacement {
  const key = floorPlacementKey({ defaultKey: opts.defaultTopic })?.key ?? opts.defaultTopic;
  const text =
    why === 'no-judgment'
      ? `Sent to ${opts.nameOf(key)} automatically — no routing judgment was available, so it went to the default place.`
      : `Sent to ${opts.nameOf(key)} automatically — it was not clear where it belongs, so it went to the default place.`;
  return {
    kind: 'route',
    topicKey: key,
    basis: 'brain-floor',
    reason: capReason(`${text}${opts.suffix}`),
    ...(carryJson !== undefined ? { carryJson } : {}),
    ...(decline !== undefined ? { decline } : {}),
  };
}

/** B-D8: a new-area answer leaves evidence (never a name) on the Telegram
 *  chat's bucket for nightly consolidation. Best-effort; returns the write so a
 *  short-lived caller (pa route-filing) can await it. */
export function recordAreaProposal(
  taskId: string,
  text: string,
  registry: TopicRegistryEntry[],
  paConfig: PaConfig,
  deps: TypedRouteDeps
): Promise<void> {
  const tgDefault = paConfig.channels?.telegram?.default_conversation;
  const m = typeof tgDefault === 'string' ? /^(-?\d+)_\d+$/.exec(tgDefault) : null;
  // Phase D (spec D-D12): with no Telegram default conversation the proposal
  // lands on the key nightly consolidation reads (never skipped while one exists).
  const bucket = m && m[1] !== '0'
    ? resolveBucketKey(registry, m[1]) ?? `${m[1]}_0`
    : resolveProposalBucketKey(registry);
  if (bucket === null) {
    log('warn', MODULE, 'area proposal skipped: no chat holds a bucket', { taskId });
    return Promise.resolve();
  }
  const sep = bucket.lastIndexOf('_');
  return (deps.appendTopicEventFn ?? appendTopicEvent)(Number(bucket.slice(0, sep)), Number(bucket.slice(sep + 1)), {
    kind: 'area_proposed',
    ref: taskId,
    detail: buildAreaProposalDetail(text),
  }).catch((err: unknown) => {
    log('warn', MODULE, 'area proposal write failed', { taskId, error: errText(err) });
  });
}
