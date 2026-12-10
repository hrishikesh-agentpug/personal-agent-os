/**
 * Read-only accessor for the voice-inbox ledger (~/.pa/voice-inbox/ledger.sqlite),
 * for cross-process consumers — specifically the telegram bot's orphan reaper,
 * which has no better-sqlite3 dependency of its own and imports this module
 * from the compiled pa/dist output (the same shape as its existing pa/dist
 * imports: log.js, paths.js, worker-pids.js).
 *
 * This is a READ-ONLY, FAIL-OPEN lookup. The bot must never write into the
 * voice-inbox database, and a lookup failure (missing file, open failure,
 * missing schema, any thrown error) must never suppress the bot's own
 * recovery behavior — it returns an empty set and logs at most one warning.
 */

import type Database from 'better-sqlite3';
import { openSqliteDb } from './sqlite-driver.js';
import { existsSync } from 'fs';
import { join } from 'path';
import { paHome } from '../paths.js';
import { logger } from './log.js';

/** Terminal voice-inbox task states: once reached, a task never resumes.
 *  pa cannot import the voice-inbox package; this copy is pinned to
 *  projects/voice-inbox/src/ledger.ts TASK_TRANSITIONS by the bot's
 *  voice-inbox-state-copies.test.ts. */
export const VOICE_INBOX_TERMINAL_STATES: ReadonlySet<string> = new Set([
  'done',
  'failed',
  'cancelled',
  'transcribe_failed',
]);

const VALID_TASK_ID_RE = /^vi-[0-9a-f]{12}$/;

// SQLite's default parameter limit is 999; chunking at 400 leaves headroom
// for any future parameters in the same statement.
const ID_CHUNK_SIZE = 400;

export function voiceInboxLedgerPath(): string {
  return join(paHome(), 'voice-inbox', 'ledger.sqlite');
}

// --- tenant-role reader (WP-2, member-tenant leak fence, 2026-11-18) --------
//
// The ONE pa-side resolution seam for a tenant's role (spec §3.1: glance, the
// fallback lane gate, the typed-route carry ask and the drain self-heal probe
// all resolve through here — vi's own `tenantRoleCached` is not importable
// across the package seam). FAIL-CLOSED: a missing row, missing/corrupt
// schema, or any thrown error reads `'member'` — the inverse failure is a
// leak. Named tradeoff (R6): a transient ledger fault during an OPERATOR
// turn forks that turn into a suffixed store (loud warn, self-heals across
// calls because a THROWN resolution is never cached).

export type VoiceInboxTenantRole = 'operator' | 'member';

/** Role cache: roles are mint-time stable, so a clean read is cached by
 *  tenant id for the process lifetime. Keyed by tenant id alone — the
 *  deployment has one ledger. */
const tenantRoleCache = new Map<string, VoiceInboxTenantRole>();

/** Fail-closed role read against an OPEN ledger handle. Missing row /
 *  missing table / any throw → `'member'`. No caching here — use
 *  {@link tenantRoleCached} on hot paths. */
export function tenantRole(db: Database.Database, tenantId: string): VoiceInboxTenantRole {
  try {
    const row = db.prepare('SELECT role FROM tenants WHERE tenant_id = ?').get(tenantId) as
      | { role?: unknown }
      | undefined;
    return row !== undefined && row.role === 'operator' ? 'operator' : 'member';
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read tenant role; failing closed to member', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 'member';
  }
}

/** Cache-first wrapper over {@link tenantRole}. A CLEAN resolution (row found
 *  or provably absent) is cached — roles are mint-time stable; a THROWN read
 *  answers `'member'` for this call but is NOT cached, so the next call
 *  self-heals once the ledger recovers. */
export function tenantRoleCached(db: Database.Database, tenantId: string): VoiceInboxTenantRole {
  const cached = tenantRoleCache.get(tenantId);
  if (cached !== undefined) return cached;
  try {
    // Probe the query directly so "clean but absent" caches while a throw
    // does not — tenantRole swallows the distinction.
    const row = db.prepare('SELECT role FROM tenants WHERE tenant_id = ?').get(tenantId) as
      | { role?: unknown }
      | undefined;
    const role: VoiceInboxTenantRole = row !== undefined && row.role === 'operator' ? 'operator' : 'member';
    tenantRoleCache.set(tenantId, role);
    return role;
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read tenant role; failing closed to member (uncached)', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 'member';
  }
}

/** Path-based seam for callers with no standing handle: cache-first, then one
 *  read-only open. Missing file / open failure → `'member'` (fail-closed).
 *  Callers pass a truthy tenant id; a falsy one has no role to resolve (the
 *  store-key helper treats a falsy tenant id as the legacy/operator default
 *  before this is consulted). */
