/**
 * Route-queue drain core (channel wave W2, 2026-09-26) — the pa-side home of
 * the voice-inbox route-queue drain extracted verbatim from the telegram
 * bot's `voice-inbox-bridge.ts` (`drainVoiceInboxRoutes`). Channel-agnostic:
 * ONE line file, ONE draining process per file, one claim — the bot drains
 * `route-queue.jsonl` (telegram), the voice-inbox channel engine drains
 * `route-queue-pwa.jsonl` (pwa). Writers (app bridge-writer, worker-side
 * route script, and the heal helper below) append to either file under that
 * file's own lock.
 *
 * Same crash contract as the bot drain it was moved from: read all lines,
 * inject each, then rewrite the file without the consumed lines — under the
 * SAME lock the writers take, so an append landing mid-drain can never be
 * clobbered. A crash between inject and rewrite re-injects on restart
 * (accepted), so an injection throw deliberately leaves the file untouched.
 *
 * Own-channel guard (P0.5, NEW vs the bot original): every parsed entry is
 * classified by `channelPolicy` before any ledger lookup — a foreign line is
 * never injected and never drives a taskStates fetch. `onForeign` decides
 * consume ('handled') vs hold ('keep'); absent onForeign holds (safe
 * direction). The bot wires `onForeign` = heal-append to the OTHER channel's
 * file via `appendQueueLine`; the pwa drain wires drop+log.
 *
 * Adaptations from the bot original (all noted inline):
 *  - `injectFn`/`cancelFn` take the ENTRY, not a TelegramUpdate — the
 *    synthetic-update literal is bot wiring that lives in the adapter.
 *  - The `kind === 'cancel'` verb calls `cancelFn` inside try/catch — a
 *    throw warns and consumes, never propagates into the drain (the verb is
 *    at-least-once-attempted without a stuck line). Since AI-466 the verb
 *    pass runs FIRST (before the admission read), so a blocker's cancel in
 *    the same file releases a held follow-up in the same tick.
 *  - `heldLogged` is a module-level Map<queuePath, Set> default; callers may
 *    pass `heldSet` per drain instance (`createRouteQueueDrain` binds one).
 *  - `HELD_LOG_MAX`, `VOICE_INBOX_ENTRY_PREFIX`, `ROUTE_QUEUE_FILENAME`,
 *    `ROUTE_QUEUE_PWA_FILENAME` moved/declared here; `fallback_from` is the
 *    contract-v5 tail key.
 */

import lockfile from 'proper-lockfile';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { logger } from './log.js';
import { paHome } from '../paths.js';
import { VOICE_INBOX_TERMINAL_STATES, voiceInboxTenantRole, voiceInboxLedgerPath } from './voice-inbox-ledger.js';
import { laneStoreKeyFor } from './lane-engine/lane-key.js';
import { resolveConversationChannel, type ConversationChannel } from './topic-registry.js';
import { steerOutcomeFor, type ConversationRecordOp } from './conversation-events.js';
import { composeVoiceBatch } from './steer-compose.js';
import { deliverOperatorOutput } from './operator-output.js';

/** The opening of an inbox route entry (the voice-inbox server's placement
 *  marker) — plain entries with this prefix reach the route gate, which places
 *  the task and never injects the entry. Answer resumes reuse the prefix but
 *  ride kind:"steer". */
export const VOICE_INBOX_ENTRY_PREFIX = '[Voice inbox task ';

/** The head prefix of the producer's rendered conversation-briefing block
 *  (voice-inbox conversation-briefing.ts `briefingHead`, python twin
 *  `_BRIEFING_HEAD` in route_task.py — byte-pinned in vi's own suites). The
 *  released-steer arm scans for it so an entry whose text ALREADY carries the
 *  block is never double-briefed. A literal here on purpose: the template is
 *  private to the producers. The same literal lives in
 *  voice-inbox-fallback.ts's composed-entry gate — move the two together. */
const CONVERSATION_SO_FAR_HEAD = 'Conversation so far (';

/** WP3 (2026-10-19 context-block wave): the released-steer arm's
 *  "already briefed" predicate — the FULL briefing head line for the entry's
 *  OWN conversation (`steer_conversation`), including its trailing newline,
 *  over the entry text:
 *
 *  `Conversation so far \\(<own id>\\): \\d+ earlier turn\\(s\\), oldest first\\.\\n`
 *
 *  Never the bare literal: an entry merely QUOTING `Conversation so far (`
 *  (wrong or no id, or a wrong turn-count shape) is treated as ABSENT — the
 *  seam is consulted and the briefing prepends, exactly like any other
 *  released steer (WP2 verifier finding 1). The drain's own prepends put the
 *  block at the text start; the route composer renders it inline after the
 *  request — both match the full-line form. An entry with no
 *  `steer_conversation` can never match an own-id line, so it fails open to
 *  the consult. Python twin: `carries_own_briefing_head` in route_task.py;
 *  the fallback's composed-entry gates hold the other TS copy — move all
 *  three together. */
function carriesOwnBriefingHead(entryText: string, conversationId: string): boolean {
  const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `${escape(CONVERSATION_SO_FAR_HEAD)}${escape(conversationId)}\\): \\d+ earlier turn\\(s\\), oldest first\\.\\n`
  ).test(entryText);
}

export const ROUTE_QUEUE_FILENAME = 'route-queue.jsonl';
export const ROUTE_QUEUE_PWA_FILENAME = 'route-queue-pwa.jsonl';

/**
 * AI-384: the deterministic note delivered into a conversation whose voice
 * task died as `transcribe_failed`. Before this the terminal drop consumed
 * the route line with NOTHING to deliver — the operator spoke, got no answer,
 * and no sign the recording was lost. Delivered through the standard
 * delivery path (deliverOperatorOutput) so both channels and the DLQ carry
 * it; no LLM ever runs.
 */
export const TRANSCRIBE_FAILED_NOTE = 'voice note could not be transcribed — re-send or type';

/** Default AI-384 transport: deliverOperatorOutput into the entry's OWN
 *  conversation, detached (never awaited on the drain tick — the queue lock
 *  must not be held over a send) and never throwing into the drain (the demux
 *  never throws; the catch is belt-and-braces). The demux mints and stamps
 *  the ref-ID. */
function defaultDeliverTranscribeFailed(entry: RouteQueueEntry, note: string): void {
  void deliverOperatorOutput({
    subject: 'Voice note could not be transcribed',
    body: note,
    destination: { conversation: `${entry.chat_id}_${entry.thread_id}` },
    opts: { skillName: 'voice-inbox' },
  }).catch(() => {});
}

/** A steer realizer's answer: `outcome` is the realizer's raw word (§2.4
 *  input), `redirected` the task ids its interrupt replaced. */
export interface DrainSteerResult {
  settled: boolean;
  outcome?: string;
  redirected?: string[];
  /** Set by a realizer that PROVED the steer can never land (dead/absent
   *  target, unkillable identity): the drain releases the entry through the
   *  deadline arm immediately instead of holding it for the next tick. Same
   *  class as isPastDeadline — "past deadline" and "cannot ever steer" share
   *  one code path. Only meaningful with settled === false; a settled
   *  realizer never reaches it. */
  release?: boolean;
}

/** The sibling queue file of `queuePath` (same directory, pwa filename) —
 *  the heal-redirect target for a telegram drain's foreign pwa lines. */
export function pwaQueuePathFor(queuePath: string): string {
  return join(dirname(queuePath), ROUTE_QUEUE_PWA_FILENAME);
}

export interface RouteQueueEntry {
  q_id: string;
  ts: string;
  task_id: string;
  tenant_id: string;
  chat_id: number;
  thread_id: number;
  text: string;
  ref_id: string;
  kind?: string;
  worker_resource?: string;
  worker_dispatch_id?: string;
  steer_mode?: string;
  steer_conversation?: string;
  /** Contract v6 (unified routing brain phase B): the brain carry written by
   *  route_task.py --decision-json — parse with pa brain.ts parseBrainCarry;
   *  an invalid value is ignored (the destination routes as today). */
  decision?: unknown;
  /** Contract v7 (routing-brain-owns-dispatch, 2026-10-19): WHO settled
   *  `steer_mode`. 'operator' = route_task.py stamped the pick at compose
   *  time (the server version-gated it); 'router' = this drain's ask
   *  write-back below. ABSENT when a floor/degrade settled the mode — the
   *  steer-provenance review counts both classes through this absence. */
  steer_by?: 'router' | 'operator';
  /** Contract v7: the intake brain's resume answer ('resume' | 'fresh') for
   *  a continuation turn — written by route_task.py --resume-answer, applied
   *  by the lane continuation. Never on steer entries. */
  resume?: 'resume' | 'fresh';
  /** Contract v8 (unified-lean-resumes-briefs, WP-1, 2026-10-21): the clean
   *  non-bloated prompt payload (task header + request + attachments + device
   *  segment only), populated alongside `text` for resumed-turn consumption.
   *  `text` retains TARGET_INJECTION_TEMPLATE + briefing for backward
   *  compatibility. Twin-pinned to route_task.py build_lean_entry_text via
   *  sync-twins.test.ts. */
  lean_text?: string;
  /** Contract v5 tail key: present only when a writer demoted this entry
   *  across channels; value = the original '<chatId>_<threadId>'. */
  fallback_from?: string;
}

