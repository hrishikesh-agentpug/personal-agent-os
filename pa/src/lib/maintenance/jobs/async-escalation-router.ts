/**
 * async-escalation-router — deliver a free-stack lane's escalation to the
 * operator as a real delivery instead of a line in a lane log
 * (async-work-visibility WP-4, SPEC §5).
 *
 * THE PROBLEM (§5.1). `lane.sh` writes
 * `ESCALATE <brief> — free stack exhausted …; orchestrator: fall back to the
 * global waterfall` into `$LANE_LOG_DIR/lane.status` and moves on. A lane is a
 * shell loop: it cannot send a bus message, mint a card, or page anyone.
 * Today's escalations are scattered across a dozen `LANE_LOG_DIR`s and no
 * single watcher sees them all. This job is that watcher.
 *
 * THE ROUTER (§5.2). Every minute: read the async-work registry
 * (`readLiveAsyncWork`, the ONE queryable view of live lane work — WP-1),
 * select the escalated rows, dedup one delivery per escalation, and hand the
 * message to `deliverOperatorOutput` — the single delivery door. No new
 * transport, no second store, no third path to the operator.
 *
 * WHAT COUNTS AS AN ESCALATION. Two row states, one signal:
 *  - `state === 'failed'` — the per-brief terminal token. §5.2's filter. The
 *    lane's `async_emit failed` fires for BOTH the ESCALATE and the HALT
 *    insertion points (§2.2), so the sub-token in `note` decides: the second
 *    colon-separated token is `escalate` (route) or `halt` (do NOT route —
 *    §5.2: a HALT is a FAIL/BLOCKED verdict the operator reviews, not an
 *    escalation).
 *  - `state === 'escalated'` — the LANE-terminal token (§1.4): written at
 *    `QUEUE DONE` when at least one brief escalated this run. This one is
 *    load-bearing, not a bonus: the registry aggregates ONE row per lane with
 *    the NEWEST state token (§1.4), and a lane moves straight from `ESCALATE
 *    <brief N>` to `START <brief N+1>` — so a 60 s-cadence router would miss
 *    the transient `failed` token for every brief but the last. The terminal
 *    `escalated` row is the copy that SURVIVES the run.
 *
 * THE SPEC AMBIGUITY, NAMED (§5.2 vs §2.1/§2.2/§8.4). §5.2 says "filter to rows
 * where `state === 'failed'` AND `note` contains ESCALATE", and §8.4 says the
 * note is written `failed:escalate:…` / `failed:halt:…`. §2.1's `async_emit`
 * helper produces `failed:<taskId>:<brief>` instead — there is no sub-token in
 * the writer as specified. This job therefore reads the discriminator where it
 * can and stays FAIL-OPEN where it cannot:
 *  - second token `escalate`  → route
 *  - second token `halt`      → skip
 *  - anything else / no note  → route (the state token said `failed`, and a
 *    MISSED escalation is the failure this whole job exists to prevent; the
 *    24 h dedup bounds the noise). A WP-3 lane writer that emits the sub-token
 *    gets the strict §5.2 behaviour for free.
 *
 * DEDUP (§5.4). `~/.pa/async-escalation-router-state.json`, one entry per
 * delivery ATTEMPT, pruned past 24 h by this job itself (state module:
 * ./async-escalation-router-state.ts). Attempt, not success: §5.2 step 5 — the
 * router never retries a delivery, because `deliverOperatorOutput` already
 * lands transient failures in the delivery DLQ and the bot's `queue-drain`
 * `pwa-dlq` source replays them. Recording only successes would re-attempt
 * every minute and turn one outage into a DLQ flood.
 *
 * LOCKED-UP AGGREGATION. A `failed` row is keyed `${laneId}:${brief}`; the
 * lane-terminal `escalated` row is keyed `${laneId}`. Either suppresses the
 * other, so the two copies of one escalation can never produce two cards: a
 * per-brief row is suppressed by the lane key too, and the lane-terminal row
 * is suppressed by ANY `${laneId}:*` entry. The result is exactly one card per
 * escalation, and one per brief when a lane escalates more than one.
 *
 * NOT REGISTERED HERE. `MAINTENANCE_JOBS` is this WP's file too, but the entry
 * lives in `../registry.ts` (import + array row), never as a side effect of
 * importing this module.
 *
 * WP-I — THE UNBOUND-RUN ARM + ADOPTION (2026-11-05, uniform-lane-lines WP-I;
 * silent bookkeeper since 2026-11-11). The operator directive: not a single
 * execution may be unobservable. A lane launched WITHOUT a task binding
 * (`LANE_TASK_ID` unset — no `tt-`/`vi-` id anywhere in its registry note) has
 * no conversation to report into. A row in state `started`/`running` whose note
 * carries no task id is UNBOUND. This pass RECORDS each unbound run ONCE per
 * run in `~/.pa/lane-adoption.jsonl` — with an EMPTY task id and NO operator
 * delivery of any kind (no card, no attention record): the System surface
 * already observes every lane run (its Activity feed lists all lanes, its
 * Attention feed lists failures). The entry (a) dedups per run and (b)
 * supersedes any stale card-era vi- binding, so lane.sh/lane-v2.sh's
 * `adopted_task_id` never routes a relaunched run's progress into a dead
 * pre-fix turn; legacy-era entries carrying a real vi- id keep their routing
 * semantics (the escalation arm's adopted-turn originTask, below).
 * "Once per run" is keyed on the run identity: laneId + the registry's newest
 * `started`-token ts (`lastStartedAt`, WP-I's readLiveAsyncWork witness). A
 * crashed-then-relaunched run writes a newer started token — strictly newer
 * witness ⇒ a NEW run ⇒ it is recorded again; the same run's later passes are
 * suppressed.
 *
 * 2026-11-11: the operator rejected the arm's original delivery — it minted a
 * machine-turn card titled "A background job has no conversation to report
 * into" into the inbox conversation 0_0 (live instances vi-d8e294f45607,
 * vi-72e43f22cf1a, vi-200acd6d8217, vi-a4e6215ffff3): machine-speak in the
 * inbox, and redundant — the System surface already observes every lane run
 * (Activity lists all runs, Attention lists failures — the no-junk-threads
 * ruling of 2026-10-29). The card was also born `done`, so the lane's later
 * progress posts into it were rejected (live STEPFAIL evidence) — the
 * mint-a-turn mechanism never worked. The arm now only appends the
 * adoption-store entry (taskId ''), which (a) dedups per run and (b)
 * supersedes stale card-era vi- bindings so lane.sh/lane-v2.sh
 * `adopted_task_id` never routes a relaunched run's progress into a dead
 * pre-fix turn.
 *
 * 2026-11-17 (operator directive, feedback vi-3eff01c82e5a): escalations NEVER
 * mint an inbox card — BOUND or UNBOUND. An escalation is orchestrator-facing
 * machine-speak ("orchestrator: fall back to the global waterfall"); the
 * conversation-bound arm still delivered it AS a card via
 * `deliverOperatorOutput` with `originTask` (live card to the operator at
 * 08:02 local: "Background lane task-logs escalated: demo-build …"). Every
 * escalation now takes the attention path: the SAME record on the System
 * surface's Attention feed (`~/.pa/infra-alerts.json`) the unbound path
 * writes, with the task/conversation pointer in the record's `taskId` as the
 * trace. The orchestrating session does not need a card either — it is woken
 * by its own completion watch on the lane (live proof: yesterday's wake turn
 * read the lane report). The delivery seam is RETIRED: this module no longer
 * imports any delivery door, and no `deliver` dep survives. This note
 * supersedes every card-era sentence above.
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { log } from '../../log.js';
import { paHome } from '../../../paths.js';
import {
  escalationStatePath,
  readEscalationDedup,
  pruneEscalationDedup,
  writeEscalationDedup,
  ESCALATION_DEDUP_RETENTION_MS,
} from './async-escalation-router-state.js';
import {
  appendLaneAdoption,
  laneAdoptionStatePath,
  readLaneAdoptions,
  type LaneAdoptionEntry,
} from './lane-adoption-state.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'async-escalation-router';

/** §5.2: "1 min cadence — the escalation must be timely". */
export const JOB_EVERY_MS = 60_000;

