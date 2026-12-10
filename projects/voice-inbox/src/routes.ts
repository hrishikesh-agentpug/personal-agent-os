/**
 * HTTPS API routes (AI-201 WP-B, §6 endpoint table).
 *
 * `createRouter(deps)` returns a socket-free handler: the server (server.ts)
 * adapts node:http onto it, and the tests drive it directly. Every task /
 * request / event access flows through the ledger's tenant-scoped queries, so
 * a cross-tenant id is indistinguishable from a missing one (404).
 *
 * Pinned bodies (§6): 401 is exactly {"ok":false,"error":"unauthorized"};
 * the answer ack is exactly {"ok":true,"status":"answered"}. Voice uploads
 * store the audio under files/<task_id>/, create the task in transcribing,
 * and queue a transcribe-first entry — the topic worker transcribes; this
 * server holds no transcription secrets. The spec pins no other error
 * strings — the remaining short lowercase reasons below are this WP's
 * choice, each paired with the least-surprising status.
 *
 * Auth is `Authorization: Bearer` on everything except `/health`,
 * `/pair/exchange`, `/share/:token`, `/live/*`, `POST /pair` (the
 * telegram-optional-channel wave 5 mint, D6), `GET /api/v1/auth/options`
 * and `POST /api/v1/auth/pass` (the cloud-gateway pass door — the pass plus
 * its embedded, nonce-bound Google token IS the auth). `/pair/exchange` and `/pair`
 * are rate-limited (5/min per remote IP). `POST /pair` additionally requires
 * loopback socket + loopback Host + an injected `pairGateFn` (production:
 * closed whenever Google SSO is configured) — its gate-off answer is the exact
 * 404 fall-through body, indistinguishable from an unmounted route; a request
 * carrying the relay origin stamp (`x-pa-relay-origin`, edge-trust.ts) is
 * refused with the same 404 before those checks — pairing is on-box only.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';
import {
  STARTED_INSTEAD_CANCEL_SUMMARY,
  redirectBatchHeader,
  STEER_OUTCOME_PENDING,
  INPUT_LIMITS,
  FORM_FILE_EXTENSIONS,
  validateInputAnswer,
  isWaitingTaskState,
  type InputKind,
  type InputRequest,
} from './contracts.js';
import { deriveStatusDetail, laneStatusFor } from './lane-status.js';
import { edgeFactsOf } from './edge-trust.js';
import {
  PASS_BOOT_SEC,
  createGoogleKeySource,
  createReplayGuard,
  redeemPass,
  type PassDoorDeps,
} from './pass-door.js';
import { CONFIG_DEFAULTS, commandAuditLogPath, paHome, splitTopicKey, type VoiceInboxConfig } from './config.js';
import { resolvePythonCommand } from './python-command.js';
import {
  appendRouteEntry,
  buildAttachmentsSegment,
  buildInboxRouteMarkerText,
  type DeviceMetaInput,
  type FeedbackRef,
  type TopicRef,
} from './bridge-writer.js';
import {
  DICTATION_RECORD_KEYS,
  DICTATION_STATES,
  createDictation,
  readDictation,
  generateId,
} from './dictation-store.js';
import {
  buildTargetInjectionTextWithBriefing,
  ledgerPathOf,
  lookupLine,
} from './conversation-briefing.js';
import { answerAndResume, type AnswerInput } from './answer-resume.js';
import { conversationIsBusy, conversationLaneKey, type FollowupActionName, type FollowupEngine } from './followup-engine.js';
import { ACTION_ID_RE, FOLLOWUP_REQUESTED, getFollowup, listConversationFollowups, publicFollowup, type FollowupRequested, type FollowupRow } from './followups.js';
import { projectTurnParts } from './turn-parts.js';
import type { ThreadNotesEngine } from './thread-notes-engine.js';
import {
  ASK_ID_RE,
  CONVERSATION_ID_RE,
  NOTE_ID_RE,
  NotesError,
  addNote,
  conversationOwned,
  deleteNote,
  editNote,
  getAsk,
  getNote,
  listAsks,
  listNotes,
  notesSummary,
  searchNotes,
  seedForkNotes,
} from './thread-notes-store.js';
import { clearDoneTodos, createTodo, deleteTodo, listTodos, setTodo, TodoError } from './todos.js';
import { kickEngine } from './bridge-writer.js';
import {
  defaultWriteTokenFile,
  handleAuthCallback,
  makeScriptRunner,
  type AuthCallbackDeps,
} from './auth-callback.js';
import {
  generatePkcePair,
  getProviderConfig,
  isScriptHttpProvider,
  readAuthRequestRow,
  readAuthRequestRowByState,
  writeAuthRequestRow,
} from './auth-providers.js';
import { isStatusChaseText } from './status-chase.js';
import {
  acknowledgeConversation,
  appendEvent,
  ATTACHMENTS_PLACEHOLDER,
  conversationWorkerResource,
  createTask,
  DEVICE_LOCALE_PATTERN,
  DEVICE_OS_PATTERN,
  DEVICE_TIMEZONE_PATTERN,
  CLIENT_REQUEST_ID_PATTERN,
  CONVERSATION_TITLE_MAX,
  conversationsContainingTaskIds,
  findTaskByClientRequestId,
  forkRefOf,
  getConversationMeta,
  getInputRequest,
  getTask,
  getTenant,
  LedgerError,
  listVisibleConversationTasks,
  listConversationTasks,
  glanceLinesByTurn,
  listConversations,
  listConversationsPage,
  countConversations,
  listEvents,
  TERMINAL_TASK_STATES,
  listInputRequests,
  listCancellableTasks,
  listArmedScheduledCallbacks,
  clearConversationScheduledCallbacks,
  listRecentConversations,
  listRetryableFailures,
  listTasks,
  mintAttachmentDownloadToken,
  mintConversationShare,
  renameConversation,
  revokeConversationShare,
  resolveAttachmentDownloadToken,
  resolveConversationShareToken,
  getActiveConversationShare,
  seedForkConversation,
  setConversationMeta,
  setConversationPinned,
  setConversationViewed,
  summarizeConversationById,
  TASK_STATES,
  taskStatusInputsFor,
  tenantRoleCached,
  transitionTask,
  VOICE_TRANSCRIBING_PLACEHOLDER,
  type ConversationSummaryRow,
  type InputRequestRow,
  type LedgerEventRow,
  type TaskRow,
} from './ledger.js';
import {
  createSession,
  exchangePairingCode,
  authenticateSession,
  resolveSsoTenant,
} from './identity.js';
import { mintOauthAuthUrl, pollOauthResolutions, readSecretKey } from './oauth-mint.js';
import {
  getOrCreateVapidPublicKey,
  removeSubscriptionForTenant,
  saveSubscription,
  type PushSubscriptionKeys,
} from './web-push-store.js';
import { getSystemStatus, type SystemStatus } from './system-status.js';
import { readKnowledgeBaseFor, type KbRoots } from './kb.js';
import { auditReveal, isValidPasswordService, listPasswords, revealPassword } from './settings-passwords.js';
import { totpSnapshot } from './settings-totp.js';
import {
  applyModelPrefsBody,
  buildSettingsModelsSnapshot,
  isCliEnabled,
  isModelEnabled,
  readEffortProjection,
  readModelCatalog,
  readModelPrefs,
  readModelRoster,
  type SettingsModelsSnapshot,
} from './settings-models.js';
import type { ScreencastStore } from './screencast-store.js';
import type { ScreencastInputStore } from './screencast-input-store.js';
import { handleLiveRoute } from './routes-live.js';
import { handleFrameTicketRoute } from './frame-ticket-route.js';
import { createCommandPalette } from './command-palette.js';
import { createClientLogger, formatClientLogLine } from './client-log.js';
import { handleDoctorRun, handleDoctorStatus, type DoctorDeps } from './doctor.js';
import {
  handleSystemAttention,
  handleSystemActivity,
  handleSystemFailure,
  memberSystemStatus,
  memberSystemSurfaceBody,
  type AttentionItem,
  type ActivityItem,
  type SystemSurfaceDeps,
} from './system-surface.js';

/**
 * Member dispatch suspension (member-tenant leak-fence WP-1): when the
 * operator sets `PA_MEMBER_DISPATCH_SUSPENDED=1` in the vi service env, the
 * ingress gate inside enqueueInboxEntry closes every MEMBER tenant's task
 * before the route append, answering it with this pinned notice. Containment
 * posture — OFF after the wave lands; an absent env is byte-identical
 * behavior. The pinned copy is member-facing answer text: plain language, no
 * ids or infrastructure words.
 */
const MEMBER_DISPATCH_SUSPENDED_NOTICE =
  'The assistant is paused for your account right now. Please try again a little later.';

// --- Public row shaping ---------------------------------------------------------

interface PublicEventRow {
  event_id: number;
  ref_id: string;
  kind: string;
  summary: string | null;
  payload: Record<string, unknown>;
  ts: string;
}

function publicEvent(e: LedgerEventRow): PublicEventRow {
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(e.payload_json);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  // Turn parts: part text travels only through answer_parts, never an event.
  if (e.kind === 'task.result_ready' && payload.part !== null && typeof payload.part === 'object' && !Array.isArray(payload.part)) {
    const { text: _partText, ...partWithoutText } = payload.part as Record<string, unknown>;
    payload = { ...payload, part: partWithoutText };
  }
  return {
    event_id: e.event_id,
    ref_id: e.ref_id,
    kind: e.kind,
    summary: e.summary,
    payload,
    ts: e.ts,
  };
}

/** §3.1: the stored task row minus internal plumbing that never leaves the
 * server. `conversation_id` and `steer_mode` are already on TaskRow, so no
 * addition is needed here — only the drop.
 * Both are internal plumbing and never leave the server: worker_resource
 * names the lane, worker_dispatch_id names the dispatch. steer_mode DOES
 * leave — it is operator-set metadata the PWA renders.
 * The v16 router_* metadata fields flow through this rest-spread — they are
 * AUTHENTICATED-ONLY surface and are dropped by publicShareTask below. */
function publicTask(row: TaskRow) {
  const { worker_resource: _dropResource, worker_dispatch_id: _dropDispatch, ...rest } = row;
  return rest;
}

/** WP-5 §3.2: a SNAPSHOT of what the conversation currently offers to steer.
 *  Never a promise about routing time, and "none" never means the steer will
 *  fail — the bot folds before start and retries. */
function steerTarget(db: Database.Database, tenantId: string, conversationId: string): 'thread' | 'topic' | 'none' {
  const resource = conversationWorkerResource(db, tenantId, conversationId);
  if (resource === null) return 'none';
  if (/^topic-(-?\d+)_(\d+)-th(\d+)$/.test(resource)) return 'thread';
  if (/^topic-(-?\d+)_(\d+)$/.test(resource)) return 'topic';
  // Phase B (SPEC D15): a pwa lane dispatch is thread-shaped too.
  if (/^pwa-(-?\d+)_(\d+)-th(\d+)$/.test(resource)) return 'thread';
  return 'none';
}

/**
 * AI-223: true when `row`'s own state is `transcribe_failed` AND the newest
 * `task.failed` event on its latest task carries `payload.code ===
 * "too_short"`. Computed here (a direct, tenant-scoped query) rather than in
 * ledger.ts's `ConversationSummaryRow` — that shape carries no per-task event
 * data, and this flag exists only to drive one client-side hiding decision
 * (the list and the triage count), not a durable ledger concept. Fail-closed
 * to `false` on any read/parse error — a query hiccup must never hide a real
 * failure the operator needs to see.
 */
function isTooShortFailure(db: Database.Database, tenantId: string, row: ConversationSummaryRow): boolean {
  if (row.state !== 'transcribe_failed') return false;
  try {
    const event = db
      .prepare(
        `SELECT payload_json FROM events
         WHERE tenant_id = ? AND task_id = ? AND kind = 'task.failed'
         ORDER BY event_id DESC LIMIT 1`
      )
      .get(tenantId, row.latest_task_id) as { payload_json: string } | undefined;
    if (!event) return false;
    const parsed: unknown = JSON.parse(event.payload_json);
    return (
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>)['code'] === 'too_short'
    );
  } catch {
    return false;
  }
}

// §3 of the feedback spec (2026-09-13): level resolution. A feedback task
// whose `feedback_about` names a mid-conversation task renders task-level
// framing; a conversation root (or an unknown id) renders conversation-level.
// Title comes from conversation_meta of the resolved conversation.
function resolveFeedbackRef(db: Database.Database, tenantId: string, about: string): FeedbackRef {
  const refTask = getTask(db, tenantId, about);
  if (refTask && refTask.conversation_id !== about) {
    const meta = getConversationMeta(db, tenantId, refTask.conversation_id);
    return { about, title: meta?.title ?? null, level: 'task', conversationId: refTask.conversation_id };
  }
  const meta = getConversationMeta(db, tenantId, about);
  return { about, title: meta?.title ?? null, level: 'conversation', conversationId: about };
}

/** A conversation summary row plus its too_short flag (AI-223 — see isTooShortFailure), and (t-3, 2026-09-18)
 * resolved feedback origin — undefined when the conversation carries no
 * feedback_about, so every pre-existing response shape stays byte-identical. */
function publicConversationSummary(
  db: Database.Database,
  tenantId: string,
  row: ConversationSummaryRow
): ConversationSummaryRow & { too_short: boolean; feedback: FeedbackRef | undefined; status_detail: import('./lane-status.js').StatusDetail | null } {
  const task = getTask(db, tenantId, row.latest_task_id);
  return {
    ...row,
    too_short: isTooShortFailure(db, tenantId, row),
    feedback: row.feedback_about === null ? undefined : resolveFeedbackRef(db, tenantId, row.feedback_about),
    status_detail: task ? deriveStatusDetail(task, laneStatusFor(task.task_id)) : null,
  };
}

/**
 * §4's answer-privacy rule: a request that has been answered surfaces ONLY
 * its status + answered_at — never the pointer, never the value. Pending
 * requests carry the widget fields the PWA renders (params include the
 * backend-minted `auth_url`/`auth_id` for oauth when present).
 */
function publicInputRequest(r: InputRequestRow): Record<string, unknown> {
  if (r.status !== 'pending') {
    return {
      request_id: r.request_id,
      kind: r.kind,
      status: r.status,
      created_at: r.created_at,
      answered_at: r.answered_at,
    };
  }
  let params: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(r.params_json);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      params = parsed as Record<string, unknown>;
    }
  } catch {
    params = {};
  }
  return {
    request_id: r.request_id,
    kind: r.kind,
    prompt: r.prompt,
    params,
    status: r.status,
    created_at: r.created_at,
  };
}

const ANSWER_TEXT_KINDS: ReadonlySet<string> = new Set(['text', 'choice', 'confirm']);
const ANSWER_TEXT_MAX = INPUT_LIMITS.TEXT_VALUE_MAX;

/** Is this row a PROVIDER SIGN-IN card — the kind that must offer the
 *  "Continue with …" / "Get a new link" controls?
 *
 *  `kind === 'secret'` is NOT that signal. A token-env card (zclaude's "mint a
 *  new API key at the z.ai console") is a secret card with NO sign-in link, and
 *  a link control on it can only ever answer 503 (2026-09-29). The marker is
 *  `params.signin`, stamped by pa's `mintRequest` on the auth_url path only
 *  (S1/S2/S3 — never the token-env S4 path). The `auth_url` fallback covers
 *  every card minted before the marker existed — the 29 of 30 agy cards this
 *  whole path exists for. */
function isSignInCard(r: InputRequestRow): boolean {
  if (r.kind !== 'secret') return false;
  let params: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(r.params_json);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      params = parsed as Record<string, unknown>;
    }
  } catch {
    params = {};
  }
  if (params['signin'] === true) return true;
  return typeof params['auth_url'] === 'string' && params['auth_url'].startsWith('https://');
}

/** Authenticated detail shaping: pending rows keep publicInputRequest's
 *  shape; resolved rows additionally carry the prompt (the fold-in needs the
 *  question text) and, for answered rows only, `answer_text` — the file's
 *  contents for kinds whose answer is displayable (text/choice/confirm,
 *  capped at 4 KB), the literal 'answered' for every kind whose value must
 *  never render (secret/oauth/file/form) or can't be read. Never called by
 *  the public share surface.
 *
 *  A resolved sign-in card also carries `signin: true` (2026-09-29). A
 *  non-pending row deliberately carries NO `params` (the answer-privacy rule
 *  above), and without this the settled card cannot tell a provider sign-in
 *  from any other secret question — which is how a non-sign-in card ended up
 *  offering a link button that could only 503. One derived boolean, no
 *  params, no prompt beyond what this surface already showed. */
function detailInputRequest(r: InputRequestRow, answersDir: string): Record<string, unknown> {
  const base = publicInputRequest(r);
  if (r.status === 'pending') return base;
  const out: Record<string, unknown> = { ...base, prompt: r.prompt };
  if (isSignInCard(r)) out.signin = true;
  if (r.status === 'answered') {
    let text = 'answered';
    if (ANSWER_TEXT_KINDS.has(r.kind) && r.answer_pointer) {
      try {
        const pointer = resolve(r.answer_pointer);
        if (pointer.startsWith(resolve(answersDir) + sep)) {
          text = readFileSync(pointer, 'utf8').slice(0, ANSWER_TEXT_MAX);
        }
      } catch { /* unreadable pointer → masked 'answered' */ }
    }
    out.answer_text = text;
  }
  return out;
}

/**
 * AI-227: the public share view's task shaping — strictly stricter than
 * `publicTask` above. Drops everything internal-routing-shaped
 * (`tenant_id`, `routed_to`, `routing_reason`, `worker_resource`,
 * `worker_dispatch_id`) since an unauthenticated viewer must never learn
 * which tenant, chat, or worker lane a conversation belongs to.
 * Schema v16: the six `router_*` metadata columns join the drop list —
 * `router_target` is routing internals of exactly the class AI-227 drops
 * (a `routed_to`-shaped conversation id), and the rest are worker-selection
 * internals an unauthenticated viewer has no business seeing.
 */
function publicShareTask(task: TaskRow): Record<string, unknown> {
  const {
    tenant_id: _dropTenant,
    routed_to: _dropRoutedTo,
    routing_reason: _dropRoutingReason,
    worker_resource: _dropResource,
    worker_dispatch_id: _dropDispatch,
    last_heartbeat_at: _dropLastHeartbeat,
    router_decision: _dropRouterDecision,
    router_placement: _dropRouterPlacement,
    router_target: _dropRouterTarget,
    router_steer: _dropRouterSteer,
    router_steer_by: _dropRouterSteerBy,
    router_effort_proj: _dropRouterEffortProj,
    router_failovers: _dropRouterFailovers,
    router_confidence: _dropRouterConfidence,
    router_decline: _dropRouterDecline,
    router_resume: _dropRouterResume,
    // Schema v24 (operator model select, 2026-11-13): this is an EXPLICIT
    // destructure — every UNLISTED field leaks to the public page. The
    // conversation's pick (manual_select) and the serving turn's honored
    // word (router_operator_select) are worker-selection internals of
    // exactly the class this drop-list exists for (SPEC correction 10).
    // Schema v31 (prompt-model-steering, 2026-12-06): the bare-pick
    // model-source word (router_model_source) joins them — same class.
    manual_select: _dropManualSelect,
    router_operator_select: _dropRouterOperatorSelect,
    router_model_source: _dropRouterModelSource,
    ...rest
  } = task;
  return rest;
}

/** WP-L recheck F1 (2026-11-06): the one label for a machine-written turn's
 *  request text — the same literal public/app.js (pinned by
 *  system-turn.test.ts) and public/share.js (pinned equal to app.js by
 *  share-system-turn.test.ts) carry. A system turn's request_text IS the
 *  machine-authored prompt; on the unauthenticated /s/ payload it is
 *  REPLACED by the turn's trigger (or this label), so the prompt never
 *  leaves the server. */
const SYSTEM_TURN_LABEL = 'Automatic follow-up';

/**
 * AI-227: task.routed / task.rerouted event payloads carry `routed_to` /
 * `from` / `to` / `reason` (see contracts.ts's TaskRoutedPayload /
 * TaskReroutedPayload) — routing internals the spec's overview explicitly
 * forbids on the public share view alongside the row-level `routed_to`
 * column. The spec's WP2 mechanical instruction names plain `publicEvent`
 * for turn assembly, but that passes the raw payload through and would leak
 * exactly what the overview forbids; this wrapper is the deviation that
 * keeps the two consistent — see the builder report for AI-227 WP2.
 */
const SHARE_ROUTING_EVENT_KINDS: ReadonlySet<string> = new Set(['task.routed', 'task.rerouted']);

function publicShareEvent(e: LedgerEventRow): PublicEventRow {
  const base = publicEvent(e);
  if (SHARE_ROUTING_EVENT_KINDS.has(e.kind)) {
    return { ...base, payload: {} };
  }
  return base;
}

/**
 * AI-227: the public share view's input-request shaping. A pending request
 * carries ONLY `{request_id, kind, status, created_at}` — no `prompt`, no
 * `params` — because a pending oauth/secret request's prompt or params can
 * carry a live consent URL or other sensitive detail not meant for an
 * unauthenticated viewer. An answered/expired/cancelled request is safe to
 * show its prompt (the ask is resolved) but never its answer value/pointer.
 */
function publicShareInputRequest(input: InputRequestRow): Record<string, unknown> {
  if (input.status === 'pending') {
    return {
      request_id: input.request_id,
      kind: input.kind,
      status: input.status,
      created_at: input.created_at,
    };
  }
  return {
    request_id: input.request_id,
    kind: input.kind,
    prompt: input.prompt,
    status: input.status,
    created_at: input.created_at,
    answered_at: input.answered_at,
  };
}

// --- Shared readers ----------------------------------------------------------------

/** `~/.pa/telegram-topic-names.json` → [{key,label,description?}];
 * fail-to-absent = []. `description` is the dict entry's purpose line
 * truncated to 80 chars (2026-09-22 wave — it grounds the routing worker's
 * fit judgment); legacy bare-string entries carry none. */