export interface ChannelPolicy {
  /** The channel this drain instance owns. */
  own: ConversationChannel;
  /** Per-entry channel classifier; default resolves the registry entry for
   *  '<chatId>_<threadId>' (registry `channel` wins; chat '0' ⇒ pwa scope,
   *  every other chat ⇒ telegram). */
  resolve?: (entry: RouteQueueEntry) => ConversationChannel;
  /** Foreign-line disposition: 'handled' consumes the line from this file;
   *  'keep' holds it (not consumed, retried next tick). Absent handler holds
   *  — a foreign line is never injected. `raw` is the verbatim file line. */
  onForeign?: (entry: RouteQueueEntry, raw: string) => 'handled' | 'keep' | Promise<'handled' | 'keep'>;
}

/** The lock options every queue writer and the drain take — one constant so
 *  the lock discipline can never drift between append and rewrite paths. */
const ROUTE_QUEUE_LOCK_OPTIONS = {
  stale: 5_000,
  retries: { retries: 5, minTimeout: 50, maxTimeout: 500 },
};

export interface DrainRouteQueueOpts {
  /** Injectable queue path for tests; defaults under PA_HOME. */
  queuePath?: string;
  /** Injection seam — receives the parsed ENTRY (the bot's adapter builds its
   *  synthetic TelegramUpdate from it). A throw PROPAGATES: the file is not
   *  rewritten and the line is re-injected next run (the accepted crash
   *  window). */
  injectFn: (entry: RouteQueueEntry) => void | Promise<void>;
  /** Act on a `kind: 'cancel'` entry (the bot wires its handleRouteCancel).
   *  A throw warns + consumes, never propagates. */
  cancelFn?: (entry: RouteQueueEntry) => void | Promise<void>;
  /** REQUIRED — no silent own-channel default. */
  channelPolicy: ChannelPolicy;
  /** Steer a `kind:"steer"` entry into the work it targets (wired at the
   *  composition root — this module never imports the steer implementation;
   *  that edge would close a module cycle on the bot side). An ABSENT
   *  `steerFn` HOLDS every steer entry until its deadline and never injects
   *  it early — holding is the safe direction. */
  steerFn?: (entry: RouteQueueEntry) => Promise<DrainSteerResult>;
  /** Every task id in a steer entry's conversation, for the pre-start fold
   *  (D9) — finds a sibling route line in the same conversation that has not
   *  started yet. */
  conversationTaskIdsFn?: (conversationId: string) => string[];
  /** Framing prepended to a steer's text when it is folded into a sibling
   *  route line that has not started yet. */
  foldPrefix?: string;
  /** Framing prepended to a steer's text when it reaches its deadline and is
   *  injected as a turn (D10). A steer must NEVER be demoted to a plain
   *  route line: the unframed text reads as a brand-new task, which is how
   *  the 2026-09-24 parallel-follow-up incident presented (the operator's
   *  course correction ran as its own workstream instead of steering the
   *  live work). ABSENT fn keeps the pre-2026-09-24 behavior (inject
   *  verbatim) for tests/direct callers. */
  lateSteerPrefixFor?: (mode: string | undefined) => string;
  /** True once a held steer entry has passed its retry deadline (D10) and
   *  must be injected as a turn (with its steer framing, see
   *  lateSteerPrefixFor) instead of held any longer. */
  isPastDeadline?: (ts: string | undefined) => boolean;
  /** Transcription hold (2026-09-16): state lookup for the task ids of plain
   *  route entries (`transcribing` holds the entry, `transcribe_failed`
   *  consumes it without injection, any other or absent state injects).
   *  ABSENT fn = no hold (tests, direct callers). */
  taskStatesFn?: (taskIds: string[]) => Map<string, { state: string }>;
  /** AI-384: delivery seam for the transcribe-failure note. Default: a
    *  detached deliverOperatorOutput call into the entry's own conversation
    *  (never awaited, never throws). Tests inject a capture. */
  deliverTranscribeFailedFn?: (entry: RouteQueueEntry, note: string) => void;
  /** Route gate (2026-09-17; unified routing brain phase E). Consulted only
   *  with taskStatesFn, only for inbox entries whose task is `received`
   *  (2026-10-20: routed markers are the drain's own discriminator below —
   *  the gate is never consulted with `routed`): 'hold' keeps the entry,
   *  'drop' consumes it; the gate never injects. ABSENT fn = no gate (tests,
   *  direct callers): the entry is injected verbatim. */
  typedRouteFn?: (taskId: string, state: string) => 'hold' | 'drop';
  /** Routed-marker discriminator (2026-10-20 drain-drop root cause): task ids
   *  whose entries a PREVIOUS tick of this drain instance actually injected
   *  to the lane. A routed task's inbox marker is dropped only when its id is
   *  here — NEVER on the ledger word `routed` alone: route_task.py commits
   *  `routed` BEFORE appending the carrier entry (a crash or the F1 briefing
   *  refusal in between strands the task as routed-with-no-carrier, and the
   *  marker is then the only remaining queue line — the 2026-10-20 incident,
   *  four strands, no lane record or claim ever created). Bound per drain
   *  instance by `createRouteQueueDrain`; absent (direct callers), a routed
   *  marker always counts as not-yet-injected (the safe direction). */
  injectedTaskIds?: Set<string>;
  /** Bounded hold for a never-injected routed marker: past this many ms the
   *  marker is dropped with a typed-route-gave-up warn so the
   *  voice-inbox-fallback stale-routed arm can re-deliver — a forever-held
   *  marker would deadlock that arm's queued-record guard. Default 120000. */
  routedMarkerHoldMaxMs?: number;
  /** Phase B: per pending task id, its conversation and whether an id-set-
   *  EXTERNAL task of that conversation is running/routed (pa
   *  voiceInboxConversationAdmission). Tasks in the id set never make their
   *  own conversation busy — that exclusion is what lets two queued
   *  follow-ups of an idle conversation batch-release (test A2). AI-466:
   *  a row past the producer's 24 h staleness bound does not count busy. */
  admissionFn?: (taskIds: string[]) => Map<string, { conversationId: string; busy: boolean }>;
  /** Phase B: steer outcomes and landings to record. Called once per tick,
   *  AFTER the queue lock is released; must not throw or block. */
  recordFn?: (ops: ConversationRecordOp[]) => void;
  /** Per-call held-set override (the held-line log dedup). Default: the
   *  module-level Map<queuePath, Set> entry for this file;
   *  `createRouteQueueDrain` binds one per instance. */
  heldSet?: Set<string>;
  /** Hold-release briefing (AI-459 follow-up, 2026-10-17): consulted when a
   *  held `kind:"steer"` entry is RELEASED as a fresh turn by the deadline
   *  arm below. A queued steer's text was built with briefing=""
   *  (route_task.py's queued-steer composition — "a steer lands in a worker that
   *  already holds the conversation"), a premise this release breaks: the
   *  earlier work settled, so the text now reaches a worker that holds
   *  nothing (vi-77c537da51f8, 2026-10-17). The returned briefing is
   *  prepended before the late-steer prefix; an empty/absent verdict keeps
   *  the verbatim release. A throw is warned and ignored (fail-open — the
   *  release itself must never be blocked by a briefing build). An `answer`
   *  steer never consults the seam: its text rides the answer-resume
   *  contract, not the route template. ABSENT fn = today's byte-identical
   *  release (tests, direct callers). */
  releasedSteerBriefingFn?: (entry: RouteQueueEntry) => string | Promise<string>;
  /** Settle a `steer_mode: 'auto'` steer entry (routing-brain-owns-dispatch
   *  wave, 2026-10-19). Called AT MOST ONCE per entry per drain instance,
   *  inside the queue-file lock, bounded by the ask client's timeout.
   *  Returns the settled mode; undefined = no verdict (the entry settles
   *  queue, floor semantics). ABSENT fn: 'auto' entries hold and settle
   *  queue at their deadline exactly as today. */
  steerResolveFn?: (entry: RouteQueueEntry) => Promise<'queue' | 'interrupt' | undefined>;
  /** Per-instance asked-set override for the steer ask's once-per-entry dedup
   *  (bound by `createRouteQueueDrain` like `heldSet`); default: the
   *  module-level Map<queuePath, Set>. A q_id in the set is NEVER re-asked —
   *  the floor arm applies instead. Entries are added when an ask was
   *  ATTEMPTED, not only when it answered. */
  steerAskedSet?: Set<string>;
  /** Lock override for tests; defaults to the shared writer/drain options. */
  lockOptions?: { stale: number; retries: { retries: number; minTimeout: number; maxTimeout: number } };
  /** Carrier self-heal (2026-10-29 WP-F): when a routed marker gives up after
   *  its bounded hold, compose the missing carrier entry from the ledger row
   *  and append it to the destination channel's queue file. The task id and
   *  routed target are both in the ledger row; a terminal task is skipped.
   *  ABSENT fn = no self-heal (today's behavior: marker drops, fallback
   *  stale-routed arm replays later). */
  readTaskRowFn?: (taskId: string) => Promise<{
    routed_to: string | null;
    tenant_id: string;
    request_text: string;
    conversation_id: string;
    device_os: string | null;
    device_install: 'app' | 'browser' | null;
    device_timezone: string | null;
    device_locale: string | null;
    steer_mode?: string | null;
    continuation_has_history?: boolean;
    redelivered_since_routed?: boolean;
  } | null>;
  /** Composes the carrier entry text for a routed task (mirrors
   *  bridgeWriter.buildTargetInjectionText). ABSENT fn = no self-heal. */
  composeCarrierEntryFn?: (task: {
    task_id: string;
    tenant_id: string;
    routed_to: string;
    request_text: string;
    conversation_id: string;
    device_os: string | null;
    device_install: 'app' | 'browser' | null;
    device_timezone: string | null;
    device_locale: string | null;
    reason: string;
  }) => string;
  /** WP-2 self-heal dedup (2026-11-03 seamless supervision): proof-of-delivery
   *  probe for the hold-expiry arm — true iff the destination topic's thread
   *  store holds a thread record whose `voiceTaskIds` include `taskId` with a
   *  NON-terminal status ('queued'/'running'; done/failed/cancelled are
   *  terminal). A live thread record proves the carrier LANDED, independent of
   *  worker start (the 2026-11-02 15:41 UTC duplicate: the worker had not
   *  started yet although the thread record existed). Fail-open like the
   *  neighboring injected opts: absent fn, a false verdict, or a throw all
   *  keep today's self-heal append. */
  destinationThreadProbeFn?: (destKey: string, taskId: string) => Promise<boolean>;
}