/** WP-I: the adoption-store entry's conversation field — bookkeeping only,
 *  NOT a delivery destination (the arm makes no delivery since 2026-11-11).
 *  The pre-seeded PWA Inbox lane (`pa init` seeds it; `0_0` = reserved inbox),
 *  kept as a FIXED key for continuity with the card-era entries. */
export const ADOPTION_INBOX_CONVERSATION = '0_0';

/** The voice-inbox task-id grammar the card writer's `--origin-task` accepts
 *  (commands/watch.ts). A lane launched with a malformed `LANE_TASK_ID` must
 *  still get its escalation DELIVERED — to the alerts conversation — rather
 *  than have the card transport reject the whole delivery. */
export const ORIGIN_TASK_RE = /^vi-[0-9a-f]{12}$/;

/** The six state tokens of the registry (§1.2). */
export type AsyncWorkState = 'started' | 'running' | 'blocked' | 'done' | 'failed' | 'escalated';

/**
 * The router's view of one registry row (§1.3's `AsyncWorkRow`). Declared
 * structurally rather than imported so WP-4's build does not depend on WP-1's
 * landing order; `note` is optional because §1.3's published interface does
 * not carry it (the sub-token it may hold is read defensively — see header).
 */
export interface AsyncWorkRowLike {
  laneId: string;
  taskId: string | null;
  brief: string | null;
  state: AsyncWorkState;
  startedAt: string;
  lastTransitionAt: string;
  pid: number | null;
  live: boolean;
  note?: string;
  /** WP-I's relaunch witness (`readLiveAsyncWork` always populates it; typed
   *  optional so consumer fixtures compile untouched). */
  lastStartedAt?: string | null;
  /** First task id any token of the run named (registry `boundTaskId`,
   *  2026-11-08). undefined = the producer does not say (fixtures); null = the
   *  registry looked and NO token of the run ever named a task. */
  boundTaskId?: string | null;
}