export function voiceInboxTenantRole(dbPath: string, tenantId: string): VoiceInboxTenantRole {
  const cached = tenantRoleCache.get(tenantId);
  if (cached !== undefined) return cached;
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(dbPath, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    return tenantRoleCached(db, tenantId);
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to open the voice-inbox ledger for the tenant role; failing closed to member', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 'member';
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** Account-isolation S15 (WP-18, 2026-11-26): the ONE operator-facing string
 *  a surface quotes when it would otherwise quote a member's request text.
 *  Every operator-facing consumer that renders a request text resolves the
 *  tenant role and routes through {@link operatorFacingRequest} — no second
 *  copy of this string may exist. */
export const MEMBER_REQUEST_PLACEHOLDER = "a family account's request";

/** The operator-facing text for one request: `text` itself for an operator
 *  tenant; for any other role (fail-closed includes unreadable) the
 *  placeholder with the task id, so no member request text ever reaches an
 *  operator surface. Consumers still apply their own length caps AFTER this
 *  returns. */
export function operatorFacingRequest(role: VoiceInboxTenantRole, taskId: string, text: string): string {
  if (role === 'operator') return text;
  return `${MEMBER_REQUEST_PLACEHOLDER} (${taskId})`;
}

/** Test seam: clears the role cache (roles are mint-time stable in
 *  production; only tests move them). */
export function resetTenantRoleCacheForTest(): void {
  tenantRoleCache.clear();
}

/**
 * Of the given task ids, return the subset that are in a terminal state in
 * the voice-inbox ledger. Ids not matching the vi-<12 hex> shape are dropped
 * before ever reaching sqlite. Any failure (empty input, missing file, open
 * failure, missing `tasks` table, or any other thrown error) returns an
 * empty set rather than throwing — fail-open, because a sqlite hiccup here
 * must never suppress an unrelated dispatch's recovery.
 */
export function voiceInboxTerminalTaskIds(taskIds: readonly string[]): Set<string> {
  const validIds = taskIds.filter((id) => VALID_TASK_ID_RE.test(id));
  if (validIds.length === 0) return new Set();

  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');

    const terminal = new Set<string>();
    for (let i = 0; i < validIds.length; i += ID_CHUNK_SIZE) {
      const chunk = validIds.slice(i, i + ID_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT task_id, state FROM tasks WHERE task_id IN (${placeholders})`)
        .all(...chunk) as Array<{ task_id: string; state: string }>;
      for (const row of rows) {
        if (VOICE_INBOX_TERMINAL_STATES.has(row.state)) {
          terminal.add(row.task_id);
        }
      }
    }
    return terminal;
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read voice-inbox ledger; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Set();
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** One carried task's routing-relevant state, read read-only from the
 *  voice-inbox ledger. `routedTo` is the `<chatId>_<threadId>` topic key the
 *  task was routed into (the same key shape the bot's thread stores use), or
 *  null when no destination was ever recorded. `workerDispatchId` is the
 *  destination worker's dispatch id (`tasks.worker_dispatch_id`), or null when
 *  the task was never stamped — no worker has started it yet. */
export interface VoiceInboxTaskState {
  state: string;
  routedTo: string | null;
  workerDispatchId: string | null;
}

/**
 * State + routed_to for the given task ids. Ids not matching the vi-<12 hex>
 * shape are dropped before ever reaching sqlite; ids the ledger does not know
 * are ABSENT from the map (never null-valued). Read-only, fail-open: any
 * failure (empty input, missing file, open failure, missing schema, any
 * thrown error) returns an empty map plus at most one warn — a sqlite hiccup
 * here must never suppress a caller's own recovery.
 */
export function voiceInboxTaskStates(taskIds: readonly string[]): Map<string, VoiceInboxTaskState> {
  const validIds = taskIds.filter((id) => VALID_TASK_ID_RE.test(id));
  if (validIds.length === 0) return new Map();

  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');

    const states = new Map<string, VoiceInboxTaskState>();
    for (let i = 0; i < validIds.length; i += ID_CHUNK_SIZE) {
      const chunk = validIds.slice(i, i + ID_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
       const rows = db
         .prepare(`SELECT task_id, state, routed_to, worker_dispatch_id FROM tasks WHERE task_id IN (${placeholders})`)
         .all(...chunk) as Array<{ task_id: string; state: string; routed_to: string | null; worker_dispatch_id: string | null }>;
       for (const row of rows) states.set(row.task_id, { state: row.state, routedTo: row.routed_to, workerDispatchId: row.worker_dispatch_id });
    }
    return states;
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read voice-inbox task states; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** One task's request as the operator gave it, read read-only from the
 *  voice-inbox ledger for the bot's turn-routing classifier. `requestText` is
 *  tasks.request_text: the typed text, or for a voice task the transcript once
 *  transcription lands (a placeholder before that), possibly rewritten by
 *  task_request.py clean. `transcript` is the immutable raw transcript — null
 *  for text tasks and for voice tasks not yet transcribed. */
export interface VoiceInboxTaskRequest {
  source: string;
  requestText: string;
  transcript: string | null;
}

/**
 * The operator's words for one ledger row, or undefined when the row has none
 * yet. A voice task with no transcript is not transcribed — its request_text is
 * still a placeholder. request_text wins over transcript: it is what the worker
 * is told, and after task_request.py clean it is the operator's words minus
 * filler. The bot's turn-routing classifier and `pa typesafe eval --judge` both
 * read ledger requests through this one rule.
 */
export function classifiableRequestText(row: VoiceInboxTaskRequest): string | undefined {
  const request = (row.requestText ?? '').trim();
  if (row.source === 'voice') {
    const transcript = (row.transcript ?? '').trim();
    if (transcript === '') return undefined;
    return request !== '' ? request : transcript;
  }
  return request !== '' ? request : undefined;
}

/**
 * Source, request_text and transcript for the given task ids. Same contract as
 * voiceInboxTaskStates: ids not matching the vi-<12 hex> shape are dropped
 * before ever reaching sqlite; ids the ledger does not know are ABSENT from the
 * map. Read-only, fail-open: any failure returns an empty map plus at most one
 * warn — a routing classification must never fail because the ledger did.
 */
export function voiceInboxTaskRequests(taskIds: readonly string[]): Map<string, VoiceInboxTaskRequest> {
  const validIds = taskIds.filter((id) => VALID_TASK_ID_RE.test(id));
  if (validIds.length === 0) return new Map();

  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');

    const requests = new Map<string, VoiceInboxTaskRequest>();
    for (let i = 0; i < validIds.length; i += ID_CHUNK_SIZE) {
      const chunk = validIds.slice(i, i + ID_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT task_id, source, request_text, transcript FROM tasks WHERE task_id IN (${placeholders})`)
        .all(...chunk) as Array<{ task_id: string; source: string; request_text: string | null; transcript: string | null }>;
      for (const row of rows) {
        requests.set(row.task_id, { source: row.source, requestText: row.request_text ?? '', transcript: row.transcript });
      }
    }
    return requests;
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read voice-inbox task requests; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** One conversation's steer-relevant state, read read-only from the
 * voice-inbox ledger (WP-5 D4). `workerResource` / `workerDispatchId` /
 * `originTaskId` come from the NEWEST task in the conversation that carries a
 * worker resource, whatever that task's state — a finished conversation is
 * still steerable through its thread record. `taskIds` is every task in the
 * conversation, newest first, capped at 50; the drain uses it to recognise a
 * sibling route-queue line. NOT tenant-scoped: the bot has no tenant, and a
 * conversation id is a `vi-<12 hex>` id unique across the ledger.
 * Fails open in every failure mode (missing file, missing table, any throw):
 * an empty state makes the drain HOLD the steer entry and retry, which is the
 * safe direction — it never causes a steer to be dropped or downgraded. */
export interface VoiceInboxConversationState {
  workerResource: string | null;
  workerDispatchId: string | null;
  originTaskId: string | null;
  taskIds: string[];
}

const EMPTY_CONVERSATION_STATE: VoiceInboxConversationState = {
  workerResource: null,
  workerDispatchId: null,
  originTaskId: null,
  taskIds: [],
};

/** One answered credential-class (`secret` or `text`-kind) input request,
 * read read-only from the voice-inbox ledger (auth broker Phase A, D5 second
 * clause, 2026-09-10; kind widened to text in WP-5, 2026-10-15).
 * `answer_pointer` is a path under `~/.pa/voice-inbox/answers/`; the row
 * itself never carries the answered value. */
export interface AnsweredCredentialClassRow {
  request_id: string;
  task_id: string;
  kind: string;
  answer_pointer: string | null;
  answered_at: string | null;
}

/**
 * Answered credential-class input requests (`kind IN ('secret', 'text')`)
 * with `answered_at` at or before `answeredBefore` (ISO), across every
 * tenant. This is the reaper's second retention scope (D5 + WP-5,
 * 2026-10-15): it covers worker-created secret widgets AND text asks whose
 * answer content is classified at reap time (credential-shaped answers are
 * purged; prose is kept), for rows that never grew a broker row under
 * `~/.pa/auth/requests/`, which the broker's own `delivered_at`-driven pass
 * cannot see at all.
 * Read-only, fail-open: a missing file, missing schema, or any thrown error
 * returns an empty array plus one warn — this reader must never suppress the
 * reaper's other retention passes.
 */
export function voiceInboxAnsweredCredentialClassRequests(answeredBefore: string): AnsweredCredentialClassRow[] {
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    return db
      .prepare(
        `SELECT request_id, task_id, kind, answer_pointer, answered_at FROM input_requests
         WHERE kind IN ('secret', 'text') AND status = 'answered' AND answered_at IS NOT NULL AND answered_at <= ?`
      )
      .all(answeredBefore) as AnsweredCredentialClassRow[];
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read answered credential-class requests; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** One `running` task carrying a dispatch id, read read-only from the
 * voice-inbox ledger — a candidate for the deterministic fallback's
 * dead-dispatch replay (AI-221 extension, C4, auth broker Phase A,
 * 2026-09-10). `conversation_id` is `NOT NULL DEFAULT ''` on the `tasks`
 * table (`projects/voice-inbox/src/ledger.ts`'s `LEDGER_SCHEMA_SQL`,
 * `createTask` always sets it) — never optional, same as `StuckTaskRow`'s
 * own `conversation_id` field (E34, AI-conversation-context WP-3 follow-up,
 * closing the gap that WP-3 reported: this row type never carried the
 * column the dead-dispatch briefing path needs). */
export interface RunningDispatchRow {
  task_id: string;
  tenant_id: string;
  conversation_id: string;
  routed_to: string | null;
  request_text: string;
  worker_dispatch_id: string;
  updated_at: string;
  /** v19 device metadata (AI-404, 2026-10-03) — selected so the fallback's
   *  replayed injection text carries the same device segment the first
   *  placement did. NULL on every pre-v19 row. */
  device_os: string | null;
  device_install: 'app' | 'browser' | null;
  device_timezone: string | null;
  device_locale: string | null;
}

/**
 * `running` tasks that carry a NON-EMPTY `worker_dispatch_id` and were last
 * updated at or before `updatedBefore` (ISO), oldest first. The
 * `worker_dispatch_id IS NOT NULL AND != ''` clause is load-bearing (C4): a
 * standing auth task (D3) is `running` between `pa auth request`'s
 * transitions with a NULL dispatch id — it was never dispatched to a worker
 * at all — and must never match this selector, or the fallback would
 * re-dispatch the broker's own standing conversation tasks.
 * Read-only, fail-open: same convention as every other reader in this module.
 */
export function voiceInboxRunningWithDispatch(updatedBefore: string): RunningDispatchRow[] {
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    return db
      .prepare(
        `SELECT task_id, tenant_id, conversation_id, routed_to, request_text, worker_dispatch_id, updated_at, device_os, device_install, device_timezone, device_locale FROM tasks
         WHERE state = 'running' AND worker_dispatch_id IS NOT NULL AND worker_dispatch_id != '' AND updated_at <= ?
         ORDER BY updated_at ASC`
      )
      .all(updatedBefore) as RunningDispatchRow[];
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read running dispatch tasks; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** Alias — the awaiting sweep's candidate row is identical in shape to the
 *  running sweep's; the name reads correctly at the callsite. */
export type AwaitingDispatchRow = RunningDispatchRow;

/**
 * `awaiting_input` tasks carrying a NON-EMPTY `worker_dispatch_id`, updated at
 * or before `updatedBefore` (ISO), oldest first. The dispatch-id clause is the
 * same C4 rule as voiceInboxRunningWithDispatch: a standing auth task parks at
 * awaiting_input with a NULL dispatch id and must never match. Read-only,
 * fail-open like every reader in this module.
 */
export function voiceInboxAwaitingWithDispatch(updatedBefore: string): AwaitingDispatchRow[] {
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    return db
      .prepare(
        `SELECT task_id, tenant_id, conversation_id, routed_to, request_text, worker_dispatch_id, updated_at, device_os, device_install, device_timezone, device_locale FROM tasks
         WHERE state = 'awaiting_input' AND worker_dispatch_id IS NOT NULL AND worker_dispatch_id != '' AND updated_at <= ?
         ORDER BY updated_at ASC`
      )
      .all(updatedBefore) as AwaitingDispatchRow[];
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read awaiting-input dispatch tasks; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

const VALID_REQUEST_ID_RE = /^ir-[0-9a-f]{12}$/;

/**
 * The `auth_url` a worker/backend minted for one pending `oauth` input
 * request, read read-only from the voice-inbox ledger (auth broker Phase A
 * follow-up, deep-recheck 2026-09-10). The §3.3 broker row
 * (`~/.pa/auth/requests/<id>.json`, `pa/src/lib/auth/store.ts` +
 * `projects/voice-inbox/src/auth-providers.ts`) NEVER carries `auth_url` —
 * both real writers' `AuthRequestRow` interfaces omit it — the value is
 * minted into the LEDGER's `input_requests.params_json` by
 * `oauth-mint.ts`'s `mintOauthAuthUrl` (and by `pa auth request --url`'s
 * direct `params_json` UPDATE). A caller that reads the broker-row file for
 * this value always gets null in production; this is the correct reader.
 * `request_id` is the table's primary key, so no tenant scoping is needed
 * (same convention as `voiceInboxAnsweredCredentialClassRequests`).
 * Fail-open in every failure mode (bad id shape, missing file, missing
 * schema, torn `params_json`, any thrown error): returns null, never throws.
 */
export function voiceInboxInputRequestAuthUrl(requestId: string): string | null {
  if (!VALID_REQUEST_ID_RE.test(requestId)) return null;

  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    const row = db
      .prepare('SELECT params_json FROM input_requests WHERE request_id = ?')
      .get(requestId) as { params_json: string } | undefined;
    if (!row) return null;
    const parsed = JSON.parse(row.params_json) as { auth_url?: unknown };
    return typeof parsed.auth_url === 'string' && parsed.auth_url.startsWith('https://')
      ? parsed.auth_url
      : null;
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read input request auth_url; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** One conversation's placement candidacy for the model router (spec
 *  router-as-orchestrator §3.1, WP-2). All fields describe the conversation's
 *  NEWEST task row (by `updated_at DESC, task_id DESC`). `goal` is
 *  `conversation_meta.title` when one exists, else the newest task's
 *  `request_text` — the CALLER applies the 80-char goal cap (`goal_chars`,
 *  §1.2); this reader returns it uncapped. NOT tenant-scoped: a conversation
 *  id is a `vi-<12 hex>` id unique across the ledger. */
export interface PlacementCandidate {
  conversationId: string;
  goal: string;
  status: string;
  inflight: boolean;
  routedTo: string | null;
  updatedAt: string;
}

/** Live voice-inbox task states: every non-terminal state, in the ledger's
 *  TASK_STATES order (generated SQL IN lists rely on that order). pa cannot
 *  import the voice-inbox package, so this is a pinned copy:
 *  tests/voice-inbox-ledger.test.ts re-derives it from
 *  projects/voice-inbox/src/ledger.ts TASK_TRANSITIONS. */
export const VOICE_INBOX_LIVE_STATES: ReadonlySet<string> = new Set([
  'received',
  'transcribing',
  'routed',
  'running',
  'awaiting_input',
]);

/** Task states that count as in-flight for placement purposes (§3.1): every live state. */
export const VOICE_INBOX_PLACEMENT_INFLIGHT_STATES: ReadonlySet<string> = VOICE_INBOX_LIVE_STATES;

/**
 * The ledger's conversations as placement candidates, newest-updated first,
 * capped. One window query takes each conversation's newest task row
 * (`ROW_NUMBER() ... ORDER BY updated_at DESC, task_id DESC` over
 * `conversation_id != ''`); `title` is folded in from `conversation_meta` in
 * a second query. NO SCHEMA CHANGE — reads existing columns only.
 *
 * Cap (§1.2): over `cap`, the newest-updated `cap` conversations are kept and
 * the rest dropped, with one warn line (counts + ids only, never goals —
 * §9.2 shadow invariants). m3 (spec-recheck 2026-09-19): the READER owns the
 * truncation exemption — when `currentConversationId` names a conversation
 * that truncation would drop, it is swapped INTO the kept set and the oldest
 * kept candidate is evicted instead, so the current conversation's own
 * candidate is never lost. An id that does not match the `vi-<12 hex>` shape
 * or names no ledger conversation is ignored.
 *
 * Manual/auto candidacy (spec §0.1 I-1) is enforced STRUCTURALLY: only
 * ledger conversations can be returned, and every ledger conversation is
 * operator-started by construction. Read-only, fail-open: any failure
 * (missing file, open failure, missing schema, any thrown error) returns an
 * empty array plus at most one warn — a placement decision must never fail
 * because the ledger did.
 */
export function voiceInboxPlacementCandidates(
  cap: number,
  currentConversationId?: string,
  /** Leak-fence code recheck (2026-11-23): the routing task's tenant. When
   *  given, every read is scoped to that tenant — a member's routing ask
   *  never carries the operator's conversations (their request texts), and
   *  no ask can pick another tenant's conversation to JOIN (route_task.py
   *  refuses a cross-tenant `--continues`, failing the route). Absent =
   *  the legacy unscoped read, byte-identical. */
  tenantId?: string,
): PlacementCandidate[] {
  if (!Number.isFinite(cap) || cap <= 0) return [];

  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');

    const scoped = typeof tenantId === 'string' && tenantId !== '';
    const tenantClause = scoped ? ' AND tenant_id = ?' : '';
    const tenantArgs: string[] = scoped ? [tenantId as string] : [];
    const newestPerConversation = `
      SELECT conversation_id, state, routed_to, request_text, updated_at FROM (
        SELECT task_id, conversation_id, state, routed_to, request_text, updated_at,
               ROW_NUMBER() OVER (
                 PARTITION BY conversation_id ORDER BY updated_at DESC, task_id DESC
               ) AS rn
        FROM tasks
        WHERE conversation_id != ''${tenantClause}`
    const newestCols =
      ' ) WHERE rn = 1 ORDER BY updated_at DESC';

    const kept = db
      .prepare(`${newestPerConversation}${newestCols} LIMIT ?`)
      .all(...tenantArgs, cap) as Array<{
      conversation_id: string;
      state: string | null;
      routed_to: string | null;
      request_text: string | null;
      updated_at: string | null;
    }>;

    const total = (
      db
        .prepare(`SELECT COUNT(DISTINCT conversation_id) AS n FROM tasks WHERE conversation_id != ''${tenantClause}`)
        .get(...tenantArgs) as { n: number }
    ).n;

    if (total > kept.length) {
      // m3: the current conversation's own candidate is never dropped by
      // truncation — swap it into the kept set, evict the oldest kept.
      const keepId =
        typeof currentConversationId === 'string' && VALID_TASK_ID_RE.test(currentConversationId)
          ? currentConversationId
          : undefined;
      if (keepId && !kept.some((r) => r.conversation_id === keepId)) {
        const own = db
          .prepare(`${newestPerConversation} AND conversation_id = ?${newestCols}`)
          .get(...tenantArgs, keepId) as
          | { conversation_id: string; state: string | null; routed_to: string | null; request_text: string | null; updated_at: string | null }
          | undefined;
        if (own) {
          kept.pop();
          kept.push(own);
          // Restore newest-updated-first order (stable sort keeps the SQL
          // order for equal updated_at values).
          kept.sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''));
        }
      }
      logger.warn('voice-inbox-ledger', 'placement candidates truncated at cap', {
        cap,
        total,
        dropped: total - kept.length,
        ids: kept.map((r) => r.conversation_id),
      });
    }

    const titles = new Map<string, string>();
    const ids = kept.map((r) => r.conversation_id);
    for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + ID_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT conversation_id, title FROM conversation_meta WHERE conversation_id IN (${placeholders})`)
        .all(...chunk) as Array<{ conversation_id: string; title: string | null }>;
      for (const row of rows) {
        if (typeof row.title === 'string' && row.title !== '') titles.set(row.conversation_id, row.title);
      }
    }

    return kept.map((r) => ({
      conversationId: r.conversation_id,
      goal: titles.get(r.conversation_id) ?? (r.request_text ?? ''),
      status: r.state ?? '',
      inflight: VOICE_INBOX_PLACEMENT_INFLIGHT_STATES.has(r.state ?? ''),
      routedTo: r.routed_to ?? null,
      updatedAt: r.updated_at ?? '',
    }));
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read placement candidates; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

export function voiceInboxConversationState(conversationId: string): VoiceInboxConversationState {
  if (!VALID_TASK_ID_RE.test(conversationId)) return EMPTY_CONVERSATION_STATE;

  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');

    const resourceRow = db
      .prepare(
        `SELECT task_id, worker_resource, worker_dispatch_id FROM tasks
         WHERE conversation_id = ? AND worker_resource IS NOT NULL AND worker_resource != ''
         ORDER BY updated_at DESC, task_id DESC LIMIT 1`
      )
      .get(conversationId) as
      | { task_id: string; worker_resource: string; worker_dispatch_id: string | null }
      | undefined;

    const idRows = db
      .prepare(
        `SELECT task_id FROM tasks WHERE conversation_id = ?
         ORDER BY created_at DESC, task_id DESC LIMIT 50`
      )
      .all(conversationId) as Array<{ task_id: string }>;

    return {
      workerResource: resourceRow?.worker_resource ?? null,
      workerDispatchId: resourceRow?.worker_dispatch_id ?? null,
      originTaskId: resourceRow?.task_id ?? null,
      taskIds: idRows.map((r) => r.task_id),
    };
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read voice-inbox conversation state; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return EMPTY_CONVERSATION_STATE;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** Newest operator activity recorded in the voice-inbox ledger (idle gate): the latest voice/text
 *  task creation or answered input request, as epoch ms. null when the ledger file does not exist
 *  or holds no such row. THROWS on any other failure: the idle gate reads an unreadable ledger as
 *  unknown ⇒ active, so this reader must not fail open like the others in this module. */
export function voiceInboxLastOperatorActivityMs(): number | null {
  const path = voiceInboxLedgerPath();
  if (!existsSync(path)) return null;
  const db = openSqliteDb(path, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 250');   // C13: a busy ledger throws ⇒ unknown ⇒ active; never freeze the lanes 3 s
    const t = db.prepare(`SELECT MAX(created_at) AS t FROM tasks WHERE source IN ('voice','text')`).get() as { t: string | null } | undefined;
    const a = db.prepare(`SELECT MAX(answered_at) AS t FROM input_requests WHERE status = 'answered' AND answered_at IS NOT NULL`).get() as { t: string | null } | undefined;
    const ms = [t?.t, a?.t].map((v) => (v ? Date.parse(v) : NaN)).filter((n) => Number.isFinite(n));
    return ms.length > 0 ? Math.max(...ms) : null;
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

/** Phase B (K5 serial admission): per task id, its conversation and whether
 *  ANOTHER task of that conversation is running or routed. Tasks in
 *  `taskIds` never make their own conversation busy (they are the work
 *  waiting to be admitted). Read-only, fail-open: any failure → empty map
 *  (the drain then keeps today's behavior).
 *
 *  AI-466 (2026-10-16): a row past the staleness bound does NOT count busy —
 *  a 15-day-old routed canary held a live follow-up for 40+ minutes because
 *  the busy check counted ANY non-terminal row forever. A row is excluded
 *  only when its updated_at PROVES it stale (julianday-normalized, same
 *  rule as lane-progress-watch — a raw string compare misses "+HH:MM" and
 *  space-separated shapes); an unparseable updated_at still counts busy —
 *  fail safe toward holding. A genuinely-running worker's row moves with
 *  every transition, so live work is never excluded by this bound. */
export const VOICE_INBOX_ADMISSION_STALE_MS = 24 * 60 * 60 * 1000;

export function voiceInboxConversationAdmission(
  taskIds: readonly string[],
): Map<string, { conversationId: string; busy: boolean }> {
  const validIds = [...new Set(taskIds.filter((id) => VALID_TASK_ID_RE.test(id)))];
  const out = new Map<string, { conversationId: string; busy: boolean }>();
  if (validIds.length === 0) return out;
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    const convOf = new Map<string, string>();
    for (let i = 0; i < validIds.length; i += ID_CHUNK_SIZE) {
      const chunk = validIds.slice(i, i + ID_CHUNK_SIZE);
      const rows = db
        .prepare(`SELECT task_id, conversation_id FROM tasks WHERE task_id IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as Array<{ task_id: string; conversation_id: string }>;
      for (const r of rows) if (r.conversation_id) convOf.set(r.task_id, r.conversation_id);
    }
    const pending = new Set(validIds);
    const conversations = [...new Set(convOf.values())];
    const busy = new Set<string>();
    // AI-466: exclude only PROVABLY stale rows from the busy set — a row past
    // the bound (its updated_at older than or at the 24 h cutoff) held a live
    // follow-up forever when the conversation's earlier work never dispatched.
    // julianday() normalizes every live timestamp shape (microsecond ISO-Z,
    // "+00:00" offsets, sqlite's space-separated datetime('now') output);
    // an unparseable updated_at yields NULL, so the inner AND is never true
    // and NOT(...) becomes TRUE — the row still counts busy — fail safe
    // toward holding. Do not "fix" the code to match the other reading.
    const staleCutoff = new Date(Date.now() - VOICE_INBOX_ADMISSION_STALE_MS).toISOString();
    for (let i = 0; i < conversations.length; i += ID_CHUNK_SIZE) {
      const chunk = conversations.slice(i, i + ID_CHUNK_SIZE);
      const rows = db
        .prepare(
          `SELECT task_id, conversation_id FROM tasks
           WHERE conversation_id IN (${chunk.map(() => '?').join(',')}) AND state IN ('running', 'routed')
             AND NOT (julianday(updated_at) IS NOT NULL AND julianday(updated_at) <= julianday(?))`
        )
        .all(...chunk, staleCutoff) as Array<{ task_id: string; conversation_id: string }>;
      for (const r of rows) if (!pending.has(r.task_id)) busy.add(r.conversation_id);
    }
    for (const [taskId, conversationId] of convOf) out.set(taskId, { conversationId, busy: busy.has(conversationId) });
    return out;
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read conversation admission; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** True when no task of the conversation is in received, transcribing, routed, running or
 *  awaiting_input. Rows provably stale past VOICE_INBOX_ADMISSION_STALE_MS (same julianday rule
 *  as voiceInboxConversationAdmission) are excluded, except awaiting_input: an operator question
 *  legitimately waits for days, and a turn landing in the conversation would cancel it.
 *  Any read failure → false (fail closed). */
export function voiceInboxConversationIdle(conversationId: string): boolean {
  if (!VALID_TASK_ID_RE.test(conversationId)) return false;
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    const staleCutoff = new Date(Date.now() - VOICE_INBOX_ADMISSION_STALE_MS).toISOString();
    const liveStates = [...VOICE_INBOX_LIVE_STATES];
    const busy = db
      .prepare(
        `SELECT 1 FROM tasks
         WHERE conversation_id = ? AND state IN (${liveStates.map(() => '?').join(', ')})
           AND (state = 'awaiting_input'
                OR NOT (julianday(updated_at) IS NOT NULL AND julianday(updated_at) <= julianday(?)))
         LIMIT 1`
      )
      .get(conversationId, ...liveStates, staleCutoff);
    return busy === undefined;
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read whether the conversation is idle; treating it as busy', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** created_at of the newest operator-authored task of the conversation: source IN ('voice','text')
 *  and its task.received payload_json has no "origin" key (parsed in JS, never json_extract; a
 *  malformed payload counts as machine-authored). null when none or on any failure. */
export function voiceInboxLastOperatorTurnAt(conversationId: string): string | null {
  if (!VALID_TASK_ID_RE.test(conversationId)) return null;
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    const rows = db
      .prepare(
        `SELECT t.created_at AS created_at,
                (SELECT e.payload_json FROM events e
                  WHERE e.task_id = t.task_id AND e.kind = 'task.received'
                  ORDER BY e.event_id LIMIT 1) AS payload_json
         FROM tasks t
         WHERE t.conversation_id = ? AND t.source IN ('voice', 'text')
         ORDER BY julianday(t.created_at) DESC`
      )
      .all(conversationId) as Array<{ created_at: string | null; payload_json: string | null }>;
    for (const r of rows) {
      if (!r.created_at || !r.payload_json) continue;
      let payload: unknown;
      try {
        payload = JSON.parse(r.payload_json);
      } catch {
        continue;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || 'origin' in payload) continue;
      return r.created_at;
    }
    return null;
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read the last operator turn of the conversation', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** One task row's routing+bcarrier fields, read read-only from the
 *  voice-inbox ledger. Used by the route-queue drain's carrier self-heal (F1
 *  repair, brief-04 WP-F): when a routed marker gives up after its bounded
 *  hold, the drain composes the missing carrier entry from this row and
 *  appends it to the destination channel's queue file.
 *
 *  Read-only, fail-open: a missing file, open failure, missing row, or any
 *  thrown error returns null (no self-heal, marker drops) — mirroring the
 *  drain's own fail-open seam. */
export interface VoiceInboxTaskRow {
  routed_to: string | null;
  tenant_id: string;
  request_text: string;
  conversation_id: string;
  device_os: string | null;
  device_install: 'app' | 'browser' | null;
  device_timezone: string | null;
  device_locale: string | null;
  steer_mode?: string | null;
  /** WP-S1p (2026-11-10): the conversation has another task (route_task.py's
   *  F1 `continuation_has_history` rule). Absent on stub rows. */
  continuation_has_history?: boolean;
  /** WP-S1p: a re-delivery is recorded after the task's newest `task.routed`
   *  (a `task.rerouted`, or a `task.progress` carrying `landed: true` or a
   *  `turn_group`). Absent on stub rows. */
  redelivered_since_routed?: boolean;
}

/** Read a single task row's routing+carrier fields by task_id.
 *  Fail-open: returns null on lookup miss or any error. */
export function voiceInboxTaskRow(taskId: string): VoiceInboxTaskRow | null {
  if (!VALID_TASK_ID_RE.test(taskId)) return null;
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    const row = db
      .prepare(
        `SELECT routed_to, tenant_id, request_text, conversation_id
               , device_os, device_install, device_timezone, device_locale
         FROM tasks WHERE task_id = ?`
      )
      .get(taskId) as VoiceInboxTaskRow | undefined;
    if (row) {
      try {
        const sm = db.prepare('SELECT steer_mode FROM tasks WHERE task_id = ?').get(taskId) as
          | { steer_mode: string | null }
          | undefined;
        row.steer_mode = sm?.steer_mode ?? null;
      } catch {
        row.steer_mode = null;
      }
      try {
        row.continuation_has_history =
          db
            .prepare('SELECT 1 FROM tasks WHERE tenant_id = ? AND conversation_id = ? AND task_id != ? LIMIT 1')
            .get(row.tenant_id, row.conversation_id, taskId) !== undefined;
      } catch {
        row.continuation_has_history = undefined;
      }
      try {
        row.redelivered_since_routed =
          db
            .prepare(
              `SELECT 1 FROM events e
                WHERE e.task_id = ?
                  AND (e.kind = 'task.rerouted'
                       OR (e.kind = 'task.progress'
                           AND ((CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json, '$.landed') ELSE 0 END) = 1
                                OR (CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json, '$.turn_group') ELSE NULL END) IS NOT NULL)))
                  AND julianday(e.ts) >= (SELECT MAX(julianday(r.ts)) FROM events r
                                           WHERE r.task_id = e.task_id AND r.kind = 'task.routed')
                LIMIT 1`
            )
            .get(taskId) !== undefined;
      } catch {
        row.redelivered_since_routed = false;
      }
    }
    return row ?? null;
  } catch (err) {
    logger.warn('voice-inbox-ledger', 'failed to read voice-inbox task row; failing open', {
      task_id: taskId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}

/** Wave 2 capture (2026-11-10): one task's stored operator steer mode
 *  ('queue' | 'interrupt' | 'auto' | null). Read-only and fail-open: a missing
 *  ledger, a missing column or an unknown id all read as null. */
export function voiceInboxTaskSteerMode(taskId: string, ledgerPath: string = voiceInboxLedgerPath()): string | null {
  if (!VALID_TASK_ID_RE.test(taskId)) return null;
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(ledgerPath, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    const row = db.prepare('SELECT steer_mode FROM tasks WHERE task_id = ?').get(taskId) as
      | { steer_mode: string | null }
      | undefined;
    return row?.steer_mode ?? null;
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

/** WP-FOLD (2026-11-10, vi-f0ed8aa4344c): the ids whose NEWEST
 *  `steer_outcome`-bearing `task.progress` marker is the fold word
 *  `'folded-before-start'` — written ONLY by `task_steer.py fold-note` when
 *  the drain folds a steer into a not-yet-started sibling. A fold-consumed
 *  steer has no dispatch of its own (its work rides the carrier's run), so
 *  the dispatch-start stamp skips it. Read-only and fail-open: a missing
 *  ledger, an invalid id or a corrupt payload all read as not-folded. */
export function voiceInboxFoldedTaskIds(taskIds: readonly string[]): Set<string> {
  const out = new Set<string>();
  const ids = [...new Set(taskIds.filter((id) => VALID_TASK_ID_RE.test(id)))];
  if (ids.length === 0) return out;
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT task_id, payload_json FROM events
       WHERE kind = 'task.progress' AND payload_json LIKE '%"steer_outcome"%'
       AND task_id IN (${placeholders}) ORDER BY event_id DESC`).all(...ids) as
      Array<{ task_id: string; payload_json: string }>;
    const newest = new Map<string, string>();
    for (const row of rows) if (!newest.has(row.task_id)) newest.set(row.task_id, row.payload_json);
    for (const [taskId, payloadJson] of newest) {
      try {
        const payload = JSON.parse(payloadJson) as { steer_outcome?: unknown };
        if (payload !== null && typeof payload === 'object' && payload.steer_outcome === 'folded-before-start') {
          out.add(taskId);
        }
      } catch {
        /* torn payload — not fold evidence */
      }
    }
  } catch {
    /* fail open: an unreadable ledger never blocks a stamp */
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
  return out;
}

/** Answer/redirect/steer asks (operator, 2026-12-09): the task states whose
 *  progress is "the running turn's". */
export const VOICE_INBOX_PROGRESS_STATES = ['running', 'awaiting_input'] as const;
export const PROGRESS_LOG_MAX_LINES = 8;
export const PROGRESS_LOG_MAX_CHARS = 1500;
/** Newest progress rows scanned per read (markers included). */
export const PROGRESS_LOG_SCAN_MAX = 200;

export interface ProgressLogScope {
  /** Fences the read to this task's tenant. An invalid id reads nothing. */
  anchorTaskId: string;
  /** Read these tasks. Wins over `conversationId`. */
  taskIds?: readonly string[];
  /** Read the tasks of this conversation (when `taskIds` is absent). */
  conversationId?: string;
  excludeTaskIds?: readonly string[];
}

/** True for a work step: a non-empty string `step` that is not a marker. */
export function isProgressWorkStep(payload: unknown): payload is { step: string } {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const p = payload as Record<string, unknown>;
  for (const k of ['steer_outcome', 'landed', 'turn_group', 'scheduled_callback', 'scheduled_resolved', 'live_input']) {
    if (Object.prototype.hasOwnProperty.call(p, k)) return false;
  }
  const step = p['step'];
  if (typeof step !== 'string' || step.trim() === '') return false;
  return step !== 'started' && !step.startsWith('Still working — ');
}

/** The running turn's newest work-step progress lines, oldest first: at most
 *  PROGRESS_LOG_MAX_LINES lines whose summed length is at most
 *  PROGRESS_LOG_MAX_CHARS (oldest dropped first). Read-only, tenant-fenced
 *  by the anchor task, fail-open to []. */
export function voiceInboxProgressLog(scope: ProgressLogScope, ledgerPath: string = voiceInboxLedgerPath()): string[] {
  if (!VALID_TASK_ID_RE.test(scope.anchorTaskId)) return [];
  let ids: string[] | undefined;
  let conv = '';
  if (scope.taskIds !== undefined) {
    ids = [...new Set(scope.taskIds.filter((id) => VALID_TASK_ID_RE.test(id)))];
    if (ids.length === 0) return [];
  } else {
    conv = scope.conversationId?.trim() ?? '';
    if (conv === '') return [];
  }
  const excluded = [...new Set((scope.excludeTaskIds ?? []).filter((id) => VALID_TASK_ID_RE.test(id)))];
  if (!existsSync(ledgerPath)) return [];
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(ledgerPath, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    const states = VOICE_INBOX_PROGRESS_STATES.map(() => '?').join(',');
    const params: unknown[] = [scope.anchorTaskId, ...VOICE_INBOX_PROGRESS_STATES];
    let target: string;
    if (ids !== undefined) {
      target = `t.task_id IN (${ids.map(() => '?').join(',')})`;
      params.push(...ids);
    } else {
      target = 't.conversation_id = ?';
      params.push(conv);
    }
    let exclude = '';
    if (excluded.length > 0) {
      exclude = ` AND t.task_id NOT IN (${excluded.map(() => '?').join(',')})`;
      params.push(...excluded);
    }
    params.push(PROGRESS_LOG_SCAN_MAX);
    const rows = db.prepare(
      `SELECT e.payload_json AS payload_json FROM events e
       JOIN tasks t ON t.task_id = e.task_id AND t.tenant_id = e.tenant_id
       WHERE e.kind = 'task.progress'
         AND t.tenant_id = (SELECT tenant_id FROM tasks WHERE task_id = ?)
         AND t.state IN (${states})
         AND ${target}${exclude}
       ORDER BY e.event_id DESC
       LIMIT ?`).all(...params) as Array<{ payload_json: string | null }>;
    const lines: string[] = [];
    for (const row of rows) {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload_json ?? '');
      } catch {
        continue; // torn payload
      }
      if (!isProgressWorkStep(payload)) continue;
      const line = payload.step.replace(/\s+/g, ' ').trim().slice(0, PROGRESS_LOG_MAX_CHARS);
      if (line === '') continue;
      lines.push(line);
      if (lines.length >= PROGRESS_LOG_MAX_LINES) break;
    }
    lines.reverse();
    let total = lines.reduce((n, l) => n + l.length, 0);
    while (lines.length > 0 && total > PROGRESS_LOG_MAX_CHARS) total -= lines.shift()!.length;
    return lines;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
}

/** Phase B: task id → its ledger conversation id (lane serial claims).
 *  Read-only, fail-open (empty map). */
export function voiceInboxTaskConversationIds(taskIds: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [taskId, v] of voiceInboxConversationAdmission(taskIds)) out.set(taskId, v.conversationId);
  return out;
}

/** Input request row for conversation transcript. */
export interface VoiceInboxInputRequestRow {
  request_id: string;
  task_id: string;
  kind: string;
  prompt: string;
  status: string;
  answer_pointer: string | null;
  created_at: string;
  answered_at: string | null;
}

/** Task row for conversation transcript. */
export interface VoiceInboxTranscriptTaskRow {
  task_id: string;
  state: string;
  request_text: string;
  result_summary: string | null;
  created_at: string;
}

/**
 * Full conversation transcript for a vi-<12 hex> id. Reads read-only from the
 * voice-inbox ledger. Returns null when the id is unknown or the ledger is
 * unreadable. Throws when the id is well-formed but no conversation exists.
 * 
 * Resolution: look the id up in `tasks` as `task_id`; the conversation is that
 * row's `conversation_id` (when non-empty), else the id itself. Fetch every
 * task where `conversation_id = <that>` OR `task_id = <that>`, ordered by
 * `created_at ASC, task_id ASC`.
 */
export function voiceInboxConversationTranscript(id: string): {
  conversationId: string;
  title: string | null;
  tasks: Array<VoiceInboxTranscriptTaskRow & { inputRequests: VoiceInboxInputRequestRow[] }>;
} | null {
  if (!VALID_TASK_ID_RE.test(id)) return null;

  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');

    // First, resolve the conversation id from the given task id
    const taskRow = db
      .prepare(`SELECT conversation_id FROM tasks WHERE task_id = ?`)
      .get(id) as { conversation_id: string } | undefined;

    if (!taskRow) {
      throw new Error(`Conversation not found in the voice-inbox ledger: ${id}`);
    }

    const conversationId = taskRow.conversation_id ?? id;

    // Get conversation title
    const metaRow = db
      .prepare(`SELECT title FROM conversation_meta WHERE conversation_id = ?`)
      .get(conversationId) as { title: string | null } | undefined;
    const title = metaRow?.title ?? null;

    // Get all tasks in the conversation (by conversation_id OR task_id)
    const taskRows = db
      .prepare(`
        SELECT task_id, state, request_text, result_summary, created_at
        FROM tasks
        WHERE conversation_id = ? OR task_id = ?
        ORDER BY created_at ASC, task_id ASC
      `)
      .all(conversationId, conversationId) as VoiceInboxTranscriptTaskRow[];

    if (taskRows.length === 0) {
      throw new Error(`Conversation not found in the voice-inbox ledger: ${id}`);
    }

    // Sort tasks by created_at ASC, task_id ASC to ensure correct order
    taskRows.sort((a, b) => {
      const createdCompare = a.created_at.localeCompare(b.created_at);
      if (createdCompare !== 0) return createdCompare;
      return a.task_id.localeCompare(b.task_id);
    });

    // Get input requests for all these tasks
    const taskIds = taskRows.map((r) => r.task_id);
    const requestRows = new Map<string, VoiceInboxInputRequestRow[]>();
    
    if (taskIds.length > 0) {
      for (let i = 0; i < taskIds.length; i += ID_CHUNK_SIZE) {
        const chunk = taskIds.slice(i, i + ID_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = db
          .prepare(`
            SELECT request_id, task_id, kind, prompt, status, answer_pointer, created_at, answered_at
            FROM input_requests
            WHERE task_id IN (${placeholders})
            ORDER BY created_at ASC
          `)
          .all(...chunk) as VoiceInboxInputRequestRow[];
        for (const row of rows) {
          const arr = requestRows.get(row.task_id) ?? [];
          arr.push(row);
          requestRows.set(row.task_id, arr);
        }
      }
    }

    const tasks = taskRows.map((task) => ({
      ...task,
      inputRequests: requestRows.get(task.task_id) ?? [],
    }));

    return { conversationId, title, tasks };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Conversation not found in the voice-inbox ledger:')) {
      throw err;
    }
    logger.warn('voice-inbox-ledger', 'failed to read conversation transcript; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never successfully opened */
    }
  }
}