/** One info line per held q_id (bounded), not one per tick. Keyed by
 *  queuePath: the telegram and pwa drains share neither log dedup nor fate. */
const HELD_LOG_MAX = 1000;
const heldLogged = new Map<string, Set<string>>();
/** Pathological-path bound on the Map itself (queue paths are normally 2 —
 *  but a caller passing one queuePath per tick must not grow it forever). */
const HELD_LOG_MAP_MAX = 128;

/** Default bounded hold for a never-injected routed marker (opts
 *  `routedMarkerHoldMaxMs`). Same order of magnitude as the typed-route
 *  gate's own hold cap (TYPED_ROUTE_HOLD_MAX_MS, 120000): long enough for
 *  the normal place→append→inject sequence (2 ticks), short enough that a
 *  stranded routed task reaches the fallback's stale-routed arm quickly. */
const ROUTED_MARKER_HOLD_MAX_MS = 120_000;

/** Wave 2 capture (2026-11-10): the operator steer modes a rebuilt delivery
 *  would lose (route_task.py writes kind:"steer" for exactly these). */
export const STEER_REBUILD_MODES: ReadonlySet<string> = new Set(['queue', 'interrupt', 'auto']);

/** WP-FOLD (2026-11-10): the operator-readable line a pre-start fold appends
 *  to the folded task (via `task_steer.py fold-note`) — the fold, not the
 *  stale "Waiting for the current task — next up" marker, must be the last
 *  progress line the operator reads (vi-f0ed8aa4344c). */
const FOLD_PROGRESS_LINE = 'Folded into the running work on this thread — its answer arrives with that turn.';

/** Wave 2 capture: the delivery lines a queue file already holds for one task
 *  (inbox markers excluded), with each line's kind ('route' when absent).
 *  Read-only and fail-open. */
export function queueLinesForTask(filePath: string, taskId: string): { count: number; kinds: string[] } {
  try {
    if (!existsSync(filePath)) return { count: 0, kinds: [] };
    const kinds: string[] = [];
    for (const raw of readFileSync(filePath, 'utf8').split('\n')) {
      const line = raw.trim();
      if (line === '') continue;
      try {
        const e = JSON.parse(line) as { task_id?: unknown; kind?: unknown; text?: unknown };
        if (String(e.task_id) !== taskId) continue;
        if (typeof e.text === 'string' && e.text.startsWith(VOICE_INBOX_ENTRY_PREFIX)) continue;
        kinds.push(typeof e.kind === 'string' ? e.kind : 'route');
      } catch {
        /* torn line */
      }
    }
    return { count: kinds.length, kinds };
  } catch {
    return { count: 0, kinds: [] };
  }
}
/** firstSeen clock for never-injected routed markers (task_id → ms). */
const ROUTED_MARKER_SEEN_MAX = 1024;
const routedMarkerSeen = new Map<string, number>();
/** WP-2 serial-hold pause (2026-11-03): last tick (ms) each task's routed
 *  marker was observed. The delta between consecutive observations while the
 *  destination conversation is serial-held is credited back to the hold clock
 *  (shift `first` forward), so expiry needs holdMax of UNHELD time. Bounded
 *  and cleared alongside `routedMarkerSeen`. */
const routedMarkerObservedAt = new Map<string, number>();
/** Bound on a bound drain's injected-task-id set; oldest ids fall off first
 *  (a pruned id only means a routed marker holds to its gave-up cap). */
const INJECTED_TASK_IDS_MAX = 1024;

function heldSetFor(queuePath: string, override?: Set<string>): Set<string> {
  if (override) return override;
  let set = heldLogged.get(queuePath);
  if (!set) {
    if (heldLogged.size >= HELD_LOG_MAP_MAX) heldLogged.clear();
    set = new Set();
    heldLogged.set(queuePath, set);
  }
  return set;
}

/** Test hook — drop the module-level held-log map. */
export function _resetHeldLogForTest(): void {
  heldLogged.clear();
  steerAsked.clear();
  routedMarkerSeen.clear();
  routedMarkerObservedAt.clear();
}

/** Contract v7: the steer ask's once-per-entry dedup, keyed by queuePath the
 *  same way `heldLogged` is (the telegram and pwa drains share neither). */
const steerAsked = new Map<string, Set<string>>();

function steerAskedSetFor(queuePath: string, override?: Set<string>): Set<string> {
  if (override) return override;
  let set = steerAsked.get(queuePath);
  if (!set) {
    if (steerAsked.size >= HELD_LOG_MAP_MAX) steerAsked.clear();
    set = new Set();
    steerAsked.set(queuePath, set);
  }
  return set;
}

/** Re-serialize a PATCHED entry: parsed key order preserved, with
 *  `fallback_from` re-appended LAST (the contract v7 tail rule — new keys
 *  `steer_by`/`resume` sit before it, never after). Never rewrites entry
 *  text. */
function serializeSettledEntry(entry: RouteQueueEntry): string {
  const { fallback_from: fb, ...rest } = entry;
  const ordered = fb !== undefined ? { ...rest, fallback_from: fb } : rest;
  return JSON.stringify(ordered);
}

/** Create the queue file (and its directory) when absent — proper-lockfile
 *  needs an existing target to lock. The exclusive `wx` create never
 *  clobbers a racing writer's already-appended lines. */
function ensureQueueFile(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  if (!existsSync(filePath)) {
    try {
      writeFileSync(filePath, '', { flag: 'wx' });
    } catch {
      /* EEXIST — a racing append created it; fine either way */
    }
  }
}

/**
 * The heal helper AND the writer-side demux append, in one implementation:
 * append `raw` VERBATIM (never re-serialized — preserves `fallback_from` and
 * every field order) under the file's own lock, same constants as the drain.
 * Throws when the lock cannot be taken — the caller's contract is 'keep'
 * (held, retried next tick), never a silent drop.
 */
export async function appendQueueLine(filePath: string, raw: string): Promise<void> {
  ensureQueueFile(filePath);
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(filePath, ROUTE_QUEUE_LOCK_OPTIONS);
  } catch (err) {
    logger.warn('voice-inbox', `queue append could not take the file lock: ${(err as Error).message}`, { filePath });
    throw err;
  }
  try {
    appendFileSync(filePath, raw + '\n');
  } finally {
    try { await release(); } catch { /* lock already released/stolen */ }
  }
}

/**
 * Drain a route-queue file: one tick, inject every entry via `injectFn`,
 * rewrite the file without the consumed lines. Returns the number of entries
 * injected. Absent file or an unavailable lock = a no-op tick (never throws
 * into the caller's tick loop; an injection throw DOES propagate — the
 * file stays intact for re-injection, the accepted crash window).
 */