export type EscalationVerdict = 'escalate' | 'halt' | 'unknown';

/** The second colon-separated token of a `failed:…` note, when the lane
 *  writer emits the §8.4 sub-token form. */
export function escalationVerdict(row: Pick<AsyncWorkRowLike, 'note'>): EscalationVerdict {
  const note = typeof row.note === 'string' ? row.note : '';
  if (note === '') return 'unknown';
  const parts = note.split(':');
  const sub = (parts[1] ?? '').trim().toLowerCase();
  if (sub === 'escalate') return 'escalate';
  if (sub === 'halt') return 'halt';
  // ESCALATE also matches an UNANCHORED scan (§5.2's own wording is "note
  // contains ESCALATE"): over-routing is bounded by the dedup, so it is the
  // safe direction.
  if (/escalat/i.test(note)) return 'escalate';
  // HALT is deliberately NOT scanned unanchored. A brief legitimately named
  // `halt-on-error-…` sits at exactly the position a substring scan would
  // read, and silently suppressing a real escalation is the one failure this
  // job exists to prevent. Only an exact colon-delimited token counts.
  if (parts.some((p) => p.trim().toLowerCase() === 'halt')) return 'halt';
  return 'unknown';
}

export interface EscalationCandidate {
  laneId: string;
  /** '' for the lane-terminal `escalated` row (§2.2 emits `QUEUE DONE` with no
   *  brief — the escalation is lane-level, and the per-brief rows that carry
   *  the brief names were routed on their own pass). */
  brief: string;
  taskId: string | null;
  state: 'failed' | 'escalated';
  lastTransitionAt: string;
  live: boolean;
}

/** The dedup key (§5.2 step 3 + the lane-terminal rule in the header). */
export function dedupKeyFor(c: EscalationCandidate): string {
  return c.brief === '' ? c.laneId : `${c.laneId}:${c.brief}`;
}

/**
 * Select the rows this pass must consider, newest-first, one candidate per
 * dedup key. Pure.
 */
export function selectEscalations(rows: readonly AsyncWorkRowLike[]): EscalationCandidate[] {
  const byKey = new Map<string, EscalationCandidate>();
  for (const row of rows) {
    if (!row || typeof row.laneId !== 'string' || row.laneId === '') continue;
    let state: 'failed' | 'escalated';
    if (row.state === 'escalated') {
      state = 'escalated';
    } else if (row.state === 'failed') {
      if (escalationVerdict(row) === 'halt') continue; // §5.2: HALT is never routed
      state = 'failed';
    } else {
      continue; // started/running/blocked/done — not an escalation
    }
    const candidate: EscalationCandidate = {
      laneId: row.laneId,
      brief: typeof row.brief === 'string' ? row.brief : '',
      // The run's OWN binding wins: the newest token may carry none (lane.sh's
      // `failed:escalate:<task>:<brief>` parses taskId null; terminal tokens
      // are bare), so fall back to the first task id ANY token of the run named.
      taskId:
        typeof row.taskId === 'string' && row.taskId !== ''
          ? row.taskId
          : typeof row.boundTaskId === 'string' && ORIGIN_TASK_RE.test(row.boundTaskId)
            ? row.boundTaskId
            : null,
      state,
      lastTransitionAt: typeof row.lastTransitionAt === 'string' ? row.lastTransitionAt : '',
      live: row.live === true,
    };
    const key = dedupKeyFor(candidate);
    const existing = byKey.get(key);
    // The registry already aggregates one row per lane, so a collision here is
    // a defensive case: keep the most recently transitioned copy.
    if (!existing || Date.parse(candidate.lastTransitionAt) > Date.parse(existing.lastTransitionAt)) {
      byKey.set(key, candidate);
    }
  }
  return [...byKey.values()];
}

/** §5.2 step 3's suppression rule, after the window prune. */
export function isSuppressed(
  entries: Record<string, string>,
  c: EscalationCandidate,
): boolean {
  const key = dedupKeyFor(c);
  if (entries[key] !== undefined) return true;
  // The two copies of one escalation share one card.
  if (c.brief === '') {
    return Object.keys(entries).some((k) => k.startsWith(`${c.laneId}:`));
  }
  return entries[c.laneId] !== undefined;
}

