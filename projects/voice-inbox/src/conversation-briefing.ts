/**
 * Conversation briefing (AI-conversation-context, Piece 1, 2026-09-10).
 *
 * The target-topic worker (`buildTargetInjectionText`) and, when a task is a
 * known continuation, the two inbox routing texts each get a bounded prose
 * recap of the conversation's prior turns, so a follow-up like "make it
 * shorter" is answerable without the worker re-asking what "it" refers to.
 *
 * Contract: `CONTRACTS.md` § "Conversation briefing (2026-09-10)". The
 * rendered format below is FROZEN — this is the golden implementation;
 * `scripts/route_task.py` carries an independent twin that must render
 * byte-identically for the same inputs (pinned by
 * `tests/test_worker_scripts.py`'s `GOLDEN_BRIEFING`/`EXPECTED_TARGET_TEXT`).
 *
 * The briefing slot is wired into `buildTargetInjectionText` (and the two
 * inbox builders) as a `${}` interpolation INSIDE the pinned backtick
 * literal — never a `+`-joined segment outside it — because
 * `sync-twins.test.ts`'s extraction regex cannot see the latter and the two
 * languages could silently diverge with a green pin.
 */

import type Database from 'better-sqlite3';
import { getConversationMeta, listConversationTasks, tenantRoleCached } from './ledger.js';
import { promptDigestFor } from './thread-notes-store.js';
import { buildTargetInjectionText, isFeedbackShapedText, FEEDBACK_TURN_CONTRACT, FORK_TURN_CONTRACT, WORK_CONTRACT, type DeviceMetaInput, type FeedbackRef, type ForkRef } from './bridge-writer.js';

// --- Constants (§3.1) --------------------------------------------------------

/** Hard cap on the whole briefing string. */
export const CONVERSATION_BRIEFING_MAX = 1200;
/** Below this budget no briefing is built at all. */
export const CONVERSATION_BRIEFING_MIN = 200;
/** Per-field clamp for a request or an answer. */
export const CONVERSATION_BRIEFING_FIELD_MAX = 400;
/** Hand-copy of the bot's `STEER_MESSAGE_MAX`; cross-package pinned by this
 * module's own test (fixture G) — a moved bot constant fails there first. */
export const STEER_MESSAGE_LIMIT = 4000;
/** A plain route entry is a worker prompt injected via the route-queue, never
 * a Telegram message — no consumer caps its length (route-queue-drain.ts /
 * voice-inbox-bridge.ts verified 2026-11-04); the 2026-11-04 incident
 * (vi-7a1b2c3d4e5f) delivered a 604-char voice ask to the worker as 34 chars
 * because the old Telegram-derived ceiling left ~74 request chars after the
 * ~3400-char template overhead and the 313-char briefing floor. Steer entries
 * stay Telegram-bound via STEER_MESSAGE_LIMIT / STEER_PREFIX_RESERVE (unchanged). */
export const ROUTE_TEXT_MAX = 8000;
/** Appended to a clamped field. */
export const BRIEFING_TRIM_MARKER = ' [trimmed]';

export interface BriefingOptions {
  conversationId: string;
  excludeTaskId: string;
  /** Rendered forward-slashed by the caller or by ledgerPathOf. */
  ledgerPath: string;
  maxChars: number;
  /** WP-7 (member-tenant leak fence): the task's tenant role — 'member'
   *  renders the tenant-filtered lookup line (§3.2 A2). Absent = operator
   *  (byte-identical to HEAD). `tenantId` on this interface is the same
   *  value the filter interpolates. */
  role?: 'operator' | 'member';
}

// --- Field rendering (§3.2) ---------------------------------------------------

/**
 * Collapse whitespace, trim, neutralise the `[Voice task ` / `[Voice inbox
 * task ` bracket shape (§1.8 — that literal is what `taskIdsInText` scans
 * for; echoing it back into a briefing would inject spurious ids into
 * `steerIntoWork`'s idempotency and origin matching), then clamp at
 * `CONVERSATION_BRIEFING_FIELD_MAX` with `BRIEFING_TRIM_MARKER`. `null` /
 * `undefined` render as `''`.
 */
