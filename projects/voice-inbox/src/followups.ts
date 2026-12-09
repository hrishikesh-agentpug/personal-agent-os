/**
 * Follow-ups v2 (2026-11-15) — the `followups` / `followup_actions` tables
 * (ledger schema v26). ONE writer: every change in this file is a single
 * compare-and-set UPDATE (`WHERE state IN (...)`) that bumps `version`, so two
 * actors (the operator tapping Undo, the undo timer firing) can never both
 * win; the loser sees 0 changed rows and the current row. Design:
 * projects/voice-inbox/docs/followups-v2-design.md §8–§9.
 */

import type Database from 'better-sqlite3';

export type FollowupRequested = 'auto' | 'queue' | 'redirect' | 'ask' | 'answer';
export type FollowupKind = 'queue' | 'redirect' | 'ask' | 'answer';
export type FollowupState =
  | 'new'
  | 'deciding'
  | 'decided'
  | 'queued'
  | 'redirect_waiting'
  | 'redirecting'
  | 'redirected'
  | 'picked_up'
  | 'answering'
  | 'answered'
  | 'answered_input'
  | 'covered'
  | 'released'
  | 'removed'
  | 'failed';

/** States nothing acts on again. `released` = the conversation was no longer
 *  busy by the time the message was looked at: it went out as an ordinary
 *  next turn through the normal placement path. `covered` = the reply that was
 *  running when the message arrived answered it while it waited (closed by
 *  `task_complete.py --covers`); it was never sent as its own turn. */
export const FOLLOWUP_TERMINAL_STATES: ReadonlySet<FollowupState> = new Set<FollowupState>([
  'picked_up',
  'answered',
  'answered_input',
  'covered',
  'released',
  'removed',
  'failed',
]);

export const FOLLOWUP_REQUESTED: readonly FollowupRequested[] = ['auto', 'queue', 'redirect', 'ask', 'answer'];