/**
 * §5.2's ref id. The SPEC spells it `s-async-<laneId>-<brief>`; that is not the
 * repo's ref grammar (`_Ref: s-<12 hex>_`, the shape `pa ref`, the alert
 * census's strip rule and sendToTelegram's trailer-reuse regex all assume), so
 * the escalation's identity is HASHED into a conforming 12-hex ref instead:
 * deterministic per (lane, brief) — the same escalation recurring past the
 * 24 h window is traceable as one thing — and shaped like every other ref.
 */
export function escalationRefId(c: EscalationCandidate): string {
  const digest = createHash('sha1').update(`${c.laneId}:${c.brief}`).digest('hex').slice(0, 12);
  return `s-${digest}`;
}

// ---------------------------------------------------------------------------
// WP-I (2026-11-05): the unbound-run predicate, selection, identity and surface
// ---------------------------------------------------------------------------

/** The task-binding grammar in a registry note: `tt-`/`vi-` + hex. The same
 *  predicate as today's audit grep ("no tt-/vi- id in the note"). Anchored on
 *  a non-alphanumeric left neighbour so a brief legitimately containing
 *  `activ-abc123` never reads as a binding. */
export const TASK_BINDING_RE = /(?:^|[^A-Za-z0-9])(?:tt|vi)-[0-9a-f]+/i;

/** Binding grace window (2026-11-08, adoption-race fix). A lane's task binding
 *  rides its first `running:<vi-…>:<brief>` line, which can land MINUTES after
 *  the binding-less `started` token (admit / file-lock waits happen between
 *  them; live instance: started 10:54:37, running:vi-… 10:59:58). A run whose
 *  only evidence is `started` is therefore not unbound until this much time has
 *  passed since that token. Env `PA_ADOPTION_BINDING_GRACE_MS` (positive int,
 *  default 10 min; junk falls back to the default). */
export const ADOPTION_BINDING_GRACE_DEFAULT_MS = 600_000;
export function adoptionBindingGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PA_ADOPTION_BINDING_GRACE_MS);
  return Number.isInteger(n) && n > 0 ? n : ADOPTION_BINDING_GRACE_DEFAULT_MS;
}

/** A row whose newest token carries no binding. `running`/`started` rows, plus
 *  terminal `done`/`failed`/`escalated` rows (WP-5 clause b) ONLY when the
 *  registry positively says no token of the run ever named a task
 *  (`boundTaskId === null`) — lane.sh's terminal tokens carry no binding even
 *  on a bound lane, so the newest token alone proves nothing there. The parsed
 *  `taskId` alone is NOT enough — the note grammar's strict form reads only
 *  `vi-` ids, so a bound `tt-` lane parses as taskId null; the note is the
 *  witness. Any token naming a task (`boundTaskId`) means bound. Pure. */
export function isUnboundRunRow(
  row: Pick<AsyncWorkRowLike, 'state' | 'note' | 'taskId'> & { boundTaskId?: string | null },
): boolean {
  const live = row.state === 'running' || row.state === 'started';
  const terminal = row.state === 'done' || row.state === 'failed' || row.state === 'escalated';
  if (!live && !(terminal && row.boundTaskId === null)) return false;
  if (typeof row.taskId === 'string' && row.taskId !== '') return false;
  if (typeof row.boundTaskId === 'string' && row.boundTaskId !== '') return false;
  const note = typeof row.note === 'string' ? row.note : '';
  return !TASK_BINDING_RE.test(note);
}

/** One unbound run to surface. */
export interface UnboundRunCandidate {
  laneId: string;
  state: 'started' | 'running' | 'done' | 'failed' | 'escalated';
  /** The run identity witness: the registry's newest started-token ts. */
  lastStartedAt: string | null;
  lastTransitionAt: string;
}

/** Newest-transition-wins selection, one candidate per lane (the registry
 *  already aggregates one row per lane; collisions are defensive). Pure. */
export function selectUnboundRuns(
  rows: readonly AsyncWorkRowLike[],
  nowMs: number = Date.now(),
  graceMs: number = adoptionBindingGraceMs(),
): UnboundRunCandidate[] {
  const byLane = new Map<string, UnboundRunCandidate>();
  for (const row of rows) {
    if (!row || typeof row.laneId !== 'string' || row.laneId === '') continue;
    if (!isUnboundRunRow(row)) continue;
    if (row.state === 'started') {
      // started-only evidence: the binding may still be on its way (see
      // adoptionBindingGraceMs). Adopt only once the grace has elapsed.
      const witness = Date.parse(row.lastStartedAt ?? row.startedAt);
      if (!Number.isFinite(witness) || nowMs - witness < graceMs) continue;
    }
    const candidate: UnboundRunCandidate = {
      laneId: row.laneId,
      state: row.state as UnboundRunCandidate['state'],
      lastStartedAt: typeof row.lastStartedAt === 'string' && row.lastStartedAt !== '' ? row.lastStartedAt : null,
      lastTransitionAt: typeof row.lastTransitionAt === 'string' ? row.lastTransitionAt : '',
    };
    const existing = byLane.get(candidate.laneId);
    if (!existing || Date.parse(candidate.lastTransitionAt) > Date.parse(existing.lastTransitionAt)) {
      byLane.set(candidate.laneId, candidate);
    }
  }
  return [...byLane.values()];
}