export async function drainRouteQueue(opts: DrainRouteQueueOpts): Promise<number> {
  const queuePath = opts.queuePath ?? join(paHome(), 'voice-inbox', ROUTE_QUEUE_FILENAME);
  if (!existsSync(queuePath)) return 0;

  // Same lock options the writers take: an append racing the drain blocks on
  // this lock (or vice versa) instead of being clobbered by the rewrite.
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(queuePath, opts.lockOptions ?? ROUTE_QUEUE_LOCK_OPTIONS);
  } catch (err) {
    logger.warn('voice-inbox', `route queue locked, skipping this tick: ${(err as Error).message}`, { queuePath });
    return 0;
  }

  // Phase B: outcome/landing records collected during this tick; handed to
  // recordFn after the lock is released (B-D15).
  const recordOps: ConversationRecordOp[] = [];

  try {
    const lines = readFileSync(queuePath, 'utf8').split('\n');
    const consumed = new Set<number>();
    const held = heldSetFor(queuePath, opts.heldSet);
    // AI-475: this pass's claim stamp for its landing records. The drained
    // entries are fresh received/routed routes, so the value is inert here —
    // correct in form, matching the lane executor's land shape.
    const claimedAt = new Date().toISOString();
    /** Indices of steers the deadline arm released as turns (never re-held below). */
    const releasedSteers = new Set<number>();
    /** F4 (defect): released deadline steers grouped per steer_conversation for
     *  ONE composeVoiceBatch turn per conversation — audit §4 §3.2. */
    const releasedGroups = new Map<string, number[]>();
    /** head index -> folded indices, shared by the F4 consolidation and the
     *  serial batch pass's group injection. */
    const batchedInto = new Map<number, number[]>();
    /** Contract v7: entries this tick SETTLED (ask answered, or floored) —
     *  written back as whole re-serialized lines below, consumed or held. */
    const patched = new Map<number, RouteQueueEntry>();

    // --- Parse pass: garbage is dropped and consumed here; everything else,
    // blank lines included, is carried into `entries` for the passes below.
    const entries: Array<RouteQueueEntry | null> = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line === '') {
        entries.push(null); // blank lines are NOT consumed, exactly as today
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        logger.warn('voice-inbox', 'dropping an unparsable route-queue line (torn append)', { queuePath });
        consumed.add(i);
        entries.push(null);
        continue;
      }
      if (parsed === null || typeof parsed !== 'object') {
        logger.warn('voice-inbox', 'dropping a route-queue line that is not a JSON object', { queuePath });
        consumed.add(i);
        entries.push(null);
        continue;
      }
      const entry = parsed as RouteQueueEntry;
      if (
        typeof entry.chat_id !== 'number' || !Number.isFinite(entry.chat_id) ||
        typeof entry.text !== 'string' || entry.text === ''
      ) {
        logger.warn('voice-inbox', 'dropping a route-queue line with no usable target/text', { queuePath, q_id: String(entry.q_id) });
        consumed.add(i);
        entries.push(null);
        continue;
      }
      entries.push(entry);
    }

    // --- Own-channel guard (P0.5): runs BEFORE the taskStates fetch so a
    // foreign line never drives a ledger lookup. A foreign line is never
    // injected: 'handled' consumes it, 'keep' (or no handler) holds it.
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const channel = opts.channelPolicy.resolve
        ? opts.channelPolicy.resolve(entry)
        // member-tenant leak fence (WP-3, 2026-11-18): RESOLVED NO-CHANGE
        // (spec §3.1 verified-no-change list; recheck pass 1) — this fallback
        // MUST keep the RAW routing key. The channel registry is keyed on
        // unsuffixed keys and `entry.chat_id`/`entry.thread_id` are numbers,
        // so a store-key suffix is unrepresentable here; the pwa drain
        // resolves the key (chat-0 anchored) before this line. Widening to a
        // suffixed lane-store key would miss every registry row and silently
        // re-scope foreign lanes. Pinned by
        // tests/route-queue-drain-tenant-key.test.ts (TK5).
        : resolveConversationChannel(`${entry.chat_id}_${entry.thread_id}`).channel;
      if (channel === opts.channelPolicy.own) continue;
      const verdict = await opts.channelPolicy.onForeign?.(entry, lines[i]);
      if (verdict === 'handled') {
        consumed.add(i);
      }
      entries[i] = null; // 'handled' consumed; 'keep' or absent handler: held
    }

    // --- Cancel verbs FIRST (AI-466, 2026-10-16): a `kind:'cancel'` verb acts
    // BEFORE the admission read, so a blocker's cancel landing in the same file
    // as a held follow-up releases it in the SAME tick — the verb used to run
    // in the injection loop AFTER the serial pass had already held on the
    // busy map, costing a full extra tick per release. The contract is the
    // bot original's: the verb runs inside try/catch — a throw warns and
    // consumes, never propagates into the drain (at-least-once-attempted
    // without a stuck line); an absent cancelFn still consumes.
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || entry.kind !== 'cancel') continue;
      try {
        await opts.cancelFn?.(entry);
      } catch (err) {
        logger.warn('voice-inbox', `cancel verb threw; consuming the entry anyway: ${(err as Error).message}`, { queuePath, q_id: String(entry.q_id), task_id: String(entry.task_id) });
      }
      consumed.add(i);
      entries[i] = null;   // a verb entry is acted on, never injected as a turn
    }

    // --- Task-state fetch + terminal drop (2026-09-22 lost-followup fix,
    // verifier pass): a route or steer entry whose task is already terminal
    // (cancelled/done/failed/transcribe_failed) has NOTHING to deliver —
    // injecting it re-dispatches work the operator (or the task's own end)
    // already closed. This was reachable: taskStatesFn previously gated only
    // the transcribing hold, so a cancel between queue-append and drain
    // still injected. Fetch once here — before the steer pass — so a
    // terminal task's steer entry is dropped too instead of holding to its
    // deadline and then injecting as a plain turn. Fail-open like the hold
    // pass: absent taskStatesFn, a throwing lookup, or a task the ledger
    // doesn't know all keep today's behavior.
    let taskStates = new Map<string, { state: string }>();
    // AI-384: one note per task per tick — a route line and a steer line for
    // the same transcribe_failed task must not deliver twice.
    const transcribeFailedNotified = new Set<string>();
    if (opts.taskStatesFn) {
      const ids = [
        ...new Set(
          entries
            .filter((e): e is RouteQueueEntry => e !== null && (e.kind === undefined || e.kind === 'steer'))
            .map((e) => String(e.task_id)),
        ),
      ];
      if (ids.length > 0) {
        try {
          taskStates = opts.taskStatesFn(ids);
        } catch (err) {
          logger.warn('voice-inbox', `route state lookup failed; continuing unheld: ${(err as Error).message}`, { queuePath });
        }
      }
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || (entry.kind !== undefined && entry.kind !== 'steer')) continue;
        const st = taskStates.get(String(entry.task_id))?.state;
        if (st !== undefined && VOICE_INBOX_TERMINAL_STATES.has(st)) {
          // AI-384: a transcribe_failed task's line is dropped with NOTHING to
          // deliver otherwise — tell the operator, deterministically, in their
          // own conversation (the demux resolves the channel). Detached on the
          // default transport: the queue lock is never held over a send.
          if (st === 'transcribe_failed' && !transcribeFailedNotified.has(String(entry.task_id))) {
            transcribeFailedNotified.add(String(entry.task_id));
            const deliver = opts.deliverTranscribeFailedFn ?? defaultDeliverTranscribeFailed;
            try {
              deliver(entry, TRANSCRIBE_FAILED_NOTE);
            } catch (err) {
              logger.warn('voice-inbox', `transcribe-failed note delivery threw: ${(err as Error).message}`, { q_id: String(entry.q_id), task_id: String(entry.task_id) });
            }
          }
          logger.info('voice-inbox', `dropped the route entry of a voice task already ${st}`, {
            q_id: String(entry.q_id), task_id: String(entry.task_id), kind: entry.kind ?? 'route',
          });
          consumed.add(i);
          entries[i] = null;
        }
      }
    }

    // --- Phase B admission: one ledger read per tick.
    // (Q4: a held follow-up never releases on a timer. The ONE DELIBERATE way
    // a held follow-up runs beside running work is the operator's interrupt
    // control ("Start now instead"). The one UNINTENDED way is the R9 fail-open
    // below, a documented degradation pinned by test SR13 — if SR13 ever fails,
    // a ledger read error is silently re-introducing parallel behavior. Every
    // other release is "the earlier work settled" or the operator's interrupt.)
    // The warn is emitted below inside this same block.
    let admission = new Map<string, { conversationId: string; busy: boolean }>();
    if (opts.admissionFn) {
      const ids = [
        ...new Set(
          entries
            .filter((e): e is RouteQueueEntry => e !== null && (e.kind === undefined || e.kind === 'steer'))
            .map((e) => String(e.task_id)),
        ),
      ];
      if (ids.length > 0) {
        try {
          admission = opts.admissionFn(ids);
        } catch (err) {
          logger.warn('voice-inbox', `conversation admission lookup failed; continuing unheld: ${(err as Error).message}`, { queuePath });
        }
      }
    }

    // --- Steer pass: settle, fold, hold or (past the deadline) demote a
    // `kind:"steer"` entry to an ordinary route line. Runs BEFORE the
    // injection loop so a fold can still land on a sibling in this same pass.
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || entry.kind !== 'steer') continue;
      // (0) routing-brain-owns-dispatch (2026-10-19): an 'auto' steer entry —
      // the client did not pick — is settled HERE by the routing brain, at
      // most once per entry per drain instance, BEFORE steerFn reads the
      // mode. A verdict lands as a PATCHED line (`steer_mode` settled +
      // `steer_by: 'router'`); undefined/throw settles queue with steer_by
      // ABSENT (floor semantics — the flip review counts the degrade class);
      // an already-asked q_id is never re-asked (the floor arm applies).
      // ABSENT steerResolveFn = today's behavior byte-identical (the entry
      // holds and settles queue at its deadline).
      if (entry.steer_mode === 'auto' && opts.steerResolveFn !== undefined) {
        const asked = steerAskedSetFor(queuePath, opts.steerAskedSet);
        let verdict: 'queue' | 'interrupt' | undefined;
        if (asked.has(String(entry.q_id))) {
          verdict = undefined; // (1c) once per entry: never re-asked
        } else {
          asked.add(String(entry.q_id)); // an ATTEMPT marks the entry
          try {
            verdict = await opts.steerResolveFn(entry);
          } catch (err) {
            logger.warn('voice-inbox', `steer auto resolve threw; settling queue: ${(err as Error).message}`, { q_id: String(entry.q_id), task_id: String(entry.task_id) });
            verdict = undefined;
          }
        }
        if (verdict === 'queue' || verdict === 'interrupt') {
          entry.steer_mode = verdict;
          entry.steer_by = 'router';
        } else {
          // (1b; defensively also step 2's impossible by-on-auto): settle
          // queue, steer_by stays ABSENT.
          entry.steer_mode = 'queue';
          delete entry.steer_by;
        }
        patched.set(i, entry);
      }
      // (1) steer the running work — thread lane or topic lane
      let settled = false;
      // WP-01 (stopped-lane dead-air wave, 2026-11-12): the realizer's
      // cannot-ever-land verdict, hoisted out of the try so a steerFn throw
      // (or an absent steerFn) leaves it false — only a REAL result that
      // proved the steer can never land releases the entry.
      let releaseRequested = false;
      if (opts.steerFn) {
        try {
          const res = await opts.steerFn(entry);
          settled = res.settled;
          releaseRequested = res.release === true;
          // Phase B: record how the steer landed (never for an answer, B-D13).
          if (settled && entry.steer_mode !== 'answer') {
            const word = steerOutcomeFor(res.outcome, entry.steer_mode, opts.channelPolicy.own);
            if (word !== undefined) {
              recordOps.push({
                op: 'outcome',
                taskId: String(entry.task_id),
                outcome: word,
                ...(res.redirected && res.redirected.length > 0 ? { redirected: res.redirected } : {}),
              });
            }
          }
        }
        catch (err) { logger.warn('voice-inbox', `voice-inbox steer threw: ${(err as Error).message}`, { q_id: String(entry.q_id), task_id: String(entry.task_id) }); }
      }
      if (settled) { consumed.add(i); entries[i] = null; continue; }
      // (2) pre-start fold into a sibling route line not yet injected
      const conv = entry.steer_conversation;
      const siblingIds = conv && opts.conversationTaskIdsFn ? opts.conversationTaskIdsFn(conv) : [];
      let folded = -1;
      if (siblingIds.length > 0) {
        for (let j = entries.length - 1; j >= 0; j--) {
          const other = entries[j];
          if (j === i || !other || other.kind !== undefined) continue;
          // The own line is never a fold target — folding into it consumed the steer and left it to a gate that can drop the line (vi-8b337ce46d31).
          if (String(other.task_id) === String(entry.task_id)) continue;
          if (!siblingIds.includes(String(other.task_id))) continue;
          // An inbox marker line is never injected once its task is routed, so a
          // steer folded into it is lost with the marker.
          if (other.text.startsWith(VOICE_INBOX_ENTRY_PREFIX)) continue;
          folded = j;
          break;
        }
      }
      if (folded !== -1) {
        const other = entries[folded] as RouteQueueEntry;
        other.text = `${other.text}\n\n${opts.foldPrefix ?? ''}${entry.text}`;
        // Contract v8 (unified-lean-resumes deep-recheck): the drain composed
        // this text, so the writer's lean_text no longer describes it — a
        // resumed sibling would silently drop the folded steer. Full text only.
        delete other.lean_text;
        // The steer line is consumed below, so the fold must be DURABLE: a
        // sibling a later pass of this tick HOLDS (serial busy, transcription,
        // typed-route) is otherwise rewritten from its ORIGINAL raw line and
        // the folded steer vanishes from the file (deep-recheck 2026-10-21).
        patched.set(folded, other);
        consumed.add(i);
        entries[i] = null;
        if (entry.steer_mode !== 'answer') recordOps.push({ op: 'outcome', taskId: String(entry.task_id), outcome: 'queued' });
        // WP-FOLD (2026-11-10, vi-f0ed8aa4344c): a pre-start fold is a batch
        // in place — the carrier's ONE worker run answers both messages. The
        // incident: the folded row sat on "Waiting for the current task — next
        // up" for ~18 minutes stamped with the carrier's dispatch id, and only
        // the worker guessing right closed it. So the fold registers the turn
        // group — the SAME marker the serial batch writes (task_steer.py
        // `turn`, payload {turn_group, turn_tasks}; the existing close
        // contract then closes the folded member with the carrier's answer,
        // no task_complete.py change) — and appends the honest fold line
        // AFTER the queued outcome marker, so the fold, not "next up", is the
        // last progress line the operator reads. Mode-independent: an
        // answer-mode fold rides the carrier's reply just the same.
        recordOps.push({ op: 'turn', taskIds: [String(other.task_id), String(entry.task_id)], turnId: `rq:${String(other.q_id)}` });
        recordOps.push({ op: 'fold-note', taskId: String(entry.task_id), summary: FOLD_PROGRESS_LINE });
        logger.info('voice-inbox', 'folded a voice-inbox steer into a request that had not started', { q_id: String(entry.q_id), task_id: String(entry.task_id), into: String(other.task_id), steer_outcome: 'folded-before-start' });
        continue;
      }
      // (3) hold for the next tick, or inject once past the deadline
      const steerAdmission = admission.get(String(entry.task_id));
      const busyHold =
        entry.steer_mode !== 'answer' && steerAdmission?.busy === true;
      // WP-01 (stopped-lane dead-air wave, 2026-11-12): a realizer that
      // PROVED the steer can never land (releaseRequested — a cancelled
      // thread lane, a dead target) releases through this SAME arm as a past
      // deadline; both are "this steer will never be steerable". Release
      // bypasses busyHold: the ledger-busy verdict on that conversation is
      // hollow for an entry whose target cannot exist — the injected turn is
      // still serialized by the lane's own record claim (busyHold is
      // advisory, never the lane lock).
      const dueOrReleased = opts.isPastDeadline?.(entry.ts) === true || releaseRequested;
      if (dueOrReleased && busyHold && !releaseRequested) {
        // Phase B (serial; phase-B spec §0.2, operator decision Q4): a steer
        // that could not land is NEVER injected beside its conversation's
        // running work, and it never ages out on a timer. steerFn retries it
        // every tick; it is released only when the earlier work settles or
        // the operator taps the interrupt control (which cancels this task
        // and the terminal drop above consumes the line).
        const busyKey = `busy:${String(entry.q_id)}`;
        if (!held.has(busyKey)) {
          if (held.size >= HELD_LOG_MAX) held.clear();
          held.add(busyKey);
          logger.info('voice-inbox', 'holding a voice-inbox steer past its deadline while its conversation is busy', { q_id: String(entry.q_id), task_id: String(entry.task_id) });
          recordOps.push({ op: 'outcome', taskId: String(entry.task_id), outcome: entry.steer_mode === 'interrupt' ? 'queued-instead' : 'queued' });
        }
        entries[i] = null; // held: not consumed, not injected, retried next tick
      } else if (dueOrReleased) {
        // The deadline bounds the WAIT, never the steer's meaning: the entry
        // keeps its mode framing so the receiving worker reads it as a
        // course correction to the conversation's work, not as a new task
        // (2026-09-24 parallel-follow-up incident — the demotion to a plain
        // route line made the operator's follow-up run as its own workstream).
        const latePrefix = opts.lateSteerPrefixFor?.(entry.steer_mode) ?? '';
        // Hold-release briefing (AI-459 follow-up, 2026-10-17): the queued
        // steer's text was built with briefing="" ("a steer lands in a
        // worker that already holds the conversation") — a premise THIS
        // release breaks. The earlier work settled, so the text is about to
        // reach a FRESH worker that holds nothing (vi-77c537da51f8, 2026-10-17:
        // "Is this moving along?" answered with machinery triage because the
        // released turn carried no thread context). The seam returns the same
        // briefing the route-built entries carry; a throw or an empty verdict
        // keeps the verbatim release (fail-open — a briefing build must never
        // block delivery). An `answer` steer never consults it: its text rides
        // the answer-resume contract, not the route template.
        let briefing = '';
        // WP2 follow-up (2026-10-19): post-F1 the route composer bakes the
        // briefing block into the steer entry text itself (route_task.py's
        // queued-steer composition renders it for continuations), so a released
        // entry that already carries the block must NOT be double-briefed — a
        // prepended second block would carry a second, differing turn count.
        // WP3: "already carries" = a full head line for the entry's OWN
        // conversation (carriesOwnBriefingHead), never the bare literal — a
        // quoted or foreign-id line consults the seam and gets briefed like
        // any other released steer. Skip the consult AND the prepend only for
        // a real own-conversation block; the budget math in the briefing
        // producer is untouched.
        const alreadyBriefed = carriesOwnBriefingHead(entry.text, entry.steer_conversation ?? '');
        if (entry.steer_mode !== 'answer' && !alreadyBriefed && opts.releasedSteerBriefingFn) {
          try {
            const built = await opts.releasedSteerBriefingFn(entry);
            if (typeof built === 'string' && built.trim() !== '') {
              briefing = built.endsWith('\n') ? built : `${built}\n`;
            }
          } catch (err) {
            logger.warn('voice-inbox', `released-steer briefing failed; injecting without it: ${(err as Error).message}`, { q_id: String(entry.q_id), task_id: String(entry.task_id) });
          }
        }
        entry.text = `${briefing}${latePrefix}${entry.text}`;
        // Contract v8: the released steer's framing lives only in `text` now —
        // a stale lean_text would resume it unframed (the 2026-09-24 incident).
        delete entry.lean_text;
        logger.warn('voice-inbox', `a voice-inbox steer is being released early (${releaseRequested ? 'realizer said the steer can never land' : 'deadline reached with nothing to steer'}); injecting it as a topic turn with its steer framing`, { q_id: String(entry.q_id), task_id: String(entry.task_id), steer_outcome: releaseRequested ? 'injected-early-release' : 'injected-after-deadline' });
        delete entry.kind;   // the injection loop treats it as an ordinary route line, framed as a steer
        releasedSteers.add(i);
        // F4 (defect): collect per conversation — ONE composeVoiceBatch turn
        // per conversation below, instead of N separate injections (audit §4 F4).
        const convKey = entry.steer_conversation ?? `__no-conv-${i}`;
        const grp = releasedGroups.get(convKey) ?? [];
        grp.push(i);
        releasedGroups.set(convKey, grp);
      } else {
        entries[i] = null;   // held: not consumed, not injected, retried next tick
        // WP-01 (stopped-lane dead-air wave, 2026-11-12, D2 honesty): the
        // FIRST generic hold of a steer stamps the honest waiting marker —
        // the task's newest marker was whatever routing left (`routed`),
        // which read as hollow for up to the whole 10-min deadline. Once per
        // drain instance per q_id (`wait:` key, the same dedup family as
        // `busy:`); it never blocks the later `busy:` marker (different key,
        // newest marker wins). Unconditional — the fold op above
        // is the precedent (recordFn no-ops when unwired). 'queued' even for
        // interrupt mode: a held interrupt IS honestly queued behind work;
        // 'queued-instead' stays reserved for the busyHold degrade above.
        // An entry held for transcription or by typedRouteFn never passes
        // through this branch. `answer` steers keep their own marker
        // contract — excluded like every other outcome op.
        if (entry.steer_mode !== 'answer') {
          const waitKey = `wait:${String(entry.q_id)}`;
          if (!held.has(waitKey)) {
            if (held.size >= HELD_LOG_MAX) held.clear();
            held.add(waitKey);
            recordOps.push({ op: 'outcome', taskId: String(entry.task_id), outcome: 'queued' });
          }
        }
      }
    }

    // F4 (defect): consolidate deadline-released steers of the SAME conversation
    // into ONE batched turn via composeVoiceBatch — audit §4 §3.2. Mail
    // semantics preserved: one injection = one complete turn (composeVoiceBatch
    // + oneTurnContract pair multi-id with the turn marker). lean_text deleted
    // per-block (LN rule); briefing already applied per-entry above, so the
    // batch head carries its own.
    for (const [convKey, idxs] of releasedGroups) {
      if (idxs.length <= 1) {
        if (idxs.length === 1) {
          const e = entries[idxs[0]] as RouteQueueEntry;
          if (e.steer_mode !== 'answer') {
            recordOps.push({ op: 'land', taskIds: [String(e.task_id)], claimedAt });
          }
        }
        continue;
      }
      const texts = idxs.map((i) => (entries[i] as RouteQueueEntry).text);
      const taskIds = idxs.map((i) => String((entries[i] as RouteQueueEntry).task_id));
      const nonAnswerIds = idxs
        .filter((i) => (entries[i] as RouteQueueEntry).steer_mode !== 'answer')
        .map((i) => String((entries[i] as RouteQueueEntry).task_id));
      const headIdx = idxs[0];
      const head = entries[headIdx] as RouteQueueEntry;
      head.text = composeVoiceBatch(texts);
      delete head.lean_text;
      batchedInto.set(headIdx, idxs.slice(1));
      for (const j of idxs.slice(1)) entries[j] = null;
      if (nonAnswerIds.length > 0) {
        recordOps.push({ op: 'land', taskIds: nonAnswerIds, claimedAt });
        recordOps.push({ op: 'turn', taskIds, turnId: `rq:${String(head.q_id)}` });
      }
      logger.info('voice-inbox', 'consolidated deadline-released steers into one batched turn', {
        conversation_id: convKey,
        task_ids: taskIds.join(','),
        count: idxs.length,
      });
    }

    // --- Transcription hold pass (2026-09-16). Reuses the pre-steer
    // taskStates map — the terminal drop above already consumed every
    // terminal task's entry, so only 'transcribing' (hold), the typed-route
    // gate ('received' only) and the routed-marker discriminator remain here.
    if (opts.taskStatesFn) {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || entry.kind !== undefined) continue;
        const taskState = taskStates.get(String(entry.task_id))?.state;
        if (taskState === 'transcribing') {
          const qid = String(entry.q_id);
          if (!held.has(qid)) {
            if (held.size >= HELD_LOG_MAX) held.clear();
            held.add(qid);
            logger.info('voice-inbox', 'holding a voice task route entry until its transcript lands', { q_id: qid, task_id: String(entry.task_id) });
          }
          entries[i] = null; // held: not consumed, not injected, re-checked next tick
        } else if (
          opts.typedRouteFn &&
          taskState === 'received' &&
          entry.text.startsWith(VOICE_INBOX_ENTRY_PREFIX)
        ) {
          let verdict: 'hold' | 'drop' = 'hold';
          try {
            verdict = opts.typedRouteFn(String(entry.task_id), taskState);
          } catch (err) {
            logger.warn('voice-inbox', `typed routing gate threw; holding: ${(err as Error).message}`, { q_id: String(entry.q_id), task_id: String(entry.task_id) });
          }
          if (verdict === 'hold') {
            const heldKey = `typed:${String(entry.q_id)}`;
            if (!held.has(heldKey)) {
              if (held.size >= HELD_LOG_MAX) held.clear();
              held.add(heldKey);
              logger.info('voice-inbox', 'holding an inbox route entry while typed routing places its task', { q_id: String(entry.q_id), task_id: String(entry.task_id) });
            }
            entries[i] = null; // held: not consumed, not injected, re-checked next tick
          } else if (verdict === 'drop') {
            // Reachable only via the gate's own hold-cap gave-up on a
            // `received` task (typed-route-gave-up) — never for `routed`.
            logger.info('voice-inbox', 'dropped the inbox route entry of a received task the typed routing gate gave up on', { q_id: String(entry.q_id), task_id: String(entry.task_id) });
            consumed.add(i);
            entries[i] = null;
          }
        } else if (
          opts.typedRouteFn !== undefined &&
          taskState === 'routed' &&
          entry.text.startsWith(VOICE_INBOX_ENTRY_PREFIX)
        ) {
          // Routed-marker discriminator (2026-10-20 drain-drop root cause).
          // GATED on typedRouteFn like the arm above: a direct caller with no
          // gate keeps the documented verbatim-injection contract (SR4) —
          // every production drain wires the gate. The old behavior consulted the gate with 'routed' and dropped on
          // its verdict ("dropped the inbox route entry of a task that is
          // already routed"). That read the ledger word as "already placed",
          // but `routed` is also the NORMAL state of a queued task awaiting
          // dispatch: route_task.py commits `routed` inside its transaction
          // and appends the carrier entry only AFTER it (the script's own
          // comment names the strand class; the F1 briefing refusal fails
          // AFTER the commit too). A drop here destroyed the only remaining
          // queue line of a routed-but-never-dispatched task — the
          // 2026-10-20 incident (four strands, no lane record or claim ever
          // created). Now: drop only when a previous tick of THIS drain
          // actually injected the task — its carrier reached the lane, which
          // is the stale-refire protection the routed-drop was originally
          // added for (f5d8e28, 2026-09-17 "drop once routed" + amendment
          // A1 "a placed task's entry drops instead of re-injecting" — kept,
          // on the signal that actually proves it). Otherwise HOLD, bounded
          // by `routedMarkerHoldMaxMs`; past the cap drop with a
          // typed-route-gave-up warn so the voice-inbox-fallback stale-routed
          // arm can re-deliver — the drop releases a stranded task into that
          // arm's routed-only ledger scan, and the hold just bounds the
          // marker's lifetime in the file.
          const taskId = String(entry.task_id);
          const qid = String(entry.q_id);
          if (opts.injectedTaskIds !== undefined && opts.injectedTaskIds.has(taskId)) {
            logger.info('voice-inbox', 'dropped the inbox route entry of a task already injected to its lane', { q_id: qid, task_id: taskId });
            routedMarkerSeen.delete(taskId);
            routedMarkerObservedAt.delete(taskId);
            consumed.add(i);
            entries[i] = null;
          } else {
            const holdMax = opts.routedMarkerHoldMaxMs ?? ROUTED_MARKER_HOLD_MAX_MS;
            const now = Date.now();
            let first = routedMarkerSeen.get(taskId) ?? now;
            // WP-2 serial-hold pause (2026-11-03): while the destination
            // conversation is serial-held by THIS drain's own serial gate
            // (admission busy = a running/routed dispatch ahead of this task),
            // the marker-hold clock PAUSES — the 2026-11-03 16:48 UTC duplicate
            // fired on a follow-up held ~40 min behind a busy conversation; a
            // serially held carrier is DELIVERED, not stranded. Reuses the
            // serial pass's own `admission` map (no parallel mechanism);
            // fail-open: an absent admissionFn, or a failed
            // admission read (empty map) leaves today's clock. The observed-at
            // bookkeeping shifts `first` forward by the serial-held span, so
            // expiry needs holdMax of UNHELD time.
            if (admission.get(taskId)?.busy === true) {
              const prevObserved = routedMarkerObservedAt.get(taskId);
              if (prevObserved !== undefined && prevObserved < now) {
                first += now - prevObserved;
                routedMarkerSeen.set(taskId, first);
              }
            }
            routedMarkerObservedAt.set(taskId, now);
            if (routedMarkerObservedAt.size > ROUTED_MARKER_SEEN_MAX) {
              const oldestObserved = routedMarkerObservedAt.keys().next().value;
              if (oldestObserved !== undefined) routedMarkerObservedAt.delete(oldestObserved);
            }
            if (now - first >= holdMax) {
              routedMarkerSeen.delete(taskId);
              routedMarkerObservedAt.delete(taskId);
              // Carrier self-heal (2026-10-29 WP-F): before dropping the marker,
              // try to compose and append the missing carrier entry to the
              // destination queue. The ledger row has the routed target and all
              // fields needed; a terminal task is skipped by the reader.
              let selfHealed = false;
              // WP-2 self-heal dedup (2026-11-03): true when the destination
              // topic's thread store proves the carrier landed (a live thread
              // record for the task) — the marker is then dropped WITHOUT a
              // rescue carrier and WITHOUT the gave-up warn below. Absent
              // probe, a false verdict, or a throw (warned, falls through)
              // keeps today's append.
              let proven = false;
              if (opts.readTaskRowFn && opts.composeCarrierEntryFn) {
                try {
                  const taskRow = await opts.readTaskRowFn(taskId);
                  if (taskRow && taskRow.routed_to) {
                    // Parse routed_to to get destination chat_id and thread_id
                    const match = /^(-?\d+)_(\d+)$/.exec(taskRow.routed_to);
                    if (match) {
                      const destChatId = Number(match[1]);
                      const destThreadId = Number(match[2]);
                      // member-tenant leak fence (WP-3, 2026-11-18, spec §6
                      // WP-3.1): a member task's thread record lives in HER
                      // suffixed store (`0_<n>.t-<tenantId>.json`) — probing
                      // only the bare routing key would read the OPERATOR's
                      // store, find nothing of hers, and let the self-heal
                      // append a duplicate route line. Operator rows resolve
                      // the bare key byte-identically; role resolves through
                      // the ONE pa-side seam (fail-closed to member — R6's
                      // named tradeoff); a falsy tenant id keeps the
                      // legacy/operator default.
                      const destRoutingKey = `${destChatId}_${destThreadId}`;
                      const destStoreKey = laneStoreKeyFor(
                        destRoutingKey,
                        taskRow.tenant_id || null,
                        taskRow.tenant_id
                          ? voiceInboxTenantRole(voiceInboxLedgerPath(), taskRow.tenant_id) === 'operator'
                          : true,
                      );
                      if (opts.destinationThreadProbeFn) {
                        try {
                          proven = await opts.destinationThreadProbeFn(destStoreKey, taskId);
                        } catch (err) {
                          logger.warn('voice-inbox', 'destination thread probe threw; falling through to the self-heal append', {
                            q_id: qid,
                            task_id: taskId,
                            error: err instanceof Error ? err.message : String(err),
                          });
                          proven = false;
                        }
                      }
                      if (proven) {
                        logger.info('voice-inbox', 'delivery already proven by a live thread record — dropping the stale routed marker, no self-heal', {
                          q_id: qid,
                          task_id: taskId,
                          destChatId,
                          destThreadId,
                        });
                      } else {
                        // Determine destination queue file: chat 0 → pwa, else telegram
                        const isPwa = destChatId === 0;
                        const destQueuePath = isPwa
                          ? join(paHome(), 'voice-inbox', ROUTE_QUEUE_PWA_FILENAME)
                          : join(paHome(), 'voice-inbox', ROUTE_QUEUE_FILENAME);
                        const destLines = queueLinesForTask(destQueuePath, taskId);
                        // WP-S1p (2026-11-10, spec §9a): a rescue carrier only
                        // when nothing already delivers the task (a pending
                        // destination line, or a ledger re-delivery since its
                        // newest task.routed) and it carries its own context.
                        const skip: 'dest-line-pending' | 'redelivered-since-routed' | null =
                          destLines.count > 0
                            ? 'dest-line-pending'
                            : taskRow.redelivered_since_routed === true
                              ? 'redelivered-since-routed'
                              : null;
                        if (skip !== null) {
                          logger.info('voice-inbox', 'carrier self-heal skipped: the task is already delivered', {
                            q_id: qid,
                            task_id: taskId,
                            reason: skip,
                            steerMode: taskRow.steer_mode ?? null,
                            destHadTaskLine: destLines.count > 0,
                            destTaskLineKinds: destLines.kinds,
                          });
                          proven = true; // delivered: drop the marker without the gave-up warn
                        } else {
                          const reason = `Carrier self-heal after ${holdMax} ms hold — the routed marker was never injected`;
                          const carrierText = opts.composeCarrierEntryFn({
                            task_id: taskId,
                            tenant_id: taskRow.tenant_id,
                            routed_to: taskRow.routed_to,
                            request_text: taskRow.request_text,
                            conversation_id: taskRow.conversation_id,
                            device_os: taskRow.device_os,
                            device_install: taskRow.device_install,
                            device_timezone: taskRow.device_timezone,
                            device_locale: taskRow.device_locale,
                            reason,
                          });
                          const hasHistory = taskRow.continuation_has_history ?? (taskRow.conversation_id !== taskId);
                          if (hasHistory && !carriesOwnBriefingHead(carrierText, taskRow.conversation_id)) {
                            // F1: a continuation's carrier must carry its own
                            // conversation head; the stale-routed replay composes
                            // a briefed text and re-delivers it.
                            logger.warn('voice-inbox', 'carrier self-heal refused a contextless continuation; the stale-routed replay re-delivers it with its briefing', {
                              q_id: qid,
                              task_id: taskId,
                              conversation_id: taskRow.conversation_id,
                              steerMode: taskRow.steer_mode ?? null,
                            });
                          } else {
                            const carrierEntry: RouteQueueEntry = {
                              q_id: `rq-${randomBytes(6).toString('hex')}`,
                              ts: new Date().toISOString(),
                              task_id: taskId,
                              tenant_id: taskRow.tenant_id,
                              chat_id: destChatId,
                              thread_id: destThreadId,
                              text: carrierText,
                              ref_id: `s-${randomBytes(6).toString('hex')}`,
                            };
                            await appendQueueLine(destQueuePath, JSON.stringify(carrierEntry));
                            logger.info('voice-inbox', 'carrier self-heal: appended missing carrier entry to destination queue', {
                              q_id: qid,
                              task_id: taskId,
                              destQueue: isPwa ? 'pwa' : 'telegram',
                              destChatId,
                              destThreadId,
                              steerMode: taskRow.steer_mode ?? null,
                              destHadTaskLine: destLines.count > 0,
                              destTaskLineKinds: destLines.kinds,
                            });
                            if (STEER_REBUILD_MODES.has(taskRow.steer_mode ?? '')) {
                              logger.warn('voice-inbox', 'carrier self-heal rebuilt a steer task as a plain route entry', {
                                q_id: qid,
                                task_id: taskId,
                                steerMode: taskRow.steer_mode,
                                destHadTaskLine: destLines.count > 0,
                                destTaskLineKinds: destLines.kinds,
                              });
                            }
                            selfHealed = true;
                          }
                        }
                      }
                    }
                  }
                } catch (err) {
                  logger.warn('voice-inbox', 'carrier self-heal failed; falling back to marker drop', {
                    q_id: qid,
                    task_id: taskId,
                    error: err instanceof Error ? err.message : String(err),
                  });
                }
              }
              if (!proven) {
                logger.warn('voice-inbox', 'typed-route-gave-up: dropping a routed task\'s inbox entry that was never injected; the stale-routed replay can now re-deliver the task', { q_id: qid, task_id: taskId, holdMaxMs: holdMax, selfHealed });
              }
              consumed.add(i);
              entries[i] = null;
            } else {
              routedMarkerSeen.set(taskId, first);
              if (routedMarkerSeen.size > ROUTED_MARKER_SEEN_MAX) {
                const oldest = routedMarkerSeen.keys().next().value;
                if (oldest !== undefined) routedMarkerSeen.delete(oldest);
              }
              const heldKey = `routed:${qid}`;
              if (!held.has(heldKey)) {
                if (held.size >= HELD_LOG_MAX) held.clear();
                held.add(heldKey);
                logger.info('voice-inbox', 'holding an inbox route entry of a routed task until its carrier is injected', { q_id: qid, task_id: taskId });
              }
              entries[i] = null; // held: not consumed, not injected, re-checked next tick
            }
          }
        } else if (
          opts.typedRouteFn !== undefined &&
          (taskState === 'running' || taskState === 'awaiting_input') &&
          entry.text.startsWith(VOICE_INBOX_ENTRY_PREFIX)
        ) {
          // A live worker (running) or a live ask (awaiting_input) PROVES the
          // task reached a lane, regardless of which drain/process injected
          // the carrier — the per-instance injectedTaskIds set can never see
          // another process's injection (marker file = the inbox topic's
          // channel file; carrier file = the destination's channel file can
          // differ), so the same-instance signal alone cannot authorize the
          // drop cross-channel; this arm is what makes it safe. Verifier F1
          // (2026-10-20): without it, a HELD routed marker whose task starts
          // running matches NO arm above and the injection loop fires the
          // retired placement marker VERBATIM — a spurious dispatch (the
          // pre-2026-10-20 gate dropped on any non-received state, so the
          // marker never survived to running; the bounded hold creates that
          // window). Consume, never inject.
          const taskId = String(entry.task_id);
          logger.info('voice-inbox', 'dropped the inbox route entry of a task a live worker already holds', { q_id: String(entry.q_id), task_id: taskId, state: taskState });
          routedMarkerSeen.delete(taskId);
          routedMarkerObservedAt.delete(taskId);
          consumed.add(i);
          entries[i] = null;
        }
      }
    }

    // --- Serial pass (phase B, K5): one running dispatch per
    // conversation. A plain follow-up — never an inbox entry (those are the
    // routing turns) — whose conversation has other work running/routed is
    // HELD (kept in the file) with NO timer: it is released only when the
    // earlier work settles, or when the operator taps the waiting card's
    // interrupt control (which cancels the task and lets the terminal drop
    // consume the line — operator decision Q4). An idle conversation's held
    // follow-ups release TOGETHER as one batched injection (T1 header).
    // Every release of a follow-up is a landing (task_steer.py land).
    //
    // ACCEPTED: a past-deadline steer released by Edit 6d is injected as its own
    // turn in the SAME tick as a follow-up this pass releases, so that one tick can
    // carry two injections for one conversation. That is deliberate — a steer's
    // framing must never be folded into a follow-up batch — and `releasedSteers`
    // is what keeps the released steer out of the group below (otherwise it would
    // be HELD a second time after being released).
    if (opts.admissionFn) {
      const groups = new Map<string, number[]>();
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || entry.kind !== undefined || releasedSteers.has(i)) continue;
        if (entry.text.startsWith(VOICE_INBOX_ENTRY_PREFIX)) continue;
        const adm = admission.get(String(entry.task_id));
        if (adm === undefined) continue; // unknown to the ledger: today's path
        const list = groups.get(adm.conversationId) ?? [];
        list.push(i);
        groups.set(adm.conversationId, list);
      }
      for (const [conversationId, idxs] of groups) {
        const taskIdOf = (i: number): string => String((entries[i] as RouteQueueEntry).task_id);
        const busy = idxs.some((i) => admission.get(taskIdOf(i))?.busy === true);
        if (busy) {
          for (const i of idxs) {
            const entry = entries[i] as RouteQueueEntry;
            const serialKey = `serial:${String(entry.q_id)}`;
            if (!held.has(serialKey)) {
              if (held.size >= HELD_LOG_MAX) held.clear();
              held.add(serialKey);
              logger.info('voice-inbox', "holding a follow-up until the conversation's running work finishes", { q_id: String(entry.q_id), task_id: String(entry.task_id), conversation_id: conversationId });
              recordOps.push({ op: 'outcome', taskId: String(entry.task_id), outcome: 'queued' });
            }
            entries[i] = null; // held: not consumed, not injected, re-checked next tick
          }
          continue;
        }
        const taskIds = idxs.map(taskIdOf);
        // A lone ROOT task (task id = conversation id) has nothing to land.
        if (!(idxs.length === 1 && taskIds[0] === conversationId)) recordOps.push({ op: 'land', taskIds, claimedAt });
        if (idxs.length >= 2) {
          const head = entries[idxs[0]] as RouteQueueEntry;
          head.text = composeVoiceBatch(idxs.map((i) => (entries[i] as RouteQueueEntry).text));
          // Contract v8: the head's lean_text covers ONE follow-up; a resumed
          // batch would drop the rest. The batch rides the full text only.
          delete head.lean_text;
          // WP-B6: the batch is ONE turn (composeVoiceBatch carries the contract).
          recordOps.push({ op: 'turn', taskIds, turnId: `rq:${String(head.q_id)}` });
          batchedInto.set(idxs[0], idxs.slice(1));
          for (const i of idxs.slice(1)) entries[i] = null; // consumed with the head below
          logger.info('voice-inbox', 'released queued follow-ups as one batched dispatch', { conversation_id: conversationId, task_ids: taskIds.join(',') });
        }
      }
    }

    // --- Injection loop: a settled/folded/held steer is null here and skipped.
    // Cancel verbs were consumed by the early pass above (AI-466) — they never
    // reach this loop.
    let injected = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      // Inject verbatim — the entry's text IS the injection text built by the
      // writer; no prefix. A foreign chat_id never reaches this far (the
      // P0.5 guard above already held or consumed the line); within-channel
      // deliverability (allowed-chat gate on the telegram side) is the
      // adapter's business, not the drain's — the line is still consumed.
      await opts.injectFn(entry);
      consumed.add(i);
      // Routed-marker discriminator (2026-10-20): record what this drain
      // actually delivered to the lane — the drop signal for a routed task's
      // marker on a later tick. Bounded; oldest ids fall off first.
      if (opts.injectedTaskIds !== undefined) {
        while (opts.injectedTaskIds.size >= INJECTED_TASK_IDS_MAX) {
          const oldest = opts.injectedTaskIds.values().next().value;
          if (oldest === undefined) break;
          opts.injectedTaskIds.delete(oldest);
        }
        opts.injectedTaskIds.add(String(entry.task_id));
      }
      for (const j of batchedInto.get(i) ?? []) consumed.add(j); // phase B: the batch's folded lines
      injected += 1;
    }

    if (consumed.size > 0 || patched.size > 0) {
      // Contract v7 write-back: iterate ORIGINAL line indices — skip
      // consumed, emit the re-serialized entry when this tick patched it,
      // else the verbatim original line (blank lines included).
      const remaining: string[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (consumed.has(i)) continue;
        const p = patched.get(i);
        remaining.push(p !== undefined ? serializeSettledEntry(p) : lines[i]);
      }
      const tmp = `${queuePath}.${process.pid}.tmp`;
      writeFileSync(tmp, remaining.join('\n'), 'utf8');
      renameSync(tmp, queuePath);
    }
    if (injected > 0) {
      logger.info('voice-inbox', `drained ${injected} voice-inbox route entr${injected === 1 ? 'y' : 'ies'} into the injection queue`, { queuePath });
    }
    return injected;
  } catch (err) {
    // An injection throw leaves every line unconsumed and this tick's records
    // describe work that did NOT happen. Drop them: `task_steer.py land` would
    // write the operator-visible `landed` marker and cancel the conversation's
    // awaiting_input siblings for a dispatch that is still queued — and the
    // retry tick's real landing is then suppressed by B13's "newest marker is
    // already a landing" rule. The next tick re-derives and re-records.
    recordOps.length = 0;
    throw err;
  } finally {
    try { await release(); } catch { /* lock already released/stolen */ }
    // Phase B (B-D15): records run AFTER the lock is released and are never
    // awaited — a drain tick must not wait on a subprocess.
    if (recordOps.length > 0 && opts.recordFn) {
      try {
        opts.recordFn(recordOps);
      } catch (err) {
        logger.warn('voice-inbox', `conversation record hand-off failed: ${(err as Error).message}`, { queuePath });
      }
    }
  }
}

/**
 * A bound drain instance (the engine's shape): same opts every tick, a
 * per-instance heldSet so two bound drains never share the held-log dedup.
 */
export function createRouteQueueDrain(
  baseOpts: Omit<DrainRouteQueueOpts, 'queuePath'>,
): (queuePath?: string) => Promise<number> {
  const heldSet = new Set<string>();
  const steerAskedSet = new Set<string>();
  const injectedTaskIds = new Set<string>();
  return (queuePath?: string) => drainRouteQueue({ ...baseOpts, queuePath, heldSet, steerAskedSet, injectedTaskIds });
}