export function readTopics(topicNamesPath: string): TopicRef[] {
  let raw: string;
  try {
    raw = readFileSync(topicNamesPath, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const out: TopicRef[] = [];
    for (const [chatId, threads] of Object.entries(parsed as Record<string, unknown>)) {
      if (threads === null || typeof threads !== 'object' || Array.isArray(threads)) continue;
      for (const [threadId, info] of Object.entries(threads as Record<string, unknown>)) {
        const label =
          info !== null && typeof info === 'object' && typeof (info as Record<string, unknown>)['name'] === 'string'
            ? ((info as Record<string, unknown>)['name'] as string)
            : threadId;
        const description =
          info !== null && typeof info === 'object' &&
          typeof (info as Record<string, unknown>)['description'] === 'string'
            ? ((info as Record<string, unknown>)['description'] as string).slice(0, 80)
            : undefined;
        // Channel wave W1 (2026-09-25): surface the registry entry's optional
        // channel + R1 fields with the same closed-enum/type tolerance the pa
        // parser applies — an invalid-typed value drops, never throws, and
        // never materializes an `undefined` own-key.
        const entry = info !== null && typeof info === 'object'
          ? (info as Record<string, unknown>)
          : undefined;
        const channel =
          entry !== undefined && (entry['channel'] === 'telegram' || entry['channel'] === 'pwa')
            ? (entry['channel'] as 'telegram' | 'pwa')
            : undefined;
        const kind =
          entry !== undefined && (entry['kind'] === 'standing' || entry['kind'] === 'bucket' || entry['kind'] === 'ops')
            ? (entry['kind'] as 'standing' | 'bucket' | 'ops')
            : undefined;
        const seedId =
          entry !== undefined && typeof entry['seed_id'] === 'string'
            ? (entry['seed_id'] as string)
            : undefined;
        const rawLineage = entry?.['lineage'];
        const lineage =
          rawLineage !== null && typeof rawLineage === 'object' && !Array.isArray(rawLineage) &&
          typeof (rawLineage as Record<string, unknown>)['parent'] === 'string' &&
          typeof (rawLineage as Record<string, unknown>)['splitAt'] === 'string'
            ? { parent: (rawLineage as Record<string, unknown>)['parent'] as string,
                splitAt: (rawLineage as Record<string, unknown>)['splitAt'] as string }
            : undefined;
        const rawTokens = entry?.['tokens'];
        const tokens =
          Array.isArray(rawTokens) && rawTokens.every((t) => typeof t === 'string')
            ? (rawTokens as string[])
            : undefined;
        const hidden =
          entry !== undefined && typeof entry['hidden'] === 'boolean'
            ? (entry['hidden'] as boolean)
            : undefined;
        // WP-11 (§3.9.2): the row's owning account, the same three-outcome
        // parse pa topic-registry applies — no `tenant` key ⇒ absent
        // (spread-omitted, operator-owned); a non-empty string ⇒ that tenant;
        // present but not a non-empty string ⇒ '!invalid' (owned by nobody,
        // excluded from every viewer's view).
        const tenantId =
          entry !== undefined && entry['tenant'] !== undefined
            ? typeof entry['tenant'] === 'string' && (entry['tenant'] as string) !== ''
              ? (entry['tenant'] as string)
              : '!invalid'
            : undefined;
        out.push({
          key: `${chatId}_${threadId}`,
          label,
          ...(description !== undefined ? { description } : {}),
          ...(channel !== undefined ? { channel } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(seedId !== undefined ? { seed_id: seedId } : {}),
          ...(lineage !== undefined ? { lineage } : {}),
          ...(tokens !== undefined ? { tokens } : {}),
          ...(hidden !== undefined ? { hidden } : {}),
          ...(tenantId !== undefined ? { tenant: tenantId } : {}),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** The ` (t-<id>)` name suffix every member registry row carries (WP-11
 * §3.9.8) — same bytes as pa's MEMBER_AREA_NAME_SUFFIX_RE. Member-visible
 * names strip it so no name matcher can cross accounts. */
const MEMBER_AREA_NAME_SUFFIX_RE = / \(t-[A-Za-z0-9_-]+\)$/;

/**
 * The topics ONE signed-in account may see (WP-11 §3.9.8). The operator gets
 * the operator-owned rows only (no `tenant` key — member and '!invalid' rows
 * are excluded). Anything else is fail-closed to the member arm: only HER
 * OWN rows, with the ` (t-<id>)` label suffix stripped and the tenant id
 * dropped (she never sees another account's id); the projection carries no
 * kind/hidden, so a client that hides ops/hidden rows still shows her
 * areas. An empty tenant id answers [].
 */
export function readTopicsFor(
  topicNamesPath: string,
  viewer: { role?: string | null; tenant_id: string }
): TopicRef[] {
  const topics = readTopics(topicNamesPath);
  if (viewer.role === 'operator') return topics.filter((t) => t.tenant === undefined);
  return topics
    .filter((t) => viewer.tenant_id !== '' && t.tenant === viewer.tenant_id)
    .map((t) => ({
      key: t.key,
      label: t.label.replace(MEMBER_AREA_NAME_SUFFIX_RE, ''),
      ...(t.description ? { description: t.description } : {}),
    }));
}

// --- Multipart (single-file uploads: voice tasks + file-kind answers) --------------

export interface MultipartPart {
  name?: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
}

export function parseMultipart(body: Buffer, contentType: string | undefined): MultipartPart[] | null {
  if (!contentType) return null;
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = (match?.[1] ?? match?.[2])?.trim();
  if (!boundary) return null;
  const dash = `--${boundary}`;
  const parts: MultipartPart[] = [];

  let pos = body.indexOf(dash);
  if (pos === -1) return null;
  while (pos !== -1) {
    const next = body.indexOf(dash, pos + dash.length);
    if (next === -1) break;
    // Part payload sits between the CRLF after the boundary line and the CRLF
    // that precedes the next boundary.
    let start = pos + dash.length;
    if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
    let end = next;
    if (end >= 2 && body[end - 2] === 0x0d && body[end - 1] === 0x0a) end -= 2;
    if (end < start) break;
    const chunk = body.subarray(start, end);
    const headerEnd = chunk.indexOf('\r\n\r\n');
    if (headerEnd === -1) {
      pos = next;
      continue;
    }
    const headerText = chunk.subarray(0, headerEnd).toString('utf8');
    const data = chunk.subarray(headerEnd + 4);
    const disposition = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(headerText)?.[1] ?? '';
    const name = /name="([^"]*)"/i.exec(disposition)?.[1];
    const filename = /filename="([^"]*)"/i.exec(disposition)?.[1];
    const partContentType = /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1]?.trim();
    parts.push({
      name,
      filename: filename && filename.length > 0 ? filename : undefined,
      contentType: partContentType,
      data,
    });
    pos = next;
  }
  return parts;
}

function fileNameExtension(filename: string | undefined): string {
  if (!filename) return '';
  const match = /\.([A-Za-z0-9]+)$/.exec(filename);
  return match ? `.${match[1].toLowerCase()}` : '';
}

function sanitizeUploadName(filename: string | undefined): string {
  const base = (filename ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'upload.bin';
  return cleaned;
}

const AUDIO_MIME_TYPES: Record<string, string> = {
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.mp4': 'audio/mp4',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};

/** The one audio file a voice task stores, `files/<task_id>/audio.<ext>` — the
 * extension varies by upload (§1.9 keeps whatever the client sent), so the
 * directory is read rather than assumed. undefined when the task has no audio
 * on disk (a text task, or a voice task that failed before the write). */
function findAudioFile(filesDir: string, taskId: string): { path: string; contentType: string } | undefined {
  let entries: string[];
  try {
    entries = readdirSync(join(filesDir, taskId));
  } catch {
    return undefined;
  }
  const name = entries.find((f) => /^audio\./i.test(f));
  if (!name) return undefined;
  return {
    path: join(filesDir, taskId, name),
    contentType: AUDIO_MIME_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream',
  };
}

const ATTACHMENT_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const ATTACHMENTS_DIR_CAP = 10;

/** Sanitize + de-conflict one attachment's stored name inside `dir`: the
 * existing sanitizeUploadName, then — because the audio route treats ANY
 * audio.* as the recording — a stored attachment must never match /^audio\./i
 * (prefix `file-`), and a name already on disk gets -2, -3, … appended before
 * the extension. */
function storedAttachmentName(dir: string, filename: string | undefined): string {
  let base = sanitizeUploadName(filename);
  if (/^audio\./i.test(base)) base = 'file-' + base;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  let candidate = base;
  let n = 2;
  while (existsSync(join(dir, candidate))) {
    candidate = `${stem}-${n}${ext}`;
    n += 1;
  }
  return candidate;
}

interface AttachmentEntry { name: string; bytes: number; }

/** The task's attachment listing: [{name, bytes}] sorted by name ascending,
 * excluding audio.* and tmp-*, non-files skipped, [] when the dir is missing.
 * This listing is the truth for what a task carries — and the membership
 * check against it IS the serving route's traversal guard. */
function attachmentEntries(filesDir: string, taskId: string): AttachmentEntry[] {
  const dir = join(filesDir, taskId);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: AttachmentEntry[] = [];
  for (const name of entries.filter((f) => !/^tmp-/i.test(f) && !/^audio\./i.test(f) && f.toLowerCase() !== 'transcribe-attempts.jsonl').sort()) {
    try {
      const st = statSync(join(dir, name));
      if (!st.isFile()) continue;
      out.push({ name, bytes: st.size });
    } catch {
      continue;
    }
  }
  return out;
}

/** The task's persisted step-snapshot event ids (WP-5): parsed from
 *  files/<task>/snaps/snap-<id>.jpg names, sorted ascending, [] when the dir
 *  is absent. The digits-only parse is the listing twin of the snaps route's
 *  /^\d+$/ guard — a non-matching name is ignored, never served. */
function snapEventIds(filesDir: string, taskId: string): number[] {
  try {
    return readdirSync(join(filesDir, taskId, 'snaps'))
      .map((f) => /^snap-(\d+)\.jpg$/.exec(f))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

/** Eligible attachment paths (absolute, forward-slashed, sorted by name) for
 * the injection-text segment — the logic twin of route_task.py's
 * task_attachment_paths (not byte-pinned). Excludes audio.*, tmp-* and the
 * system-written transcribe-attempts.jsonl diagnostic (case-insensitive exact
 * name; it is not an operator attachment and would starve the briefing budget). */
function taskAttachmentPaths(filesDir: string, taskId: string): string[] {
  const dir = join(filesDir, taskId);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of entries
    .filter((f) => !/^tmp-/i.test(f) && !/^audio\./i.test(f) && f.toLowerCase() !== 'transcribe-attempts.jsonl')
    .sort()) {
    try {
      if (!statSync(join(dir, name)).isFile()) continue;
    } catch {
      continue;
    }
    out.push(join(dir, name).replace(/\\/g, '/'));
  }
  return out;
}

/** The dir listing as a display list for the injection-text segment: capped
 * at ATTACHMENTS_DIR_CAP with a trailing `… and <k> more in <dir>` element
 * when the dir holds more (defensive — the API caps at 10, so this fires only
 * for out-of-band files). Logic twin of route_task.py's
 * attachments_display_paths. */
function attachmentsDisplayPaths(filesDir: string, taskId: string): string[] {
  const all = taskAttachmentPaths(filesDir, taskId);
  if (all.length <= ATTACHMENTS_DIR_CAP) return all;
  const dir = join(filesDir, taskId).replace(/\\/g, '/');
  return [...all.slice(0, ATTACHMENTS_DIR_CAP), `… and ${all.length - ATTACHMENTS_DIR_CAP} more in ${dir}`];
}

// --- Router ------------------------------------------------------------------------

export interface ApiRequest {
  method: string;
  /** Pathname beginning `/api/`. */
  pathname: string;
  query: URLSearchParams;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  remoteAddress?: string;
}

export interface ApiResponse {
  status: number;
  body: unknown;
  /** When present, server.ts serves this HTML verbatim and ignores `body`
   * (C1 — the callback's phone-facing landing page, §3.5). */
  html?: string;
  /** When present, server.ts streams this file verbatim and ignores `body`
   * (the original-recording playback route). `downloadName`, when present,
   * makes server.ts send a Content-Disposition attachment header so the
   * browser's own downloader saves under that name (signed attachment
   * downloads, 2026-09-28) instead of rendering inline. */
  file?: { path: string; contentType: string; downloadName?: string };
  /** When present, server.ts writes these bytes verbatim with the given
   * content-type + no-store and ignores `body` (AI-246: the live-screencast
   * frame pull — a raw in-memory JPEG, never a file). */
  buffer?: { data: Buffer; contentType: string };
}

export interface RouteDeps {
  db: Database.Database;
  config: VoiceInboxConfig;
  /** Follow-ups v2 (2026-11-15): the channel engine's follow-up engine —
   *  late-bound by server.ts once the engine started (read at call time).
   *  Absent = the follow-up engine did not start (or the PWA engine is off): sends into a busy conversation queue as plain turns. */
  followups?: FollowupEngine;
  /** Conversation Notes + Ask side thread: late-bound by server.ts like
   *  `followups`. Absent only when the pa assistant modules are missing or the
   *  engine failed to start (every notes/asks path answers 503; the detail
   *  payload carries no `notes`). */
  notesEngine?: ThreadNotesEngine;
  /** Repo root — python worker scripts are referenced at
   * `<repoRoot>/projects/voice-inbox/scripts/…` in injection texts. */
  repoRoot: string;
  pairingCodesPath: string;
  routeQueuePath: string;
  topicNamesPath: string;
  answersDir: string;
  filesDir: string;
  /** Web Push storage-dir override (WP2, AI-201-follow-on): tests point this
   * at a temp dir so push-subscriptions.json/vapid.json never touch the
   * operator's real ~/.pa/voice-inbox. Omitted in production — server.ts
   * wires it to voiceInboxDir(), the same default web-push-store.ts's own
   * functions fall back to. */
  pushStorageDir?: string;
  now?: () => Date;
  /** Test seam: overrides the real spawn-and-parse in system-status.ts so
   * route tests don't fork a python process. Omitted in production —
   * server.ts leaves it undefined and the router falls back to the real
   * getSystemStatus(deps.repoRoot). */
  systemStatusFn?: () => Promise<SystemStatus>;
  /** The unified System surface (2026-10-29): test seam over the attention /
   *  activity handlers — tests inject fixture readers so they never read the
   *  operator's real ~/.pa files. Omitted in production; the router builds
   *  SystemSurfaceDeps from its own config/repoRoot the same way doctorDeps
   *  is built. */
  systemSurfaceFn?: (kind: 'attention' | 'activity') => Promise<{
    ok: true;
    attention?: AttentionItem[];
    activity?: ActivityItem[];
  }>;
  /** Overrides the doctor-status read behind the surface's health row (tests
   *  inject; production reads the real doctor lock/report artifacts). */
  systemSurfaceDeps?: SystemSurfaceDeps;
  /** Knowledge-base root override (vi-19787afc4b2e): tests point this at
   * fixture dirs so route tests never read the operator's real topic brains
   * or Ecosystem KB. Omitted in production — server.ts leaves it undefined
   * and the router falls back to kb.ts's defaultKbRoots() (the
   * web-push-store.ts seam pattern). */
  kbRoots?: KbRoots;
  /** AI-246: the in-memory screencast frame store (screencast-store.ts),
   * injected per-router so tests isolate — NOT a global. server.ts always
   * constructs it; a hand-built RouteDeps that omits it gets disabled-shaped
   * answers (ingest 503, pull 204, status live:false, taskDetail live:false). */
  screencastStore?: ScreencastStore;
  /** AI-246 v2: the in-memory screencast INPUT queue
   * (screencast-input-store.ts) — same optional/disabled-shape contract as
   * the frame store: absent (or screencast_input_enabled:false) answers
   * POST /live/:id/input and GET /live/:id/input with 503. In-memory only,
   * never on disk. */
  screencastInputStore?: ScreencastInputStore;
  /** W4: command-palette audit path override (tests point at a temp dir).
   *  Omitted ⇒ config.ts's commandAuditLogPath() default. */
  commandAuditPath?: string;
  /** W4: spawn seam for `pa run <skill>` (tests never fork the real pa). */
  commandSpawnFn?: typeof spawn;
  /** wp2-doctor-ui: spawn seam for doctor.sh (tests never fork a real shell). */
  doctorSpawnFn?: typeof spawn;
  /** wp2-doctor-ui: spawn seam for task_complete.py card delivery (tests capture;
   *  never fork a real process). */
  doctorCardSpawnFn?: typeof spawn;
  /** vi-6b5433e7a73c: POST /api/v1/client-logs' append seam — the JSONL
   *  primitive under the client logger (tests capture lines instead of
   *  touching disk). Omitted ⇒ request-log.ts's default per-write appendFile
   *  against clientLogsLogPath(). */
  clientLogAppend?: (path: string, line: string) => Promise<void>;
  /** vi-6b5433e7a73c: POST /api/v1/client-logs' per-tenant upload budget per
   *  1 h window (test seam; default 6). */
  clientLogRateMax?: number;
  /** W5 (D6): POST /api/v1/pair's config gate — the unauthenticated mint
   *  endpoint serves ONLY when this resolves truthy (production wiring:
   *  pairGateOpen(config) from pair-gate.ts, so the mint is off whenever
   *  Google SSO is configured — such deployments onboard via Google or the
   *  on-box `pa pair` CLI). A throwing/absent fn answers gate-off (404). */
  pairGateFn?: () => boolean | Promise<boolean>;
  /** W5 (D6): POST /api/v1/pair's mint backend — production wiring is the
   *  shared pa pairing lib with the resolved operator principal. null ⇒
   *  503 (no principal resolvable / mint backend unreachable). */
  mintPairFn?: () => { code: string; expires_at: string } | null | Promise<{ code: string; expires_at: string } | null>;
  /** Cloud-gateway WP-05 test seam for the pass door — production leaves it
   * undefined (the real JWKS source, boot floor and secrets.env client id
   * are used). */
  passDoor?: Partial<Pick<PassDoorDeps, 'googleKeys' | 'bootSec' | 'readClientId'>>;
  /** Conversation cancel (brief 02): test seam for cancelling a condition-resume
   *  arm (`cr-XXXXXXXX`). When provided it replaces the real
   *  `condition_resume.py resolve … cancelled` spawn; fail-open either way. */
  cancelScheduledFn?: (crId: string) => Promise<void>;
}

export const UNAUTHORIZED = { ok: false, error: 'unauthorized' } as const;
/** D7 (cloud-gateway contract 11): the relay-path refusal reason for the
 *  operator surfaces that need the private network (passwords, login codes). */
export const PRIVATE_NETWORK_REQUIRED = 'private network required';

const EXCHANGE_RATE_LIMIT = 5;
const EXCHANGE_WINDOW_MS = 60_000;
/** POST /api/v1/pair's limiter mirrors the exchange limiter (5/min/IP). */
const PAIR_MINT_RATE_LIMIT = 5;
const PAIR_MINT_WINDOW_MS = 60_000;
/** Telegram-elimination WP-01: GET /api/v1/auth/sso/google/start's limiter —
 *  the pair-mint sliding-window pattern re-derived (same 5/min/IP shape). */
const SSO_START_RATE_LIMIT = 5;
const SSO_START_WINDOW_MS = 60_000;
/** Cloud-gateway WP-05: POST /api/v1/auth/pass's limiter — 10/min, keyed
 * `${edge-via}:${remoteAddress}` (risk 16: every edge reaches vi from
 * loopback, so the via split is what keeps public relay traffic from
 * locking out tailnet sign-ins). */
const PASS_RATE_LIMIT = 10;
const PASS_WINDOW_MS = 60_000;
/** vi-6b5433e7a73c: POST /api/v1/client-logs' budget — 6 uploads per tenant
 *  per sliding 1 h window (the client uploads at most once per 30 s debounce
 *  or per boot, so 6/h is generous headroom over any real device). */
const CLIENT_LOG_RATE_DEFAULT = 6;
const CLIENT_LOG_WINDOW_MS = 60 * 60 * 1000;
/** Client events: 1..300 per upload; the serialized line must fit 64 KB. */
const CLIENT_LOG_MAX_EVENTS = 300;
const CLIENT_LOG_LINE_MAX_BYTES = 64 * 1024;
const LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** W5 deep-recheck (DNS-rebinding gate): the loopback remoteAddress check
 *  alone is not a closed gate — a browser that resolved attacker-controlled
 *  DNS to 127.0.0.1 arrives with a loopback socket AND a hostile Host header,
 *  and fetch() from that origin can READ the minted code in the response
 *  (same-origin). Requiring the Host header's host part to name a loopback
 *  literal rejects rebinding without touching curl/node clients, which send
 *  `Host: 127.0.0.1:<port>` naturally. Missing Host ⇒ 404 (HTTP/1.0 is not a
 *  browser threat — no same-origin fetch). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1']);
/** Extract the host part of a Host header: strips the port and an IPv6
 *  literal's brackets. '127.0.0.1:8787'→'127.0.0.1', '[::1]:8787'→'::1'. */
function hostPartOf(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    return close === -1 ? trimmed : trimmed.slice(1, close);
  }
  return trimmed.split(':')[0];
}

/** Strip the scheme (and any trailing slash) from a configured
 *  `sso_redirect_origins` entry, leaving its authority — scheme + host +
 *  port, lowercased — for the exact-match Host comparison on the SSO start
 *  endpoint. 'http://127.0.0.1:8787' → '127.0.0.1:8787'. */
function authorityOf(origin: string): string {
  return origin.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
}

/** Normalize a configured `sso_redirect_origins` entry (WP-01 verify F1):
 *  trim, strip ONE trailing slash, lowercase scheme + host + port (port
 *  kept). The NORMALIZED origin is what matches the Host header AND what
 *  builds the OAuth redirect_uri — a config spelling like
 *  'HTTP://127.0.0.1:8787/' must never leak into a redirect_uri Google
 *  would refuse as unregistered. */
function normalizeSsoOrigin(origin: string): string {
  const trimmed = origin.trim().replace(/\/$/, '');
  return trimmed.toLowerCase();
}

export function json(value: unknown, status = 200): ApiResponse {
  return { status, body: value };
}

export function errorBody(status: number, error: string): ApiResponse {
  return { status, body: { ok: false, error } };
}

/** 400 for a validateInputAnswer refusal; carries its plain-words `message`. */
function answerRefusal({ error, message }: { error: string; message?: string }): ApiResponse {
  return { status: 400, body: { ok: false, error, ...(message ? { message } : {}) } };
}

/** LedgerError → HTTP status. */
function statusForLedgerError(e: LedgerError): number {
  switch (e.code) {
    case 'task-not-found':
    case 'request-not-found':
      return 404;
    case 'illegal-transition':
    case 'request-already-answered':
      return 409;
    case 'tenant-not-found':
    case 'invalid-input':
    default:
      return 400;
  }
}

function asObject(body: Buffer): Record<string, unknown> | null {
  if (body.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function contentTypeOf(headers: ApiRequest['headers']): string | undefined {
  const raw = headers['content-type'];
  return Array.isArray(raw) ? raw[0] : raw;
}

/**
 * POST /api/push/test: this package never duplicates pa/src/lib/web-push.ts's
 * RFC 8291/8292 encryption + dispatch engine (drift risk) — instead it shells
 * out to the already-built `pa ping` CLI (`<repoRoot>/pa/dist/bin/pa.js`),
 * the same compiled entry point package.json's `bin` names, with
 * `--no-toast --no-ping` so only the webPush leg fires. `pa ping` reads its
 * payload from a `--payload-file` (the injection-proof path, mirroring
 * ping-cmd.ts's own documented convention) and prints one JSON line —
 * `{toast, ping, webPush: {sent, failed, pruned, reason?}}` — on stdout.
 * Never throws: a spawn failure, timeout, or unparseable stdout all resolve
 * to `sent: 0` (logged via console.error since this file has no other
 * logger), matching the same "the JSON outcome carries the honest per-leg
 * result, exit 0 either way" contract ping-cmd.ts documents.
 */
async function runPushTest(repoRoot: string): Promise<number> {
  const payloadPath = join(tmpdir(), `pa-ping-test-${randomUUID()}.json`);
  try {
    writeFileSync(
      payloadPath,
      JSON.stringify({ title: 'Test Notification', body: 'Web Push is working correctly.' }),
      'utf8'
    );
  } catch (err) {
    console.error('push/test: failed to write payload file', err);
    return 0;
  }

  return new Promise<number>((resolvePromise) => {
    let settled = false;
    const finish = (sent: number): void => {
      if (settled) return;
      settled = true;
      try {
        rmSync(payloadPath, { force: true });
      } catch {
        /* best effort */
      }
      resolvePromise(sent);
    };

    let child;
    try {
      child = spawn(
        process.execPath,
        [join(repoRoot, 'pa', 'dist', 'bin', 'pa.js'), 'ping', '--payload-file', payloadPath, '--no-toast', '--no-ping'],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
    } catch (err) {
      console.error('push/test: failed to spawn pa ping', err);
      finish(0);
      return;
    }

    let stdout = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* best effort */
      }
      console.error('push/test: pa ping timed out');
      finish(0);
    }, 60_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      console.error('push/test: pa ping process error', err);
      finish(0);
    });
    child.on('close', () => {
      clearTimeout(timer);
      const lines = stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
      if (lines.length === 0) {
        console.error('push/test: pa ping produced no stdout');
        finish(0);
        return;
      }
      try {
        const parsed = JSON.parse(lines[lines.length - 1]) as { webPush?: { sent?: unknown } };
        const sent = typeof parsed.webPush?.sent === 'number' ? parsed.webPush.sent : 0;
        finish(sent);
      } catch (err) {
        console.error('push/test: pa ping stdout was not valid JSON', err);
        finish(0);
      }
    });
  });
}

/* ---------------------------------------------------------------------------
 * pa/dist is required LAZILY (the bridge-writer.ts / identity.ts precedent):
 * pa compiles to CommonJS, and a static import of pa/dist would break this
 * package's `--check` and its fresh-worktree test runs, which run without a
 * built pa. Resolution happens at FIRST USE, never at module load.
 *
 * `typeof import('../../../pa/dist/...')` — the shape the existing loaders use —
 * is deliberately NOT used for link-refresh: that module does not exist until
 * pa's side of this wave lands, and TypeScript resolves a `typeof import` of a
 * missing specifier at COMPILE time (TS2307), which with `noEmitOnError` would
 * break `npm run build` here over a module this file never needs to load to
 * compile. The local structural type below is the same trade the package
 * already makes for the channel engine and lane-executor ("a
 * structural subset of the pa/dist surface the consumer uses"), and the
 * require itself stays fail-open: an absent pa/dist surfaces as a first-use
 * throw the route turns into a plain-language 503, never as an import crash.
 */
const paRequire = createRequire(import.meta.url);

/** The slice of pa/dist's link-refresh module this route consumes. Mirrors
 *  pa/src/lib/auth/link-refresh.ts's `LinkRefreshResult` and its `async`
 *  signature exactly (checked against the pa source 2026-09-29); nothing
 *  else is read. `Awaited<...>` below unwraps the promise, so this stays
 *  correct whichever way the pa side declares the return. */
interface PaLinkRefresh {
  refreshAuthLink: (
    requestId: string,
    opts: {
      tenantId: string;
      /** Starts a relogin run when the card's own run is dead. Supplying it
       *  is what makes `status: 'starting'` reachable at all (2026-09-29
       *  BLOCKER-1: the route passed no spawner, so every dead-run tap fell
       *  through to the 503 below). */
      spawnAutoRelogin?: (provider: string) => Promise<boolean>;
      /** Liveness seams threaded to pa's `verifyRunLive` (AI-380 pid
       *  identity). Production leaves BOTH unset — the real process snapshot
       *  decides; only the test fixture injects a self-relive snapshot, via
       *  `__setPaLinkLivenessForTests` below. */
      snapshotFn?: () => Promise<ReadonlyMap<number, { parentPid: number; cmdline?: string; createdMs?: number }>>;
      isAlive?: (pid: number) => boolean;
    },
  ) => Promise<
    | { ok: true; status: 'refreshed'; url: string; rotatedAt: string }
    | { ok: true; status: 'starting' }
    | { ok: true; status: 'answered' }
    | { ok: false; status: 'unknown-request'; detail: string }
    | { ok: false; status: 'spawn-failed'; detail: string }
  >;
}

/** Test-only liveness override for the refresh-link route (2026-09-30 wave
 *  deep-recheck): pa's `refreshAuthLink` cross-checks a "live" run record
 *  against a process snapshot (AI-380 pid identity), so a test that seeds a
 *  run record holding its own pid can no longer pass that check — the test
 *  runner's cmdline is not a `pa auth relogin` child, and falling through to
 *  the dead-run arm would drive the REAL `maybeAutoRelogin` (a real detached
 *  relogin spawn from a test run). Production never sets this; the fixture
 *  clears it in its own cleanup. */
let paLinkLivenessForTests:
  | {
      snapshotFn?: () => Promise<ReadonlyMap<number, { parentPid: number; cmdline?: string; createdMs?: number }>>;
      isAlive?: (pid: number) => boolean;
    }
  | undefined;
export function __setPaLinkLivenessForTests(v: typeof paLinkLivenessForTests): void {
  paLinkLivenessForTests = v;
}

let paLinkRefresh: PaLinkRefresh | undefined;
function paLinkRefreshModule(): PaLinkRefresh {
  return (paLinkRefresh ??= paRequire('../../../pa/dist/src/lib/auth/link-refresh.js') as PaLinkRefresh);
}

/** The one real relogin spawner — pa's `maybeAutoRelogin` (a DETACHED
 *  `pa auth relogin --source auto` child, the F10 spawn model). It is required
 *  lazily for the same reason link-refresh is, and it keeps its own safety
 *  gates (fresh-creds veto, live-request dedup, one-live-run-per-family):
 *  a refusal answers `false`, and `link-refresh` turns that into the SAME
 *  plain-language 503 the operator already sees. The gates are advisory — the
 *  run-state lock in the spawned child is the correctness boundary — so a
 *  refusal costs a retry, never a bad state.
 *
 *  It is called `attended` (2026-10-05 wave) because a tap IS the operator
 *  asking: that drops the three gates which exist only to protect a SLEEPING
 *  operator (quiet window, 30-min spacing, the 2-unanswered/24h cap), which is
 *  what made a tap during an active backoff 503 forever. Everything else —
 *  eligibility, no-profile, fresh-creds, live-request dedup
 *  (the tapped card stays the one exempt row) and run-active — still binds. */
interface PaAutoRelogin {
  maybeAutoRelogin: (
    workerName: string,
    deps?: {
      /** The sign-in card the operator tapped, exempt from the spawner's
       *  `live-request` dedup so a dead run's card can restart itself while
       *  it is still inside its widget window. */
      exceptRequestId?: string;
      /** Operator present (a card tap), not the unattended failure trigger —
       *  skips the sleep-protection gates. Mirrors `AutoReloginDeps`. */
      attended?: boolean;
    }
  ) => Promise<{ spawned: boolean; pid?: number; reason?: string }>;
}

let paAutoRelogin: PaAutoRelogin | undefined;
function paAutoReloginModule(): PaAutoRelogin {
  return (paAutoRelogin ??= paRequire('../../../pa/dist/src/lib/auth/auto-relogin.js') as PaAutoRelogin);
}

/** The slice of pa/dist's transcribe-drain module the retranscribe route
 *  consumes. Mirrors pa/src/lib/voice-inbox-transcribe-drain.ts's
 *  `mintRetranscribeTask` and `MintRetranscribeIo` exactly (checked against
 *  the pa source 2026-10-18); nothing else is read. Same lazy-require trade
 *  as link-refresh above: pa/dist is resolved at FIRST USE, and an absent
 *  module surfaces as a first-use throw the route turns into a plain-language
 *  503, never as an import crash. */
interface PaRetranscribeDrainModule {
  mintRetranscribeTask(
    predecessor: { task_id: string; tenant_id: string },
    io: {
      ledgerPath: string;
      queuePath: string;
      inboxTopic?: string;
      /** The voice-inbox files root containing per-task dirs
       *  (`<taskId>/audio.<ext>`). */
      filesRoot: string;
    },
    repoRoot: string
  ): Promise<{ minted: true; taskId: string } | { minted: false; reason: string }>;
}

let paRetranscribeDrain: PaRetranscribeDrainModule | undefined;
function paRetranscribeDrainModule(): PaRetranscribeDrainModule {
  return (paRetranscribeDrain ??= paRequire(
    '../../../pa/dist/src/lib/voice-inbox-transcribe-drain.js'
  ) as PaRetranscribeDrainModule);
}

/** The async-work registry reader (pa's `readLiveAsyncWork`) — the ONE parser
 *  of `~/.pa/observations/dispatch-lane-*.jsonl`. Lazy pa/dist require,
 *  fail-open (absent build or read fault ⇒ no live rows ⇒ no chip), the same
 *  convention as the other pa seams above. */
interface PaObservationsModule {
  readLiveAsyncWork(now?: number): Promise<
    Array<{ live: boolean; taskId: string | null }>
  >;
}
let paObservations: PaObservationsModule | undefined;
function paObservationsModule(): PaObservationsModule {
  return (paObservations ??= paRequire(
    '../../../pa/dist/src/lib/observations.js'
  ) as PaObservationsModule);
}

/**
 * pa's manual-select module (operator model select, v24, 2026-11-13) — THE
 * pick parser (`parseManualSelect`) every reader of
 * `conversation_meta.manual_select` funnels through, and the ONE effort
 * vocabulary rule (`effortVocabularyFor`) the endpoint validates a pick's
 * effort level against. Lazy pa/dist require, fail-open: an absent build
 * reads as "no pick stored" (null) on the detail path and "only Auto
 * exists" (empty vocabulary ⇒ the effort level rejects) on the write path —
 * never a 500, never a guessed parse.
 */
interface PaManualSelectModule {
  parseManualSelect(
    raw: string | null | undefined,
  ): { cli: string; model?: string; effort?: string } | undefined;
  effortVocabularyFor(
    worker: string,
    opts?: { declaredEfforts?: readonly string[]; effortProjection?: Record<string, unknown> },
  ): string[];
}
let paManualSelect: PaManualSelectModule | undefined;
function paManualSelectModule(): PaManualSelectModule | null {
  try {
    return (paManualSelect ??= paRequire(
      '../../../pa/dist/src/lib/model-router/manual-select.js'
    ) as PaManualSelectModule);
  } catch {
    return null;
  }
}

/**
 * prompt-model-steering WP2 (§2.3, 2026-12-06): the per-prompt pick's
 * validate-and-degrade gate — POST /tasks's optional `model_select` body
 * field (JSON object) or multipart `model_select` value part (a JSON string).
 * Returns the RAW JSON-TEXT to store on the task, or undefined when the field
 * is absent OR invalid — invalid degrades to today's behavior (the field is
 * ignored, never a 400), the endpoint's established bad-field rule. Shape
 * rules mirror the PUT endpoint's envelope validation: an object with keys
 * exactly {cli} plus optional {model, effort}, and the envelope must parse
 * through pa's ONE parser (`parseManualSelect`). No roster/catalog/prefs
 * validation here BY DESIGN — an unresolvable pick is honest provenance
 * ('unavailable') at dispatch time, not a create-time rejection.
 */
function perPromptSelectText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  let envelope: unknown = value;
  if (typeof envelope === 'string') {
    const text = envelope.trim();
    if (text.length === 0) return undefined;
    try {
      envelope = JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
    return undefined;
  }
  const allowed = new Set(['cli', 'model', 'effort']);
  for (const key of Object.keys(envelope as Record<string, unknown>)) {
    if (!allowed.has(key)) return undefined;
  }
  const text = JSON.stringify(envelope);
  try {
    return paManualSelectModule()?.parseManualSelect(text) !== undefined ? text : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The vi- task ids a DETACHED free stack waterfall run is currently serving
 * (the async-work registry's live rows' `taskId` = LANE_TASK_ID — the voice
 * task id this work belongs to). The `orchestration_active` conversation flag
 * is computed from this at the server layer (the ledger-level summary always
 * says false — a sync ledger reader cannot see a file registry). Fail-open:
 * any fault reads as "nothing live", never a 500.
 */
async function liveBackgroundTaskIds(): Promise<Set<string>> {
  try {
    const rows = await paObservationsModule().readLiveAsyncWork();
    const out = new Set<string>();
    for (const row of rows) {
      if (row.live && typeof row.taskId === 'string' && /^vi-[0-9a-f]{12}$/.test(row.taskId)) {
        out.add(row.taskId);
      }
    }
    return out;
  } catch {
    return new Set<string>();
  }
}

/** The strict variant the bulk-redirect fold reads: a registry FAULT answers
 *  null, so the caller can fail toward NOT cancelling (round-2 B — a
 *  fail-open empty read would silently fold physically live work). The
 *  fail-open {@link liveBackgroundTaskIds} above stays for its other
 *  callers. */
async function liveBackgroundTaskIdsStrict(): Promise<Set<string> | null> {
  try {
    const rows = await paObservationsModule().readLiveAsyncWork();
    const out = new Set<string>();
    for (const row of rows) {
      if (row.live && typeof row.taskId === 'string' && /^vi-[0-9a-f]{12}$/.test(row.taskId)) {
        out.add(row.taskId);
      }
    }
    return out;
  } catch {
    return null;
  }
}

/** The request handler plus the server-side "Start now instead" entry the
 *  waiting sweep (waiting-sweep.ts) calls without an HTTP request. */
export type Router = ((req: ApiRequest) => Promise<ApiResponse>) & {
  startWaitingNow(tenantId: string, taskId: string): Promise<ApiResponse>;
};

export function createRouter(deps: RouteDeps): Router {
  // Sliding-window rate limiter state lives per-router (one per server).
  const exchangeHits = new Map<string, number[]>();
  const pairMintHits = new Map<string, number[]>();
  // Telegram-elimination WP-01: /api/v1/auth/sso/google/start's limiter map —
  // the pair-mint pattern re-derived, per-router like its siblings.
  const ssoStartHits = new Map<string, number[]>();
  // Cloud-gateway WP-05: POST /api/v1/auth/pass's limiter map (the same
  // sliding-window pattern) and the door's replay guard + Google key source
  // — one instance per router (one per server), like every sibling.
  const passHits = new Map<string, number[]>();
  const passReplay = createReplayGuard();
  const googleKeys = deps.passDoor?.googleKeys ?? createGoogleKeySource();

  // Telegram-elimination WP-01: the SSO login collaborators for the
  // callback's login branch. Secrets are read through the `readSecretKey`
  // seam against `<PA_HOME>/secrets.env` — the server process itself still
  // loads no secrets. Tests override the file by pointing PA_HOME at a temp
  // dir (the same seam every other paHome()-relative default uses).
  const ssoLoginDeps: NonNullable<AuthCallbackDeps['ssoLogin']> = {
    readSecret: (key: string) => readSecretKey(join(paHome(), 'secrets.env'), key),
    fetchFn: fetch,
    now: deps.now ?? (() => new Date()),
    resolveSsoTenant,
    createSession,
    config: deps.config,
    allowlist: deps.config.ssoAllowlist ?? [],
    db: deps.db,
  };

  // B-E8: the callback's deps, built once, sharing this router's db/repoRoot/
  // answersDir/routeQueuePath rather than re-resolving them per request.
  const authCallbackDeps: AuthCallbackDeps = {
    readRow: readAuthRequestRowByState,
    writeRow: writeAuthRequestRow,
    spawnFn: makeScriptRunner(deps.repoRoot),
    fetchFn: fetch,
    writeTokenFile: defaultWriteTokenFile,
    answerFn: async (tenantId, taskId, requestId, pointer) => {
      await answerAndResume(deps.db, tenantId, taskId, requestId, { kind: 'pointer', pointer }, {
        routeQueuePath: deps.routeQueuePath,
        answersDir: deps.answersDir,
        inputStore: deps.screencastInputStore,
      });
    },
    now: deps.now ?? (() => new Date()),
    ssoLogin: ssoLoginDeps,
  };

  // W4: the command palette (POST/GET /api/v1/commands) — built once per
  // router so its dedup + rate-limit maps are per-process state; spawn seam
  // and audit path are test overrides (server.ts wires neither, so
  // production gets node:child_process spawn + commandAuditLogPath()).
  const commandPalette = createCommandPalette({
    auditPath: deps.commandAuditPath ?? commandAuditLogPath(),
    spawnFn: deps.commandSpawnFn,
    now: deps.now,
    repoRoot: deps.repoRoot,
  });

  // vi-6b5433e7a73c: the client diagnostic log (POST /api/v1/client-logs) —
  // built once per router like the palette, so its per-tenant sliding-window
  // rate map is per-process state; the append seam is a test override
  // (server.ts wires none, so production gets the real appendFile against
  // clientLogsLogPath()).
  const clientLogger = createClientLogger({ appendImpl: deps.clientLogAppend, now: deps.now });
  const clientLogHits = new Map<string, number[]>();

  // wp2-doctor-ui: doctor handlers share this router's config/repoRoot;
  // spawnFn (RouteDeps.doctorSpawnFn) and cardSpawnFn (RouteDeps.doctorCardSpawnFn)
  // are the test seams — doctor.ts never forks a real process in tests.
  // Lock/report paths default inside doctor.ts (PA_HOME's voice-inbox dir +
  // <repoRoot>/scratch/doctor).
  const doctorDeps: DoctorDeps = {
    config: deps.config,
    repoRoot: deps.repoRoot,
    spawnFn: deps.doctorSpawnFn,
    cardSpawnFn: deps.doctorCardSpawnFn,
    now: deps.now,
  };

  const handle = async function handle(req: ApiRequest): Promise<ApiResponse> {
    const segments = req.pathname.split('/').filter(Boolean);
    // segments: ['api','v1', ...]
    if (segments[0] !== 'api' || segments[1] !== 'v1') {
      return errorBody(404, 'not found');
    }
    const rest = segments.slice(2);
    const method = req.method.toUpperCase();

    // --- No-auth endpoints (§6) ---------------------------------------------

    if (rest.length === 1 && rest[0] === 'health') {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      return json({ ok: true, service: 'voice-inbox' });
    }

    if (rest.length === 2 && rest[0] === 'pair' && rest[1] === 'exchange' && method === 'POST') {
      const rateKey = req.remoteAddress ?? 'unknown';
      const nowMs = (deps.now ?? (() => new Date()))().getTime();
      const hits = (exchangeHits.get(rateKey) ?? []).filter((t) => nowMs - t < EXCHANGE_WINDOW_MS);
      if (hits.length >= EXCHANGE_RATE_LIMIT) {
        exchangeHits.set(rateKey, hits);
        return errorBody(429, 'rate limited');
      }
      hits.push(nowMs);
      exchangeHits.set(rateKey, hits);

      const body = asObject(req.body);
      if (!body) return errorBody(400, 'invalid json');
      const result = exchangePairingCode(deps.db, body['code'], {
        pairingCodesPath: deps.pairingCodesPath,
        sessionTtlHours: deps.config.sessionTtlHours,
        now: deps.now,
      });
      if (!result.ok) {
        const reason =
          result.error === 'used-code' ? 'code already used'
          : result.error === 'expired-code' ? 'code expired'
          : 'invalid code';
        return errorBody(401, reason);
      }
      return json({ ok: true, session_token: result.token, tenant_id: result.tenantId });
    }

    // W5 (D6): POST /api/v1/pair — the telegram-free mint for the PWA on
    // this box. ABOVE the session gate (unauthenticated like /live/* —
    // pairing creates the very first session, so it cannot demand one) and
    // gated on ALL of: loopback remote, injected pairGateFn truthy, and a
    // 5/min/IP sliding window (mirroring exchangeHits). Every gate miss
    // answers the EXACT 404 fall-through body — indistinguishable from an
    // unmounted route, so the endpoint's existence is never observable when
    // Google SSO is configured (pair-gate.ts). Route registration itself is
    // unconditional: the gate decides per request, but the production gate
    // reads config loaded once at startup, so a config edit needs a restart.
    if (rest.length === 1 && rest[0] === 'pair' && method === 'POST') {
      // Cloud-gateway contract 1.4: a relay-stamped request is refused before
      // every loopback check — pairing is an on-box act only.
      if (edgeFactsOf(req.headers).via === 'relay') return errorBody(404, 'not found');
      if (!LOOPBACK_ADDRESSES.has(req.remoteAddress ?? '')) {
        return errorBody(404, 'not found');
      }
      // DNS-rebinding gate: the Host header must name a loopback literal too
      // — a browser rebound to 127.0.0.1 carries the attacker's Host while
      // still arriving on a loopback socket, and could read the minted code.
      if (!LOOPBACK_HOSTS.has(hostPartOf(headerOf(req.headers, 'host') ?? ''))) {
        return errorBody(404, 'not found');
      }
      let gateOn = false;
      try {
        gateOn = (await deps.pairGateFn?.()) === true;
      } catch {
        gateOn = false;
      }
      if (!gateOn) return errorBody(404, 'not found');
      const rateKey = req.remoteAddress ?? 'unknown';
      const nowMs = (deps.now ?? (() => new Date()))().getTime();
      const hits = (pairMintHits.get(rateKey) ?? []).filter((t) => nowMs - t < PAIR_MINT_WINDOW_MS);
      if (hits.length >= PAIR_MINT_RATE_LIMIT) {
        pairMintHits.set(rateKey, hits);
        return errorBody(429, 'rate limited');
      }
      hits.push(nowMs);
      pairMintHits.set(rateKey, hits);
      let minted: { code: string; expires_at: string } | null | undefined;
      try {
        minted = await deps.mintPairFn?.();
      } catch {
        minted = null;
      }
      if (minted === null || minted === undefined) {
        return errorBody(503, 'pairing unavailable');
      }
      return json({ ok: true, code: minted.code, expires_at: minted.expires_at });
    }

    // Telegram-elimination WP-01 (SPEC §2.1): GET /api/v1/auth/sso/google/
    // start — the pre-auth sign-in mint, mounted in the same pre-auth region
    // directly above the auth/callback block. NOT loopback-gated on purpose
    // (remote/relay sign-ins are the point). Every gate miss answers the
    // exact 404 fall-through body (the POST /pair precedent): the endpoint's
    // existence is unobservable while voice_inbox.sso is unconfigured —
    // zero upgrade change.
    if (rest.length === 4 && rest[0] === 'auth' && rest[1] === 'sso' && rest[2] === 'google' && rest[3] === 'start') {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      const origins = deps.config.ssoRedirectOrigins;
      if (!origins || origins.length === 0) return errorBody(404, 'not found');
      // Rate limit: the pair-mint sliding window re-derived (5/min/IP).
      const rateKey = req.remoteAddress ?? 'unknown';
      const nowMs = (deps.now ?? (() => new Date()))().getTime();
      const hits = (ssoStartHits.get(rateKey) ?? []).filter((t) => nowMs - t < SSO_START_WINDOW_MS);
      if (hits.length >= SSO_START_RATE_LIMIT) {
        ssoStartHits.set(rateKey, hits);
        return errorBody(429, 'rate limited');
      }
      hits.push(nowMs);
      ssoStartHits.set(rateKey, hits);
      // Host → redirect origin: exact authority match against the configured
      // origins (host + port, scheme stripped) — 'origin not allowed'
      // otherwise. The matched CONFIG origin builds the OAuth redirect_uri.
      // The authority comes from edgeFactsOf: a relay-stamped request signs
      // the relay origin (the stamp supplies the authority through the
      // relay), a direct request the Host header.
      const hostHeader = edgeFactsOf(req.headers).authority;
      // F1 (verify): normalize each configured origin FIRST — the normalized
      // form is what matches the Host header AND what builds redirect_uri.
      const originBase = origins.map(normalizeSsoOrigin).find((o) => authorityOf(o) === hostHeader);
      if (!originBase) return errorBody(403, 'origin not allowed');
      const provider = getProviderConfig('google-login');
      // The registry row is http-armed by construction; a drifted script-kind
      // row is corruption — refuse rather than dereference the absent arm.
      if (!provider || !isScriptHttpProvider(provider) || provider.authorize.kind !== 'http') {
        return errorBody(500, 'provider misconfigured');
      }
      const clientId = readSecretKey(join(paHome(), 'secrets.env'), provider.authorize.client_id_key);
      if (!clientId) return errorBody(503, 'sso unavailable');
      const state = randomBytes(16).toString('hex');
      let codeVerifier: string | null = null;
      let codeChallenge: string | undefined;
      if (provider.pkce) {
        const pair = generatePkcePair();
        codeVerifier = pair.verifier;
        codeChallenge = pair.challenge;
      }
      const redirectUri = `${originBase}/api/v1/auth/callback`;
      const url = new URL(provider.authorize.authorize_url);
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', provider.authorize.scopes.join(' '));
      url.searchParams.set('state', state);
      url.searchParams.set('redirect_uri', redirectUri);
      if (codeChallenge) {
        url.searchParams.set('code_challenge', codeChallenge);
        url.searchParams.set('code_challenge_method', 'S256');
      }
      // prompt=select_account: a family member can pick the right account.
      url.searchParams.set('prompt', 'select_account');
      writeAuthRequestRow({
        request_id: 'sso-' + randomBytes(6).toString('hex'),
        task_id: '',
        tenant_id: '',
        shape: 'login',
        provider: 'google-login',
        kind: 'login',
        status: 'pending',
        created_at: new Date(nowMs).toISOString(),
        expires_at: new Date(nowMs + 30 * 60 * 1000).toISOString(),
        state,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        auth_id: null,
        answer_pointer: null,
        delivered_at: null,
      });
      return json({ ok: true, auth_url: url.toString() });
    }

    if (rest.length === 2 && rest[0] === 'auth' && rest[1] === 'callback') {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      const r = await handleAuthCallback(
        { state: req.query.get('state'), code: req.query.get('code'), error: req.query.get('error') },
        authCallbackDeps,
      );
      return { status: r.status, body: null, html: r.html };
    }

    // Cloud-gateway WP-05 (SPEC contracts 6 + 15): GET /api/v1/auth/options
    // — the pre-auth "how can I sign in here" answer the shell reads at
    // boot. Both fields are public anyway (baked URL, gateway page), risk
    // 15 accepted.
    if (rest.length === 2 && rest[0] === 'auth' && rest[1] === 'options') {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      const gw = deps.config.gateway;
      const ssoOrigins = deps.config.ssoRedirectOrigins;
      return json({
        ok: true,
        gateway_url: gw ? gw.url : null,
        instance_id: gw ? gw.instanceId : null,
        via: edgeFactsOf(req.headers).via,
        direct_sso: Array.isArray(ssoOrigins) && ssoOrigins.length > 0,
      });
    }

    // POST /api/v1/auth/pass — the pass door. Gateway absent ⇒ the exact
    // 404 fall-through body (the POST /pair precedent: the endpoint's
    // existence is unobservable without config). Rate limit first, then
    // redeemPass (contract 6's ten steps in order); EVERY refusal answers
    // the identical 401 and logs once with the reason code, never token
    // content.
    if (rest.length === 2 && rest[0] === 'auth' && rest[1] === 'pass') {
      if (method !== 'POST') return errorBody(405, 'method not allowed');
      const gw = deps.config.gateway;
      if (!gw) return errorBody(404, 'not found');
      const rateKey = `${edgeFactsOf(req.headers).via}:${req.remoteAddress ?? 'unknown'}`;
      const nowMs = (deps.now ?? (() => new Date()))().getTime();
      const hits = (passHits.get(rateKey) ?? []).filter((t) => nowMs - t < PASS_WINDOW_MS);
      if (hits.length >= PASS_RATE_LIMIT) {
        passHits.set(rateKey, hits);
        return errorBody(429, 'rate limited');
      }
      hits.push(nowMs);
      passHits.set(rateKey, hits);
      const verdict = await redeemPass(asObject(req.body)?.['pass'], {
        db: deps.db,
        config: deps.config,
        now: deps.now ?? (() => new Date()),
        bootSec: deps.passDoor?.bootSec ?? PASS_BOOT_SEC,
        readClientId:
          deps.passDoor?.readClientId ??
          (() => readSecretKey(join(paHome(), 'secrets.env'), 'GOOGLE_SSO_CLIENT_ID')),
        googleKeys,
        replay: passReplay,
        resolveSsoTenant,
        createSession,
      });
      if (!verdict.ok) {
        console.error(`voice-inbox: pass refused (${verdict.reason})`);
        return errorBody(401, 'pass refused');
      }
      return json({ ok: true, session_token: verdict.token, tenant_id: verdict.tenantId });
    }

    // AI-227: GET /api/v1/share/:token — public, unauthenticated, strictly
    // read-only. Placed above the authenticateSession gate on purpose: an
    // unguessable token IS the auth for this one endpoint, not a bearer
    // session.
    if (rest.length === 2 && rest[0] === 'share' && method === 'GET') {
      return publicShareHandler(rest[1]);
    }

    // Signed attachment downloads (2026-09-28): GET /api/v1/download/:token —
    // public, unauthenticated, strictly read-only. Placed above the
    // authenticateSession gate on purpose: the unguessable 256-bit token IS
    // the auth for this one endpoint (the AI-227 share precedent), not a
    // bearer session. The ledger row scopes the grant to one tenant/task/
    // file, but the attachmentEntries listing check is re-run on the
    // RESOLVED values — it stays the one traversal guard, identical to the
    // authenticated route. The served path is built from the LISTED name.
    if (rest.length === 2 && rest[0] === 'download') {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      const resolved = resolveAttachmentDownloadToken(deps.db, rest[1]);
      if (!resolved) return errorBody(404, 'not found');
      const entry = attachmentEntries(deps.filesDir, resolved.task_id).find(
        (a) => a.name === resolved.file_name,
      );
      if (!entry) return errorBody(404, 'not found');
      return {
        status: 200,
        body: null,
        file: {
          path: join(deps.filesDir, resolved.task_id, entry.name),
          contentType: ATTACHMENT_MIME_TYPES[extname(entry.name).toLowerCase()] ?? 'application/octet-stream',
          downloadName: entry.name,
        },
      };
    }

    // AI-246: /api/v1/live — the screencast frame + input endpoints. Mounted
    // above the session gate because the bridge routes authenticate on the
    // shared ingest token (the bridge carries no paired-device session), not
    // a Bearer session: POST .../frame, DELETE .../, and GET .../input. The
    // operator routes authenticate a session themselves (paired-device
    // Bearer, tenant-scoped as usual): GET .../frame, GET .../, and
    // POST .../input — the auth split is deliberate (v2): a paired-device
    // token cannot drain input and the ingest token cannot enqueue it.
    if (rest[0] === 'live') {
      // The /live/* family lives in routes-live.ts (extracted AI-246 v3).
      return handleLiveRoute(req, method, rest, deps);
    }

    // --- Authenticated endpoints ---------------------------------------------

    const tenant = authenticateSession(deps.db, headerOf(req.headers, 'authorization'), deps.now);
    if (!tenant) return { status: 401, body: UNAUTHORIZED };
    // Raw-html frame tickets (2026-11-23): frame-ticket-route.ts owns the mint.
    if (rest[0] === 'frames') return handleFrameTicketRoute(req, method, rest, tenant.tenant_id, deps.now);

    // --- Dictation endpoints (WP-1) -----------------------------------------

    // POST /api/v1/dictations — multipart upload of audio file only
    // rest = ['dictations'] when pathname is /api/v1/dictations
    if (rest.length === 1 && rest[0] === 'dictations' && method === 'POST') {
      // Validate multipart: must have exactly one field named 'audio'
      const parts = parseMultipart(req.body, contentTypeOf(req.headers));
      if (!parts) return errorBody(400, 'invalid multipart');

      const audioParts = parts.filter((p) => p.name === 'audio');
      if (audioParts.length !== 1) {
        return errorBody(400, 'expected exactly one field named "audio"');
      }

      // Hard cap 25 MB
      const MAX_BYTES = 25_000_000;
      if (audioParts[0].data.length > MAX_BYTES) {
        return errorBody(413, 'file too large');
      }

      // Only 'audio' field allowed — reject if any other parts exist
      const nonAudioNames = parts.filter((p) => p.name !== 'audio').map((p) => p.name);
      if (nonAudioNames.length > 0) {
        return errorBody(400, `unknown multipart field${nonAudioNames.length > 1 ? 's' : ''}: ${nonAudioNames.join(', ')}`);
      }

      // Optional duration_ms from query string
      let durationMs: number | null = null;
      const durationStr = req.query.get('duration_ms');
      if (durationStr !== null) {
        const dur = parseInt(durationStr, 10);
        if (!isNaN(dur) && dur >= 0) {
          durationMs = dur;
        }
      }

      // Optional target_app from the query string: the phone's foreground
      // package at mic-press (2026-11-06), which selects the cleanup formatting
      // profile. Sanitized by FULL-MATCH, not by stripping: the value is only
      // accepted when every character is in [A-Za-z0-9._] and it is 1-120 chars
      // after trimming. Anything else (path characters, shell metacharacters,
      // spaces, empty) is treated as absent -> null -> the default profile, so a
      // hostile value can never be partially kept.
      let targetApp: string | null = null;
      const targetAppStr = req.query.get('target_app');
      if (targetAppStr !== null) {
        const trimmedApp = targetAppStr.trim();
        if (/^[A-Za-z0-9._]{1,120}$/.test(trimmedApp)) {
          targetApp = trimmedApp;
        }
      }

      // Determine audio extension from the uploaded file name
      const filename = audioParts[0].filename;
      const audioExt = filename ? fileNameExtension(filename) : '.m4a';
      // Validate audio extension against known set
      const knownAudioExts = ['.m4a', '.mp3', '.wav', '.ogg', '.oga', '.webm', '.aac', '.flac'];
      const lowerExt = audioExt.toLowerCase();
      if (!knownAudioExts.includes(lowerExt)) {
        return errorBody(400, `unknown audio extension: ${audioExt}`);
      }

      // Create dictation directory and record
      // The store's createDictation uses the route-supplied id for directory coherence
      const dictationId = generateId();
      const fullDir = `${deps.filesDir}/dictation/${dictationId}`;

      try {
        if (!existsSync(deps.filesDir)) {
          mkdirSync(deps.filesDir, { recursive: true });
        }
        if (!existsSync(fullDir)) {
          mkdirSync(fullDir, { recursive: true });
        }
        // Write the audio file
        const audioPath = `${fullDir}/audio${audioExt}`;
        writeFileSync(audioPath, audioParts[0].data);

        // Create the dictation record (pending state) — store uses route-supplied id
        const record = createDictation(fullDir, tenant.tenant_id, audioExt, durationMs, dictationId, targetApp);

        return json({ id: record.id });
      } catch (err) {
        console.error('dictation POST error:', err);
        // Clean up partial dir
        try { rmSync(fullDir, { recursive: true, force: true }); } catch {}
        return errorBody(500, 'dictation creation failed');
      }
    }

    // GET /api/v1/dictations/:id — Bearer + tenant-gated
    // rest = ['dictations', '<id>'] when pathname is /api/v1/dictations/:id
    if (rest.length === 2 && rest[0] === 'dictations' && /^dic-[0-9a-f]{12}$/.test(rest[1]) && method === 'GET') {
      const dictationId = rest[1];
      const record = readDictation(`${deps.filesDir}/dictation/${dictationId}`, dictationId);
      if (!record) return errorBody(404, 'not found');

      // Tenant gate: record's tenant_id must match session tenant
      if (record.tenant_id !== tenant.tenant_id) return errorBody(404, 'not found');

      return json(record);
    }

    if (rest.length === 1 && rest[0] === 'me' && method === 'GET') {
      // One-tap profile chip (2026-11-23): the instance's own display name
      // ("Personal"/"Work") rides the AUTHENTICATED answer only (never the
      // pre-auth /auth/options) — omitted, never null, when there is none.
      const gwLabel = deps.config.gateway && deps.config.gateway.label;
      return json({
        ok: true, tenant_id: tenant.tenant_id, display_name: tenant.display_name, role: tenant.role,
        ...(gwLabel ? { instance_label: gwLabel } : {}),
      });
    }

    if (rest.length === 1 && rest[0] === 'topics' && method === 'GET') {
      // WP-11 (§3.9.8): the registry becomes a per-viewer view — the
      // operator sees the operator-owned rows; a member sees only her own
      // rows, labels stripped of the ` (t-<id>)` suffix and the tenant id
      // dropped (readTopicsFor). The member projection carries no
      // kind/hidden, so a client that hides ops/hidden rows still shows her
      // areas. (Supersedes the §3.5 member-[] arm of 2026-11-23.)
      return json({ ok: true, topics: readTopicsFor(deps.topicNamesPath, tenant) });
    }

    if (rest.length === 2 && rest[0] === 'system' && rest[1] === 'status') {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      // WP-11 (member-tenant leak fence §3.5): the collector reports
      // OPERATOR machine-global state (task ids/titles/topics, worker pids,
      // disks) — a member session gets the canned empty/degraded shape and
      // system_status.py is never spawned for her.
      if (tenant.role !== 'operator') return json({ ok: true, status: memberSystemStatus() });
      try {
        const status = await (deps.systemStatusFn ? deps.systemStatusFn() : getSystemStatus(deps.repoRoot));
        return json({ ok: true, status });
      } catch {
        return errorBody(500, 'system status unavailable');
      }
    }

    // wp2-doctor-ui: POST /api/v1/doctor/run and GET /api/v1/doctor/status.
    // The run handler spawns doctor.sh detached (spawn seam for tests), writes
    // a single-flight lock, and starts the completion watcher. The watcher
    // lives outside the router — it is started once at server boot below and
    // also on each successful run.
    if (rest.length === 2 && rest[0] === 'doctor' && rest[1] === 'run') {
      if (method !== 'POST') return errorBody(405, 'method not allowed');
      // WP-11 (member-tenant leak fence §3.5): a doctor run mutates and
      // inspects the operator's machine — operator-only, same gate shape as
      // the settings surfaces.
      if (tenant.role !== 'operator') return errorBody(403, 'operator role required');
      return handleDoctorRun(doctorDeps, { tenant_id: tenant.tenant_id });
    }

    if (rest.length === 2 && rest[0] === 'doctor' && rest[1] === 'status') {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      if (tenant.role !== 'operator') return errorBody(403, 'operator role required');
      return handleDoctorStatus(doctorDeps);
    }

    // The unified System surface (2026-10-29): GET /api/v1/system/attention and
    // GET /api/v1/system/activity — the two feeds behind the PWA's one System
    // control. Bearer-gated but NOT tenant-scoped, exactly like /system/status:
    // infrastructure state is machine-global, not tenant data. Attention carries
    // ONLY failures (lane failed/escalated, a maintenance job with
    // consecutiveFailures > 0, doctor DEGRADED/BLOCKED) — the badge counts what
    // needs attention and nothing else, and the client's notification diff fires
    // only on new rows here. A failing infrastructure run must always be loud;
    // a healthy run must never ring the bell.
    if (rest.length === 2 && rest[0] === 'system' && (rest[1] === 'attention' || rest[1] === 'activity')) {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      const kind = rest[1] as 'attention' | 'activity';
      // WP-11 (member-tenant leak fence §3.5): operator briefs, task ids and
      // failure content never reach a member session — canned empty lists,
      // the System surface's normal empty states.
      if (tenant.role !== 'operator') return json(memberSystemSurfaceBody(kind));
      try {
        if (deps.systemSurfaceFn) {
          return json(await deps.systemSurfaceFn(kind));
        }
        const surfaceDeps: SystemSurfaceDeps = deps.systemSurfaceDeps ?? {
          doctorStatusFn: () => {
            const res = handleDoctorStatus(doctorDeps);
            return res.status === 200
              ? (res.body as { lastRun: { finishedAt: string; key: string; plainSummary: string } | null })
              : null;
          },
        };
        const body = kind === 'attention'
          ? await handleSystemAttention(surfaceDeps)
          : await handleSystemActivity(surfaceDeps);
        return json(body.body);
      } catch {
        return errorBody(500, 'system surface unavailable');
      }
    }

    // GET /api/v1/system/failure?id=<attention id> — failure detail for one attention item
    if (rest.length === 3 && rest[0] === 'system' && rest[1] === 'failure') {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      // WP-11 (member-tenant leak fence §3.5): canned empty — the same 404 an
      // unknown attention id answers, and no operator failure source is read.
      if (tenant.role !== 'operator') return errorBody(404, 'not found');
      const id = req.query.get('id');
      try {
        const surfaceDeps: SystemSurfaceDeps = deps.systemSurfaceDeps ?? {
          doctorStatusFn: () => {
            const res = handleDoctorStatus(doctorDeps);
            return res.status === 200
              ? (res.body as { lastRun: { finishedAt: string; key: string; plainSummary: string } | null })
              : null;
          },
        };
        return json(await handleSystemFailure(id, surfaceDeps));
      } catch {
        return errorBody(500, 'system surface unavailable');
      }
    }

    // vi-19787afc4b2e: GET /api/v1/kb — Bearer-gated but NOT tenant-scoped
    // (same precedent as /system/status: machine-global knowledge, not
    // tenant data). Roots are fixed server-side; no request input reaches a
    // path. readKnowledgeBase fails soft on missing dirs, so a 500 here is
    // an unexpected read/parse failure only.
    if (rest.length === 1 && rest[0] === 'kb') {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      try {
        return json({ ok: true, kb: readKnowledgeBaseFor(deps.kbRoots, tenant) });
      } catch {
        return errorBody(500, 'knowledge base unavailable');
      }
    }

    // Settings → Models (settings-and-models wave, WP1): the operator's view of
    // every CLI and model, and the ONLY writer of ~/.pa/model-prefs.json.
    //
    // Bearer-gated but NOT tenant-scoped, exactly like /system/status and /kb:
    // the roster (config.yaml), the quota/rate-limit files and the prefs file
    // are machine-global state, and dispatch (pa/src/model-prefs.ts) reads the
    // same file for every tenant — a tenant-scoped copy would be a second
    // source of truth that no worker ever consults. Placed below the session
    // gate so the screencast ingest token can never reach it.
    //
    // GET answers the whole snapshot; PATCH takes only the toggles being
    // changed — { "cli": { "<id>": boolean }, "model": { "<cli>/<model>":
    // boolean } }, the prefs file's own shape — and answers the same snapshot
    // plus `changed`, so the page never needs a second round-trip. A malformed
    // body is a 400 BEFORE the file is touched (validation in
    // settings-models.ts); the write itself is atomic, so a rejected body can
    // never leave a half-written prefs file behind. PATCH also carries the
    // no-auto-helper save guard (409 `no_auto_helper` + warning/check until
    // the body confirms; `dry_run: true` answers it at 200, never writing).
    if (rest.length === 2 && rest[0] === 'settings' && rest[1] === 'models') {
      if (method === 'GET') {
        // WP-11 (member-tenant leak fence §3.5): the roster/quota snapshot is
        // operator state — the GET gains the same operator gate the PATCH
        // already carries.
        if (tenant.role !== 'operator') return errorBody(403, 'operator role required');
        try {
          return json({ ok: true, ...(await buildSettingsModelsSnapshot()) });
        } catch {
          return errorBody(500, 'model settings unavailable');
        }
      }
      if (method === 'PATCH') {
        // Operator-surface role gate (WP-01, profiles contract 4): member-role
        // SSO tenants get 403 — the prefs file is machine-global operator
        // state (see this block's own header comment).
        if (tenant.role !== 'operator') return errorBody(403, 'operator role required');
        const body = asObject(req.body);
        if (!body) return errorBody(400, 'invalid json');
        const result = await applyModelPrefsBody(body);
        if (result.ok && 'dry_run' in result) {
          return json({ ok: true, dry_run: true, check: result.check, warning: result.warning });
        }
        if (!result.ok && 'check' in result) {
          return json({ ok: false, error: result.error, warning: result.warning, check: result.check }, 409);
        }
        if (!result.ok) return errorBody(result.status, result.error);
        let snapshot: SettingsModelsSnapshot;
        try {
          snapshot = await buildSettingsModelsSnapshot();
        } catch {
          return errorBody(500, 'model settings unavailable');
        }
        return json({ ok: true, changed: result.changed, ...snapshot });
      }
      return errorBody(405, 'method not allowed');
    }

    // Settings → Passwords (2026-11-09): the ONLY place the operator can see a
    // saved password. Same position/gating as Settings → Models above — below
    // the session gate, Bearer-gated, machine-global (the vault is the
    // operator's, not a tenant's). Values come straight from the vault CLI
    // (settings-passwords.ts), are never cached here, and never logged: the
    // reveal's single audit line carries the service name only. JSON replies
    // leave server.ts through sendJsonPayload, which stamps Cache-Control:
    // no-store on every API body.
    if (rest[0] === 'settings' && rest[1] === 'passwords') {
      // Operator-surface role gate (WP-01, profiles contract 4): all methods
      // — the vault is the operator's, never a member tenant's.
      if (tenant.role !== 'operator') return errorBody(403, 'operator role required');
      // D7 (cloud-gateway contract 11): passwords and login codes need the private network.
      if (edgeFactsOf(req.headers).via === 'relay') return errorBody(403, PRIVATE_NETWORK_REQUIRED);
      if (rest.length === 2) {
        if (method !== 'GET') return errorBody(405, 'method not allowed');
        const listed = await listPasswords();
        if (!listed.ok) return errorBody(500, 'passwords unavailable');
        return json({ ok: true, entries: listed.entries });
      }
      if (rest.length === 4 && rest[3] === 'reveal') {
        if (method !== 'POST') return errorBody(405, 'method not allowed');
        let service: string;
        try {
          service = decodeURIComponent(rest[2]);
        } catch {
          return errorBody(400, 'invalid service');
        }
        if (!isValidPasswordService(service)) return errorBody(400, 'invalid service');
        const revealed = await revealPassword(service);
        if (!revealed.ok) {
          return revealed.status === 404 ? errorBody(404, 'not found') : errorBody(500, 'passwords unavailable');
        }
        auditReveal(deps.commandAuditPath ?? commandAuditLogPath(), service);
        return json({
          ok: true,
          service,
          password: revealed.reveal.password,
          fields: revealed.reveal.fields,
        });
      }
      return errorBody(404, 'not found');
    }

    // Settings → TOTP login codes (2026-11-11, vi-d4dfcf7ed163): live 6-digit
    // codes for vault entries carrying a totp_secret field. Same position and
    // gate as Passwords above — below the session gate, Bearer-gated,
    // machine-global. The SECRET never leaves this process: the response
    // carries only each computed code and its seconds-remaining, and the code
    // cache is keyed by 30 s window so the client's ~5 s poll spawns the vault
    // CLI at most once per window per account. No audit line: a code is not
    // a secret reveal, and polling would flood the log.
    if (rest[0] === 'settings' && rest[1] === 'totp') {
      // Operator-surface role gate (WP-01, profiles contract 4) — same
      // machine-global reasoning as Passwords above.
      if (tenant.role !== 'operator') return errorBody(403, 'operator role required');
      // D7 (cloud-gateway contract 11): passwords and login codes need the private network.
      if (edgeFactsOf(req.headers).via === 'relay') return errorBody(403, PRIVATE_NETWORK_REQUIRED);
      if (rest.length !== 2 || method !== 'GET') return errorBody(405, 'method not allowed');
      const snap = await totpSnapshot();
      if (!snap.ok) return errorBody(500, 'totp unavailable');
      return json({ ok: true, accounts: snap.accounts });
    }

    // To-dos (schema v27, 2026-11-25): tenant-scoped personal to-do list at
    // the top of the inbox. NOT role-gated — member tenants see only their
    // own rows. Writes bump SQLite data_version, which drives the WS changed
    // nudge across connected devices.
    if (rest[0] === 'todos') {
      if (rest.length === 1) {
        if (method === 'GET') {
          return json({ ok: true, todos: listTodos(deps.db, tenant.tenant_id) });
        }
        if (method === 'POST') {
          const body = asObject(req.body);
          if (!body) return errorBody(400, 'invalid json');
          try {
            const todo = createTodo(deps.db, tenant.tenant_id, body['text']);
            return json({ ok: true, todo });
          } catch (e) {
            if (e instanceof TodoError) return errorBody(e.status, e.message);
            throw e;
          }
        }
        return errorBody(405, 'method not allowed');
      }
      if (rest.length === 2 && rest[1] === 'clear-done') {
        if (method !== 'POST') return errorBody(405, 'method not allowed');
        const removed = clearDoneTodos(deps.db, tenant.tenant_id);
        return json({ ok: true, removed });
      }
      if (rest.length === 2) {
        const todoId = rest[1] ?? '';
        if (!todoId) return errorBody(404, 'not found');
        if (method === 'PATCH') {
          const body = asObject(req.body);
          if (!body) return errorBody(400, 'invalid json');
          try {
            const todo = setTodo(deps.db, tenant.tenant_id, todoId, {
              ...(Object.prototype.hasOwnProperty.call(body, 'done') ? { done: body['done'] } : {}),
              ...(Object.prototype.hasOwnProperty.call(body, 'text') ? { text: body['text'] } : {}),
            });
            return json({ ok: true, todo });
          } catch (e) {
            if (e instanceof TodoError) return errorBody(e.status, e.message);
            throw e;
          }
        }
        if (method === 'DELETE') {
          const deleted = deleteTodo(deps.db, tenant.tenant_id, todoId);
          if (!deleted) return errorBody(404, 'not found');
          return json({ ok: true });
        }
        return errorBody(405, 'method not allowed');
      }
      return errorBody(404, 'not found');
    }

    // Web Push (WP2): subscription storage + VAPID public key are owned by
    // web-push-store.ts; the actual encrypt+send engine is pa/src/lib/web-push.ts
    // (WP1) — see runPushTest's doc for why /test shells out rather than
    // duplicating it.
    if (rest[0] === 'push') {
      if (rest.length === 2 && rest[1] === 'vapid-public-key') {
        if (method !== 'GET') return errorBody(405, 'method not allowed');
        return json({ ok: true, publicKey: getOrCreateVapidPublicKey(deps.pushStorageDir) });
      }
      if (rest.length === 2 && rest[1] === 'subscribe') {
        if (method !== 'POST') return errorBody(405, 'method not allowed');
        const body = asObject(req.body);
        const subscription = body?.['subscription'];
        const endpoint =
          subscription !== null && typeof subscription === 'object'
            ? (subscription as Record<string, unknown>)['endpoint']
            : undefined;
        const keys =
          subscription !== null && typeof subscription === 'object'
            ? (subscription as Record<string, unknown>)['keys']
            : undefined;
        const p256dh = keys !== null && typeof keys === 'object' ? (keys as Record<string, unknown>)['p256dh'] : undefined;
        const auth = keys !== null && typeof keys === 'object' ? (keys as Record<string, unknown>)['auth'] : undefined;
        if (
          typeof endpoint !== 'string' || endpoint.length === 0 ||
          typeof p256dh !== 'string' || p256dh.length === 0 ||
          typeof auth !== 'string' || auth.length === 0
        ) {
          return errorBody(400, 'invalid subscription');
        }
        const userAgentRaw = body?.['userAgent'];
        const userAgent = typeof userAgentRaw === 'string' ? userAgentRaw : undefined;
        saveSubscription(
          {
            endpoint,
            keys: { p256dh, auth } satisfies PushSubscriptionKeys,
            tenantId: tenant.tenant_id,
            userAgent,
          },
          deps.pushStorageDir
        );
        return json({ ok: true });
      }
      if (rest.length === 2 && rest[1] === 'unsubscribe') {
        if (method !== 'POST') return errorBody(405, 'method not allowed');
        const body = asObject(req.body);
        const endpoint = body?.['endpoint'];
        if (typeof endpoint !== 'string' || endpoint.length === 0) {
          return errorBody(400, 'endpoint must be a non-empty string');
        }
        // WP-11 (member-tenant leak fence §3.5): ownership-scoped removal —
        // a session may unsubscribe only its OWN tenant's subscription; an
        // endpoint owned by another tenant (or an unowned legacy row) is
        // left untouched, and the answer keeps its usual {ok:true} shape.
        removeSubscriptionForTenant(endpoint, tenant.tenant_id, deps.pushStorageDir);
        return json({ ok: true });
      }
      if (rest.length === 2 && rest[1] === 'test') {
        if (method !== 'POST') return errorBody(405, 'method not allowed');
        // WP-11 (member-tenant leak fence §3.5): a test push rings every
        // registered device — operator-only, same gate shape as the settings
        // surfaces.
        if (tenant.role !== 'operator') return errorBody(403, 'operator role required');
        const sent = await runPushTest(deps.repoRoot);
        return json({ ok: true, sent });
      }
      return errorBody(404, 'not found');
    }

    // W4: /api/v1/commands — the palette endpoint. Placed BELOW the session
    // gate on purpose: paired-device Bearer only, so the screencast ingest
    // token can never reach it (verifyJwt refuses it above). The 404-for-
    // deeper-paths / 405-for-other-methods matrix is spec §1.6.
    if (rest[0] === 'commands') {
      if (rest.length !== 1) return errorBody(404, 'not found');
      if (method === 'GET') return commandPalette.list();
      if (method === 'POST') {
        // Operator-surface role gate (WP-01, profiles contract 4): a command
        // run is an operator action on the machine, never a member's.
        if (tenant.role !== 'operator') return errorBody(403, 'operator role required');
        return commandPalette.run(req, tenant);
      }
      return errorBody(405, 'method not allowed');
    }

    // vi-6b5433e7a73c: POST /api/v1/client-logs — the APK/PWA diagnostic
    // ring-buffer upload. Placed BELOW the session gate on purpose (same
    // reasoning as /commands): paired-device Bearer only, 401 otherwise.
    // The server does NOT judge content (the never-transcripts rule is
    // client-side); validation here only bounds shape/size so one line can
    // never exceed 64 KB. A malformed anything is a 400 — the handler never
    // throws into the router.
    if (rest.length === 1 && rest[0] === 'client-logs') {
      if (method !== 'POST') return errorBody(405, 'method not allowed');
      try {
        const body = asObject(req.body);
        if (!body) return errorBody(400, 'invalid payload');
        const rawEvents = body['events'];
        if (!Array.isArray(rawEvents) || rawEvents.length < 1 || rawEvents.length > CLIENT_LOG_MAX_EVENTS) {
          return errorBody(400, 'invalid events');
        }
        const events: { ts: string; level: string; msg: string }[] = [];
        for (const raw of rawEvents) {
          if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            return errorBody(400, 'invalid events');
          }
          const o = raw as Record<string, unknown>;
          events.push({
            ts: String(o['ts']).slice(0, 40),
            level: String(o['level']).slice(0, 16),
            msg: String(o['msg']).slice(0, 2000),
          });
        }
        const rawContext = body['context'];
        const ctx = rawContext !== null && typeof rawContext === 'object' && !Array.isArray(rawContext)
          ? rawContext as Record<string, unknown>
          : {};
        const entry = {
          ts: (deps.now ?? (() => new Date()))().toISOString(),
          tenant_id: tenant.tenant_id,
          count: events.length,
          ua: typeof ctx['ua'] === 'string' ? ctx['ua'] : '',
          shell: typeof ctx['shell'] === 'string' ? ctx['shell'].slice(0, 16) : '',
          wrapper: Boolean(ctx['wrapper']),
          events,
        };
        // The cap is enforced on the exact bytes that would be written
        // (formatClientLogLine already carries the pinned key order + the
        // 300-char ua truncation).
        if (Buffer.byteLength(formatClientLogLine(entry), 'utf8') > CLIENT_LOG_LINE_MAX_BYTES) {
          return errorBody(400, 'payload too large');
        }
        // Budget is spent only by requests that passed validation (same
        // doctrine as the palette: validate before the limit).
        const rateMax = deps.clientLogRateMax ?? CLIENT_LOG_RATE_DEFAULT;
        const nowMs = (deps.now ?? (() => new Date()))().getTime();
        const hits = (clientLogHits.get(tenant.tenant_id) ?? []).filter((t) => nowMs - t < CLIENT_LOG_WINDOW_MS);
        if (hits.length >= rateMax) {
          clientLogHits.set(tenant.tenant_id, hits);
          return errorBody(429, 'rate limited');
        }
        hits.push(nowMs);
        clientLogHits.set(tenant.tenant_id, hits);
        clientLogger(entry); // fire-and-forget, never awaited
        return json({ ok: true });
      } catch {
        return errorBody(400, 'invalid payload');
      }
    }

    // POST /api/v1/auth-requests/:id/refresh-link — the sign-in card's
    // TAP-TIME link resolution (sign-in card wave, 2026-09-28).
    //
    // Why it exists: a sign-in card carried `params.auth_url` captured when the
    // card rendered, but a provider's link lives about a minute while the
    // card itself lives up to `widget_expires_seconds` — the link was dead
    // long before the operator tapped it, and an expired card rendered no
    // action at all (29 of 30 live sign-in cards, 2026-09-28). The card now
    // asks for its link when it is tapped, so a stale link is structurally
    // impossible.
    //
    // The restart arm (2026-09-29): when the card's run is DEAD there is no
    // live link to hand over, so the route supplies `spawnAutoRelogin` (pa's
    // real `maybeAutoRelogin`) and the answer is `status: 'starting'` — the
    // operator's tap starts a fresh sign-in whose own mint publishes a new
    // card. Without that spawner `starting` was unreachable and every
    // dead-run tap answered 503, which is the incident this wave exists to
    // fix.
    //
    // TENANT-SCOPED, and checked before anything else: the broker row is read
    // here and must belong to THIS session's tenant, and the same tenant id is
    // passed down to pa. A row owned by another tenant answers the SAME 404 an
    // unknown id answers, so cross-tenant existence is never observable. The
    // check runs here rather than trusting the pa side alone so the guarantee
    // holds even if that call is ever reached another way.
    if (rest.length === 3 && rest[0] === 'auth-requests' && rest[2] === 'refresh-link') {
      if (method !== 'POST') return errorBody(405, 'method not allowed');
      const requestId = rest[1];
      const row = readAuthRequestRow(requestId);
      if (!row || row.tenant_id !== tenant.tenant_id) return errorBody(404, 'not found');
      let result: Awaited<ReturnType<PaLinkRefresh['refreshAuthLink']>> | undefined;
      try {
        result = await paLinkRefreshModule().refreshAuthLink(requestId, {
          tenantId: tenant.tenant_id,
          ...(paLinkLivenessForTests ?? {}),
          // A dead run's link is unredeemable, so the only recovery is a new
          // run — this is what makes it possible (2026-09-29 BLOCKER-1). It is
          // the REAL spawner, not a stub: a stub could return `true` and mint
          // no card, and the operator's tap would look like it did nothing.
          spawnAutoRelogin: async (provider: string) => {
            const verdict = await paAutoReloginModule().maybeAutoRelogin(provider, {
              // The card being tapped is the QUESTION, not a competing one:
              // exempting it from the `live-request` dedup is what lets the
              // restart arm fire while the card is still inside its widget
              // window (900 s on agy) - the dead-run case the button exists
              // for. Real mutual exclusion stays `acquireRun` + `run-active`.
              exceptRequestId: requestId,
              // …and the tap itself is ATTENDED (2026-10-05 wave): the operator
              // is present, so the sleep-protection gates (quiet window,
              // 30-min spacing, 2-unanswered/24h cap) must not turn an
              // explicit "start a new sign-in" into a silent 503 during an
              // active auto-backoff. Every other gate still binds.
              attended: true,
            });
            return verdict.spawned === true;
          },
        });
      } catch (err) {
        // Never a stack, never a pa message to the client (answer register):
        // the operator gets plain words, the real error stays in this log.
        console.error('auth-requests/refresh-link: link refresh failed', (err as Error)?.message ?? err);
        return errorBody(503, 'could not start a fresh link — try again in a moment');
      }
      if (!result || result.ok === false) {
      if (result && result.status === 'unknown-request') return errorBody(404, 'not found');
      // A `spawn-failed` is a real, expected answer for a dead run: the
      // spawner's own safety gates (quiet window, fresh creds, an
      // unanswered request already live) can refuse. It is the same plain
      // words the operator got before, and the card stays tappable.
      return errorBody(503, 'sign-in is not running — try again in a moment');
      }
      if (result.status === 'refreshed') {
        return json({ ok: true, status: 'refreshed', url: result.url, rotated_at: result.rotatedAt });
      }
      // 'starting' and 'answered' are SUCCESS (HTTP 200), not errors: a
      // starting sign-in is the endpoint doing its job, and the card shows a
      // quiet line until the 4 s poll re-renders with the new card.
      return json({ ok: true, status: result.status });
    }

    // GET /conversations, GET /conversations/:id (§3.4/§3.5) — resolved
    // before the tasks-only guard below, which would otherwise 404 them.
    // Follow-ups v2: POST /followups/:taskId/actions — one operator tap.
    if (rest.length === 3 && rest[0] === 'followups' && rest[2] === 'actions') {
      if (method !== 'POST') return errorBody(405, 'method not allowed');
      if (!/^vi-[0-9a-f]{12}$/.test(rest[1] ?? '')) return errorBody(404, 'not found');
      return followupActionHandler(req, tenant, rest[1]);
    }

    // GET /notes?q= — search the tenant's notes across all its conversations.
    if (rest[0] === 'notes' && rest.length === 1) {
      if (deps.notesEngine === undefined) return errorBody(503, 'notes not available');
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      const qParam = req.query.get('q');
      if (typeof qParam !== 'string' || qParam.length > 200 || qParam.trim().length === 0) {
        return errorBody(400, 'q must be 1 to 200 characters');
      }
      let limit = 50;
      const limitParam = req.query.get('limit');
      if (limitParam !== null) {
        const n = Number(limitParam);
        if (!Number.isInteger(n) || n < 1) return errorBody(400, 'limit must be a positive integer');
        limit = Math.min(n, 100);
      }
      const q = qParam.trim();
      return json({ ok: true, q, results: searchNotes(deps.db, tenant.tenant_id, q, { limit }) });
    }

    if (rest[0] === 'conversations') {
      if (rest.length === 1) {
        if (method !== 'GET') return errorBody(405, 'method not allowed');
        return conversationsListHandler(req, tenant);
      }
      if (rest.length === 2) {
        if (method !== 'GET') return errorBody(405, 'method not allowed');
        return conversationDetailHandler(tenant, rest[1]);
      }
      // AI-227: POST /conversations/:id/share and .../unshare — authenticated,
      // tenant-scoped mint/revoke of the public read-only share link.
      if (rest.length === 3 && rest[2] === 'share') {
        if (method !== 'POST') return errorBody(405, 'method not allowed');
        try {
          const share = mintConversationShare(deps.db, tenant.tenant_id, rest[1]);
          return json({ ok: true, token: share.token, created_at: share.created_at });
        } catch (e) {
          return ledgerErrorResponse(e);
        }
      }
      if (rest.length === 3 && rest[2] === 'unshare') {
        if (method !== 'POST') return errorBody(405, 'method not allowed');
        revokeConversationShare(deps.db, tenant.tenant_id, rest[1]);
        return json({ ok: true, revoked: true });
      }
      // v14 thread lifecycle: POST /conversations/:id/viewed | /retry | /cancel —
      // authenticated, tenant-scoped thread actions; /acknowledge (2026-09-23
      // waiting-band cleanup) closes out a stored action item the same way.
      if (rest.length === 3 && (rest[2] === 'viewed' || rest[2] === 'retry' || rest[2] === 'cancel' || rest[2] === 'acknowledge')) {
        if (method !== 'POST') return errorBody(405, 'method not allowed');
        if (rest[2] === 'viewed') return conversationViewedHandler(req, tenant, rest[1]);
        if (rest[2] === 'retry') return conversationRetryHandler(tenant, rest[1]);
        if (rest[2] === 'acknowledge') return conversationAcknowledgeHandler(tenant, rest[1]);
        return conversationCancelHandler(tenant, rest[1]);
      }
      // Operator model select (v24, 2026-11-13): PUT /conversations/:id/model-select —
      // the ONLY writer of conversation_meta.manual_select, authenticated and
      // tenant-scoped like the thread-lifecycle siblings above (an unknown
      // conversation in THIS tenant answers the same 404 a cross-tenant one
      // does). PUT only — any other method is a 405.
      if (rest.length === 3 && rest[2] === 'model-select') {
        if (method !== 'PUT') return errorBody(405, 'method not allowed');
        return conversationModelSelectHandler(tenant, rest[1], asObject(req.body));
      }
      // Pinned conversations (schema v29, 2026-11-30): POST /conversations/:id/pin —
      // the ONLY writer of conversation_meta.pinned_at, authenticated and
      // tenant-scoped like the thread-lifecycle siblings above. POST only — any
      // other method is a 405.
      if (rest.length === 3 && rest[2] === 'pin') {
        if (method !== 'POST') return errorBody(405, 'method not allowed');
        return conversationPinHandler(tenant, rest[1], asObject(req.body));
      }
      // Conversation rename (schema v30, 2026-12-07): POST /conversations/:id/title —
      // the ONLY writer of an operator-given title, authenticated and
      // tenant-scoped like its siblings. POST only — any other method is a 405.
      if (rest.length === 3 && rest[2] === 'title') {
        if (method !== 'POST') return errorBody(405, 'method not allowed');
        return conversationTitleHandler(tenant, rest[1], asObject(req.body));
      }
      // Conversation Notes + Ask side thread (schema v28, 2026-11-30).
      if (rest.length >= 3 && rest.length <= 5 && (rest[2] === 'notes' || rest[2] === 'asks')) {
        return notesRoute(req, tenant, rest);
      }
      return errorBody(404, 'not found');
    }

    if (rest[0] !== 'tasks') return errorBody(404, 'not found');

    // POST /tasks — create (text JSON or multipart audio)
    if (rest.length === 1 && method === 'POST') {
      return createTaskHandler(req, tenant);
    }

    // GET /tasks — list (no id). Must resolve BEFORE any per-task lookup.
    if (rest.length === 1 && method === 'GET') {
      const statusParam = req.query.get('status') ?? undefined;
      let status: TaskRow['state'] | undefined;
      if (statusParam !== undefined) {
        if (!(TASK_STATES as readonly string[]).includes(statusParam)) {
          return errorBody(400, `status must be one of ${TASK_STATES.join(', ')}`);
        }
        status = statusParam as TaskRow['state'];
      }
      const limitParam = req.query.get('limit');
      let limit = 100;
      if (limitParam !== null) {
        const n = Number(limitParam);
        if (!Number.isInteger(n) || n < 1) return errorBody(400, 'limit must be a positive integer');
        limit = Math.min(n, 100); // §6: limit ≤ 100 — clamp, not reject
      }
      return json({ ok: true, tasks: listTasks(deps.db, tenant.tenant_id, { status, limit }).map(publicTask) });
    }

    const taskId = rest[1];
    if (!taskId) return errorBody(404, 'not found');
    const task = getTask(deps.db, tenant.tenant_id, taskId);
    if (!task) return errorBody(404, 'not found');

    // GET /tasks/:id — detail with embedded events + input_requests
    if (rest.length === 2 && method === 'GET') {
      return taskDetail(task);
    }

    // GET /tasks/:id/events?after=
    if (rest.length === 3 && rest[2] === 'events' && method === 'GET') {
      return eventsHandler(req, task);
    }

    // GET /tasks/:id/audio — the original recording, voice tasks only.
    // Playable both mid-transcription and after: the file is written
    // synchronously in createTaskHandler, before the task ever queues.
    if (rest.length === 3 && rest[2] === 'audio' && method === 'GET') {
      if (task.source !== 'voice') return errorBody(404, 'not found');
      const file = findAudioFile(deps.filesDir, task.task_id);
      if (!file) return errorBody(404, 'not found');
      return { status: 200, body: null, file };
    }

    // GET /tasks/:id/attachments/:name — one stored attachment. The name must
    // EQUAL an entry of the task's own attachment listing (percent-decoded
    // first; a malformed escape is a 404) — the listing check IS the
    // traversal guard, and the served path is built from the LISTED name.
    // (Method check INSIDE the block, not in the condition, so a POST to this
    // path is a 405 rather than falling through to the final 404.)
    if (rest.length === 4 && rest[2] === 'attachments') {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      let wanted: string;
      try {
        wanted = decodeURIComponent(rest[3] ?? '');
      } catch {
        return errorBody(404, 'not found');
      }
      const entry = attachmentEntries(deps.filesDir, task.task_id).find((a) => a.name === wanted);
      if (!entry) return errorBody(404, 'not found');
      return {
        status: 200,
        body: null,
        file: {
          path: join(deps.filesDir, task.task_id, entry.name),
          contentType: ATTACHMENT_MIME_TYPES[extname(entry.name).toLowerCase()] ?? 'application/octet-stream',
        },
      };
    }

    // POST /tasks/:id/attachments/:name/download — mint a short-lived signed
    // download token for one stored attachment (2026-09-28). Same decode +
    // attachmentEntries listing lookup as the GET above: the name must EQUAL
    // a listed entry (the listing check IS the traversal guard). The client
    // composes `{API}/download/{token}` itself — the server never returns an
    // absolute URL. (Method check INSIDE the block, not in the condition, so
    // a GET on this exact path is a 405 rather than falling through.)
    if (rest.length === 5 && rest[2] === 'attachments' && rest[4] === 'download') {
      if (method !== 'POST') return errorBody(405, 'method not allowed');
      let wanted: string;
      try {
        wanted = decodeURIComponent(rest[3] ?? '');
      } catch {
        return errorBody(404, 'not found');
      }
      const entry = attachmentEntries(deps.filesDir, task.task_id).find((a) => a.name === wanted);
      if (!entry) return errorBody(404, 'not found');
      let minted;
      try {
        minted = mintAttachmentDownloadToken(deps.db, tenant.tenant_id, task.task_id, entry.name);
      } catch (e) {
        return ledgerErrorResponse(e);
      }
      return json({ ok: true, token: minted.token, expires_at: minted.expires_at });
    }

    // GET /tasks/:id/snaps/:eventId — one persisted step snapshot (WP-5).
    // Digits-only eventId IS the traversal guard; the file must exist under
    // the task's own snaps dir.
    if (rest.length === 4 && rest[2] === 'snaps') {
      if (method !== 'GET') return errorBody(405, 'method not allowed');
      if (!/^\d+$/.test(rest[3] ?? '')) return errorBody(404, 'not found');
      const snapPath = join(deps.filesDir, task.task_id, 'snaps', `snap-${rest[3]}.jpg`);
      if (!existsSync(snapPath)) return errorBody(404, 'not found');
      return { status: 200, body: null, file: { path: snapPath, contentType: 'image/jpeg' } };
    }

    // POST /tasks/:id/inputs/:requestId
    if (rest.length === 4 && rest[2] === 'inputs' && method === 'POST') {
      return answerHandler(req, tenant, task, rest[3]);
    }

    // POST /tasks/:id/cancel
    if (rest.length === 3 && rest[2] === 'cancel' && method === 'POST') {
      // Follow-ups v2 (D1): cancelling a waiting follow-up removes ONLY its
      // own item — never a purge that could reach the run it waits behind.
      const fu = deps.followups !== undefined ? getFollowup(deps.db, tenant.tenant_id, task.task_id) : undefined;
      if (fu !== undefined && deps.followups !== undefined
        && ['new', 'deciding', 'decided', 'queued', 'redirect_waiting'].includes(fu.state)) {
        const out = await deps.followups.act(tenant.tenant_id, task.task_id, {
          actionId: `cancel-${task.task_id}`,
          action: 'remove',
        });
        kickEngine();
        if (!out.ok) return { status: out.status, body: { ok: false, error: out.error, ...(out.followup ? { followup: out.followup } : {}) } };
        return json({ ok: true, state: 'cancelled', stop_requested: false, ...(out.followup ? { followup: out.followup } : {}) });
      }
      // 2026-10-29 stop control: a `done` turn whose detached background run
      // is still live may be cancelled — that flip IS the stop request, and
      // orchestration-turn-close kills the run's pid on its next pass (≤5 min,
      // gated on the registry's own live flag). A `done` turn with NO live run
      // stays refused: a settled answer is history. The kill never rides the
      // row's historical worker identity — a done row's identity is history —
      // so no cancel verb is appended for this case; only the registry-gated
      // pid kill acts.
      const preCancelState = task.state;
      const doneWithLiveRun = preCancelState === 'done'
        ? (await liveBackgroundTaskIds()).has(task.task_id)
        : false;
      try {
        transitionTask(deps.db, tenant.tenant_id, task.task_id, 'cancelled', {
          eventKind: 'task.cancelled',
          eventPayload: { by: 'operator', ...(doneWithLiveRun ? { stop_background_run: true } : {}) },
          ...(doneWithLiveRun ? { allowDoneWithLiveRun: true } : {}),
        });
      } catch (e) {
        return ledgerErrorResponse(e);
      }
      // The ledger flip has landed and must stay visible: a failed or
      // impossible stop degrades to stop_requested:false, never to a 500.
      const stopRequested = doneWithLiveRun || await appendCancelEntry(tenant.tenant_id, task);
      // Phase B: a WAITING message has no worker to stop, but it may hold a
      // queued lane row — a purge-only verb removes it (never a kill).
      if (!stopRequested) await appendPurgeEntry(tenant.tenant_id, task);
      return json({ ok: true, state: 'cancelled', stop_requested: stopRequested });
    }

    // POST /tasks/:id/redirect (phase B, "Start now instead"): a WAITING
    // message starts now as a redirect of the running work.
    if (rest.length === 3 && rest[2] === 'redirect' && method === 'POST') {
      return redirectWaitingHandler(tenant, task);
    }

    // POST /tasks/:id/reroute
    if (rest.length === 3 && rest[2] === 'reroute' && method === 'POST') {
      return rerouteHandler(req, tenant, task);
    }

    // POST /tasks/:id/retranscribe — re-run a transcribe_failed voice task's
    // SAVED recording through transcription instead of forcing a re-record.
    if (rest.length === 3 && rest[2] === 'retranscribe' && method === 'POST') {
      return retranscribeHandler(tenant, task);
    }

    return errorBody(404, 'not found');
  };

  return Object.assign(handle, {
    startWaitingNow: async (tenantId: string, taskId: string): Promise<ApiResponse> => {
      const task = getTask(deps.db, tenantId, taskId);
      if (!task) return errorBody(404, 'task not found');
      return redirectWaitingHandler({ tenant_id: tenantId }, task);
    },
  });

  // --- handlers (closures over deps) ---------------------------------------

  function ledgerErrorResponse(e: unknown): ApiResponse {
    if (e instanceof LedgerError) return errorBody(statusForLedgerError(e), e.message);
    throw e;
  }

  /** POST /tasks/:id/retranscribe: re-run a transcribe_failed voice task's
   *  SAVED recording through transcription. Qualification: source voice, state
   *  exactly `transcribe_failed`, and a recording still on file — anything
   *  else is the route's standard 409 error shape with no mint. The mint
   *  itself is pa's own recovery shape (mintRetranscribeTask): a retryOf
   *  successor carrying the original request text and audio, born
   *  `transcribing` so the shared transcription drain picks it up; its
   *  createTask retried_by stamp is the atomic idempotency boundary, so a
   *  second call for the same predecessor refuses with no second successor. */
  async function retranscribeHandler(
    tenant: { tenant_id: string },
    task: TaskRow
  ): Promise<ApiResponse> {
    if (task.source !== 'voice') return errorBody(409, 'task has no recording to retranscribe');
    if (task.state !== 'transcribe_failed') return errorBody(409, 'task is not transcribe_failed');
    if (findAudioFile(deps.filesDir, task.task_id) === undefined) {
      return errorBody(409, 'no recording on file');
    }
    let minted: { minted: true; taskId: string } | { minted: false; reason: string };
    try {
      minted = await paRetranscribeDrainModule().mintRetranscribeTask(
        { task_id: task.task_id, tenant_id: tenant.tenant_id },
        {
          ledgerPath: ledgerPathOf(deps.db),
          queuePath: deps.routeQueuePath,
          inboxTopic: deps.config.inboxTopic,
          filesRoot: deps.filesDir,
        },
        deps.repoRoot
      );
    } catch {
      // The lazy pa/dist require (or an unexpected mint fault) is fail-open:
      // a plain-language 503, never an import crash.
      return errorBody(503, 'retranscribe unavailable');
    }
    if (!minted.minted) return errorBody(409, `retranscribe refused: ${minted.reason}`);
    return json({ ok: true, task_id: minted.taskId, state: 'transcribing', retry_of: task.task_id });
  }

  /** The `kind:"cancel"` verb entry for a task with worker identity — shared
   *  by POST /tasks/:id/cancel and the v14 thread cancel. Returns whether a
   *  stop was requested; a failed or impossible append is false, never a throw
   *  (the ledger flip has already landed). */
  async function appendCancelEntry(tenantId: string, task: TaskRow): Promise<boolean> {
    const target = task.routed_to ? splitTopicKey(task.routed_to) : null;
    const resource = (task.worker_resource ?? '').trim();
    const dispatchId = (task.worker_dispatch_id ?? '').trim();
    if (resource === '' || !target) return false;
    try {
      await appendRouteEntry(deps.routeQueuePath, {
        taskId: task.task_id,
        tenantId,
        chatId: target.chatId,
        threadId: target.threadId,
        text: `[Voice inbox task ${task.task_id} cancelled by the operator]`,
        kind: 'cancel',
        workerResource: resource,
        ...(dispatchId !== '' ? { workerDispatchId: dispatchId } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Phase B: a `kind:"cancel"` verb with NO worker identity for a task on
   *  a pwa lane (chat 0) — the channel engine's handlePwaThreadCancel purges the
   *  task's queued records, never kills. A Telegram-routed task needs none:
   *  the bot drain drops a terminal task's held line. Never throws. */
  async function appendPurgeEntry(tenantId: string, task: TaskRow): Promise<boolean> {
    const target = task.routed_to ? splitTopicKey(task.routed_to) : null;
    if (!target || target.chatId !== 0) return false;
    try {
      await appendRouteEntry(deps.routeQueuePath, {
        taskId: task.task_id,
        tenantId,
        chatId: target.chatId,
        threadId: target.threadId,
        text: `[Voice inbox task ${task.task_id} cancelled by the operator]`,
        kind: 'cancel',
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Verify F2 (bulk-redirect verify, 2026-12-07): a follow-up row still at
   *  `new`/`deciding` is an UNDECIDED draft the operator never sent — the
   *  create path registers it and the engine holds it for the decision. The
   *  bulk-redirect fold never cancels one. Read through the TABLE, not the
   *  engine wiring — the draft's undecidedness is ledger state, not engine
   *  state. */
  function isUndecidedFollowupDraft(tenantId: string, m: TaskRow): boolean {
    const fu = getFollowup(deps.db, tenantId, m.task_id);
    return fu !== undefined && (fu.state === 'new' || fu.state === 'deciding');
  }

  /** POST /tasks/:id/redirect (phase B, §5.1 "Start now instead"): a WAITING
   *  message (§2.3) starts now. A NEW task in the same conversation carries
   *  its words, recording and attachments as an interrupt steer (the steer
   *  path decides the rest); the waiting task ends cancelled with
   *  started_instead_as (V5/V14) and its queued lane row is purged. */
  async function redirectWaitingHandler(tenant: { tenant_id: string }, waiting: TaskRow): Promise<ApiResponse> {
    const isWaiting =
      isWaitingTaskState(waiting.state, taskStatusInputsFor(deps.db, tenant.tenant_id, [waiting.task_id]).get(waiting.task_id)?.waiting);
    if (!isWaiting || (waiting.source !== 'voice' && waiting.source !== 'text')) {
      return errorBody(409, 'only a waiting message can start now instead');
    }
    // Bulk redirect (operator ruling 2026-12-07): "Redirect should redirect
    // everything above it and including itself" — the still-unresolved prompts
    // ABOVE the clicked one in this conversation fold into the redirect. The
    // scan runs BEFORE the carrier exists (a created_at tie between the new
    // task and the clicked prompt must never classify the carrier as above
    // itself). "Above" = created before the clicked prompt (created_at,
    // task_id tie-break). Live work keeps today's behavior: a RUNNING or
    // TRANSCRIBING sibling is never killed. An awaiting_input sibling folds
    // only when this redirect is not chase-shaped — the WP-3 rule
    // task_steer.py applies to its own awaiting sweep (a status chase never
    // cancels a parked ask).
    const chaseShaped = isStatusChaseText(waiting.request_text);
    // Verify F2 (bulk-redirect verify, 2026-12-07): a follow-up row still at
    // new/deciding is an UNDECIDED draft — the create path holds it for the
    // operator's decision and the operator never sent it. The fold never
    // cancels it. Verify F5: a sibling whose run is PHYSICALLY live (the
    // async-work registry names its task) keeps producing — a ledger flip to
    // cancelled would drop its output and the purge verb would kill its
    // thread, so it is treated exactly like a running sibling. Round-2 B: a
    // registry FAULT fails toward NOT cancelling — the fold skips every above
    // sibling this request (loud), never off a silent empty read.
    const liveRuns = await liveBackgroundTaskIdsStrict();
    const unresolvedAbove = listConversationTasks(deps.db, tenant.tenant_id, waiting.conversation_id).filter(
      (m) =>
        m.task_id !== waiting.task_id &&
        !TERMINAL_TASK_STATES.has(m.state) &&
        m.state !== 'running' &&
        m.state !== 'transcribing' &&
        !(m.state === 'awaiting_input' && chaseShaped) &&
        !isUndecidedFollowupDraft(tenant.tenant_id, m) &&
        (m.created_at < waiting.created_at ||
          (m.created_at === waiting.created_at && m.task_id < waiting.task_id))
    );
    let above: TaskRow[];
    if (liveRuns === null) {
      console.warn(
        `[bulk-redirect] live-run registry read failed; folding nothing above ${waiting.task_id} this request`
      );
      above = [];
    } else {
      above = unresolvedAbove.filter((m) => !liveRuns.has(m.task_id));
    }
    // Carry-the-text ruling (operator, 2026-12-07): the carrier's request text
    // ABSORBS every folded prompt's words — oldest first, then the clicked
    // prompt's own — under the ONE batch header, so the new turn answers them
    // all together. A voice row contributes its transcript (the actual words);
    // a still-transcribing row contributes nothing (its placeholder is not
    // words). The folded rows keep their own request_text as the record —
    // absorption is into what the worker is TOLD, never a rewrite of the
    // cancelled rows.
    const absorbedTexts = above
      .map((m) => {
        if (m.source !== 'voice') return m.request_text;
        if (m.transcript !== null && m.transcript.trim() !== '') return m.transcript;
        return m.request_text === VOICE_TRANSCRIBING_PLACEHOLDER ? '' : m.request_text;
      })
      .filter((t) => t.trim() !== '');
    const carrierRequestText =
      absorbedTexts.length === 0
        ? waiting.request_text
        : `${redirectBatchHeader(absorbedTexts.length + 1)}\n\n${[
            ...absorbedTexts,
            waiting.request_text,
          ].join('\n\n')}`;
    const feedbackAbout = waiting.feedback_about ?? undefined;
    let task: TaskRow;
    try {
      task = createTask(deps.db, tenant.tenant_id, {
        source: waiting.source,
        requestText: carrierRequestText,
        ...(waiting.source === 'voice' && waiting.transcript !== null ? { transcript: waiting.transcript } : {}),
        conversationId: waiting.conversation_id,
        steerMode: 'interrupt',
        ...(feedbackAbout !== undefined ? { feedbackAbout } : {}),
        ...(waiting.surface !== null ? { surface: waiting.surface } : {}),
        // A conversation is one line of work: the waiting task's words start
        // now WITHOUT supersede-cancelling the conversation's awaiting sibling
        // (the landing supersedes, task_steer.py).
        supersedeAtJoin: false,
      });
    } catch (e) {
      return ledgerErrorResponse(e);
    }
    // The recording rides along for playback only (the transcript is the
    // request); a copy failure costs playback, never the redirect.
    const sourceAudio = waiting.source === 'voice' ? findAudioFile(deps.filesDir, waiting.task_id) : undefined;
    if (sourceAudio !== undefined) {
      const ext = extname(sourceAudio.path) || '.webm';
      const tmpPath = join(deps.filesDir, `tmp-${randomUUID()}.${ext.replace(/^\./, '')}`);
      try {
        mkdirSync(join(deps.filesDir, task.task_id), { recursive: true });
        copyFileSync(sourceAudio.path, tmpPath);
        renameSync(tmpPath, join(deps.filesDir, task.task_id, `audio${ext}`));
      } catch {
        try { rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
      }
    }
    const storedAttachmentPaths: string[] = [];
    const names = retryAttachmentNames(waiting.task_id);
    if (names.length > 0) {
      const taskDir = join(deps.filesDir, task.task_id);
      let tmpPath: string | undefined;
      try {
        mkdirSync(taskDir, { recursive: true });
        for (const name of names) {
          const finalPath = join(taskDir, name);
          tmpPath = join(deps.filesDir, `tmp-${randomUUID()}.attach`);
          copyFileSync(join(deps.filesDir, waiting.task_id, name), tmpPath);
          renameSync(tmpPath, finalPath);
          tmpPath = undefined;
          storedAttachmentPaths.push(finalPath.replace(/\\/g, '/'));
        }
      } catch {
        if (tmpPath !== undefined) {
          try { rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
        }
        markRetryStorageFailed(tenant.tenant_id, task, 'attachment storage failed');
        return errorBody(500, 'could not copy the attachments');
      }
    }
    // Round-2 A: a folded sibling's attachments ride to the carrier too — its
    // words are absorbed, so its files must be servable. A name the carrier
    // dir already holds keeps BOTH, the sibling copy prefixed with its task
    // id. Best-effort per file: a copy that cannot land costs the carrier
    // that file, never the redirect (the sibling's own row keeps its copy).
    if (above.length > 0) {
      const taskDir = join(deps.filesDir, task.task_id);
      try { mkdirSync(taskDir, { recursive: true }); } catch { /* handled per copy */ }
      for (const sibling of above) {
        for (const name of retryAttachmentNames(sibling.task_id)) {
          const finalName = existsSync(join(taskDir, name)) ? `${sibling.task_id}-${name}` : name;
          const tmpPath = join(deps.filesDir, `tmp-${randomUUID()}.attach`);
          try {
            copyFileSync(join(deps.filesDir, sibling.task_id, name), tmpPath);
            renameSync(tmpPath, join(taskDir, finalName));
          } catch {
            try { rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
          }
        }
      }
    }
    try {
      transitionTask(deps.db, tenant.tenant_id, waiting.task_id, 'cancelled', {
        eventKind: 'task.cancelled',
        eventSummary: STARTED_INSTEAD_CANCEL_SUMMARY,
        eventPayload: { by: 'operator', started_instead_as: task.task_id },
      });
    } catch (e) {
      return ledgerErrorResponse(e);
    }
    // The fold: every above-prompt ends cancelled with the SAME
    // started_instead_as evidence as the clicked one, so the PWA fold covers
    // it. Best-effort per sibling: one refusing transition (a sibling that
    // moved meanwhile) skips that sibling, it never fails the redirect.
    // Round-2 B: liveness is RE-CHECKED per sibling right before its cancel —
    // a lane thread that started inside the create/copy window is skipped
    // (its words may already be absorbed; a duplicate answer is acceptable, a
    // dropped run is not) — and a mid-fold registry fault STOPS the fold
    // (fail toward not cancelling).
    const foldedRows: TaskRow[] = [];
    for (const sibling of above) {
      const liveNow = await liveBackgroundTaskIdsStrict();
      if (liveNow === null) {
        console.warn(
          `[bulk-redirect] live-run registry read failed mid-fold; stopping the fold of ${waiting.task_id}`
        );
        break;
      }
      if (liveNow.has(sibling.task_id)) continue;
      try {
        transitionTask(deps.db, tenant.tenant_id, sibling.task_id, 'cancelled', {
          eventKind: 'task.cancelled',
          eventSummary: STARTED_INSTEAD_CANCEL_SUMMARY,
          eventPayload: { by: 'operator', started_instead_as: task.task_id },
        });
      } catch {
        continue;
      }
      foldedRows.push(sibling);
    }
    await appendPurgeEntry(tenant.tenant_id, waiting);
    for (const foldedRow of foldedRows) await appendPurgeEntry(tenant.tenant_id, foldedRow);
    let enqueued: 'queued' | 'queue-failed' | 'invalid-inbox';
    try {
      enqueued = await enqueueInboxEntry(tenant.tenant_id, task, { audioPath: undefined });
    } catch (e) {
      return ledgerErrorResponse(e);
    }
    if (enqueued === 'invalid-inbox') return errorBody(500, 'configured inbox topic is invalid');
    return json({
      ok: true,
      task_id: task.task_id,
      state: task.state,
      conversation_id: task.conversation_id,
      steer_mode: 'interrupt',
      steer_target: steerTarget(deps.db, tenant.tenant_id, task.conversation_id),
      steer_outcome: STEER_OUTCOME_PENDING,
      replaces: waiting.task_id,
      // Conditional presence (the share/router_* convention): the ids of the
      // above-queue prompts this redirect folded in, oldest first. Absent
      // when the queue above was empty.
      ...(foldedRows.length > 0 ? { folded: foldedRows.map((r) => r.task_id) } : {}),
    });
  }

  /**
   * The create pipeline's tail, shared by POST /tasks and the v14 thread
   * Retry: append the inbox route entry (§6/§7), whose text is the placement
   * marker (buildInboxRouteMarkerText). The route drain's gate places the task
   * through pa's placement action (unified routing brain phase E); no routing
   * worker reads this entry. A lost append on a voice task writes the AI-239
   * non-terminal infra marker; a text task stays `received` for the fallback.
   * 'invalid-inbox' = the configured inbox topic does not parse (nothing
   * queued). A LedgerError from the infra-marker write propagates to the
   * caller.
   */
  async function enqueueInboxEntry(
    tenantId: string,
    task: TaskRow,
    input: { audioPath: string | undefined }
  ): Promise<'queued' | 'queue-failed' | 'invalid-inbox'> {
    const inbox = splitTopicKey(deps.config.inboxTopic);
    if (!inbox) return 'invalid-inbox';
    // Member dispatch suspension (member-tenant leak-fence WP-1): with the
    // operator's containment env SET, a MEMBER tenant's task is closed here
    // — before the route append, so nothing is ever dispatched — and the
    // member gets the pinned notice as its answer. This choke point sits
    // ahead of ALL FOUR ingress call sites (create / retry / clone / text).
    // Role fails CLOSED: a tenants-table fault under the env reads 'member',
    // so operator tasks pause too in that window (availability hit, leak-safe
    // direction) — loud-warned below. Env absent or operator role:
    // byte-identical to HEAD.
    if (
      process.env.PA_MEMBER_DISPATCH_SUSPENDED === '1' &&
      tenantRoleCached(deps.db, tenantId) === 'member'
    ) {
      const ledgerRow = getTenant(deps.db, tenantId);
      if (ledgerRow?.role === 'operator') {
        console.warn(
          `[member-dispatch-suspension] tenant ${tenantId} reads role='operator' from the ledger but resolved 'member' (fail-closed) — pausing its task anyway (availability hit, leak-safe direction)`
        );
      }
      transitionTask(deps.db, tenantId, task.task_id, 'done', {
        eventKind: 'task.completed',
        eventSummary: 'Dispatch paused for this account',
        eventPayload: { by: 'member-dispatch-suspension' },
        resultSummary: MEMBER_DISPATCH_SUSPENDED_NOTICE,
        allowDispatchSuspended: true,
      });
      return 'queued';
    }
    try {
      await appendRouteEntry(deps.routeQueuePath, {
        taskId: task.task_id,
        tenantId,
        chatId: inbox.chatId,
        threadId: inbox.threadId,
        text: buildInboxRouteMarkerText(task.task_id),
      });
      return 'queued';
    } catch {
      // The task exists in the ledger; a lost queue append must be VISIBLE
      // (§1.9). AI-239: for a voice task the audio is already on disk and the
      // queue write is pure infrastructure — this is recoverable, not a dead
      // recording. It gets a NON-TERMINAL infra marker (a task.failed event
      // with code 'infra' and NO state change — the same marker the
      // deterministic fallback writes for transcription-infra failures) and
      // stays `transcribing`; the voice-inbox-fallback job then transcribes it
      // and routes the result, re-creating the queue entry — the same
      // recovery a text task already gets by staying `received`. If the
      // fallback is disabled the marker still records the failure in the
      // task's event log instead of a silent loss.
      if (input.audioPath !== undefined) {
        appendEvent(deps.db, tenantId, task.task_id, 'task.failed', {
          payload: { reason: 'route queue write failed', code: 'infra' },
        });
      }
      return 'queue-failed';
    }
  }

  async function createTaskHandler(req: ApiRequest, tenant: { tenant_id: string }): Promise<ApiResponse> {
    const ctype = contentTypeOf(req.headers) ?? '';
    let source: 'voice' | 'text';
    let requestText: string;
    let audio: MultipartPart | undefined;
    let fileParts: MultipartPart[] = [];
    let continuesId: string | undefined;
    let steerRaw: string | undefined;
    let steerMode: 'queue' | 'interrupt' | 'auto' | undefined;
    // Follow-ups v2: `intent` (auto | queue | redirect | ask | answer).
    let intentRaw: string | undefined;
    // routing-brain-owns-dispatch §0.4 (2026-10-19): the sending shell's
    // version — the operator-pick gate below reads it; an invalid value is
    // ignored (degrade, never a 400).
    let shellRaw: string | undefined;
    let feedbackAbout: string | undefined;
    // Conversation forks (schema v30, 2026-12-07): the parent conversation and
    // the operator's title for the fork.
    let forkOf: string | undefined;
    let forkTitle: string | undefined;
    // P6: the client's layout hint. `surfaceRaw` holds whatever arrived on
    // either body shape; `surface` holds it only after the allowlist below.
    let surfaceRaw: string | undefined;
    let surface: 'phone' | 'desktop' | undefined;
    // Device metadata (schema v19, 2026-09-30): validate-and-degrade — a
    // field that arrives malformed is stored NULL, never a 400.
    let deviceOs: string | undefined;
    let deviceInstall: 'app' | 'browser' | undefined;
    let deviceTimezone: string | undefined;
    let deviceLocale: string | undefined;
    // v23 create idempotency (audit-fix wave AF-04): the client's key for
    // this send. Validate-and-degrade: an invalid value is ignored (no dedup
    // for that send), never a 400.
    let clientRequestId: string | undefined;
    // prompt-model-steering WP2 (§2.3, 2026-12-06): the per-prompt model pick
    // — the RAW value as it arrived (body field or multipart value part);
    // `modelSelectText` holds it only after the shared validate-and-degrade
    // gate below.
    let modelSelectRaw: unknown;
    let modelSelectText: string | undefined;

    if (ctype.includes('multipart/form-data')) {
      const parts = parseMultipart(req.body, ctype);
      if (!parts) return errorBody(400, 'multipart body must carry an "audio" file part');
      // Strict part naming (task attachments, 2026-09-13): "audio" = the
      // recording, "files" (with filename) = attachments, "text" = typed text,
      // continues/steer/feedback_about as today. A file part with any other
      // name is a client bug — the old loose any-file-part fallback would
      // misread a screenshot as audio. POST /tasks ONLY: the file-kind ANSWER
      // handler keeps its own loose first-file-part rule by design.
      const strayFilePart = parts.find(
        (p) => p.filename !== undefined && p.data.length > 0 && p.name !== 'audio' && p.name !== 'files'
      );
      if (strayFilePart) return errorBody(400, `unexpected file part "${strayFilePart.name}"`);
      const foundAudio = parts.find((p) => p.name === 'audio' && p.data.length > 0);
      fileParts = parts.filter((p) => p.name === 'files' && p.filename !== undefined && p.data.length > 0);
      let textPart: string | undefined;
      const textValue = parts.find((p) => p.name === 'text')?.data.toString('utf8');
      if (textValue !== undefined) textPart = textValue;
      // Text cap is opt-in (2026-09-13): unset/0 = no limit; only `length < 1`
      // always rejects. N interpolates the knob when it is set.
      const maxTextChars = deps.config.maxTextChars;
      if (
        textPart !== undefined &&
        (textPart.length < 1 || (maxTextChars !== undefined && textPart.length > maxTextChars))
      ) {
        return errorBody(400, `text must be a string of 1..${maxTextChars ?? 1} chars`);
      }
      if (!foundAudio && fileParts.length === 0 && textPart === undefined) {
        return errorBody(400, 'multipart body must carry an "audio" file part');
      }
      if (foundAudio) {
        // AI-223 floor (junk-recordings, still defaulted) + the §4 upload cap,
        // now OPT-IN (2026-09-13): unset = no limit. Both gate only the audio part.
        const minAudioBytes = deps.config.minAudioBytes ?? CONFIG_DEFAULTS.minAudioBytes;
        if (foundAudio.data.length < minAudioBytes) {
          return errorBody(400, 'recording too short');
        }
        if (
          deps.config.maxUploadMb !== undefined &&
          foundAudio.data.length > deps.config.maxUploadMb * 1024 * 1024
        ) {
          return errorBody(413, `audio upload exceeds max_upload_mb (${deps.config.maxUploadMb})`);
        }
      }
      // Attachment caps — OPT-IN (2026-09-13): enforced only when the knob is
      // set, and all rejected BEFORE the row exists (no task, no event, no
      // files). Order: count, per-file, total.
      if (deps.config.maxTaskAttachments !== undefined && fileParts.length > deps.config.maxTaskAttachments) {
        return errorBody(
          400,
          `at most ${deps.config.maxTaskAttachments} attachments per task (max_task_attachments)`
        );
      }
      for (const part of fileParts) {
        if (
          deps.config.maxUploadMb !== undefined &&
          part.data.length > deps.config.maxUploadMb * 1024 * 1024
        ) {
          return errorBody(
            413,
            `attachment "${sanitizeUploadName(part.filename)}" exceeds max_upload_mb (${deps.config.maxUploadMb})`
          );
        }
      }
      if (deps.config.maxAttachmentTotalMb !== undefined) {
        const totalBytes = fileParts.reduce((s, p) => s + p.data.length, 0);
        if (totalBytes > deps.config.maxAttachmentTotalMb * 1024 * 1024) {
          return errorBody(
            413,
            `attachments exceed max_attachment_total_mb (${deps.config.maxAttachmentTotalMb})`
          );
        }
      }
      // §1.9: uploads are held in memory — the row is created FIRST, so every
      // storage failure is a VISIBLE transition instead of a silent error.
      source = foundAudio ? 'voice' : 'text';
      // Voice with caption: a text part riding WITH the audio is the operator's
      // typed words for the same message — never discarded. request_text carries
      // the caption until the transcript write-back appends the spoken words
      // after it (scripts/task_transcribe.py — keep the placeholder literal twin).
      requestText = foundAudio
        ? (textPart !== undefined && textPart.trim().length > 0
            ? textPart
            : VOICE_TRANSCRIBING_PLACEHOLDER)
        : (textPart ?? ATTACHMENTS_PLACEHOLDER);
      audio = foundAudio;
      const continuesPart = parts.find((p) => p.name === 'continues');
      if (continuesPart) {
        const value = continuesPart.data.toString('utf8').trim();
        if (value.length > 0) continuesId = value;
      }
      const steerPart = parts.find((p) => p.name === 'steer');
      if (steerPart) {
        const value = steerPart.data.toString('utf8').trim();
        if (value.length > 0) steerRaw = value;
      }
      // Follow-ups v2: the operator's pick for a message into busy work.
      const intentPart = parts.find((p) => p.name === 'intent');
      if (intentPart) {
        const value = intentPart.data.toString('utf8').trim();
        if (value.length > 0) intentRaw = value;
      }
      // §0.4: the shell version part — steer's twin allowlist applies in the
      // gate below (/^v\d+$/ else ignored).
      const shellPart = parts.find((p) => p.name === 'shell');
      if (shellPart) {
        const value = shellPart.data.toString('utf8').trim();
        if (value.length > 0) shellRaw = value;
      }
      const feedbackPart = parts.find((p) => p.name === 'feedback_about');
      if (feedbackPart) {
        const value = feedbackPart.data.toString('utf8').trim();
        if (value.length > 0) feedbackAbout = value;
      }
      const forkOfPart = parts.find((p) => p.name === 'fork_of');
      if (forkOfPart) {
        const value = forkOfPart.data.toString('utf8').trim();
        if (value.length > 0) forkOf = value;
      }
      const forkTitlePart = parts.find((p) => p.name === 'fork_title');
      if (forkTitlePart) forkTitle = forkTitlePart.data.toString('utf8');
      // P6: a plain value part, not a file part — the strayFilePart check
      // above only rejects unexpected FILE parts, so an older shell that
      // sends no surface part is still a valid request.
      const surfacePart = parts.find((p) => p.name === 'surface');
      if (surfacePart) {
        const value = surfacePart.data.toString('utf8').trim();
        if (value.length > 0) surfaceRaw = value;
      }
      const deviceOsPart = parts.find((p) => p.name === 'device_os');
      if (deviceOsPart) {
        const value = deviceOsPart.data.toString('utf8').trim();
        if (DEVICE_OS_PATTERN.test(value)) deviceOs = value;
      }
      const deviceInstallPart = parts.find((p) => p.name === 'device_install');
      if (deviceInstallPart) {
        const value = deviceInstallPart.data.toString('utf8').trim();
        if (value === 'app' || value === 'browser') deviceInstall = value;
      }
      const deviceTimezonePart = parts.find((p) => p.name === 'device_timezone');
      if (deviceTimezonePart) {
        const value = deviceTimezonePart.data.toString('utf8').trim();
        if (DEVICE_TIMEZONE_PATTERN.test(value)) deviceTimezone = value;
      }
      const deviceLocalePart = parts.find((p) => p.name === 'device_locale');
      if (deviceLocalePart) {
        const value = deviceLocalePart.data.toString('utf8').trim();
        if (DEVICE_LOCALE_PATTERN.test(value)) deviceLocale = value;
      }
      const clientRequestPart = parts.find((p) => p.name === 'client_request_id');
      if (clientRequestPart) {
        const value = clientRequestPart.data.toString('utf8').trim();
        if (CLIENT_REQUEST_ID_PATTERN.test(value)) clientRequestId = value;
      }
      // §2.3: the per-prompt pick rides as a JSON-string value part (a plain
      // value part, not a file part — the strayFilePart check above only
      // rejects unexpected FILE parts).
      const modelSelectPart = parts.find((p) => p.name === 'model_select');
      if (modelSelectPart) {
        const value = modelSelectPart.data.toString('utf8').trim();
        if (value.length > 0) modelSelectRaw = value;
      }
    } else {
      const body = asObject(req.body);
      if (!body) return errorBody(400, 'invalid json');
      const text = body['text'];
      // Same opt-in text cap as the multipart text part (2026-09-13).
      const maxTextChars = deps.config.maxTextChars;
      if (
        typeof text !== 'string' ||
        text.length < 1 ||
        (maxTextChars !== undefined && text.length > maxTextChars)
      ) {
        return errorBody(400, `text must be a string of 1..${maxTextChars ?? 1} chars`);
      }
      source = 'text';
      requestText = text;
      const continues = body['continues'];
      if (continues !== undefined) {
        if (typeof continues !== 'string' || continues.length < 1) {
          return errorBody(400, 'continues must be a non-empty string when present');
        }
        continuesId = continues;
      }
      const steer = body['steer'];
      if (steer !== undefined) {
        steerRaw = typeof steer === 'string' ? steer : String(steer);
      }
      const intent = body['intent'];
      if (intent !== undefined && intent !== null && intent !== '') {
        intentRaw = typeof intent === 'string' ? intent : String(intent);
      }
      // §0.4: the shell version field, stringified like `steer` so a
      // non-string degrades through the same allowlist instead of 400ing.
      const shell = body['shell'];
      if (shell !== undefined) {
        shellRaw = typeof shell === 'string' ? shell : String(shell);
      }
      const feedbackAboutRaw = body['feedback_about'];
      if (feedbackAboutRaw !== undefined && feedbackAboutRaw !== null && feedbackAboutRaw !== '') {
        if (typeof feedbackAboutRaw !== 'string') {
          return errorBody(400, 'feedback_about must be a "vi-<12 hex>" task or conversation id');
        }
        feedbackAbout = feedbackAboutRaw;
      }
      const forkOfRaw = body['fork_of'];
      if (forkOfRaw !== undefined && forkOfRaw !== null && forkOfRaw !== '') {
        if (typeof forkOfRaw !== 'string') {
          return errorBody(400, 'fork_of must be a "vi-<12 hex>" conversation id');
        }
        forkOf = forkOfRaw;
      }
      const forkTitleRaw = body['fork_title'];
      if (forkTitleRaw !== undefined && forkTitleRaw !== null) {
        if (typeof forkTitleRaw !== 'string') {
          return errorBody(400, 'fork_title must be text of 1 to 60 characters');
        }
        forkTitle = forkTitleRaw;
      }
      const surfaceValue = body['surface'];
      if (surfaceValue !== undefined && surfaceValue !== null && surfaceValue !== '') {
        // Stringified like `steer` above, so a non-string reaches the SAME
        // allowlist message instead of a shape message — one error text for
        // one field.
        surfaceRaw = typeof surfaceValue === 'string' ? surfaceValue : String(surfaceValue);
      }
      const deviceOsRaw = body['device_os'];
      if (typeof deviceOsRaw === 'string') {
        const value = deviceOsRaw.trim();
        if (DEVICE_OS_PATTERN.test(value)) deviceOs = value;
      }
      const deviceInstallRaw = body['device_install'];
      if (typeof deviceInstallRaw === 'string') {
        const value = deviceInstallRaw.trim();
        if (value === 'app' || value === 'browser') deviceInstall = value;
      }
      const deviceTimezoneRaw = body['device_timezone'];
      if (typeof deviceTimezoneRaw === 'string') {
        const value = deviceTimezoneRaw.trim();
        if (DEVICE_TIMEZONE_PATTERN.test(value)) deviceTimezone = value;
      }
      const deviceLocaleRaw = body['device_locale'];
      if (typeof deviceLocaleRaw === 'string') {
        const value = deviceLocaleRaw.trim();
        if (DEVICE_LOCALE_PATTERN.test(value)) deviceLocale = value;
      }
      const clientRequestRaw = body['client_request_id'];
      if (typeof clientRequestRaw === 'string') {
        const value = clientRequestRaw.trim();
        if (CLIENT_REQUEST_ID_PATTERN.test(value)) clientRequestId = value;
      }
      // §2.3: the per-prompt pick as a JSON object body field.
      modelSelectRaw = body['model_select'];
    }

    if (feedbackAbout !== undefined && !/^vi-[0-9a-f]{12}$/.test(feedbackAbout)) {
      return errorBody(400, 'feedback_about must be a "vi-<12 hex>" task or conversation id');
    }
    if (feedbackAbout !== undefined && continuesId !== undefined) {
      return errorBody(400, 'feedback_about cannot be combined with continues');
    }

    // prompt-model-steering WP2 (§2.3): validate-and-degrade the per-prompt
    // pick ONCE, before any row exists — an invalid value is ignored (the
    // field simply doesn't ride), never a 400.
    modelSelectText = perPromptSelectText(modelSelectRaw);

    // Steer + shell version gate (routing-brain-owns-dispatch §0.4,
    // 2026-10-19): 'auto' = the client did not pick — the routing brain
    // settles the mode in the drain's steer pass. 'queue'/'interrupt' are an
    // OPERATOR pick only when the send carries a valid `shell` version field
    // (the `/^v\d+$/` allowlist — steer's twin, invalid ignored, never a
    // 400): an old shell sending `steer: 'queue'` meant "the then-default
    // queue", so it reads as 'auto' — the safe direction; those devices
    // never pin a mode.
    const shellValid = shellRaw !== undefined && /^v\d+$/.test(shellRaw);
    if (steerRaw !== undefined) {
      if (steerRaw !== 'queue' && steerRaw !== 'interrupt' && steerRaw !== 'auto') {
        return errorBody(400, 'steer must be "auto", "queue" or "interrupt"');
      }
      if (continuesId === undefined) return errorBody(400, 'steer requires continues');
      steerMode = steerRaw === 'auto' || !shellValid ? 'auto' : steerRaw;
    }
    let intent: FollowupRequested | undefined;
    if (intentRaw !== undefined) {
      if (!(FOLLOWUP_REQUESTED as readonly string[]).includes(intentRaw)) {
        return errorBody(400, 'intent must be "auto", "queue", "redirect", "ask" or "answer"');
      }
      if (continuesId === undefined) return errorBody(400, 'intent requires continues');
      intent = intentRaw as FollowupRequested;
    }

    // P6: `surface` is a layout PREFERENCE and never gates content (SPEC
    // §6.3), but it is still allowlisted at the edge — a free-text column
    // would let a future renderer branch on an arbitrary string, which is
    // exactly the content gate the phase forbids. Absent stays undefined and
    // the row stores NULL: that is what every pre-v13 task carries and what
    // the PWA reads as "no preference".
    if (surfaceRaw !== undefined) {
      if (surfaceRaw !== 'phone' && surfaceRaw !== 'desktop') {
        return errorBody(400, 'surface must be "phone" or "desktop"');
      }
      surface = surfaceRaw;
    }

    // §2.5: feedback must reference an existing task/conversation in THIS
    // tenant — same convention as `continues`' parent lookup below.
    if (feedbackAbout !== undefined && !getTask(deps.db, tenant.tenant_id, feedbackAbout)) {
      return errorBody(404, 'not found');
    }

    // Conversation forks (schema v30, 2026-12-07): POST /tasks opens a NEW
    // conversation from an existing one. A fork is never a reply (`continues`)
    // and never a feedback capture, and its parent must be a conversation ROOT
    // of THIS tenant with at least one visible turn. Everything is checked
    // before any row exists.
    if (forkOf !== undefined && !/^vi-[0-9a-f]{12}$/.test(forkOf)) {
      return errorBody(400, 'fork_of must be a "vi-<12 hex>" conversation id');
    }
    if (forkOf !== undefined && (continuesId !== undefined || feedbackAbout !== undefined)) {
      return errorBody(400, 'fork_of cannot be combined with continues or feedback_about');
    }
    if (forkTitle !== undefined && forkOf === undefined) {
      return errorBody(400, 'fork_title requires fork_of');
    }
    if (forkOf !== undefined && (typeof forkTitle !== 'string'
      || forkTitle.trim().length < 1 || forkTitle.trim().length > CONVERSATION_TITLE_MAX)) {
      return errorBody(400, 'fork_title must be text of 1 to 60 characters');
    }
    if (forkOf !== undefined) {
      const parentRoot = getTask(deps.db, tenant.tenant_id, forkOf);
      if (!parentRoot || parentRoot.conversation_id !== forkOf
        || listVisibleConversationTasks(deps.db, tenant.tenant_id, forkOf).length === 0) {
        return errorBody(404, 'not found');
      }
    }

    // §3.2/D2: the explicit "reply into this thread" path — allowed into ANY
    // conversation, terminal included. `continues` names a task id in the
    // target conversation; the new task inherits that conversation (the
    // placement action routes it to that conversation's topic).
    let conversationId: string | undefined;
    if (continuesId !== undefined) {
      const parent = getTask(deps.db, tenant.tenant_id, continuesId);
      if (!parent) return errorBody(404, 'not found');
      conversationId = parent.conversation_id;
      // t-3 (2026-09-18): feedback_about is client-writable only at
      // conversation creation (rejected above when combined with continues),
      // so a turn 2+ task would otherwise carry NULL and drop the "this
      // thread is feedback about X" marker the root turn set. Inherit the
      // conversation root's stored value — never overrides an explicit
      // client value, which the 400 above already guarantees is absent here.
      const root = getTask(deps.db, tenant.tenant_id, conversationId);
      feedbackAbout = root?.feedback_about ?? undefined;
    }

    // A repeat of a send this server already committed (the client lost the
    // response and retried) returns the task that send created and writes
    // nothing: no second row, no audio or attachment write, no route entry.
    // The lookup and createTask below run with no await between them, so no
    // same-process create can interleave; task_client_requests' unique index
    // refuses any other duplicate.
    if (clientRequestId !== undefined) {
      const prior = findTaskByClientRequestId(deps.db, tenant.tenant_id, clientRequestId);
      if (prior !== undefined) {
        return json({
          ok: true,
          task_id: prior.task_id,
          state: prior.state,
          conversation_id: prior.conversation_id,
          ...(steerMode === undefined
            ? {}
            : {
                steer_mode: steerMode,
                steer_target: steerTarget(deps.db, tenant.tenant_id, prior.conversation_id),
                steer_outcome: STEER_OUTCOME_PENDING,
              }),
        });
      }
    }

    // Follow-ups v2 (2026-11-15): a message into a BUSY pwa conversation is a
    // follow-up — decided once (the operator's pick, else the routing brain)
    // and acted on by the follow-up engine. It never supersede-cancels a task
    // waiting on the operator at create (D2), carries no steer_mode, and is
    // never queued for placement.
    const followupEngine = deps.followups;
    let followupRequested: FollowupRequested | undefined;
    if (followupEngine !== undefined && conversationId !== undefined && feedbackAbout === undefined
      && isPwaConversation(tenant.tenant_id, conversationId)
      && conversationIsBusy(deps.db, tenant.tenant_id, conversationId)) {
      followupRequested = intent
        ?? (steerMode === 'queue' ? 'queue' : steerMode === 'interrupt' ? 'redirect' : 'auto');
    }

    let task: TaskRow;
    try {
      const steer = followupRequested === undefined ? steerMode : undefined;
      task = createTask(
        deps.db,
        tenant.tenant_id,
        source === 'voice'
          ? { source, requestText, initialState: 'transcribing', conversationId, steerMode: steer, feedbackAbout, surface, deviceOs, deviceInstall, deviceTimezone, deviceLocale, clientRequestId, supersedeAtJoin: false, ...(modelSelectText !== undefined ? { manualSelectOverride: modelSelectText } : {}) }
          : { source, requestText, conversationId, steerMode: steer, feedbackAbout, surface, deviceOs, deviceInstall, deviceTimezone, deviceLocale, clientRequestId, supersedeAtJoin: false, ...(modelSelectText !== undefined ? { manualSelectOverride: modelSelectText } : {}) }
      );
    } catch (e) {
      return ledgerErrorResponse(e);
    }
    // prompt-model-steering WP2 (§2.3): on a NEW conversation (no `continues`)
    // a pick ALSO writes conversation_meta.manual_select — through the PUT
    // endpoint's ONE writer (setConversationMeta), never a second writer — so
    // the creation-dialog selector lands as the conversation default while the
    // per-turn snapshot above governs THIS turn either way. Best-effort: a
    // failed meta write cannot un-create the task (the snapshot still governs
    // this turn; only the conversation default is lost), so it degrades, never
    // errors the create.
    if (modelSelectText !== undefined && continuesId === undefined) {
      try {
        setConversationMeta(
          deps.db,
          tenant.tenant_id,
          task.task_id,
          { manualSelect: modelSelectText },
          (deps.now ?? (() => new Date()))().toISOString(),
        );
      } catch {
        /* the conversation-default write is best-effort; the turn's own
           snapshot (manualSelectOverride) is already committed */
      }
    }
    if (forkOf !== undefined) {
      // Schema v30: lineage, the operator's title, the parent's recap and the
      // parent's notes — all before the route entry exists, so routing never
      // sees a fork without its seed. The lineage note carries the parent's
      // full-record lookup line, so every later turn of the fork can read it.
      try {
        const nowDate = (deps.now ?? (() => new Date()))();
        const role = tenantRoleCached(deps.db, tenant.tenant_id);
        const parentTitle = (getConversationMeta(deps.db, tenant.tenant_id, forkOf)?.title ?? '').trim().replace(/"/g, "'");
        seedForkConversation(
          deps.db, tenant.tenant_id, task.task_id,
          { from: forkOf, title: forkTitle as string }, nowDate.toISOString(),
        );
        seedForkNotes(
          deps.db, tenant.tenant_id, forkOf, task.task_id,
          `**Forked from:** ${parentTitle !== '' ? `"${parentTitle}"` : `conversation ${forkOf}`}. `
            + lookupLine(forkOf, ledgerPathOf(deps.db), role, tenant.tenant_id).trim(),
          nowDate,
        );
      } catch (e) {
        return ledgerErrorResponse(e);
      }
    }
    let followupRow: FollowupRow | undefined;
    if (followupRequested !== undefined && followupEngine !== undefined) {
      followupRow = followupEngine.register({
        tenantId: tenant.tenant_id,
        taskId: task.task_id,
        conversationId: task.conversation_id,
        requested: followupRequested,
      });
    }

    // §3.2: a SNAPSHOT of what was recorded — omitted entirely when `steer`
    // was not supplied, so every existing response assertion stays green.
    const steerFields = followupRow !== undefined
      ? { followup: publicFollowup(followupRow) }
      : steerMode === undefined
      ? {}
      : {
          steer_mode: steerMode,
          steer_target: steerTarget(deps.db, tenant.tenant_id, task.conversation_id),
          // Phase B (B-D11): no realizer has run yet — the real outcome lands
          // later as a task.progress marker the app reads on its next tick.
          steer_outcome: STEER_OUTCOME_PENDING,
        };

    // Voice: store the audio under files/<task_id>/, AFTER the row exists.
    // tmp-then-rename — a crash never leaves a partial final file. Any storage
    // failure moves the task VISIBLY to transcribe_failed (§1.9).
    let audioPath: string | undefined;
    if (audio) {
      const ext = fileNameExtension(audio.filename) || '.webm';
      const taskDir = join(deps.filesDir, task.task_id);
      const tmpPath = join(deps.filesDir, `tmp-${randomUUID()}.${ext.replace(/^\./, '')}`);
      audioPath = join(taskDir, `audio${ext}`);
      try {
        mkdirSync(taskDir, { recursive: true });
        writeFileSync(tmpPath, audio.data);
        renameSync(tmpPath, audioPath);
      } catch {
        try { rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
        try {
          transitionTask(deps.db, tenant.tenant_id, task.task_id, 'transcribe_failed', {
            eventKind: 'task.failed',
            eventPayload: { reason: 'audio storage failed' },
          });
        } catch (e) {
          return ledgerErrorResponse(e);
        }
        return json({ ok: true, task_id: task.task_id, state: 'transcribe_failed', conversation_id: task.conversation_id, ...steerFields });
      }
    }

    // Attachments: store each files part under files/<task_id>/, tmp-then-
    // rename, AFTER the row exists (§1.9). A failure moves the task VISIBLY —
    // a voice task to transcribe_failed, a text task to failed with a
    // task.failed event — and the response reports that state, never a 500.
    const storedAttachmentPaths: string[] = [];
    if (fileParts.length > 0) {
      const taskDir = join(deps.filesDir, task.task_id);
      let tmpPath: string | undefined;
      try {
        mkdirSync(taskDir, { recursive: true });
        for (const part of fileParts) {
          const storedName = storedAttachmentName(taskDir, part.filename);
          const finalPath = join(taskDir, storedName);
          tmpPath = join(deps.filesDir, `tmp-${randomUUID()}.attach`);
          writeFileSync(tmpPath, part.data);
          renameSync(tmpPath, finalPath);
          tmpPath = undefined;
          storedAttachmentPaths.push(finalPath.replace(/\\/g, '/'));
        }
      } catch {
        if (tmpPath !== undefined) {
          try { rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
        }
        const failedState = audio !== undefined ? 'transcribe_failed' : 'failed';
        try {
          transitionTask(deps.db, tenant.tenant_id, task.task_id, failedState, {
            eventKind: 'task.failed',
            eventPayload: { reason: 'attachment storage failed' },
          });
        } catch (e) {
          return ledgerErrorResponse(e);
        }
        return json({
          ok: true,
          task_id: task.task_id,
          state: failedState,
          conversation_id: task.conversation_id,
          ...steerFields,
        });
      }
    }

    // Follow-ups v2: the engine owns it from here (no placement entry).
    if (followupRow !== undefined) {
      kickEngine();
      return json({ ok: true, task_id: task.task_id, state: task.state, conversation_id: task.conversation_id, ...steerFields });
    }

    // §6: task creation then appends the route entry (§7) — the shared create
    // pipeline tail (enqueueInboxEntry), which the v14 thread Retry reuses.
    let enqueued: 'queued' | 'queue-failed' | 'invalid-inbox';
    try {
      enqueued = await enqueueInboxEntry(tenant.tenant_id, task, { audioPath });
    } catch (e) {
      return ledgerErrorResponse(e);
    }
    if (enqueued === 'invalid-inbox') return errorBody(500, 'configured inbox topic is invalid');
    return json({ ok: true, task_id: task.task_id, state: task.state, conversation_id: task.conversation_id, ...steerFields });
  }

  /** Follow-ups v2: a conversation on a pwa lane — its placed lane key is
   *  `0_<n>`, or (not placed yet) the inbox topic itself is a pwa lane. */
  function isPwaConversation(tenantId: string, conversationId: string): boolean {
    const tasks = listConversationTasks(deps.db, tenantId, conversationId);
    if (conversationLaneKey(tasks, conversationId) !== undefined) return true;
    if (tasks.some((t) => t.routed_to !== null && t.routed_to !== '')) return false;
    return /^0_\d+$/.test(deps.config.inboxTopic);
  }

  /** POST /followups/:taskId/actions (follow-ups v2): one operator tap —
   *  undo | redirect_now | remove | make {to} | edit {text} | retry —
   *  idempotent by the client's action_id. */
  async function followupActionHandler(req: ApiRequest, tenant: { tenant_id: string }, taskId: string): Promise<ApiResponse> {
    const engine = deps.followups;
    if (engine === undefined) return errorBody(404, 'not found');
    const body = asObject(req.body);
    if (!body) return errorBody(400, 'invalid json');
    const actionId = typeof body['action_id'] === 'string' ? body['action_id'] : '';
    if (!ACTION_ID_RE.test(actionId)) return errorBody(400, 'action_id must be 8..64 url-safe characters');
    const action = body['action'];
    const allowed: readonly FollowupActionName[] = ['undo', 'redirect_now', 'remove', 'make', 'edit', 'retry'];
    if (typeof action !== 'string' || !(allowed as readonly string[]).includes(action)) {
      return errorBody(400, 'action must be undo, redirect_now, remove, make, edit or retry');
    }
    const to = body['to'];
    if (action === 'make' && to !== 'queue' && to !== 'redirect' && to !== 'ask') {
      return errorBody(400, 'to must be queue, redirect or ask');
    }
    const row = getFollowup(deps.db, tenant.tenant_id, taskId);
    if (row === undefined) return errorBody(404, 'not found');
    // "Ask the worker instead" on an answered Ask: the quick answer stays and
    // the question is sent again as After this — a new follow-up task.
    if (action === 'make' && to === 'queue' && row.state === 'answered') {
      const original = getTask(deps.db, tenant.tenant_id, taskId);
      if (original === undefined) return errorBody(404, 'not found');
      let clone: TaskRow;
      try {
        clone = createTask(deps.db, tenant.tenant_id, {
          source: 'text',
          requestText: original.request_text,
          conversationId: original.conversation_id,
          supersedeAtJoin: false,
        });
      } catch (e) {
        return ledgerErrorResponse(e);
      }
      const busy = conversationIsBusy(deps.db, tenant.tenant_id, original.conversation_id, clone.task_id);
      if (busy) {
        const f = engine.register({ tenantId: tenant.tenant_id, taskId: clone.task_id, conversationId: clone.conversation_id, requested: 'queue' });
        kickEngine();
        return json({ ok: true, task_id: clone.task_id, followup: publicFollowup(f) });
      }
      const enqueued = await enqueueInboxEntry(tenant.tenant_id, clone, { audioPath: undefined });
      if (enqueued === 'invalid-inbox') return errorBody(500, 'configured inbox topic is invalid');
      return json({ ok: true, task_id: clone.task_id });
    }
    const out = await engine.act(tenant.tenant_id, taskId, {
      actionId,
      action: action as FollowupActionName,
      ...(typeof to === 'string' ? { to: to as 'queue' | 'redirect' | 'ask' } : {}),
      ...(typeof body['text'] === 'string' ? { text: body['text'] } : {}),
    });
    kickEngine();
    if (!out.ok) return { status: out.status, body: { ok: false, error: out.error, ...(out.followup ? { followup: out.followup } : {}) } };
    return json({ ok: true, ...(out.followup ? { followup: out.followup } : {}), ...(out.task_id ? { task_id: out.task_id } : {}) });
  }

  async function taskDetail(task: TaskRow): Promise<ApiResponse> {
    // §4 oauth plumbing runs on serve: mint a missing auth_url, then answer
    // any request whose minted session has resolved. Both are best-effort.
    await serviceOauth(task);
    const fresh = getTask(deps.db, task.tenant_id, task.task_id) ?? task;
    // AI-246 v2 WP-J: the operator-input record — present only once the
    // operator has an accepted input on this task (key omitted while null,
    // same conditional-presence convention as the live-status route).
    const operatorInputAt = deps.screencastInputStore?.lastInputAt(task.task_id) ?? null;
    return json({
      ok: true,
      task: {
        ...publicTask(fresh),
        // AI-246: routes-derived liveness (the in-memory store, TTL-checked) —
        // not a ledger column.
        live: deps.screencastStore?.has(task.task_id) ?? false,
        ...(operatorInputAt !== null ? { operator_input_at: operatorInputAt } : {}),
        attachments: attachmentEntries(deps.filesDir, task.task_id),
        events: listEvents(deps.db, task.tenant_id, task.task_id).map(publicEvent),
        input_requests: listInputRequests(deps.db, task.tenant_id, task.task_id).map((r) =>
          detailInputRequest(r, deps.answersDir)
        ),
        snap_event_ids: snapEventIds(deps.filesDir, task.task_id),
      },
    });
  }

  async function conversationsListHandler(
    req: ApiRequest,
    tenant: { tenant_id: string }
  ): Promise<ApiResponse> {
    const limitParam = req.query.get('limit');
    let limit = 100;
    if (limitParam !== null) {
      const n = Number(limitParam);
      if (!Number.isInteger(n) || n < 1) return errorBody(400, 'limit must be a positive integer');
      limit = Math.min(n, 100); // clamped, not rejected — same convention as GET /tasks
    }
    // vi-19787afc4b2e: `total` is ALWAYS present (COUNT(DISTINCT
    // conversation_id) for the tenant); `offset` pages depth history —
    // absent/0 keeps the existing listConversations path, >= 1 walks
    // listConversationsPage (correct beyond the 500-task grouping window).
    const offsetParam = req.query.get('offset');
    let offset: number | null = null;
    if (offsetParam !== null) {
      const n = Number(offsetParam);
      if (!Number.isInteger(n) || n < 0) return errorBody(400, 'offset must be a non-negative integer');
      offset = n;
    }
    // Archive search (2026-09-15): `q` filters the list server-side —
    // whitespace-tokenized AND-terms, each a contains-match LIKE across
    // request_text / result_summary / meta title / recap (CONTRACTS.md). The
    // >200 check runs on the RAW string (pre-trim); empty after trim means
    // unfiltered. q present forces the paged path even at offset 0 —
    // listConversations has no filter support.
    const qParam = req.query.get('q');
    let q: string | null = null;
    if (qParam !== null) {
      if (typeof qParam !== 'string' || qParam.length > 200) {
        return errorBody(400, 'q must be a string of at most 200 characters');
      }
      const trimmed = qParam.trim();
      if (trimmed.length > 0) q = trimmed;
    }
    const now = (deps.now ?? (() => new Date()))();
    // v14: `view=recent` is the PWA's Recent list — every live/history-band
    // thread, rank-sorted, with NO row cap (an unviewed answer of any age is
    // never lost to a limit). It takes no q and no offset.
    const viewParam = req.query.get('view');
    if (viewParam !== null) {
      if (viewParam !== 'recent') return errorBody(400, 'view must be "recent" when present');
      if (qParam !== null || offsetParam !== null) return errorBody(400, 'view=recent takes no q or offset');
      const recent = listRecentConversations(deps.db, tenant.tenant_id, { now, needsYouStaleMs: deps.config.needsYouStaleMs });
      const liveTaskIds = await liveBackgroundTaskIds();
      const activeConversations = conversationsContainingTaskIds(deps.db, tenant.tenant_id, [...liveTaskIds]);
      return json({
        ok: true,
        conversations: recent.map((row) => ({
          ...publicConversationSummary(deps.db, tenant.tenant_id, row),
          // Reattached orchestration_active (2026-10-28): computed at this
          // layer from the async-work registry (the ledger-level summary
          // always says false), never from a turn origin — the dedicated
          // orchestration turn is retired.
          orchestration_active: activeConversations.has(row.conversation_id),
        })),
        total: countConversations(deps.db, tenant.tenant_id),
      });
    }
    const hasFilter = q !== null;
    const total = hasFilter
      ? countConversations(deps.db, tenant.tenant_id, q)
      : countConversations(deps.db, tenant.tenant_id);
    const rows = (hasFilter || (offset !== null && offset > 0))
      ? listConversationsPage(deps.db, tenant.tenant_id, {
          limit,
          offset: offset ?? 0,
          q,
          now,
          needsYouStaleMs: deps.config.needsYouStaleMs,
        })
      : listConversations(deps.db, tenant.tenant_id, { limit, now, needsYouStaleMs: deps.config.needsYouStaleMs });
    const liveTaskIds = await liveBackgroundTaskIds();
    const activeConversations = conversationsContainingTaskIds(deps.db, tenant.tenant_id, [...liveTaskIds]);
    const conversations = rows.map((row) => ({
      ...publicConversationSummary(deps.db, tenant.tenant_id, row),
      // Reattached orchestration_active (2026-10-28): computed at this layer
      // from the async-work registry (the ledger-level summary always says
      // false), never from a turn origin — the dedicated orchestration turn
      // is retired.
      orchestration_active: activeConversations.has(row.conversation_id),
    }));
    return json({ ok: true, conversations, total });
  }

  /** `/api/v1/conversations/:id/notes…` and `/asks…` (spec C9). Every check
   *  runs in the order the contract fixes: engine present, conversation owned
   *  by THIS tenant (unknown and foreign ids answer the same 404), then the
   *  path/method table. */
  function notesRoute(req: ApiRequest, tenant: { tenant_id: string }, rest: string[]): ApiResponse {
    const engine = deps.notesEngine;
    if (engine === undefined) return errorBody(503, 'notes not available');
    const conversationId = rest[1] ?? '';
    if (!CONVERSATION_ID_RE.test(conversationId) || !conversationOwned(deps.db, tenant.tenant_id, conversationId)) {
      return errorBody(404, 'not found');
    }
    const t = tenant.tenant_id;
    const method = req.method.toUpperCase();
    const kind = rest[2];
    const sub = rest[3];
    const tail = rest[4];
    const nowDate = deps.now?.();
    const has = (b: Record<string, unknown>, k: string): boolean => Object.prototype.hasOwnProperty.call(b, k);
    const fail = (e: unknown): ApiResponse => {
      if (e instanceof NotesError) {
        return { status: e.status, body: { ok: false, error: e.message, ...(e.note !== undefined ? { note: e.note } : {}) } };
      }
      throw e;
    };
    try {
      if (kind === 'notes') {
        if (rest.length === 3) {
          if (method === 'GET') {
            const state = notesSummary(deps.db, t, conversationId);
            return json({ ok: true, notes: listNotes(deps.db, t, conversationId), state: state.state, updated_at: state.updated_at, auto: true });
          }
          if (method === 'POST') {
            const body = asObject(req.body);
            if (!body) return errorBody(400, 'invalid json');
            const note = addNote(deps.db, t, conversationId, {
              text: body['text'],
              ...(has(body, 'from') ? { from: body['from'] } : {}),
              ...(has(body, 'task_id') ? { taskId: body['task_id'] } : {}),
              ...(has(body, 'ask_id') ? { askId: body['ask_id'] } : {}),
              ...(has(body, 'locked') ? { locked: body['locked'] } : {}),
            }, nowDate);
            return json({ ok: true, note });
          }
          return errorBody(405, 'method not allowed');
        }
        if (rest.length === 4 && sub === 'refresh') {
          if (method !== 'POST') return errorBody(405, 'method not allowed');
          const state = engine.requestRefresh(t, conversationId);
          return json({ ok: true, state }, 202);
        }
        if (rest.length === 4) {
          if (!NOTE_ID_RE.test(sub ?? '') || getNote(deps.db, t, conversationId, sub ?? '') === undefined) {
            return errorBody(404, 'not found');
          }
          if (method === 'PATCH') {
            const body = asObject(req.body);
            if (!body) return errorBody(400, 'invalid json');
            const note = editNote(deps.db, t, conversationId, sub as string, {
              version: body['version'],
              ...(has(body, 'text') ? { text: body['text'] } : {}),
              ...(has(body, 'pinned') ? { pinned: body['pinned'] } : {}),
              ...(has(body, 'locked') ? { locked: body['locked'] } : {}),
            }, nowDate);
            return json({ ok: true, note });
          }
          if (method === 'DELETE') {
            const out = deleteNote(deps.db, t, conversationId, sub as string, nowDate);
            return json({ ok: true, dismissed: out.dismissed });
          }
          return errorBody(405, 'method not allowed');
        }
        return errorBody(404, 'not found');
      }
      // kind === 'asks'
      if (rest.length === 3) {
        if (method === 'GET') return json({ ok: true, asks: listAsks(deps.db, t, conversationId) });
        if (method === 'POST') {
          const body = asObject(req.body);
          if (!body) return errorBody(400, 'invalid json');
          const out = engine.submitAsk(t, conversationId, {
            question: body['question'],
            ...(has(body, 'source') ? { source: body['source'] } : {}),
            ...(has(body, 'client_request_id') ? { clientRequestId: body['client_request_id'] } : {}),
          });
          return json({ ok: true, ask: out.ask }, out.created ? 202 : 200);
        }
        return errorBody(405, 'method not allowed');
      }
      if (!ASK_ID_RE.test(sub ?? '') || getAsk(deps.db, t, conversationId, sub ?? '') === undefined) {
        return errorBody(404, 'not found');
      }
      if (rest.length === 4) {
        if (method !== 'GET') return errorBody(405, 'method not allowed');
        return json({ ok: true, ask: getAsk(deps.db, t, conversationId, sub as string) });
      }
      if (rest.length === 5 && tail === 'retry') {
        if (method !== 'POST') return errorBody(405, 'method not allowed');
        return json({ ok: true, ask: engine.retryAsk(t, conversationId, sub as string) }, 202);
      }
      return errorBody(404, 'not found');
    } catch (e) {
      return fail(e);
    }
  }

  async function conversationDetailHandler(
    tenant: { tenant_id: string },
    conversationId: string
  ): Promise<ApiResponse> {
    // summarizeConversationById reads the FULL task list by conversation_id
    // (no 500-row cap), so this stays correct even for a tenant beyond
    // listConversations' grouping window; v14 adds the thread status fields.
    const summary = summarizeConversationById(
      deps.db,
      tenant.tenant_id,
      conversationId,
      (deps.now ?? (() => new Date()))(),
      deps.config.needsYouStaleMs
    );
    if (summary === undefined) return errorBody(404, 'not found');
    const tasksAsc = listVisibleConversationTasks(deps.db, tenant.tenant_id, conversationId);
    const glanceLines = glanceLinesByTurn(deps.db, tenant.tenant_id, conversationId, tasksAsc);
    // Follow-ups v2: each follow-up's public state, by task id, and the
    // redirect markers — a redirect that stopped a dispatch is marked in the
    // work log of the turn that dispatch served.
    // Only while v2 runs: with the engine off nothing advances these rows, so
    // showing their last status would be stale.
    const followupRows = deps.followups !== undefined ? listConversationFollowups(deps.db, tenant.tenant_id, conversationId) : [];
    const followupByTask = new Map(followupRows.map((f) => [f.task_id, publicFollowup(f)] as const));
    const redirectMarks = new Map<string, Array<{ at: string; task_id: string; continued_on: { from: string; to: string } | null }>>();
    for (const f of followupRows) {
      if (f.kind !== 'redirect' || f.target_dispatch === null || !['redirected', 'picked_up'].includes(f.state)) continue;
      const served = tasksAsc.find((t) => t.worker_dispatch_id === f.target_dispatch && t.task_id !== f.task_id)
        ?? [...tasksAsc].reverse().find((t) => t.created_at <= f.created_at && t.task_id !== f.task_id && !followupByTask.has(t.task_id));
      if (served === undefined) continue;
      const list = redirectMarks.get(served.task_id) ?? [];
      list.push({ at: f.created_at, task_id: f.task_id, continued_on: publicFollowup(f).continued_on });
      redirectMarks.set(served.task_id, list);
    }
    // Turn parts (CONTRACTS.md): answer_parts rides whenever follow-ups run.
    const partsOn = deps.followups !== undefined;
    const tasks: Array<Record<string, unknown>> = [];
    for (const t of tasksAsc) {
      await serviceOauth(t);
      const fresh = getTask(deps.db, tenant.tenant_id, t.task_id) ?? t;
      const rawEvents = listEvents(deps.db, tenant.tenant_id, t.task_id);
      const mappedEvents = rawEvents.map(publicEvent);
      const turnGlance = glanceLines.get(t.task_id) ?? [];
      // WP-L readable triggers (2026-11-06): the newest system-origin
      // task.received payload's trigger — the user-readable summary the PWA
      // renders in the request area. listEvents is event_id ASC, so the LAST
      // match is the newest (the retry path's second received event).
      const systemReceived = mappedEvents.filter(
        (e) => e.kind === 'task.received' && e.payload.origin === 'system'
      );
      const newestTrigger = systemReceived.length
        ? systemReceived[systemReceived.length - 1].payload.trigger
        : undefined;
      tasks.push({
        ...publicTask(fresh),
        attachments: attachmentEntries(deps.filesDir, t.task_id),
        events: mappedEvents,
        // 2026-09-28: this turn's request bubble was machine-written (the
        // reminder-resume writer stamps origin:'system'). The PWA hides the
        // question and keeps the work block + answer. publicEvent always
        // returns a payload object, so no ?. and no cast.
        system_turn: systemReceived.length > 0,
        trigger: typeof newestTrigger === 'string' ? newestTrigger : undefined,
        // WP-5: the work log renders THESE task entries (conversation view),
        // so the fold-in + snap thumbnails need the same detail-only fields
        // taskDetail carries — still an authenticated-only surface.
        input_requests: listInputRequests(deps.db, tenant.tenant_id, t.task_id).map((r) =>
          detailInputRequest(r, deps.answersDir)
        ),
        snap_event_ids: snapEventIds(deps.filesDir, t.task_id),
        status_detail: deriveStatusDetail(fresh, laneStatusFor(fresh.task_id)),
        glance_lines: turnGlance.map(({ event_id: _eventId, ...l }) => {
          const f = followupByTask.get(l.task_id);
          return f !== undefined ? { ...l, followup: f, source: getTask(deps.db, tenant.tenant_id, l.task_id)?.source ?? 'text' } : l;
        }),
        ...(partsOn ? { answer_parts: projectTurnParts({ turn: fresh, glanceLines: turnGlance, followupByTask, events: rawEvents }) } : {}),
        ...(followupByTask.has(t.task_id) ? { followup: followupByTask.get(t.task_id) } : {}),
        ...(redirectMarks.has(t.task_id) ? { redirect_marks: redirectMarks.get(t.task_id) } : {}),
      });
    }
    const share = getActiveConversationShare(deps.db, tenant.tenant_id, conversationId);
    const latestTask = getTask(deps.db, tenant.tenant_id, summary.latest_task_id);
    const liveTaskIds = await liveBackgroundTaskIds();
    const fork = forkRefOf(deps.db, tenant.tenant_id, conversationId);
    return json({
      ok: true,
      conversation: {
        ...summary,
        // Reattached orchestration_active (2026-10-28): computed at this
        // layer from the async-work registry — a live detached run names one
        // of this conversation's turns via LANE_TASK_ID — never from a turn
        // origin (the dedicated orchestration turn is retired; the
        // ledger-level summary always says false).
        orchestration_active: tasksAsc.some((t) => liveTaskIds.has(t.task_id)),
        // t-3 (2026-09-18): the origin banner's data — undefined (key
        // omitted) when this thread carries no feedback_about, matching
        // publicConversationSummary's list-endpoint shape.
        feedback: summary.feedback_about === null ? undefined : resolveFeedbackRef(deps.db, tenant.tenant_id, summary.feedback_about),
        // Schema v30 (2026-12-07): the fork's lineage — the origin banner's data; omitted for a non-fork.
        ...(fork !== undefined ? { fork } : {}),
        // Operator model select (v24, 2026-11-13): the conversation's LIVE
        // pick (raw JSON-TEXT through pa's ONE parser, fail-open null). The
        // per-turn frozen snapshot rides each task entry via publicTask's
        // spread with no extra work here.
        manual_select: conversationManualSelect(tenant.tenant_id, conversationId),
        status_detail: latestTask ? deriveStatusDetail(latestTask, laneStatusFor(latestTask.task_id)) : null,
        tasks,
        // Follow-ups v2: the composer offers its send menu only when on (the
        // key is absent when off — the pre-v2 payload shape, byte for byte).
        ...(deps.followups !== undefined ? { followups_v2: true } : {}),
        // Conversation Notes (2026-11-30): the count/state summary the PWA's
        // Notes button reads; absent when the feature is off.
        ...(deps.notesEngine !== undefined ? { notes: notesSummary(deps.db, tenant.tenant_id, conversationId) } : {}),
        share: share ? { active: true, token: share.token, created_at: share.created_at } : { active: false },
      },
    });
  }

  /**
   * AI-227: GET /api/v1/share/:token — unauthenticated, strictly read-only.
   * Deliberately does NOT call serviceOauth (forbidden on the public route —
   * §1 of the spec): a passive share viewer must never trigger backend
   * side-effects like minting an oauth auth_url.
   */
  async function publicShareHandler(token: string): Promise<ApiResponse> {
    const resolved = resolveConversationShareToken(deps.db, token);
    if (!resolved) return errorBody(404, 'not found');
    const { tenant_id: tenantId, conversation_id: conversationId } = resolved;
    const fullSummary = summarizeConversationById(
      deps.db,
      tenantId,
      conversationId,
      (deps.now ?? (() => new Date()))(),
      deps.config.needsYouStaleMs
    );
    if (fullSummary === undefined) return errorBody(404, 'not found');
    const tasksAsc = listVisibleConversationTasks(deps.db, tenantId, conversationId);
    const meta = getConversationMeta(deps.db, tenantId, conversationId);
    // Strict privacy: routed_to never reaches the public payload, and neither does
    // the operator's view time or the status derived from it (v14).
    const {
      routed_to: _dropRoutedTo,
      viewed_at: _dropViewedAt,
      status: _dropStatus,
      status_rank: _dropStatusRank,
      band: _dropBand,
      answer_landed_at: _dropAnswerLandedAt,
      failed_unresolved: _dropFailedUnresolved,
      queued_count: _dropQueuedCount,
      // Async-work visibility (2026-10-28): the orchestration chip's server
      // hint is a LIST-ROW rendering cue with no share consumer — the same
      // rule SA8 pins for queued_count, one line in the same drop-list.
      orchestration_active: _dropOrchestrationActive,
      // Pinned conversations (v29): the pin is the operator's own handling of
      // the thread, like viewed_at — never on the public share payload.
      pinned_at: _dropPinnedAt,
      ...summary
    } = fullSummary;
    const turns = tasksAsc.map((t) => {
      // WP-L recheck F1 (2026-11-06): the SAME read seam the detail handler
      // uses — the newest system-origin task.received payload's trigger.
      // listEvents is event_id ASC, so the LAST match is the newest (the
      // retry path's second received event). A system turn's request_text IS
      // the machine prompt (e.g. "Condition-gated resume [cr-…]: run
      // python …"); the public payload REPLACES it with the trigger (or the
      // SYSTEM_TURN_LABEL sentence when no trigger exists) — the raw prompt
      // never leaves the server. The `system_turn`/`trigger` fields ride
      // alongside so share.js can prefer them the way the PWA does.
      const events = listEvents(deps.db, tenantId, t.task_id).map(publicShareEvent);
      const systemReceived = events.filter(
        (e) => e.kind === 'task.received' && e.payload.origin === 'system'
      );
      const newestTrigger = systemReceived.length
        ? systemReceived[systemReceived.length - 1].payload.trigger
        : undefined;
      const hasTrigger = typeof newestTrigger === 'string' && newestTrigger.trim() !== '';
      const requestText = systemReceived.length > 0
        ? (hasTrigger ? (newestTrigger as string).trim() : SYSTEM_TURN_LABEL)
        : t.request_text;
      return {
        ...publicShareTask(t),
        request_text: requestText,
        system_turn: systemReceived.length > 0,
        ...(typeof newestTrigger === 'string' ? { trigger: newestTrigger } : {}),
        events,
        input_requests: listInputRequests(deps.db, tenantId, t.task_id).map(publicShareInputRequest),
      };
    });
    // ConversationMetaRow carries tenant_id — drop it, same rule as
    // publicShareTask's task-row stripping (§1 overview: no tenant_id
    // anywhere in the public payload).
    const publicMeta = meta ? { conversation_id: meta.conversation_id, title: meta.title, recap: meta.recap, next_action: meta.next_action, updated_at: meta.updated_at } : null;
    return json({ ok: true, conversation: { summary, meta: publicMeta, turns } });
  }

  /** POST /conversations/:id/viewed (v14): body `{}` or `{"at": "<ISO>"}`.
   *  `at` is normalized, clamped to now, and honoured by the ledger only when
   *  the thread has no view time (the PWA's one-time read-mark upload). */
  async function conversationViewedHandler(
    req: ApiRequest,
    tenant: { tenant_id: string },
    conversationId: string
  ): Promise<ApiResponse> {
    const body = asObject(req.body);
    if (!body) return errorBody(400, 'invalid json');
    const now = (deps.now ?? (() => new Date()))();
    const atRaw = body['at'];
    let at: string | undefined;
    if (atRaw !== undefined && atRaw !== null) {
      const ms = typeof atRaw === 'string' ? Date.parse(atRaw) : Number.NaN;
      if (Number.isNaN(ms)) return errorBody(400, 'at must be an ISO-8601 timestamp');
      at = new Date(Math.min(ms, now.getTime())).toISOString();
    }
    try {
      const result = setConversationViewed(deps.db, tenant.tenant_id, conversationId, { at, now });
      return json({ ok: true, changed: result.changed, viewed_at: result.viewed_at });
    } catch (e) {
      return ledgerErrorResponse(e);
    }
  }

  /** POST /conversations/:id/acknowledge (waiting-band cleanup, 2026-09-23):
   *  the operator closes out a stored next_action the system can never
   *  observe completing. No body required (a JSON body is ignored, like
   *  /retry and /cancel); `deps.now` is the stamp. */
  function conversationAcknowledgeHandler(
    tenant: { tenant_id: string },
    conversationId: string
  ): ApiResponse {
    const now = (deps.now ?? (() => new Date()))();
    try {
      const result = acknowledgeConversation(deps.db, tenant.tenant_id, conversationId, now);
      return json({ ok: true, changed: result.changed, viewed_at: result.viewed_at });
    } catch (e) {
      return ledgerErrorResponse(e);
    }
  }

  /** POST /conversations/:id/pin (schema v29, pinned conversations,
   *  2026-11-30): body `{"pinned": true|false}` — the ONLY writer of
   *  conversation_meta.pinned_at (CONTRACTS.md § Pinned conversations). An
   *  unknown conversation in THIS tenant answers the same 404 a cross-tenant
   *  one does, checked before any body work (the model-select order). Extra
   *  body keys are ignored. */
  function conversationPinHandler(
    tenant: { tenant_id: string },
    conversationId: string,
    body: Record<string, unknown> | null,
  ): ApiResponse {
    if (listVisibleConversationTasks(deps.db, tenant.tenant_id, conversationId).length === 0) {
      return errorBody(404, 'not found');
    }
    if (body === null) return errorBody(400, 'invalid json');
    const pinned = body['pinned'];
    if (typeof pinned !== 'boolean') return errorBody(400, 'pinned must be true or false');
    try {
      const result = setConversationPinned(
        deps.db,
        tenant.tenant_id,
        conversationId,
        pinned,
        (deps.now ?? (() => new Date()))(),
      );
      return json({ ok: true, changed: result.changed, pinned_at: result.pinned_at });
    } catch (e) {
      return ledgerErrorResponse(e);
    }
  }

  /** POST /conversations/:id/title (schema v30, conversation rename,
   *  2026-12-07): the ONLY writer of an operator-given title. An unknown
   *  conversation in THIS tenant (a cross-tenant id answers the same 404) is
   *  checked before any body work — the pin endpoint's order. A changed title
   *  on a conversation with a finished turn also queues the summary-line
   *  refresh (the notes engine's job). */
  function conversationTitleHandler(
    tenant: { tenant_id: string },
    conversationId: string,
    body: Record<string, unknown> | null
  ): ApiResponse {
    if (listVisibleConversationTasks(deps.db, tenant.tenant_id, conversationId).length === 0) {
      return errorBody(404, 'not found');
    }
    if (body === null) return errorBody(400, 'invalid json');
    const raw = body['title'];
    if (typeof raw !== 'string' || raw.trim().length < 1 || raw.trim().length > CONVERSATION_TITLE_MAX) {
      return errorBody(400, 'title must be text of 1 to 60 characters');
    }
    const result = renameConversation(
      deps.db,
      tenant.tenant_id,
      conversationId,
      raw,
      (deps.now ?? (() => new Date()))().toISOString()
    );
    if (result.changed && result.summaryRefresh === 'queued') {
      deps.notesEngine?.requestSummaryRefresh(tenant.tenant_id, conversationId);
    }
    return json({ ok: true, changed: result.changed, title: result.title, summary_refresh: result.summaryRefresh });
  }

  /** The conversation's pick, PARSED for a payload: the raw JSON-TEXT through
   *  pa's ONE parser (`parseManualSelect`, the catalogModule lazy-require
   *  precedent), fail-open null — an absent pa build, an unreadable meta row
   *  or an unparseable stored text all read as Auto, never a 500 and never a
   *  guessed envelope. */
  function conversationManualSelect(
    tenantId: string,
    conversationId: string
  ): { cli: string; model?: string; effort?: string } | null {
    try {
      const raw = getConversationMeta(deps.db, tenantId, conversationId)?.manual_select ?? null;
      return paManualSelectModule()?.parseManualSelect(raw) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * PUT /conversations/:id/model-select (schema v24, operator model select,
   * 2026-11-13) — the ONLY writer of conversation_meta.manual_select, and the
   * picker chip/sheet's write path (PWA-only writer this wave; the endpoint
   * is deliberately channel-agnostic — no channel gate in code). `body` is
   * the parsed JSON body: null = unparseable, {} = empty (Auto).
   *
   * Validation, in order, all plain-language 400s (SPEC §1.6): (1) the
   * envelope, when present, is a JSON object; (2) keys exactly {cli} plus
   * optional {model, effort} — unknown keys reject, effort without model
   * rejects (the prefix rule); (3) cli is on the roster AND enabled — an
   * EMPTY roster accepts the id (the settings-PATCH precedent: nothing to
   * validate against, never make the store unwritable); (4) model is a LIVE,
   * prefs-enabled catalog id under that cli (retired rows reject; a worker
   * with no catalog entry has nothing to check against and stays
   * writable-proof — pa's zero-guess contract, never deprecated from
   * nothing); (5) effort is in that worker's effort vocabulary (empty
   * vocabulary ⇒ reject — only Auto exists there). No hardcoded id list
   * anywhere: every check reads the SAME roster/catalog/prefs reads the
   * Settings→Models page uses, and the effort vocabulary comes from pa's ONE
   * rule (`effortVocabularyFor`) fed by the roster's declared efforts and
   * `readEffortProjection`.
   *
   * The pick is stored RAW (JSON-TEXT) — the ledger never parses one; the
   * response carries the validated envelope, Auto is a stored NULL. An empty
   * body, a missing `manual_select` key and an explicit null all clear to
   * Auto. The title/recap sticky gates deliberately do not apply (the patch
   * field is not gated in setConversationMeta).
   */
  function conversationModelSelectHandler(
    tenant: { tenant_id: string },
    conversationId: string,
    body: Record<string, unknown> | null,
  ): ApiResponse {
    // Unknown conversation in THIS tenant (a cross-tenant id answers the
    // same 404 — the module's tenant rule), checked before any body work.
    if (listVisibleConversationTasks(deps.db, tenant.tenant_id, conversationId).length === 0) {
      return errorBody(404, 'not found');
    }
    if (body === null) return errorBody(400, 'invalid json');
    const raw = body['manual_select'];
    // Empty body / missing key / explicit null = Auto (clear to NULL).
    if (raw === undefined || raw === null) {
      try {
        setConversationMeta(
          deps.db,
          tenant.tenant_id,
          conversationId,
          { manualSelect: null },
          (deps.now ?? (() => new Date()))().toISOString(),
        );
      } catch (e) {
        return ledgerErrorResponse(e);
      }
      return json({ ok: true, manual_select: null });
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return errorBody(400, 'manual_select must be an object or null');
    }
    const envelope = raw as Record<string, unknown>;
    const allowed = new Set(['cli', 'model', 'effort']);
    for (const key of Object.keys(envelope)) {
      if (!allowed.has(key)) return errorBody(400, `unknown field: ${key}`);
    }
    const cli = envelope['cli'];
    if (typeof cli !== 'string' || cli.length === 0) return errorBody(400, 'cli is required');
    const model = envelope['model'];
    const effort = envelope['effort'];
    if (model !== undefined && (typeof model !== 'string' || model.length === 0)) {
      return errorBody(400, 'model must be a non-empty string');
    }
    if (effort !== undefined && (typeof effort !== 'string' || effort.length === 0)) {
      return errorBody(400, 'effort must be a non-empty string');
    }
    if (effort !== undefined && model === undefined) {
      return errorBody(400, 'effort requires a model');
    }
    const prefs = readModelPrefs();
    const roster = readModelRoster();
    let declaredEfforts: readonly string[] = [];
    if (roster.length > 0) {
      const worker = roster.find((w) => w.id === cli);
      if (worker === undefined) return errorBody(400, `unknown cli: ${cli}`);
      if (!isCliEnabled(prefs, cli)) return errorBody(400, `cli is disabled: ${cli}`);
      declaredEfforts = worker.declaredEfforts;
    }
    if (model !== undefined) {
      // A worker WITH a catalog entry must pick from its live list (a retired
      // row rejects); without one there is no deprecation guess to make.
      const entry = readModelCatalog().get(cli);
      if (entry !== undefined && !entry.live.includes(model)) {
        return errorBody(400, `model is not current for ${cli}: ${model}`);
      }
      if (!isModelEnabled(prefs, cli, model)) return errorBody(400, `model is disabled: ${cli}/${model}`);
    }
    if (effort !== undefined) {
      const vocabulary =
        paManualSelectModule()?.effortVocabularyFor(cli, {
          declaredEfforts,
          effortProjection: readEffortProjection(),
        }) ?? [];
      if (!vocabulary.includes(effort)) {
        return errorBody(400, `effort is not available for ${cli}: ${effort}`);
      }
    }
    const pick = {
      cli,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    };
    try {
      setConversationMeta(
        deps.db,
        tenant.tenant_id,
        conversationId,
        { manualSelect: JSON.stringify(pick) },
        (deps.now ?? (() => new Date()))().toISOString(),
      );
    } catch (e) {
      return ledgerErrorResponse(e);
    }
    return json({ ok: true, manual_select: pick });
  }

  type RetryOutcome =
    | { task_id: string; outcome: 'retried'; new_task_id: string; state: string; queued: boolean }
    | { task_id: string; outcome: 'skipped' | 'refused'; reason: string };

  /** POST /conversations/:id/retry (v14): one retry per unresolved failure,
   *  OLDEST first, so the retries keep the operator's send order and the
   *  newest original request is still the thread's newest task. */
  async function conversationRetryHandler(
    tenant: { tenant_id: string },
    conversationId: string
  ): Promise<ApiResponse> {
    const failures = listRetryableFailures(deps.db, tenant.tenant_id, conversationId);
    if (failures === null) return errorBody(404, 'not found');
    if (failures.length === 0) return errorBody(409, 'nothing to retry');
    const retried: RetryOutcome[] = [];
    for (const failed of failures) {
      try {
        retried.push(await retryOneFailure(tenant.tenant_id, failed));
      } catch (e) {
        if (!(e instanceof LedgerError)) throw e;
        retried.push({ task_id: failed.task_id, outcome: 'refused', reason: e.message });
      }
    }
    return json({ ok: true, retried });
  }

  /** The operator's attachments on a failed task, to copy onto its retry: the
   *  attachment listing minus worker-written files (blocker-* screenshots,
   *  result-* artifacts). */
  function retryAttachmentNames(taskId: string): string[] {
    return attachmentEntries(deps.filesDir, taskId)
      .map((entry) => entry.name)
      .filter((name) => !/^(blocker|result)-/i.test(name));
  }

  /** A retry's storage failure moves the NEW task visibly to its failure
   *  state (transcribe_failed for a recording still to transcribe, else
   *  failed), exactly like the create path. Returns that state. */
  function markRetryStorageFailed(tenantId: string, task: TaskRow, reason: string): 'transcribe_failed' | 'failed' {
    const failedState = task.state === 'transcribing' ? 'transcribe_failed' : 'failed';
    try {
      transitionTask(deps.db, tenantId, task.task_id, failedState, {
        eventKind: 'task.failed',
        eventPayload: { reason },
      });
    } catch (e) {
      if (!(e instanceof LedgerError)) throw e;
    }
    return failedState;
  }

  /** One retry: a NEW task in the same conversation carrying the failed
   *  task's inputs (never steer_mode), its recording and the operator's
   *  attachments, created with retryOf (the failed row's retried_by is stamped
   *  in the same transaction), then queued through the create pipeline's tail
   *  (the placement action treats it as a continuation). A transcribe_failed recording re-enters
   *  `transcribing` (the bot's transcription drain picks it up); a
   *  transcribe_failed task with no recording on file is skipped. */
  async function retryOneFailure(tenantId: string, failed: TaskRow): Promise<RetryOutcome> {
    // v17 (A-D10): a skill deliverable is re-run by re-running the skill, not
    // by re-creating the operator's request — refuse before createTask's
    // voice|text validation could surface a confusing invalid-input.
    if (failed.source === 'skill') {
      return { task_id: failed.task_id, outcome: 'refused',
               reason: 'skill deliverables are not retryable — re-run the skill' };
    }
    const untranscribed = failed.state === 'transcribe_failed';
    const sourceAudio = failed.source === 'voice' ? findAudioFile(deps.filesDir, failed.task_id) : undefined;
    if (untranscribed && sourceAudio === undefined) {
      return { task_id: failed.task_id, outcome: 'skipped', reason: 'no recording on file' };
    }
    const requestText = untranscribed ? VOICE_TRANSCRIBING_PLACEHOLDER : failed.request_text;
    const feedbackAbout = failed.feedback_about ?? undefined;
    let task: TaskRow;
    try {
      task = createTask(deps.db, tenantId, {
        source: failed.source,
        requestText,
        ...(failed.source === 'voice' && !untranscribed && failed.transcript !== null
          ? { transcript: failed.transcript }
          : {}),
        ...(untranscribed ? { initialState: 'transcribing' as const } : {}),
        conversationId: failed.conversation_id,
        ...(feedbackAbout !== undefined ? { feedbackAbout } : {}),
        ...(failed.surface !== null ? { surface: failed.surface } : {}),
        retryOf: failed.task_id,
      });
    } catch (e) {
      if (e instanceof LedgerError) return { task_id: failed.task_id, outcome: 'refused', reason: e.message };
      throw e;
    }
    let audioPath: string | undefined;
    if (sourceAudio !== undefined) {
      const ext = extname(sourceAudio.path) || '.webm';
      const taskDir = join(deps.filesDir, task.task_id);
      const tmpPath = join(deps.filesDir, `tmp-${randomUUID()}.${ext.replace(/^\./, '')}`);
      try {
        mkdirSync(taskDir, { recursive: true });
        copyFileSync(sourceAudio.path, tmpPath);
        renameSync(tmpPath, join(taskDir, `audio${ext}`));
        if (untranscribed) audioPath = join(taskDir, `audio${ext}`);
      } catch {
        try { rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
        if (untranscribed) {
          const state = markRetryStorageFailed(tenantId, task, 'audio storage failed');
          return { task_id: failed.task_id, outcome: 'retried', new_task_id: task.task_id, state, queued: false };
        }
        // A transcribed retry loses playback only; routing proceeds.
      }
    }
    const storedAttachmentPaths: string[] = [];
    const names = retryAttachmentNames(failed.task_id);
    if (names.length > 0) {
      const taskDir = join(deps.filesDir, task.task_id);
      let tmpPath: string | undefined;
      try {
        mkdirSync(taskDir, { recursive: true });
        for (const name of names) {
          const finalPath = join(taskDir, name);
          tmpPath = join(deps.filesDir, `tmp-${randomUUID()}.attach`);
          copyFileSync(join(deps.filesDir, failed.task_id, name), tmpPath);
          renameSync(tmpPath, finalPath);
          tmpPath = undefined;
          storedAttachmentPaths.push(finalPath.replace(/\\/g, '/'));
        }
      } catch {
        if (tmpPath !== undefined) {
          try { rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
        }
        const state = markRetryStorageFailed(tenantId, task, 'attachment storage failed');
        return { task_id: failed.task_id, outcome: 'retried', new_task_id: task.task_id, state, queued: false };
      }
    }
    const enqueued = await enqueueInboxEntry(tenantId, task, { audioPath });
    return { task_id: failed.task_id, outcome: 'retried', new_task_id: task.task_id, state: task.state, queued: enqueued === 'queued' };
  }

  /** POST /conversations/:id/cancel (v14): every live task and every
   *  unresolved failure moves to cancelled through transitionTask. A stop is
   *  requested only for a task whose pre-cancel state was running or
   *  awaiting_input — a failed row's worker identity is history and must never
   *  aim a kill. Idempotent. */
  /** Cancel one condition-resume arm (`cr-XXXXXXXX`) so it cannot fire after
   *  the operator stopped the conversation. Fail-open: never throws. With the
   *  `cancelScheduledFn` test seam it replaces the real spawn. Otherwise, only
   *  when `<PA_HOME>/condition-resume/<crId>.json` AND
   *  `<repoRoot>/projects/reminders/condition_resume.py` exist, spawn
   *  `condition_resume.py resolve --id <crId> --outcome cancelled`, 15 s cap. */
  async function cancelConditionResumeArm(crId: string): Promise<void> {
    if (!/^cr-[0-9a-f]{8}$/.test(crId)) return;
    if (deps.cancelScheduledFn) {
      try {
        await deps.cancelScheduledFn(crId);
      } catch {
        /* fail-open */
      }
      return;
    }
    try {
      const crStatePath = join(paHome(), 'condition-resume', `${crId}.json`);
      const scriptPath = join(deps.repoRoot, 'projects', 'reminders', 'condition_resume.py');
      if (!existsSync(crStatePath) || !existsSync(scriptPath)) return;
      await new Promise<void>((resolvePromise) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = (): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          resolvePromise();
        };
        try {
          const child = spawn(
            resolvePythonCommand(),
            [scriptPath, 'resolve', '--id', crId, '--outcome', 'cancelled', '--note', 'Cancelled by operator'],
            { windowsHide: true, stdio: 'ignore' }
          );
          timer = setTimeout(done, 15_000);
          timer.unref?.();
          child.on('close', done);
          child.on('error', done);
        } catch {
          done();
        }
      });
    } catch {
      /* fail-open */
    }
  }

  async function conversationCancelHandler(
    tenant: { tenant_id: string },
    conversationId: string
  ): Promise<ApiResponse> {
    const targets = listCancellableTasks(deps.db, tenant.tenant_id, conversationId);
    if (targets === null) return errorBody(404, 'not found');
    const tasks: Array<Record<string, unknown>> = [];
    for (const target of targets) {
      try {
        transitionTask(deps.db, tenant.tenant_id, target.task_id, 'cancelled', {
          eventKind: 'task.cancelled',
          eventPayload: { by: 'operator' },
        });
      } catch (e) {
        if (!(e instanceof LedgerError)) throw e;
        tasks.push({ task_id: target.task_id, outcome: 'refused', stop_requested: false, reason: e.message });
        continue;
      }
      const stopRequested = target.state === 'running' || target.state === 'awaiting_input'
        ? await appendCancelEntry(tenant.tenant_id, target)
        : false;
      tasks.push({ task_id: target.task_id, outcome: 'cancelled', stop_requested: stopRequested });
    }
    // Scheduled-visibility: stop also cancels still-armed scheduled follow-ups
    // (condition-resume arms + unresolved `scheduled_callback` markers) so the
    // conversation drops Delayed. `tasks` shape is unchanged.
    const armed = listArmedScheduledCallbacks(deps.db, tenant.tenant_id, conversationId);
    const crIds = [...new Set(armed.map((a) => a.crId).filter((id): id is string => id !== null))];
    for (const crId of crIds) await cancelConditionResumeArm(crId);
    clearConversationScheduledCallbacks(deps.db, tenant.tenant_id, conversationId);
    return json({ ok: true, tasks });
  }

  async function eventsHandler(req: ApiRequest, task: TaskRow): Promise<ApiResponse> {
    await serviceOauth(task);
    const afterParam = req.query.get('after');
    let afterEventId: number | undefined;
    if (afterParam !== null) {
      const n = Number(afterParam);
      if (!Number.isInteger(n) || n < 0) return errorBody(400, 'after must be a non-negative integer');
      afterEventId = n;
    }
    const events = listEvents(deps.db, task.tenant_id, task.task_id, { afterEventId }).map(publicEvent);
    return json({ ok: true, events });
  }

  /** Mint missing oauth auth_urls, then fold resolved sessions into answers. */
  async function serviceOauth(task: TaskRow): Promise<void> {
    try {
      const pending = listInputRequests(deps.db, task.tenant_id, task.task_id, { status: 'pending' })
        .filter((r) => r.kind === ('oauth' satisfies InputKind));
      const mintable = pending.filter((r) => {
        try {
          const parsed: unknown = JSON.parse(r.params_json);
          return !(parsed !== null && typeof parsed === 'object' &&
            typeof (parsed as Record<string, unknown>)['auth_url'] === 'string');
        } catch {
          return true;
        }
      });
      if (mintable.length > 0) {
        const tenantRow = getTenant(deps.db, task.tenant_id);
        if (tenantRow) {
          for (const request of mintable) {
            await mintOauthAuthUrl(deps.db, { tenant: tenantRow, request }, {
              repoRoot: deps.repoRoot,
              env: process.env,
            });
          }
        }
      }
      await pollOauthResolutions(deps.db, { tenantId: task.tenant_id, taskId: task.task_id }, {
        repoRoot: deps.repoRoot,
        env: process.env,
        answersDir: deps.answersDir,
        // C2: route the oauth auto-answer through the ONE answer-and-resume
        // path so a real worker waiting on this request also gets steered.
        onAnswered: async (taskId, requestId, pointer) => {
          await answerAndResume(deps.db, task.tenant_id, taskId, requestId, { kind: 'pointer', pointer }, {
            routeQueuePath: deps.routeQueuePath,
            answersDir: deps.answersDir,
            inputStore: deps.screencastInputStore,
          });
        },
      });
    } catch {
      // Telemetry/detail serving must never fail because of oauth plumbing.
    }
  }

  async function answerHandler(
    req: ApiRequest,
    tenant: { tenant_id: string },
    task: TaskRow,
    requestId: string
  ): Promise<ApiResponse> {
    const request = getInputRequest(deps.db, tenant.tenant_id, task.task_id, requestId);
    if (!request) return errorBody(404, 'not found');
    if (request.status !== 'pending') {
      return errorBody(409, `request is ${request.status}, not pending`);
    }
    const ctype = contentTypeOf(req.headers) ?? '';

    let answer: AnswerInput;
    if (request.kind === 'file') {
      if (!ctype.includes('multipart/form-data')) {
        return errorBody(400, 'file answers are multipart uploads');
      }
      const parts = parseMultipart(req.body, ctype);
      const upload = parts?.find((p) => p.filename !== undefined && p.data.length > 0);
      if (!parts || !upload) return errorBody(400, 'multipart body must carry a file part');

      let params: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(request.params_json);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          params = parsed as Record<string, unknown>;
        }
      } catch {
        params = {};
      }
      const accept = Array.isArray(params['accept']) ? (params['accept'] as unknown[]).filter(
        (v): v is string => typeof v === 'string'
      ) : undefined;
      // Request-scoped max_bytes wins when the request sets it; otherwise the
      // config fallback is the OPT-IN upload knob (2026-09-13) — unset means
      // no size check at all on this path.
      const maxBytes =
        typeof params['max_bytes'] === 'number' && Number.isInteger(params['max_bytes'])
          ? (params['max_bytes'] as number)
          : deps.config.maxUploadMb !== undefined
            ? deps.config.maxUploadMb * 1024 * 1024
            : undefined;
      const ext = fileNameExtension(upload.filename);
      if (accept && accept.length > 0 && !accept.map((a) => a.toLowerCase()).includes(ext)) {
        return errorBody(400, `file extension ${ext || '(none)'} is not allowed (accept: ${accept.join(', ')})`);
      }
      if (maxBytes !== undefined && upload.data.length > maxBytes) {
        return errorBody(413, `upload exceeds max_bytes (${maxBytes})`);
      }
      const dir = join(deps.filesDir, task.task_id);
      mkdirSync(dir, { recursive: true });
      const target = join(dir, sanitizeUploadName(upload.filename));
      writeFileSync(target, upload.data);
      answer = { kind: 'pointer', pointer: target };
    } else if (request.kind === 'form' && ctype.includes('multipart/form-data')) {
      // Form answers with file uploads — multipart body carries text fields
      // (step answers) and file parts (file uploads), each named by step id.
      const parts = parseMultipart(req.body, ctype);
      if (!parts) return errorBody(400, 'invalid multipart body');

      const answers: Record<string, string> = {};
      const files: Record<string, string> = {};
      const dir = join(deps.filesDir, task.task_id);
      mkdirSync(dir, { recursive: true });

      for (const part of parts) {
        const stepId = part.name;
        if (!stepId) continue;
        if (part.filename !== undefined) {
          if (part.data.length === 0) continue;
          const ext = fileNameExtension(part.filename);
          if (FORM_FILE_EXTENSIONS.indexOf(ext) === -1 || ext === '') {
            return errorBody(
              400,
              `file extension ${ext || '(none)'} is not allowed (allowed: ${FORM_FILE_EXTENSIONS.join(', ')})`,
            );
          }
          if (part.data.length > INPUT_LIMITS.FORM_FILE_MAX_BYTES) {
            return errorBody(413, `upload exceeds ${INPUT_LIMITS.FORM_FILE_MAX_BYTES} byte cap`);
          }
          const target = join(dir, sanitizeUploadName(part.filename));
          writeFileSync(target, part.data);
          files[stepId] = target;
        } else {
          answers[stepId] = part.data.toString('utf8');
        }
      }

      const contract = { kind: request.kind, prompt: request.prompt, params: safeParams(request) };
      const validated = validateInputAnswer(contract as unknown as InputRequest, { kind: 'form', answers, files });
      if (!validated.ok) return answerRefusal(validated);
      // confirm/oauth answers carry {confirmed}, not {value} — form answers
      // always carry a value string composed from the step map.
      if (validated.value.kind === 'confirm') {
        answer = { kind: 'value', value: String(validated.value.confirmed) };
      } else if (validated.value.kind === 'oauth') {
        // oauth answers don't have a value — they're confirmed flows
        answer = { kind: 'value', value: 'confirmed' };
      } else {
        answer = { kind: 'value', value: validated.value.value };
      }
    } else {
      const contract = { kind: request.kind, prompt: request.prompt, params: safeParams(request) };
      const body = asObject(req.body);
      if (!body) return errorBody(400, 'invalid json');
      const validated = validateInputAnswer(contract as unknown as InputRequest, body);
      if (!validated.ok) return answerRefusal(validated);
      // confirm/oauth answers carry {confirmed}, not {value} — serialize the
      // boolean; every other kind's answer carries the value directly.
      const storedValue =
        validated.value.kind === 'confirm' || validated.value.kind === 'oauth'
          ? String(validated.value.confirmed)
          : validated.value.value;
      answer = { kind: 'value', value: storedValue };
    }

    try {
      // C2: the ONE path that answers AND resumes a real waiting worker —
      // never call answerInputRequest directly (the AI-221 bug).
      await answerAndResume(deps.db, tenant.tenant_id, task.task_id, requestId, answer, {
        routeQueuePath: deps.routeQueuePath,
        answersDir: deps.answersDir,
        inputStore: deps.screencastInputStore,
      });
    } catch (e) {
      return ledgerErrorResponse(e);
    }
    return json({ ok: true, status: 'answered' });
  }

  async function rerouteHandler(
    req: ApiRequest,
    tenant: { tenant_id: string },
    task: TaskRow
  ): Promise<ApiResponse> {
    const body = asObject(req.body);
    if (!body) return errorBody(400, 'invalid json');
    const topic = body['topic'];
    if (typeof topic !== 'string' || !splitTopicKey(topic)) {
      return errorBody(400, 'topic must be a "<chatId>_<threadId>" key');
    }
    // WP-11 (§3.9.6): per-viewer reroute fences. A member may file into her
    // own inbox lane or HER OWN registry rows — never another account's row,
    // never an operator row. The operator's validation set is the
    // operator-owned rows only (a member row answers 400 unknown topic).
    // Supersedes the 2026-11-23 item-3 blanket member gate (which allowed
    // only the inbox lane).
    const viewer = { role: tenantRoleCached(deps.db, tenant.tenant_id), tenant_id: tenant.tenant_id };
    if (viewer.role !== 'operator') {
      const allowed =
        topic === deps.config.inboxTopic ||
        readTopicsFor(deps.topicNamesPath, viewer).some((t) => t.key === topic);
      if (!allowed) {
        return errorBody(403, 'this account can only move a request to its own topics');
      }
    }
    const topics =
      viewer.role === 'operator'
        ? readTopicsFor(deps.topicNamesPath, viewer)
        : readTopics(deps.topicNamesPath);
    if (!topics.some((t) => t.key === topic)) {
      return errorBody(400, `unknown topic: ${topic}`);
    }
    const target = splitTopicKey(topic);
    if (!target) return errorBody(400, 'topic must be a "<chatId>_<threadId>" key');
    const reason = 'operator reroute';
    try {
      transitionTask(deps.db, tenant.tenant_id, task.task_id, 'routed', {
        eventKind: 'task.rerouted',
        routedTo: topic,
        routingReason: reason,
        eventPayload: { from: task.routed_to ?? '', to: topic, reason },
      });
    } catch (e) {
      return ledgerErrorResponse(e);
    }
    // §6: reroute writes a new route entry targeting the new topic; the prior
    // topic's work is NOT aborted (§14) — /stop there remains the hard stop.
    try {
      // Schema v30 (2026-12-07): a fork's ROOT turn is re-briefed from its PARENT, with the fork framing.
      const fork = task.task_id === task.conversation_id
        ? forkRefOf(deps.db, tenant.tenant_id, task.conversation_id)
        : undefined;
      await appendRouteEntry(deps.routeQueuePath, {
        taskId: task.task_id,
        tenantId: tenant.tenant_id,
        chatId: target.chatId,
        threadId: target.threadId,
        text: buildTargetInjectionTextWithBriefing(deps.db, tenant.tenant_id, {
          taskId: task.task_id,
          requestText: task.request_text,
          reason,
          repoRoot: deps.repoRoot,
          attachments: attachmentsDisplayPaths(deps.filesDir, task.task_id),
          ...(fork !== undefined
            ? { conversationId: fork.conversationId, fork: { from: fork.conversationId, title: fork.title } }
            : { conversationId: task.conversation_id }),
          // 2026-11-24: the feedback framing applies only to the turn that
          // carried feedback_about (task_id == conversation_id); an inherited
          // follow-up reroutes as a normal turn (its own conversation's
          // briefing, the standing work contract). The client's origin banner
          // keeps reading the inherited value elsewhere (publicConversationSummary).
          feedback: task.feedback_about !== null
            && task.task_id === task.conversation_id
            ? resolveFeedbackRef(deps.db, tenant.tenant_id, task.feedback_about)
            : undefined,
          device: {
            device_os: task.device_os,
            device_install: task.device_install,
            device_timezone: task.device_timezone,
            device_locale: task.device_locale,
          },
          // WP-7 (member-tenant leak fence): the reroute entry rebuild is one
          // of the replay paths — a member task must never receive the
          // operator frame.
          role: tenantRoleCached(deps.db, tenant.tenant_id),
        }),
      });
    } catch {
      // State + event landed; a lost append leaves the task `routed` to the
      // new topic without a queued injection — visible, re-routable.
    }
    return json({ ok: true, state: 'routed', routed_to: topic });
  }
}

// --- small helpers -----------------------------------------------------------------

export function headerOf(headers: ApiRequest['headers'], name: string): string | undefined {
  const raw = headers[name];
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

function safeParams(request: InputRequestRow): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(request.params_json);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return {};
  }
  return {};
}