function renderField(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  let value = raw.replace(/\s+/g, ' ').trim();
  if (value.length === 0) return '';
  value = value
    .replaceAll('[Voice task ', '(voice task ')
    .replaceAll('[Voice inbox task ', '(voice inbox task ');
  if (value.length > CONVERSATION_BRIEFING_FIELD_MAX) {
    value = value.slice(0, CONVERSATION_BRIEFING_FIELD_MAX) + BRIEFING_TRIM_MARKER;
  }
  return value;
}

/**
 * The single lookup line replacing the old per-turn dump: a runnable
 * `sqlite3` query against the ledger, not the prior turns inlined. Workers
 * already run direct `sqlite3` queries against this exact ledger file in
 * production, so this hands over a proven retrieval path instead of a dead
 * bare id.
 *
 * WP-7 (member-tenant leak fence, spec §3.2 A2): a member-class briefing's
 * lookup query itself carries the tenant filter (her lookup line cannot
 * return other tenants' rows) plus the filter teaching sentence mirroring the
 * frame's hard rule (§3.2 A4). Python twin: `_briefing_lookup_line` in
 * scripts/route_task.py — edit both in one commit. Operator render
 * byte-identical to HEAD.
 */
export function lookupLine(
  conversationId: string,
  ledgerPath: string,
  role: 'operator' | 'member' = 'operator',
  tenantId: string = ''
): string {
  if (role === 'member' && tenantId) {
    // SQLite single-quote literal escaping before interpolation — the line
    // runs through the sqlite3 CLI (no parameter binding on that path), so
    // the tenant id is never raw-f-string interpolated. Python twin:
    // `_sql_prompt_literal` in scripts/route_task.py — edit both in one commit.
    const tid = tenantId.replace(/'/g, "''");
    return (
      `Full turn-by-turn record: sqlite3 "${ledgerPath}" "SELECT created_at, request_text, ` +
      `result_summary FROM tasks WHERE conversation_id = '${conversationId}' ` +
      `AND tenant_id = '${tid}' ORDER BY created_at ASC". ` +
      `Filter every tasks/input_requests query by tenant_id = '${tid}'.\n`
    );
  }
  return (
    `Full turn-by-turn record: sqlite3 "${ledgerPath}" "SELECT created_at, request_text, ` +
    `result_summary FROM tasks WHERE conversation_id = '${conversationId}' ORDER BY created_at ASC".\n`
  );
}

// --- Public API ----------------------------------------------------------------

/** `db.name` (the path better-sqlite3 was opened with) forward-slashed. */
export function ledgerPathOf(db: Database.Database): string {
  return db.name.replace(/\\/g, '/');
}

interface OptionalField {
  key: 'title' | 'recap' | 'next' | 'cancelled';
  line: string;
}

const DROP_PRIORITY: Record<string, number> = { cancelled: 3, recap: 2, next: 1, title: 0 };

// The head/foot shapes both the builder and conversationBriefingFloor render —
// one copy each so the floor can never drift from what the builder actually
// needs (WP-2 delta 2026-10-15, python twin `_BRIEFING_HEAD`/`_BRIEFING_FOOT_*`
// in scripts/route_task.py: a budget between CONVERSATION_BRIEFING_MIN and the
// builder's real minimum passes the old >= MIN gate yet the builder returns ''
// and the briefing is dropped anyway).
const briefingHead = (conversationId: string, n: number): string =>
  `Conversation so far (${conversationId}): ${n} earlier turn(s), oldest first.\n`;
const BRIEFING_FOOT_FULL =
  'End of the conversation record. Do not restate what is already recorded above — state only what is new or changed.\n';
const BRIEFING_FOOT_SHORT = 'End of the conversation record.\n';

/**
 * The smallest briefing `buildConversationBriefing` can return for a
 * conversation with at least one prior turn: the head line (n=1) + the lookup
 * line + the short foot, every optional field dropped. A budget below this
 * renders ''. The twin of `conversation_briefing_floor` in
 * `scripts/route_task.py` (WP-2 delta 2026-10-15) — callers key their
 * briefing/no-briefing gate on this floor, so a gate that passes always
 * yields a non-empty briefing.
 */
export function conversationBriefingFloor(
  conversationId: string,
  ledgerPath: string,
  role: 'operator' | 'member' = 'operator',
  tenantId: string = ''
): number {
  return (
    briefingHead(conversationId, 1).length +
    lookupLine(conversationId, ledgerPath, role, tenantId).length +
    BRIEFING_FOOT_SHORT.length
  );
}

/** TS twin of `STEER_REQUEST_POINTER` in `scripts/route_task.py` (byte-pinned
 * by `sync-twins.test.ts`): points a clamped request at the on-disk record. */
export function steerRequestPointer(repoRoot: string, taskId: string): string {
  return (
    `(The operator's message is long — read it in full with: python ` +
    `"${repoRoot}/projects/voice-inbox/scripts/task_request.py" show --task ${taskId})`
  );
}

// can-fail seam: flip True only for the mutation run (2026-10-24 cancel-continuity WP2)
const WP2_CANFAIL_NEUTER = false;

/**
 * Build the bounded conversation briefing (§3.2 format, implemented
 * verbatim). Returns `''` when the conversation has no prior turns, when
 * `maxChars` cannot fit even the head + lookup line + foot, or when the
 * assembled result would exceed `maxChars` (the terminating guard — this
 * function NEVER returns a string longer than `options.maxChars`).
 *
 * When the full briefing exceeds `options.maxChars`, optional metadata fields
 * (Where it stands, Next, Title) and the cancelled-predecessor line are
 * progressively dropped lowest-survival-priority first (tie-break: longest),
 * so Title (priority 0) falls before Where it stands (priority 2) and the
 * cancelled line (priority 3) — carrying the cancelled turn's request text —
 * is the LAST survivor. Surviving optional fields retain canonical order.
 * The `cancelled` line renders only when the conversation's newest prior task
 * has state `cancelled`, after the Title/Where it stands/Next fields and
 * before the lookup line, through the same `renderField` renderer.
 */
function _taskHasGlanceCompleted(db: Database.Database, taskId: string): boolean {
  try {
    const row = db.prepare(
      "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed'"
    ).get(taskId) as { payload_json: string } | undefined;
    if (!row || !row.payload_json) return false;
    const payload = JSON.parse(row.payload_json);
    return payload.glance === true;
  } catch {
    return false;
  }
}

export function buildConversationBriefing(
  db: Database.Database,
  tenantId: string,
  options: BriefingOptions
): string {
  const candidates = listConversationTasks(db, tenantId, options.conversationId).filter(
    (t) => t.task_id !== options.excludeTaskId
  );
  // Ephemerality rule (brief 01-glance-core): skip glance-completed turns by
  // default; include one ONLY when the incoming task directly continues it.
  // A prior task is "glance-completed" when its task.completed event payload
  // contains "glance: true". "Directly continues" is realized as the
  // conversation's TRAILING glance run: a glance-completed turn is included
  // when every candidate created after it is also glance-completed — the
  // escalation reply arrives right after the glance answer(s) with no real
  // worker turn in between. conversation_id always names the conversation's
  // ROOT task (schema v3; the ledger holds no row whose conversation_id is a
  // non-root task), so an equality test against a glance task's own id could
  // never fire.
  const glanceFlags = candidates.map((task) => _taskHasGlanceCompleted(db, task.task_id));
  let trailingStart = candidates.length;
  while (trailingStart > 0 && glanceFlags[trailingStart - 1]) trailingStart -= 1;
  const prior = candidates.filter((_task, index) => !glanceFlags[index] || index >= trailingStart);
  const n = prior.length;
  if (n === 0) return '';

  const meta = getConversationMeta(db, tenantId, options.conversationId);
  const firstLine = briefingHead(options.conversationId, n);
  const optionalFields: OptionalField[] = [];
  const title = renderField(meta?.title);
  if (title.length > 0) optionalFields.push({ key: 'title', line: `Title: ${title}\n` });
  const recap = renderField(meta?.recap);
  if (recap.length > 0) optionalFields.push({ key: 'recap', line: `Where it stands: ${recap}\n` });
  const nextAction = renderField(meta?.next_action);
  if (nextAction.length > 0) optionalFields.push({ key: 'next', line: `Next: ${nextAction}\n` });
  const newestPrior = prior[n - 1];
  if (newestPrior.state === 'cancelled' && !WP2_CANFAIL_NEUTER) {
    const cancelledText = renderField(newestPrior.request_text);
    if (cancelledText.length > 0) {
      optionalFields.push({ key: 'cancelled', line: `Last turn (cancelled before it ran): ${cancelledText}\n` });
    }
  }

  const lookup = lookupLine(options.conversationId, options.ledgerPath,
    options.role ?? 'operator', tenantId);
  const footFull = BRIEFING_FOOT_FULL;
  const footShort = BRIEFING_FOOT_SHORT;

  const assemble = (fields: OptionalField[], foot: string): string =>
    firstLine + fields.map((f) => f.line).join('') + lookup + foot;

  for (const foot of [footFull, footShort]) {
    const active = [...optionalFields];
    let candidate = assemble(active, foot);
    if (candidate.length <= options.maxChars) return candidate;

    // Progressive degradation: drop lowest-survival-priority fields first (DROP_PRIORITY
    // 0 = title is most expendable, 3 = cancelled is least — the cancelled predecessor's
    // turn text must survive so a fresh worker understands what "it" refers to). On equal
    // priority, drop the longest line first.
    while (active.length > 0) {
      let dropIdx = 0;
      for (let i = 1; i < active.length; i++) {
        const best = active[dropIdx];
        const cur = active[i];
        if (
          DROP_PRIORITY[cur.key] < DROP_PRIORITY[best.key] ||
          (DROP_PRIORITY[cur.key] === DROP_PRIORITY[best.key] && cur.line.length > best.line.length)
        ) {
          dropIdx = i;
        }
      }
      active.splice(dropIdx, 1);
      candidate = assemble(active, foot);
      if (candidate.length <= options.maxChars) return candidate;
    }
  }

  // All optional fields and foot shortened; if even the floor exceeds maxChars, never overflow.
  return '';
}

/**
 * `Math.min(cap, ROUTE_TEXT_MAX - baseLength)` (§3.4) — the budget left for a
 * briefing once `baseLength` characters of the rest of the injection text are
 * already spoken for. Can return a negative number; callers compare against
 * `CONVERSATION_BRIEFING_MIN` (or the tighter `conversationBriefingFloor`)
 * before building anything.
 */
export function briefingBudget(baseLength: number, cap: number = CONVERSATION_BRIEFING_MAX, textMax: number = ROUTE_TEXT_MAX): number {
  return Math.min(cap, textMax - baseLength);
}

// --- Released-steer briefing (AI-459 follow-up, hold-release briefing gap) ---

/**
 * The route-queue entry fields `briefingForReleasedSteer` reads. Structural —
 * pa's `RouteQueueEntry` is assignable, but this module stays pa-import-free.
 */
export interface ReleasedSteerEntry {
  task_id: string | number;
  tenant_id: string;
  text: string;
  steer_conversation?: string;
}

/** Python twin `STEER_PREFIX_RESERVE` (scripts/route_task.py:344): the slack
 *  every steer text must leave for the channel prefix that is prepended at
 *  release time. Pinning it here keeps the released briefing from pushing the
 *  assembled steer text past STEER_MESSAGE_LIMIT. */
export const STEER_PREFIX_RESERVE = 200;

/**
 * The conversation briefing for a held `kind:"steer"` route-queue entry the
 * drain is about to RELEASE as a fresh turn (hold-release briefing gap,
 * AI-459 follow-up, 2026-10-17).
 *
 * A queued steer's text was built with briefing="" ("a steer lands in a
 * worker that already holds the conversation", route_task.py's
 * queued-steer composition). When the conversation's earlier work settles
 * before the steer lands, the drain's deadline-release arm injects that text
 * as a fresh turn — a worker that holds nothing. This producer returns the
 * SAME bounded briefing the route-built entries carry, for the entry's
 * `steer_conversation`, reusing `buildConversationBriefing` verbatim (one
 * source, no fork).
 *
 * Budget: `min(CONVERSATION_BRIEFING_MAX, STEER_MESSAGE_LIMIT -
 * STEER_PREFIX_RESERVE - entry.text.length)` — sized so text + prefix +
 * briefing stays under the steer limit the entry was clamped to at route
 * time. Gated on `conversationBriefingFloor` (a budget that cannot fit even
 * the head + lookup + foot renders ''), and '' for an entry without a
 * `steer_conversation` (fail-open: never a wrong-conversation briefing).
 */
export function briefingForReleasedSteer(db: Database.Database, entry: ReleasedSteerEntry): string {
  const conversationId = (entry.steer_conversation ?? '').trim();
  if (conversationId === '') return '';
  const budget = Math.min(
    CONVERSATION_BRIEFING_MAX,
    STEER_MESSAGE_LIMIT - STEER_PREFIX_RESERVE - entry.text.length
  );
  const ledgerPath = ledgerPathOf(db);
  // Leak-fence code recheck (2026-11-23): a member tenant's released steer
  // carries the member lookup line — the tenant filter in its SQL plus the
  // filter teaching sentence (spec §3.2 A2/A4) — like every route-built
  // entry. Fail-closed via tenantRoleCached; an operator entry renders
  // byte-identical.
  const role = tenantRoleCached(db, entry.tenant_id);
  const roleArgs = role === 'member' ? { role, tenantId: entry.tenant_id } : undefined;
  if (budget < conversationBriefingFloor(conversationId, ledgerPath, roleArgs?.role, roleArgs?.tenantId)) return '';
  return buildConversationBriefing(db, entry.tenant_id, {
    conversationId,
    excludeTaskId: String(entry.task_id),
    ledgerPath,
    maxChars: budget,
    ...(roleArgs !== undefined ? { role: roleArgs.role } : {}),
  });
}

/**
 * `buildTargetInjectionText` (bridge-writer.ts) plus its conversation
 * briefing, computed by rendering the base text once (§3.4's two-pass
 * budget) and passing the result as `conversationBriefing`.
 *
 * WP-2 delta 2026-10-15 (python twin `build_route_base` in
 * `scripts/route_task.py`): when the unclamped base would eat the briefing
 * floor (`conversationBriefingFloor` — the old gate keyed on
 * `CONVERSATION_BRIEFING_MIN`, so a budget of 202 passed the gate while the
 * builder's ~313-char floor still dropped the briefing), the request is
 * clamped: truncated at a word boundary and pointed at `task_request.py
 * show` via the `steerRequestPointer` twin, restoring the budget to at or
 * above the floor. The clamp keeps the briefing budget at or above the
 * builder's REAL minimum for ANY request length; a request whose briefing
 * already fits is never truncated (byte-identical passthrough). The extra
 * field is threaded through an untyped intermediate object rather than an
 * inline literal on purpose: `buildTargetInjectionText`'s parameter type gains
 * `conversationBriefing?: string` only once WP-2 lands (this module is built
 * and landed first, §7.1), and TypeScript's excess-property check would
 * reject a literal carrying a field the not-yet-updated type doesn't
 * declare; a variable of the (wider) inferred type is still structurally
 * assignable to the narrower parameter type both before and after that
 * field lands, so this compiles unchanged across the WP-1 → WP-2 boundary.
 */
export function buildTargetInjectionTextWithBriefing(
  db: Database.Database,
  tenantId: string,
  input: {
    taskId: string;
    requestText: string;
    reason: string;
    repoRoot: string;
    attachments?: readonly string[];
    conversationId: string;
    fork?: ForkRef;
    feedback?: FeedbackRef;
    device?: DeviceMetaInput;
    /** WP-7 (member-tenant leak fence): the caller-passed tenant role —
     *  flows into the frame slots, the member work contract, the device
     *  segment AND the briefing lookup line/floor. Absent = operator
     *  (byte-identical to HEAD). */
    role?: 'operator' | 'member';
  }
): string {
  const role = input.role ?? 'operator';
  const baseInput = {
    taskId: input.taskId,
    requestText: input.requestText,
    reason: input.reason,
    repoRoot: input.repoRoot,
    ...(input.fork !== undefined ? { fork: input.fork } : {}),
    ...(input.feedback !== undefined ? { feedback: input.feedback } : {}),
    ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
    ...(input.device !== undefined ? { device: input.device } : {}),
    ...(role === 'member' ? { role, tenantId } : {}),
    // 2026-10-25 feedback-turn contract: detection is pre-computed on the
    // UNCLAMPED request — a clamped render may lose the shape words, and
    // route_task.py always detects on the stored task text.
    feedbackShaped: isFeedbackShapedText(input.requestText),
  };
  const ledgerPath = ledgerPathOf(db);
  const floor = conversationBriefingFloor(input.conversationId, ledgerPath, role, tenantId);
  const pointer = steerRequestPointer(input.repoRoot, input.taskId);
  const render = (requestText: string, conversationBriefing: string): string =>
    buildTargetInjectionText({ ...baseInput, requestText, conversationBriefing });

  // 2026-10-25 feedback-turn contract: a feedback turn's TWO contract copies
  // (framing segment + work_contract slot) earn back their own bytes so its
  // briefing budget matches the pre-contract render — otherwise the bigger
  // base drops the briefing under the floor (python twin:
  // route_text_max_for_framing, applied to the same ROUTE_TEXT_MAX ceiling).
  const textMax = input.fork !== undefined
    ? ROUTE_TEXT_MAX + FORK_TURN_CONTRACT.length
    : (input.feedback !== undefined || baseInput.feedbackShaped)
    ? ROUTE_TEXT_MAX + 2 * FEEDBACK_TURN_CONTRACT.length - WORK_CONTRACT.length
    : ROUTE_TEXT_MAX;
  const rendered = render(input.requestText, '');
  let budget = briefingBudget(rendered.length, CONVERSATION_BRIEFING_MAX, textMax);
  let requestText = input.requestText;
  if (budget < floor) {
    // Clamp only when the UNCLAMPED budget would fall below the briefing
    // floor — a request whose briefing already fits is never truncated.
    // `keep` reserves the pointer and one separator so the clamped render
    // stays at or under textMax - floor (python `build_route_base`).
    const keep = (textMax - floor) - (rendered.length - input.requestText.length)
      - pointer.length - 1;
    if (keep < 1) {
      requestText = pointer;
    } else {
      let clamped = input.requestText.slice(0, keep).replace(/\s+$/, '');
      const cut = clamped.lastIndexOf(' ');
      if (cut > 0) clamped = clamped.slice(0, cut);
      requestText = clamped + ' ' + pointer;
    }
    budget = briefingBudget(render(requestText, '').length, CONVERSATION_BRIEFING_MAX, textMax);
  }

  const briefing =
    budget >= floor
      ? buildConversationBriefing(db, tenantId, {
          conversationId: input.conversationId,
          excludeTaskId: input.taskId,
          ledgerPath,
          maxChars: budget,
          role,
        })
      : '';
  const plain = render(requestText, briefing);
  const notesDigest = promptDigestFor(db, tenantId, input.conversationId);
  if (notesDigest === '') return plain;
  // Whole or nothing: the digest never squeezes the briefing or the request.
  const withNotes = buildTargetInjectionText({
    ...baseInput, requestText, conversationBriefing: briefing, notesDigest,
  });
  return withNotes.length <= textMax ? withNotes : plain;
}