/** The relaunch rule: only a STRICTLY newer started-token witness than the
 *  stored adoption's is a new run. Missing witnesses on either side never
 *  manufacture a new run (a re-surface is the defect, silence is safe — the
 *  escalation arms still route the outcome). Pure. */
export function isNewRunForAdoption(storedStartedAt: string, current: string | null): boolean {
  if (storedStartedAt === '' || current === null || current === '') return false;
  const a = Date.parse(storedStartedAt);
  const b = Date.parse(current);
  return Number.isFinite(a) && Number.isFinite(b) && b > a;
}

/** WP-I's ref: deterministic per run identity (lane + started token), hashed
 *  into the repo's ref grammar — same rule as `escalationRefId`. */
export function adoptionRefId(c: UnboundRunCandidate): string {
  const digest = createHash('sha1')
    .update(`adopt:${c.laneId}:${c.lastStartedAt ?? ''}`)
    .digest('hex')
    .slice(0, 12);
  return `s-${digest}`;
}

/** The message (§5.2 step 4). Plain operator language; no ids in the subject.
 *  Text only (2026-11-17): there is no delivery to carry opts — the attention
 *  record stores refId/taskId itself. */
export function buildEscalationDelivery(c: EscalationCandidate): { subject: string; body: string } {
  // A brief-less row is the lane-terminal `escalated` token; a `failed` row
  // with no brief is a writer that emitted the state without one. Say which,
  // rather than labelling both as a finished lane.
  const briefLabel =
    c.brief !== ''
      ? c.brief
      : c.state === 'escalated'
        ? '(lane finished with an escalation)'
        : '(brief not recorded)';
  const subject = `Background lane ${c.laneId} escalated: ${briefLabel}`;
  const body = [
    `The free stack could not complete "${briefLabel}" — every free helper was rate-limited or down.`,
    'The lane has moved on. Fall back to the global waterfall for this brief.',
    '',
    `Lane: ${c.laneId}`,
    `Brief: ${c.brief === '' ? 'not recorded' : c.brief}`,
    `Task: ${c.taskId ?? 'none'}`,
  ].join('\n');
  return { subject, body };
}

// ---------------------------------------------------------------------------
// The attention path (no-junk-threads, 2026-10-29): infrastructure alerts
// without an operator conversation NEVER mint a thread. Since 2026-11-17
// EVERY escalation lands here — the former conversation-bound arm (and its
// `isConversationBound` predicate) is gone; a valid vi- `taskId` rides the
// record as the trace pointer, never a delivery destination.
// ---------------------------------------------------------------------------

/** Same window as the dedup (§5.4): the alert ages out with the escalation
 *  that produced it. The surface applies the same bound on read. */
export const INFRA_ALERTS_RETENTION_MS = ESCALATION_DEDUP_RETENTION_MS;

/** Size bound on the store — escalations are rare; 40 covers any real day. */
export const INFRA_ALERTS_CAP = 40;

/** One durable infra alert: the SAME plain-language text the thread would
 *  have carried, plus the pointers (ref id / task id) to investigate it. */
export interface InfraAlertRecord {
  key: string;
  subject: string;
  body: string;
  refId: string;
  laneId: string;
  brief: string;
  taskId: string | null;
  at: string;
}

/** Resolved at CALL time — PA_HOME is a per-test/per-process override. */
export function infraAlertsPath(): string {
  return join(paHome(), 'infra-alerts.json');
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Tolerant read of `~/.pa/infra-alerts.json` (flat map, dedup key → record).
 *  Never throws: missing/corrupt reads as empty — a lost alert store costs at
 *  most one silent 24 h window, while a throwing one kills the whole routing
 *  pass. Malformed records are dropped, never guessed. */
export function readInfraAlerts(path: string): Record<string, InfraAlertRecord> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return {};
  }
  if (text.trim() === '') return {};
  const body = text.replace(/^﻿/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  if (!isPlainRecord(parsed)) return {};
  const entries: Record<string, InfraAlertRecord> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === '' || !isPlainRecord(value)) continue;
    const subject = typeof value.subject === 'string' ? value.subject : '';
    const bodyText = typeof value.body === 'string' ? value.body : '';
    const at = typeof value.at === 'string' ? value.at : '';
    if (!subject || !bodyText || !Number.isFinite(Date.parse(at))) continue;
    entries[key] = {
      key,
      subject,
      body: bodyText,
      refId: typeof value.refId === 'string' ? value.refId : '',
      laneId: typeof value.laneId === 'string' ? value.laneId : '',
      brief: typeof value.brief === 'string' ? value.brief : '',
      taskId: typeof value.taskId === 'string' && value.taskId !== '' ? value.taskId : null,
      at,
    };
  }
  return entries;
}