export interface FollowupRow {
  task_id: string;
  tenant_id: string;
  conversation_id: string;
  seq: number;
  requested: FollowupRequested;
  kind: FollowupKind | null;
  decided_by: 'operator' | 'brain' | 'fallback' | null;
  rung: string | null;
  confidence: number | null;
  reason: string | null;
  state: FollowupState;
  version: number;
  lease_until: string | null;
  target_key: string | null;
  target_record: string | null;
  target_run_seq: number | null;
  target_dispatch: string | null;
  target_task: string | null;
  undo_until: string | null;
  continued_on: string | null;
  answer_json: string | null;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export type FollowupPatch = Partial<Omit<FollowupRow, 'task_id' | 'tenant_id' | 'conversation_id' | 'seq' | 'version' | 'created_at' | 'updated_at'>>;

const PATCH_COLUMNS: ReadonlyArray<keyof FollowupPatch> = [
  'requested', 'kind', 'decided_by', 'rung', 'confidence', 'reason', 'state', 'lease_until', 'target_key',
  'target_record', 'target_run_seq', 'target_dispatch', 'target_task', 'undo_until', 'continued_on',
  'answer_json', 'attempts', 'last_error',
];

function nowIso(): string {
  return new Date().toISOString();
}

/** One row per follow-up task; a repeat create for the same task returns the
 *  existing row (idempotent — a client retry reuses its task). */
export function createFollowup(
  db: Database.Database,
  input: { tenantId: string; taskId: string; conversationId: string; requested: FollowupRequested; at?: string },
): FollowupRow {
  const existing = getFollowup(db, input.tenantId, input.taskId);
  if (existing) return existing;
  const at = input.at ?? nowIso();
  const tx = db.transaction(() => {
    const seqRow = db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM followups WHERE tenant_id = ? AND conversation_id = ?')
      .get(input.tenantId, input.conversationId) as { s: number };
    db.prepare(
      `INSERT INTO followups (task_id, tenant_id, conversation_id, seq, requested, state, version, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'new', 1, 0, ?, ?)`
    ).run(input.taskId, input.tenantId, input.conversationId, seqRow.s + 1, input.requested, at, at);
  });
  tx.immediate();
  return getFollowup(db, input.tenantId, input.taskId) as FollowupRow;
}

export function getFollowup(db: Database.Database, tenantId: string, taskId: string): FollowupRow | undefined {
  return db.prepare('SELECT * FROM followups WHERE tenant_id = ? AND task_id = ?').get(tenantId, taskId) as FollowupRow | undefined;
}

/** Every follow-up of a conversation, send order. */
export function listConversationFollowups(db: Database.Database, tenantId: string, conversationId: string): FollowupRow[] {
  return db
    .prepare('SELECT * FROM followups WHERE tenant_id = ? AND conversation_id = ? ORDER BY seq ASC')
    .all(tenantId, conversationId) as FollowupRow[];
}

/** Follow-ups something still has to act on (all tenants), oldest first. */
export function listOpenFollowups(db: Database.Database): FollowupRow[] {
  const terminal = [...FOLLOWUP_TERMINAL_STATES].map((s) => `'${s}'`).join(', ');
  return db
    .prepare(`SELECT * FROM followups WHERE state NOT IN (${terminal}) ORDER BY created_at ASC, seq ASC`)
    .all() as FollowupRow[];
}

/**
 * Compare-and-set: move to `patch.state` (or just patch) ONLY while the row
 * is still in one of `from`. Returns the new row, or undefined when the row
 * was not in `from` (someone else moved it first).
 */
export function transitionFollowup(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  from: FollowupState | readonly FollowupState[],
  patch: FollowupPatch,
  /** Also require this version — the row as the caller read it (a change in
   *  between, e.g. an operator tap re-deciding it, makes the write lose). */
  expectVersion?: number,
): FollowupRow | undefined {
  const fromList = typeof from === 'string' ? [from] : [...from];
  if (fromList.length === 0) return undefined;
  const sets: string[] = ['version = version + 1', 'updated_at = ?'];
  const values: unknown[] = [nowIso()];
  for (const col of PATCH_COLUMNS) {
    if (!(col in patch)) continue;
    sets.push(`${col} = ?`);
    const v = patch[col];
    values.push(v === undefined ? null : v);
  }
  const res = db
    .prepare(
      `UPDATE followups SET ${sets.join(', ')}
       WHERE tenant_id = ? AND task_id = ? AND state IN (${fromList.map(() => '?').join(', ')})${expectVersion !== undefined ? ' AND version = ?' : ''}`
    )
    .run(...values, tenantId, taskId, ...fromList, ...(expectVersion !== undefined ? [expectVersion] : []));
  if (res.changes === 0) return undefined;
  return getFollowup(db, tenantId, taskId);
}

/** Take (or take over) a lease: `from` states always qualify; a row already
 *  in `toState` qualifies only once its lease has expired (its holder died). */
export function acquireFollowupLease(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  from: readonly FollowupState[],
  toState: FollowupState,
  leaseMs: number,
  nowMs: number = Date.now(),
): FollowupRow | undefined {
  const now = new Date(nowMs).toISOString();
  const until = new Date(nowMs + leaseMs).toISOString();
  const res = db
    .prepare(
      `UPDATE followups SET state = ?, lease_until = ?, attempts = attempts + 1, version = version + 1, updated_at = ?
       WHERE tenant_id = ? AND task_id = ?
         AND (state IN (${from.map(() => '?').join(', ')}) OR (state = ? AND (lease_until IS NULL OR lease_until < ?)))`
    )
    .run(toState, until, now, tenantId, taskId, ...from, toState, now);
  if (res.changes === 0) return undefined;
  return getFollowup(db, tenantId, taskId);
}

// --- the operator-action idempotency log ------------------------------------------------

export function findFollowupAction(db: Database.Database, tenantId: string, actionId: string): { action: string; result: unknown } | undefined {
  const row = db
    .prepare('SELECT action, result FROM followup_actions WHERE tenant_id = ? AND action_id = ?')
    .get(tenantId, actionId) as { action: string; result: string } | undefined;
  if (!row) return undefined;
  try {
    return { action: row.action, result: JSON.parse(row.result) };
  } catch {
    return { action: row.action, result: null };
  }
}

/** Record an action's result; a duplicate id keeps the FIRST result (INSERT OR IGNORE). */
export function recordFollowupAction(
  db: Database.Database,
  input: { tenantId: string; actionId: string; taskId: string; action: string; result: unknown },
): void {
  db.prepare(
    `INSERT OR IGNORE INTO followup_actions (action_id, tenant_id, task_id, action, result, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(input.actionId, input.tenantId, input.taskId, input.action, JSON.stringify(input.result ?? null), nowIso());
}

/** Action ids are client-minted: short, URL-safe. */
export const ACTION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// --- the public shape the PWA renders ------------------------------------------------------

/** Turn parts (2026-11-30): where an answered Ask renders — answer_json.channel. */
export type AskChannel = 'ack' | 'line' | 'part' | 'not_found';
export const ASK_CHANNELS: readonly AskChannel[] = ['ack', 'line', 'part', 'not_found'];

export interface PublicFollowup {
  state: FollowupState;
  requested: FollowupRequested;
  kind: FollowupKind | null;
  decided_by: FollowupRow['decided_by'];
  reason: string | null;
  version: number;
  undo_until: string | null;
  target_task: string | null;
  continued_on: { from: string; to: string } | null;
  answer: { ack: boolean; source: string; channel: AskChannel | null } | null;
  last_error: string | null;
}

function parseJson<T>(raw: string | null): T | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function publicFollowup(row: FollowupRow): PublicFollowup {
  const answer = parseJson<{ ack?: unknown; source?: unknown; channel?: unknown }>(row.answer_json);
  const cont = parseJson<{ from?: unknown; to?: unknown }>(row.continued_on);
  return {
    state: row.state,
    requested: row.requested,
    kind: row.kind,
    decided_by: row.decided_by,
    reason: row.reason,
    version: row.version,
    undo_until: row.undo_until,
    target_task: row.target_task,
    continued_on: cont && typeof cont.from === 'string' && typeof cont.to === 'string' ? { from: cont.from, to: cont.to } : null,
    answer: answer
      ? {
          ack: answer.ack === true,
          source: typeof answer.source === 'string' ? answer.source : '',
          channel: (ASK_CHANNELS as readonly unknown[]).includes(answer.channel) ? (answer.channel as AskChannel) : null,
        }
      : null,
    last_error: row.last_error,
  };
}