/** Drop alerts past the window, then keep only the newest `cap`. Pure. */
export function pruneInfraAlerts(
  entries: Record<string, InfraAlertRecord>,
  now: number,
  retentionMs: number = INFRA_ALERTS_RETENTION_MS,
  cap: number = INFRA_ALERTS_CAP,
): { entries: Record<string, InfraAlertRecord>; pruned: string[] } {
  const kept: Record<string, InfraAlertRecord> = {};
  const pruned: string[] = [];
  for (const [key, value] of Object.entries(entries)) {
    const at = Date.parse(value.at);
    if (!Number.isFinite(at) || now - at > retentionMs) {
      pruned.push(key);
      continue;
    }
    kept[key] = value;
  }
  const overflow = Object.keys(kept).length - cap;
  if (overflow > 0) {
    const oldest = Object.entries(kept)
      .sort((a, b) => Date.parse(a[1].at) - Date.parse(b[1].at))
      .slice(0, overflow);
    for (const [key] of oldest) {
      delete kept[key];
      pruned.push(key);
    }
  }
  return { entries: kept, pruned };
}

/** Atomic whole-file write (unique tmp sibling + rename) — the dedup store's
 *  idiom. Throws on failure; the caller logs and leaves the previous file. */
export function writeInfraAlerts(path: string, entries: Record<string, InfraAlertRecord>): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* the tmp never existed, or is already gone */
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The reader seam (WP-1's `readLiveAsyncWork`)
// ---------------------------------------------------------------------------

export type ReadLiveAsyncWorkFn = (now?: number) => Promise<AsyncWorkRowLike[]>;

let warnedMissingReader = false;

/**
 * Default reader: `readLiveAsyncWork` from the observation store (WP-1, §1.3).
 *
 * Imported DYNAMICALLY and read through a shape guard on purpose: the reader
 * lands in a different work package, and a static import would make this
 * module — and every test that imports it — uncompilable until that package
 * lands. Until it does, the job is inert (a warn-once, no rows, no delivery)
 * rather than crashing the maintenance pass. The guard is also the runtime
 * truth: an absent export is an absent export however it got that way.
 */
export async function defaultReadLiveAsyncWork(now: number): Promise<AsyncWorkRowLike[]> {
  const mod = (await import('../../observations.js')) as unknown as {
    readLiveAsyncWork?: (now?: number, opts?: unknown) => Promise<unknown>;
  };
  if (typeof mod.readLiveAsyncWork !== 'function') {
    if (!warnedMissingReader) {
      warnedMissingReader = true;
      log('warn', MODULE, 'observations.readLiveAsyncWork is absent in this build — no async-work registry to route (warn-once per process)', {});
    }
    return [];
  }
  const rows = await mod.readLiveAsyncWork(now);
  return Array.isArray(rows) ? (rows as AsyncWorkRowLike[]) : [];
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

export interface AsyncEscalationRouterDeps {
  /** The registry read (§1.3). Default: the real `readLiveAsyncWork`. */
  readLiveAsyncWork?: ReadLiveAsyncWorkFn;
  /** Dedup store path. Resolved at call time. */
  statePath?: () => string;
  /** Attention store path (unbound escalations). Resolved at call time. */
  alertsPath?: () => string;
  /** WP-I adoption store path. Resolved at call time. */
  adoptPath?: () => string;
  /** Dedup + alert window. Default 24 h (§5.4). */
  retentionMs?: number;
}

export async function runAsyncEscalationRouter(
  nowMs: number,
  deps: AsyncEscalationRouterDeps = {},
): Promise<MaintenanceJobResult> {
  const statePath = deps.statePath?.() ?? escalationStatePath();
  const alertsPath = deps.alertsPath?.() ?? infraAlertsPath();
  const adoptPath = deps.adoptPath?.() ?? laneAdoptionStatePath();
  const retentionMs = deps.retentionMs ?? ESCALATION_DEDUP_RETENTION_MS;
  const read = deps.readLiveAsyncWork ?? defaultReadLiveAsyncWork;

  // --- step 1: the dedup store, pruned (§5.4) ------------------------------
  const stored = readEscalationDedup(statePath);
  const { entries, pruned } = pruneEscalationDedup(stored.entries, nowMs, retentionMs);
  // A corrupt store is rewritten from the pruned map: it holds routing
  // timestamps only, so the cost of losing it is one duplicate attention row.
  let dirty = stored.corrupt || pruned.length > 0;

  // --- step 1a: the adoption store (WP-I) ----------------------------------
  // Latest line per laneId wins; the map doubles as the unbound arm's dedup
  // AND the escalation arm's adopted-turn binding. Tolerant read, never throws.
  let adoptions: Map<string, LaneAdoptionEntry>;
  try {
    adoptions = readLaneAdoptions(adoptPath);
  } catch {
    adoptions = new Map();
  }

  // --- step 1b: the attention store, pruned (no-junk-threads) --------------
  const storedAlerts = readInfraAlerts(alertsPath);
  const prunedAlerts = pruneInfraAlerts(storedAlerts, nowMs, retentionMs);
  const alerts = prunedAlerts.entries;
  let alertsDirty = prunedAlerts.pruned.length > 0;

  // --- step 2: the registry (§5.2 step 1) ---------------------------------
  let rows: AsyncWorkRowLike[];
  try {
    rows = await read(nowMs);
  } catch (err) {
    log('warn', MODULE, 'async-work registry read failed; nothing routed this pass', {
      error: err instanceof Error ? err.message : String(err),
    });
    rows = [];
    if (dirty) persist(statePath, entries);
    return { touched: 0, detail: { error: 'registry-unreadable', stateFile: statePath } };
  }

  // --- step 3: select + dedup + record (§5.2 steps 2–4; 2026-11-17: every
  // candidate is RECORDED on the attention feed — none is delivered) ---------
  const candidates = selectEscalations(rows);
  const attentionKeys: string[] = [];
  const suppressedKeys: string[] = [];

  for (const candidate of candidates) {
    // WP-I: an ADOPTED run's terminal outcome carries the adopted turn as its
    // trace pointer — the candidate itself has no task id (an unbound lane's
    // failed note), but the adoption store names its turn, and that vi- id
    // lands in the attention record's `taskId`. The escalation dedup keying
    // is untouched. The candidate's OWN binding always wins: a lane adopted
    // in an earlier unbound run that relaunched BOUND keeps its new turn,
    // never the stale adopted one.
    if (!candidate.taskId) {
      const adopted = adoptions.get(candidate.laneId);
      if (adopted !== undefined && ORIGIN_TASK_RE.test(adopted.taskId)) {
        candidate.taskId = adopted.taskId;
      }
    }
    const key = dedupKeyFor(candidate);
    if (isSuppressed(entries, candidate)) {
      suppressedKeys.push(key);
      continue;
    }
    // No-junk-threads (2026-10-29) + the 2026-11-17 operator directive: an
    // escalation is orchestrator-facing machine-speak and NEVER mints an
    // inbox card — bound or unbound. Every candidate writes the SAME
    // attention-store record (the System surface's Attention feed; the
    // client's notification diff keeps failures loud) carrying the SAME
    // plain-language text, plus the ref/task pointers. A malformed task id
    // rides the record as the investigate pointer. The orchestrating session
    // is woken by its own completion watch on the lane, not by a card.
    const built = buildEscalationDelivery(candidate);
    alerts[key] = {
      key,
      subject: built.subject,
      body: built.body,
      refId: escalationRefId(candidate),
      laneId: candidate.laneId,
      brief: candidate.brief,
      taskId: candidate.taskId,
      at: new Date(nowMs).toISOString(),
    };
    alertsDirty = true;
    // Recorded, not delivered (§5.2 step 5's spirit): one entry per escalation.
    entries[key] = new Date(nowMs).toISOString();
    dirty = true;
    attentionKeys.push(key);
  }

  // --- step 3b: the unbound-run adoption arm (WP-I; silent bookkeeper,
  // 2026-11-11) -------------------------------------------------------------
  // Record once per RUN (laneId + started-token witness) in the adoption store
  // with an EMPTY task id. NO delivery of any kind: the System surface's
  // Activity feed already observes every lane run and the Attention feed
  // carries failures — the minted card was machine-speak in the inbox, and
  // born `done`, it rejected the lane's own progress posts.
  const unboundRuns = selectUnboundRuns(rows, nowMs);
  const adoptedKeys: string[] = [];
  const adoptSuppressed: string[] = [];
  for (const unbound of unboundRuns) {
    const prev = adoptions.get(unbound.laneId);
    if (prev !== undefined) {
      if (!isNewRunForAdoption(prev.startedAt, unbound.lastStartedAt)) {
        adoptSuppressed.push(unbound.laneId);
        continue;
      }
    }
    const entry: LaneAdoptionEntry = {
      laneId: unbound.laneId,
      taskId: '',
      conversation: ADOPTION_INBOX_CONVERSATION,
      startedAt: unbound.lastStartedAt ?? '',
      adoptedAt: new Date(nowMs).toISOString(),
      refId: adoptionRefId(unbound),
    };
    try {
      appendLaneAdoption(adoptPath, entry);
    } catch (err) {
      log('warn', MODULE, 'failed to append the adoption store', {
        laneId: unbound.laneId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    adoptions.set(unbound.laneId, entry);
    log('info', MODULE, 'unbound run recorded — no inbox card (System surface observes it)', {
      laneId: unbound.laneId,
      refId: entry.refId,
    });
    adoptedKeys.push(unbound.laneId);
  }

  // --- step 4: persist ----------------------------------------------------
  const stateWritten = dirty ? persist(statePath, entries) : false;
  const alertsWritten = alertsDirty ? persistAlerts(alertsPath, alerts) : false;

  return {
    // "Touched" counts the escalations RECORDED this pass (2026-11-17: there
    // is no delivered/recorded split — recording is the whole act).
    touched: attentionKeys.length,
    detail: {
      lanes: rows.length,
      candidates: candidates.length,
      attentionDelivered: attentionKeys,
      suppressed: suppressedKeys,
      pruned,
      stateFile: statePath,
      stateWritten,
      corruptState: stored.corrupt,
      alertsFile: alertsPath,
      alertsWritten,
      alertsPruned: prunedAlerts.pruned,
      ...(adoptedKeys.length > 0 ? { adopted: adoptedKeys } : {}),
      ...(adoptSuppressed.length > 0 ? { adoptSuppressed } : {}),
      adoptFile: adoptPath,
    },
  };
}

/** Best-effort persist of the attention store — mirrors `persist`'s contract:
 *  a write failure is logged, never thrown into the maintenance runner. */
function persistAlerts(alertsPath: string, entries: Record<string, InfraAlertRecord>): boolean {
  try {
    writeInfraAlerts(alertsPath, entries);
    return true;
  } catch (err) {
    log('warn', MODULE, 'failed to write the infra-alerts store', {
      path: alertsPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** Best-effort persist — a write failure is logged, never thrown into the
 *  maintenance runner (the next pass re-reads the old file and re-records at
 *  worst one attention row). */
function persist(statePath: string, entries: Record<string, string>): boolean {
  try {
    writeEscalationDedup(statePath, entries);
    return true;
  } catch (err) {
    log('warn', MODULE, 'failed to write the dedup state file', {
      path: statePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export const asyncEscalationRouterJob: MaintenanceJob = {
  name: 'async-escalation-router',
  host: 'pa',
  everyMs: JOB_EVERY_MS,
  description:
    'Escalation router for detached free-stack lanes (async-work-visibility WP-4, SPEC §5): every minute, read the ' +
    'async-work registry (readLiveAsyncWork over ~/.pa/observations/*.jsonl) and turn each escalated lane into a ' +
    'REAL delivery — the lane is a shell loop and can only write ESCALATE to its own lane.status, so nothing else ' +
    'would ever surface it. Routes state:failed rows (the lane sub-token in note decides: escalate routes, halt does ' +
    'not) and the lane-terminal state:escalated row written at QUEUE DONE after any ESCALATE — the terminal copy is ' +
    'the one that survives the run, since the registry aggregates one row per lane with its newest state token. ' +
    'Dedup is ~/.pa/async-escalation-router-state.json, one entry per (lane, brief) routing ATTEMPT pruned past 24 h ' +
    'by this job; a re-escalation inside the window is a no-op and past it is a new routing. EVERY escalation — ' +
    'bound or unbound — lands on the System surface attention feed via ~/.pa/infra-alerts.json, with the ' +
    'task/conversation pointer in the record (no-junk-threads 2026-10-29; operator directive 2026-11-17, ' +
    'vi-3eff01c82e5a: escalations are orchestrator-facing machine-speak and NEVER mint an inbox card — the ' +
    'orchestrating session is woken by its own completion watch on the lane, not by a card). It never delivers ' +
    'anywhere and never writes the ledger. WP-I (2026-11-05; silent since ' +
    '2026-11-11) adds the unbound-run arm: a started/running registry row whose note carries no tt-/vi- task id ' +
    'is recorded ONCE per run (dedup keyed laneId + the newest started-token witness; a strictly newer witness is ' +
    'a relaunched run) in ~/.pa/lane-adoption.jsonl with an EMPTY task id and makes NO operator delivery — the ' +
    "System surface's Activity feed already observes every lane run and its Attention feed carries failures; the " +
    'append keeps the per-run dedup and supersedes stale turn bindings from the 2026-11-05..10 card era, so ' +
    'lane.sh/lane-v2.sh never route progress into a dead turn. Observability only: the run is never killed or blocked. ' +
    'Non-destructive, sheddable.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runAsyncEscalationRouter(ctx.now, {});
  },
};
