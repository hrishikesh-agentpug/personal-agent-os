/**
 * Route-queue writer (AI-201 WP-B, §7) — the app-side half of the one shared
 * cross-process channel between this server and the bot's drain (WP-D).
 *
 * `~/.pa/voice-inbox/route-queue.jsonl`, one JSON object per line, exact §7
 * shape and key order:
 *
 *   {"q_id":"rq-<12hex>","ts":"<iso-z>","task_id":"vi-<12hex>","tenant_id":"t-<userid>",
 *     "chat_id":-1001234567890,"thread_id":1040,"text":"<injection text>","ref_id":"s-<12hex>"}
 *
 * Writers: this module (task creation → inbox entry; API reroute → target
 * entry) and `route_task.py` (worker decision → target entry). Two writers,
 * one contract — appends are guarded by proper-lockfile (the bot's own jsonl
 * appenders use the same guard). Consumer: the bot's drain — reads all
 * lines, injects each, then rewrites the file without the consumed lines
 * (consume-after-inject; crash window = re-injection on restart, accepted).
 *
 * Channel wave W2 (2026-09-26): appendRouteEntry DEMUXES — a pwa-channel
 * destination (registry `channel` field, else chat 0) lands in the sibling
 * `route-queue-pwa.jsonl` owned by the channel engine's drain; a disabled
 * channel demotes to the other channel's `default_conversation` with
 * `fallback_from` stamped (contract v5). See the demux section below and
 * CONTRACTS.md "Channel demux".
 */

import lockfile from 'proper-lockfile';
import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parse as parseYaml } from 'yaml';
import type {
  ConversationChannel,
  TopicRegistryEntry,
} from '../../../pa/dist/src/lib/topic-registry.js';
import type { ChannelsConfig } from '../../../pa/dist/src/types.js';
import { paHome } from './config.js';

/* pa/dist is required LAZILY (2026-09-27, W2 deep-recheck G4.5 follow-up):
 * every pa symbol is resolved at first USE inside the functions below via
 * createRequire (pa/dist compiles to CommonJS — a sync lazy require keeps
 * this module's sync signatures, where `await import()` would force every
 * caller async). A static `import` made `server --check` fail on a
 * pa-less fresh worktree via the server.ts → routes.ts chain; module load
 * now needs only this file's own deps — the absence of pa/dist surfaces as
 * a first-use throw on the same read paths that already tolerate registry
 * failures, never an import crash. */
const paRequire = createRequire(import.meta.url);
type PaTopicRegistry = typeof import('../../../pa/dist/src/lib/topic-registry.js');
type PaRouteQueueDrain = typeof import('../../../pa/dist/src/lib/route-queue-drain.js');
let paTopicRegistry: PaTopicRegistry | undefined;
let paRouteQueueDrain: PaRouteQueueDrain | undefined;
function paTopicRegistryModule(): PaTopicRegistry {
  return (paTopicRegistry ??= paRequire('../../../pa/dist/src/lib/topic-registry.js') as PaTopicRegistry);
}
function paRouteQueueDrainModule(): PaRouteQueueDrain {
  return (paRouteQueueDrain ??= paRequire('../../../pa/dist/src/lib/route-queue-drain.js') as PaRouteQueueDrain);
}

/** One route-queue line, fields in the frozen prefix order (the byte-shape
 * test pins this). The optional tail is the route-queue contract v4 (§4 of
 * the WP-5 spec): appended after `ref_id`, omitted entirely (never null)
 * when not supplied. `kind`/`worker_resource`/`worker_dispatch_id` (cancel)
 * and `steer_mode`/`steer_conversation` (steer, cancel's sibling verb) are
 * written by this module too, from `answer-resume.ts`'s `answerAndResume`
 * (the auth-broker answer-resume steer, Phase A) — `route_task.py` remains
 * the other steer writer (worker decisions). See CONTRACTS.md's "written by"
 * table (C9) for the full two-writer detail. `fallback_from` (contract v5,
 * channel wave W2 WP-3) is stamped by the demux ONLY on a successful
 * cross-channel demotion — never a caller-set field, always the LAST key. */
export interface RouteQueueEntry {
  q_id: string; // 'rq-<12 hex>'
  ts: string; // ISO-8601 Z
  task_id: string;
  tenant_id: string;
  chat_id: number;
  thread_id: number;
  text: string;
  ref_id: string; // 's-<12 hex>' — minted by the writer
  kind?: 'cancel' | 'steer';
  worker_resource?: string;
  worker_dispatch_id?: string;
  steer_mode?: 'queue' | 'interrupt' | 'answer';
  steer_conversation?: string;
  /** Contract v7 (routing-brain-owns-dispatch, 2026-10-19) TYPE TWINS — this
   *  writer NEVER writes them: `steer_by` is stamped by route_task.py
   *  ('operator', the version-gated pick) or the drain's ask write-back
   *  ('router'); `resume` rides route_task.py --resume-answer on non-steer
   *  entries. Declared so a parsed entry's tail keys type-check before
   *  `fallback_from`, which stays LAST. */
  steer_by?: 'router' | 'operator';
  resume?: 'resume' | 'fresh';
  /** Contract v8 (unified-lean-resumes-briefs, WP-1, 2026-10-21): the clean
   * non-bloated prompt payload (task header + request + attachments + device
   * segment, closing with the task-specific close protocol), populated
   * alongside `text` for resumed-turn consumption. `text` retains
   * TARGET_INJECTION_TEMPLATE + briefing for backward compatibility.
   * Twin-pinned to route_task.py build_lean_entry_text via
   * sync-twins.test.ts. */
  lean_text?: string;
  fallback_from?: string; // contract v5: '<chatId>_<threadId>' pre-demotion
}

export interface TopicRef {
  key: string; // '<chatId>_<threadId>'
  label: string;
  /** The registry entry's purpose line (≤80 chars, truncated by readTopics);
   * undefined on legacy bare-string entries. */
  description?: string;
  /** Channel wave W1 (2026-09-25): optional registry fields surfaced by
   * readTopics — the lane's transport plus the R1 taxonomy/seeding metadata,
   * populated only when the file carries them. */
  channel?: 'telegram' | 'pwa';
  kind?: 'standing' | 'bucket' | 'ops';
  seed_id?: string;
  lineage?: { parent: string; splitAt: string };
  tokens?: string[];
  hidden?: boolean;
  /** WP-11 (§3.9.2): the row's owning account, parsed with the three-outcome
   * rule — no `tenant` key ⇒ absent (spread-omitted, operator-owned); a
   * non-empty string ⇒ that tenant; present but not a non-empty string ⇒
   * '!invalid' (owned by nobody). Member row names carry the ` (t-<id>)`
   * suffix. */
  tenant?: string;
}

export function mintQueueId(): string {
  return `rq-${randomBytes(6).toString('hex')}`;
}

/**
 * Ensure the queue file exists before locking (proper-lockfile needs an
 * existing target). Plain append-mode create — a concurrent creator racing
 * here is harmless: 'a' never truncates.
 */
function ensureQueueFile(queuePath: string): void {
  if (existsSync(queuePath)) return;
  mkdirSync(dirname(queuePath), { recursive: true });
  const fd = openSync(queuePath, 'a');
  closeSync(fd);
}

/**
 * In-process promise mutex per queue path — the same fix pa/src/lib carries
 * three times (archive-files.ts's withRotationMutex, reservations.ts's
 * mutateQueue, topic-tasks.ts's withTopicTaskLock), duplicated here because
 * this package shares no module with pa. Same-process callers serialize
 * BEFORE ever touching proper-lockfile, whose mkdir + retry/backoff is built
 * for cross-process contention: N same-process racers each burn their retry
 * budget against their own siblings' holds and surface ELOCKED
 * ('Lock file is already being held') the moment the disk is slow — AI-237,
 * the full-suite 'concurrent appends' flake (3 of 5 runs 2026-09-13; scoped
 * runs never contended enough to exhaust the budget).
 */
const appendMutexes: Map<string, Promise<void>> = new Map();

async function withAppendMutex<T>(queuePath: string, fn: () => Promise<T>): Promise<T> {
  const previous = appendMutexes.get(queuePath) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  appendMutexes.set(queuePath, current);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    if (appendMutexes.get(queuePath) === current) {
      appendMutexes.delete(queuePath);
    }
    release();
  }
}

// --- Writer-side demux (channel wave W2 WP-3, frozen contract §1.1/§1.5) ---
// One append call resolves the (chatId, threadId) destination's channel via
// the registry, then writes the line into that channel's OWN queue file:
// route-queue.jsonl (telegram, the bot's drain) or route-queue-pwa.jsonl
// (pwa, the channel engine's drain). When the resolved channel is literally
// `enabled: false` in the channels: block, the entry demotes to the OTHER
// channel's configured default_conversation — ids rewritten, the original
// key stamped as fallback_from — and any failure in that demotion writes
// the entry UNCHANGED to the resolved channel's own file (never a silent
// drop, never an invented destination). DEAD-TARGET refusal (telegram-residue
// sweep, 2026-11-17): a telegram target whose registry row carries a re-home
// marker (`channel: 'telegram'` stamp, or `hidden: true`) escaped the
// upstream remap seams — route-queue.jsonl is a dead write target
// post-excision, so the append REFUSES loud (a throw; the caller's existing
// failure handling, and the task rides the never-injected fallback sweep).
// An ABSENT-channel row keeps the HEAD-identical passthrough. A demotion
// INTO a marker-dead key is likewise refused (unchanged own-file write).
// Twin: route_task.py's resolve_append_target — the two implementations
// must stay identical.

/** The raw `channels:` block from <PA_HOME>/config.yaml. A local read —
 *  the enabled checks below need the RAW block (the literal-false doctrine:
 *  a channel is off only when its config literally says `enabled: false`;
 *  the normalized ResolvedChannels loses the absent-vs-false distinction).
 *  Absent file/unparseable/non-mapping block all read as undefined, which
 *  the demotion checks treat as "nothing disabled" — same doctrine as
 *  pa's resolveMintChannel (channels.ts). */
function channelsBlock(): ChannelsConfig | undefined {
  try {
    const raw = readFileSync(join(paHome(), 'config.yaml'), 'utf8');
    const parsed: unknown = parseYaml(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const block = (parsed as Record<string, unknown>)['channels'];
    if (block === null || typeof block !== 'object' || Array.isArray(block)) return undefined;
    return block as ChannelsConfig;
  } catch {
    return undefined;
  }
}

/** Registry channel + the resolved raw entry for one conversation key (pa's
 *  classifier: entry `channel` field wins, else chat '0' ⇒ pwa else telegram;
 *  `entry` is undefined when the key is absent from the registry). */
function resolveChannelEntry(
  key: string,
): { channel: ConversationChannel; entry?: TopicRegistryEntry } {
  const reg = paTopicRegistryModule();
  return reg.resolveConversationChannel(key, reg.readTopicRegistry());
}

/** The re-home marker gate (§1 classification, marker form — telegram-residue
 *  sweep 2026-11-17): an entry is marker-dead when it carries the explicit
 *  `channel: 'telegram'` stamp or the `hidden: true` park gate. An
 *  ABSENT-channel legacy row (pre-channel-wave shape, no marker — the
 *  fixture-world canon for a legitimate target) is NOT dead. */
function markerDeadEntry(entry: TopicRegistryEntry | undefined): boolean {
  return entry?.channel === 'telegram' || entry?.hidden === true;
}

export interface ResolvedQueueTarget {
  chatId: number;
  threadId: number;
  channel: ConversationChannel;
  filePath: string;
  /** set ONLY on a successful demotion — the original '<chatId>_<threadId>' */
  fallbackFrom?: string;
}

/** The demotion arm (§1.5 D-demote): called only when `channel` is literally
 *  `enabled: false`. Succeeds only when the OTHER channel's
 *  `default_conversation` parses as `<chatId>_<threadId>` AND that key
 *  resolves to the other channel AND the other channel is not literally
 *  disabled. Any failure returns undefined — the caller writes unchanged to
 *  the resolved channel's own file with a warn. */
function demotedConversation(
  channel: ConversationChannel,
  block: ChannelsConfig | undefined,
): { chatId: number; threadId: number; channel: ConversationChannel } | undefined {
  const other: ConversationChannel = channel === 'telegram' ? 'pwa' : 'telegram';
  const defaultKey = block?.[other]?.default_conversation;
  if (typeof defaultKey !== 'string') return undefined;
  const m = /^(-?\d+)_(\d+)$/.exec(defaultKey);
  if (m === null) return undefined;
  const demotedRes = resolveChannelEntry(defaultKey);
  if (demotedRes.channel !== other) return undefined;
  if (block?.[other]?.enabled === false) return undefined;
  // telegram-residue sweep (2026-11-17): demoting INTO a marker-dead key
  // writes the dead telegram queue — refused (falls through to the caller's
  // unchanged own-file write + warn, the existing demotion-refused doctrine).
  if (markerDeadEntry(demotedRes.entry)) return undefined;
  return { chatId: Number(m[1]), threadId: Number(m[2]), channel: other };
}

/** Resolve one append's (file, ids, fallback stamp). `queuePath` is the
 *  caller's telegram-side path — the pwa file is derived as its sibling so
 *  scratch-queue callers get the same split. Channel-resolution failure
 *  fails toward the incumbent (D-guard): 'telegram' + `queuePath` itself. */
function resolveQueueTarget(
  chatId: number,
  threadId: number,
  queuePath: string,
): ResolvedQueueTarget {
  const key = `${chatId}_${threadId}`;
  let channel: ConversationChannel;
  let entry: TopicRegistryEntry | undefined;
  try {
    ({ channel, entry } = resolveChannelEntry(key));
  } catch {
    channel = 'telegram';
    entry = undefined;
  }
  if (channel === 'telegram' && markerDeadEntry(entry)) {
    // DEAD-TARGET refusal (telegram-residue sweep, 2026-11-17 — twin of
    // route_task.py's resolve_append_target): the target escaped the upstream
    // remap seams and route-queue.jsonl is a dead write target post-excision.
    // Refuse LOUD — the throw rides the caller's existing failure handling
    // and the task falls to the never-injected fallback sweep; neither queue
    // file is ever written.
    throw new Error(
      `dead telegram route target ${key}: route-queue.jsonl is a dead write ` +
      'target post-excision (re-home marker on the registry row) — refusing; ' +
      'remap the topic (remap_dead_destination) or pass a live target'
    );
  }
  let target: { chatId: number; threadId: number; channel: ConversationChannel } = {
    chatId,
    threadId,
    channel,
  };
  let fallbackFrom: string | undefined;
  const block = channelsBlock();
  if (block?.[channel]?.enabled === false) {
    const demoted = demotedConversation(channel, block);
    if (demoted !== undefined) {
      target = demoted;
      fallbackFrom = key;
    } else {
      // Demotion refused (no valid enabled other-side default) — write
      // unchanged to the resolved channel's own file; never a silent drop.
      console.warn(
        `[bridge-writer] channel '${channel}' is disabled and no valid ${channel === 'telegram' ? 'pwa' : 'telegram'} ` +
        `default_conversation fallback — writing entry for ${key} unchanged to the ${channel} queue`
      );
    }
  }
  return {
    ...target,
    filePath: target.channel === 'pwa' ? paRouteQueueDrainModule().pwaQueuePathFor(queuePath) : queuePath,
    ...(fallbackFrom !== undefined ? { fallbackFrom } : {}),
  };
}

/** Engine wake hook (frozen §1.5 drain-kick source (a)): the channel engine
 *  registers a kick here; EVERY append — to either file — fires it after the
 *  write. A same-process pwa append wakes the engine instantly; a telegram
 *  append is a harmless no-op on its side. Never awaited, never throws. */
const routeQueueKicks: Array<() => void> = [];

export function registerRouteQueueKick(fn: () => void): void {
  routeQueueKicks.push(fn);
}

/** Follow-ups v2: wake the engine without an append (a busy-conversation
 *  follow-up is registered in the ledger, not queued). Never throws. */
export function kickEngine(): void {
  fireRouteQueueKicks();
}

function fireRouteQueueKicks(): void {
  for (const fn of routeQueueKicks) {
    try {
      fn();
    } catch {
      // a bad kick must never break an append
    }
  }
}

/**
 * Append one route entry under a proper-lockfile mutex. Mints `q_id`, `ts`
 * and `ref_id` here so every line carries a fresh ref-ID (§5: every writer
 * mints its own). W2: demuxes into the resolved channel's own file BEFORE
 * taking that file's mutex/lock — a disabled channel demotes to the other
 * channel's default_conversation with `fallback_from` stamped LAST.
 */
export async function appendRouteEntry(
  queuePath: string,
  input: {
    taskId: string;
    tenantId: string;
    chatId: number;
    threadId: number;
    text: string;
    kind?: 'cancel' | 'steer';
    workerResource?: string;
    workerDispatchId?: string;
    steerMode?: 'queue' | 'interrupt' | 'answer';
    steerConversation?: string;
    /** Optional fields for lean_text population (WP-1; G2 adds repoRoot).
     * lean_text is populated only when BOTH requestText and repoRoot are
     * given — a caller that cannot name the repo (e.g. the reserved reroute
     * path) leaves the resumed-session payload off and `text` is the only
     * arm. */
    requestText?: string;
    repoRoot?: string;
    attachments?: readonly string[];
    device?: DeviceMetaInput;
    framing?: string;
    /** The task's tenant role for the lean text's device wording (leak-fence
     *  code recheck, 2026-11-23). Absent = operator (byte-identical). */
    role?: TenantRole;
  }
): Promise<RouteQueueEntry> {
  const target = resolveQueueTarget(input.chatId, input.threadId, queuePath);
  const resolvedQueuePath = target.filePath;
  const entry: RouteQueueEntry = {
    q_id: mintQueueId(),
    ts: new Date().toISOString(),
    task_id: input.taskId,
    tenant_id: input.tenantId,
    chat_id: target.chatId,
    thread_id: target.threadId,
    text: input.text,
    ref_id: `s-${randomBytes(6).toString('hex')}`,
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.workerResource !== undefined ? { worker_resource: input.workerResource } : {}),
    ...(input.workerDispatchId !== undefined ? { worker_dispatch_id: input.workerDispatchId } : {}),
    ...(input.steerMode !== undefined ? { steer_mode: input.steerMode } : {}),
    ...(input.steerConversation !== undefined ? { steer_conversation: input.steerConversation } : {}),
    ...(input.requestText !== undefined && input.repoRoot !== undefined ? {
      lean_text: buildLeanEntryText({
        taskId: input.taskId,
        requestText: input.requestText,
        repoRoot: input.repoRoot,
        ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
        ...(input.device !== undefined ? { device: input.device } : {}),
        ...(input.framing !== undefined ? { framing: input.framing } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
      }),
    } : {}),
    ...(target.fallbackFrom !== undefined ? { fallback_from: target.fallbackFrom } : {}),
  };
  const result = await withAppendMutex(resolvedQueuePath, async () => {
    ensureQueueFile(resolvedQueuePath);
    const release = await lockfile.lock(resolvedQueuePath, {
      stale: 5_000,
      // Cross-process budget only now — same-process contenders queue on the
      // mutex above and never race this mkdir. Raised from 5 (~1.25s of
      // backoff) so a real cross-process holder (route_task.py mid-append) on
      // a starved disk doesn't exhaust it.
      retries: { retries: 10, minTimeout: 50, maxTimeout: 500 },
      // Never throw from here: proper-lockfile invokes onCompromised inside an
      // mtime-refresh timer callback, where a throw is an uncaught exception
      // that kills this long-lived server process — pa's safe-lock.ts policy
      // (AI-096), duplicated because this package shares no module with pa.
      // The critical section is a single appendFileSync; logging and
      // continuing unsynchronized beats process death.
      onCompromised: (err: Error) => {
        console.error(
          `[bridge-writer] route-queue lock compromised, continuing unsynchronized: ${err.message}`
        );
      },
    });
    try {
      appendFileSync(resolvedQueuePath, `${JSON.stringify(entry)}\n`, 'utf8');
    } finally {
      await release();
    }
    return entry;
  });
  // Post-append wake: a same-process reader of EITHER file funnels here —
  // the engine's kick no-ops on a telegram append and instant-wakes on a
  // pwa one. Fire-and-forget; a throwing kick never breaks the append.
  fireRouteQueueKicks();
  return result;
}

// --- Injection texts (§7 verbatim wording; <repo> resolved at runtime) --------

/** The inbox route entry's text (unified routing brain phase E, 2026-09-29):
 * a placement MARKER, never a worker prompt. The route drain's gate places the
 * task through pa's placement action (the routing brain, else the
 * deterministic floor) and never injects this entry; the entry only triggers
 * the gate. It carries no request text and no instructions. The prefix is pa
 * route-queue-drain.ts VOICE_INBOX_ENTRY_PREFIX (twin-pinned by
 * inbox-route-marker.test.ts). */
export const INBOX_ROUTE_MARKER_SUFFIX = 'awaiting placement';

export function buildInboxRouteMarkerText(taskId: string): string {
  return `[Voice inbox task ${taskId}] ${INBOX_ROUTE_MARKER_SUFFIX}`;
}

export interface FeedbackRef {
  about: string; // 'vi-<12 hex>' — the stored feedback_about value
  title: string | null; // conversation_meta.title of the resolved conversation
  level: 'conversation' | 'task';
  /** t-3 (2026-09-18): the conversation `about` actually lives in — equal to
   *  `about` at 'conversation' level, the containing conversation's root id
   *  at 'task' level. The client's origin-banner link target: `about` alone
   *  is not navigable when level is 'task' (it names a non-root task). */
  conversationId: string;
}

const FEEDBACK_TITLE_MAX = 60; // mirror of ledger.ts CONVERSATION_TITLE_MAX

export const FEEDBACK_TURN_CONTRACT = (
  "This turn is operator feedback — a problem report about how earlier work went, "
  + "not a work order for that work. Diagnose the problem the feedback highlights: "
  + "read the turns and run evidence of the conversation or thread it points at, "
  + "find the root cause, instead of doing or redoing that conversation's work. "
  + "Fix the cause at the level where the cause lives: a cause inside that "
  + "conversation's own output is fixed in that conversation; a platform- or "
  + "infrastructure-level cause is fixed at the platform level (code, prompts, "
  + "routing, config). The deliverable is the diagnosis and the root-cause fix, "
  + "reported plainly; only do the underlying task itself if the feedback "
  + "explicitly asks for that too. "
)

/** 2026-10-25 feedback-turn contract (vi-c98d2401f334): the unmarked shape
 *  detector's system words — conservative by design ("give me feedback on my
 *  resume" must NOT match). Python twin: FEEDBACK_SHAPE_SYSTEM_WORDS in
 *  scripts/route_task.py, pinned list-equal by sync-twins.test.ts. */
const FEEDBACK_SHAPE_SYSTEM_WORDS = ["thread", "conversation", "worker", "assistant", "topic", "prompt", "routing"];

/** The standing work order every non-feedback turn renders in the
 *  work-contract slot — the pre-change sentence, byte-identical. Python twin:
 *  ORIGINAL_WORK_CONTRACT in route_task.py. Referenced by the headroom math
 *  in conversation-briefing.ts, so it must stay a named const. */
export const WORK_CONTRACT = `Execute exactly the operator's request text — it is the task. The lane briefing and conversation history are context only: never substitute them for the ask, and when the ask references earlier work, investigate that work first instead of redoing it. `;

// --- WP-7 role-conditional injection slots (member-tenant leak fence) --------
// Byte-twins of the matching consts in scripts/route_task.py (sync-twins pins
// the frame copy and both renders). Operator values reproduce HEAD's bytes
// exactly; a member-class render (role 'member') swaps in the pinned §3.2
// member copy. Every CALLER passes the role — an unwired caller silently
// renders the operator frame for a member task, which is the leak this wave
// closes.

export type TenantRole = 'operator' | 'member';

export const OPERATOR_SUMMARY_AUDIENCE = 'operator';
export const MEMBER_SUMMARY_AUDIENCE = 'requester';

export const OPERATOR_PAGING_CLAUSE =
  'page via pa ping only if the operator must act';
export const MEMBER_PAGING_CLAUSE =
  'never page — anything you need from the person goes through the task input question action';

export const OPERATOR_NEXT_PARENTHETICAL =
  "operator's next step only; omitted when nothing runnable by operator";
export const MEMBER_NEXT_PARENTHETICAL =
  "requester's next step only; omitted when nothing runnable by requester";

/** PINNED COPIES (member-injection fix, 2026-11-23): the two operator-only
 *  command teachings, slot-ized so a member is never taught a command its
 *  guard refuses. Operator values are HEAD's exact sentences; the self-reroute
 *  clause carries `{repo}/projects/voice-inbox/scripts/route_task.py` and
 *  `{task_id}` placeholders that buildTargetInjectionText expands (python twin:
 *  route_task.py OPERATOR_SELF_REROUTE_CLAUSE, expanded by _InjectionTemplate). */
export const OPERATOR_SELF_REROUTE_CLAUSE = `Choose the topic autonomously — never ask which (torn: the closest match; state the reason); if it proves wrong mid-task, move it silently: python "{repo}/projects/voice-inbox/scripts/route_task.py" --task {task_id} --topic <chatId>_<threadId> --reason "<one short plain line — where it was sent and why, in words; no internal ids or codes (AI-230, vi-, tt-, cr-, WP 1), no file paths, no tool names>" --self-reroute — never ask in chat; further turns land in the new topic. `;
export const MEMBER_SELF_REROUTE_CLAUSE = `Answer the request where it is; this account's requests stay in its own inbox. `;
export const OPERATOR_AUTH_CLAUSE = `If a tool needs authorization (URL, code, key, password, or an unanswerable yes/no): pa auth request with the shape, pa auth wait, then re-run non-interactively — never stall or ask in chat. `;
export const MEMBER_AUTH_CLAUSE = `If something needs a sign-in, password or code you don't have, ask the person with the task input question action; never stall. `;

/** PINNED COPY (spec §3.2 A1): the member requester frame, {tenant_id}
 *  interpolated at render time; the value carries its own trailing blank line
 *  and renders FIRST in the injection text, immediately before the request. */
export function memberRequesterFrame(tenantId: string): string {
  return (
    `This request comes from a family member's account (tenant ${tenantId}), not the operator. ` +
    `"My", "me" and "you" in the request mean the requester, never the operator. ` +
    `The operator's personal state is out of bounds for this request: their profile, memory, reminders, open promises and condition-resume items, and open cards in other tenants — do not read them and do not answer from them. ` +
    `When you query the assistant's database, filter every tasks/input_requests query by tenant_id = '${tenantId}'. ` +
    `Questions, choices and anything you need from the person go through the task input question action — never through the operator's channels or pa ping.` +
    `\n\n`
  );
}

/** PINNED COPY (spec §3.2): the member standing work order — one trailing
 *  space, same convention as WORK_CONTRACT. */
export const MEMBER_WORK_CONTRACT =
  `Execute exactly the requester's request text — it is the task. "My", "me" and "you" in it refer to the requester, never the operator. `;

/** The {requester_frame}/{summary_audience}/{paging_clause}/{next_parenthetical}
 *  slot values for one role — the TS twin of route_task.py's
 *  injection_slots_for_role. */
export function injectionSlotsForRole(
  role: TenantRole,
  tenantId: string
): {
  requesterFrame: string;
  summaryAudience: string;
  pagingClause: string;
  nextParenthetical: string;
  authClause: string;
  selfRerouteClause: string;
} {
  if (role === 'member') {
    return {
      requesterFrame: memberRequesterFrame(tenantId || ''),
      summaryAudience: MEMBER_SUMMARY_AUDIENCE,
      pagingClause: MEMBER_PAGING_CLAUSE,
      nextParenthetical: MEMBER_NEXT_PARENTHETICAL,
      authClause: MEMBER_AUTH_CLAUSE,
      selfRerouteClause: MEMBER_SELF_REROUTE_CLAUSE,
    };
  }
  return {
    requesterFrame: '',
    summaryAudience: OPERATOR_SUMMARY_AUDIENCE,
    pagingClause: OPERATOR_PAGING_CLAUSE,
    nextParenthetical: OPERATOR_NEXT_PARENTHETICAL,
    authClause: OPERATOR_AUTH_CLAUSE,
    selfRerouteClause: OPERATOR_SELF_REROUTE_CLAUSE,
  };
}

export function isFeedbackShapedText(text: string): boolean {
  const lower = text.toLowerCase();
  if (!/\bfeedback\b/.test(lower)) {
    return false;
  }
  return FEEDBACK_SHAPE_SYSTEM_WORDS.some((word) => new RegExp(`\\b${word}\\b`).test(lower));
}

export function buildFeedbackFraming(ref: FeedbackRef): string {
  const target = ref.level === 'task' ? 'task' : 'conversation';
  const title = ref.title === null
    ? ''
    : ref.title.replace(/\s+/g, ' ').trim().replace(/"/g, "'").slice(0, FEEDBACK_TITLE_MAX);
  if (title.length === 0) return `(operator feedback about voice-inbox ${target} ${ref.about})`;
  return `(operator feedback about voice-inbox ${target} ${ref.about}, "${title}")`;
}

/** Conversation fork (voice-inbox schema v30, 2026-12-07): the conversation
 *  this turn's conversation was forked from. */
export interface ForkRef {
  from: string; // 'vi-<12 hex>' — the parent conversation's id
  title: string | null; // conversation_meta.title of the parent
}

/** The fork turn's work order (2026-12-07): a fork is a NORMAL work order
 *  whose parent conversation is shared history — never a problem report. It
 *  rides ONLY inside the framing segment; the work-contract slot keeps the
 *  standing order. One trailing space, like FEEDBACK_TURN_CONTRACT. Python
 *  twin: FORK_TURN_CONTRACT in scripts/route_task.py, pinned byte-equal by
 *  sync-twins.test.ts. */
export const FORK_TURN_CONTRACT = (
  "This conversation is a fork the operator opened from an earlier conversation. "
  + "That conversation's record is shared history: treat what it already settled "
  + "as settled, do not redo that work or re-ask what it already answers, and "
  + "execute the operator's request as a normal work order. "
)

export function buildForkFraming(ref: ForkRef): string {
  const title = ref.title === null
    ? ''
    : ref.title.replace(/\s+/g, ' ').trim().replace(/"/g, "'").slice(0, FEEDBACK_TITLE_MAX);
  if (title.length === 0) return `(this conversation was forked by the operator from voice-inbox conversation ${ref.from})`;
  return `(this conversation was forked by the operator from voice-inbox conversation ${ref.from}, "${title}")`;
}

/**
 * The target-topic entry's injection text (§7's route_task.py shape). Built
 * TS-side for the API reroute path — the worker-decision path builds the same
 * §7 text in route_task.py (WP-C); both derive from this spec section
 * verbatim, so the two must stay word-identical.
 *
 * The briefing slot renders `''` when absent, so the text stays byte-identical
 * to its pre-2026-09-10 form. It is a `${}` interpolation inside the backtick
 * literal, never a `+`-joined segment outside it, because a segment outside
 * the backticks is invisible to `sync-twins.test.ts`'s parser.
 */
export function buildTargetInjectionText(input: {
  taskId: string;
  requestText: string;
  reason: string;
  repoRoot: string;
  conversationBriefing?: string;
  /** Conversation-notes digest (thread notes), rendered right after the
   *  briefing; absent ⇒ '' (byte-identical to the pre-notes render). */
  notesDigest?: string;
  attachments?: readonly string[];
  fork?: ForkRef;
  feedback?: FeedbackRef;
  /** Detection pre-computed on the UNCLAMPED request by a caller that clamps
   *  (buildTargetInjectionTextWithBriefing) — a clamped request could lose the
   *  shape words; route_task.py always detects on the task row's stored text,
   *  so parity needs the pre-clamp verdict. Absent ⇒ detected on
   *  `input.requestText` (the stored-text shape every caller passes). */
  feedbackShaped?: boolean;
  device?: DeviceMetaInput;
  /** WP-7 (member-tenant leak fence): the caller-passed tenant role. Absent
   *  or 'operator' renders byte-identical to HEAD (every operator slot value
   *  reproduces the pre-WP-7 bytes); 'member' renders the pinned §3.2 frame
   *  (needs `tenantId`) + the member wording. Every caller resolves and
   *  passes it — an unwired caller leaks the operator frame to a member. */
  role?: TenantRole;
  /** The task's tenant id — interpolated into the member frame. Required
   *  whenever role is 'member'. */
  tenantId?: string;
}): string {
  const dir = joinPath(input.repoRoot, 'projects', 'voice-inbox', 'scripts');
  const briefing = input.conversationBriefing ?? '';
  const notesDigest = input.notesDigest ?? '';
  const isFeedback = input.fork === undefined
    && (input.feedback !== undefined
      || (input.feedbackShaped ?? isFeedbackShapedText(input.requestText)));
  // Feedback turn (2026-10-25, vi-c98d2401f334): framing carries the contract —
  // WITH the parenthetical when the explicit marker is set, bare otherwise —
  // and the work-contract slot swaps the standing execution order for the
  // diagnose-only contract. Both constants end in one trailing space.
  // Fork turn (schema v30, 2026-12-07): a fork's first turn carries the fork
  // framing + FORK_TURN_CONTRACT in this slot and KEEPS the standing work order.
  const framing = input.fork !== undefined
    ? buildForkFraming(input.fork) + ' ' + FORK_TURN_CONTRACT
    : input.feedback !== undefined
    ? buildFeedbackFraming(input.feedback) + ' ' + FEEDBACK_TURN_CONTRACT
    : (isFeedback ? FEEDBACK_TURN_CONTRACT : '');
  const attachments = input.attachments === undefined
    ? '' : buildAttachmentsSegment(input.attachments, input.role ?? 'operator');
  const deviceSegment = input.device === undefined
    ? '' : buildDeviceSegment(input.device, input.role ?? 'operator');
  const workContract = isFeedback
    ? FEEDBACK_TURN_CONTRACT
    : (input.role === 'member' ? MEMBER_WORK_CONTRACT : WORK_CONTRACT);
  const roleSlots = injectionSlotsForRole(input.role ?? 'operator', input.tenantId ?? '');
  const { requesterFrame, summaryAudience, pagingClause, nextParenthetical, authClause } = roleSlots;
  // Function replacers, never string replacements: a `$&` / `$'` / `` $` ``
  // / `$$` inside a repo path or task id would be read as a replacement
  // pattern and corrupt the render (HEAD's template literal was byte-exact).
  const routeTaskPath = joinPath(dir, 'route_task.py');
  // ONE pass: an inserted value is never rescanned for the other placeholder.
  const selfRerouteClause = roleSlots.selfRerouteClause.replace(
    /\{repo\}\/projects\/voice-inbox\/scripts\/route_task\.py|\{task_id\}/g,
    (m) => (m === '{task_id}' ? input.taskId : routeTaskPath),
  );
  return (
    `${requesterFrame}${input.requestText}. ${briefing}${notesDigest}${framing}${attachments}${deviceSegment}[Voice task ${input.taskId} routed from inbox — reason: ${input.reason}] This task arrives from the voice-inbox app — our own PWA (long-press menus, custom sheets, inline widgets); design UI answers for that surface, not Telegram's Bot-API constraints. ${workContract}` +
    `Run first: python "${joinPath(dir, 'task_telemetry.py')}" start --task ${input.taskId}. ` +
    `Operator input (secret, choice, confirm/yes-no, file, Google consent) uses ` +
    `python "${joinPath(dir, 'task_input.py')}" create --help — ` +
    `a typed widget, never chat text or HTML. ` +
    `${authClause}` +
    `${selfRerouteClause}` +
    `Emit progress via task_telemetry.py while you work — a plain update whenever a chunk of the work lands, at least every few minutes on a long task (plan:/build:/verify: optional, else plain Running); finish with ` +
    `python "${joinPath(dir, 'task_complete.py')}" ` +
    `--task ${input.taskId} --summary "<the complete answer>". ` +
    `The summary is what the ${summaryAudience} reads: every substantive detail, no trimming; ` +
    `strip only technical narration (tool names, paths, commands). ` +
    `Also pass --short "<the verdict, not the reasoning>" — one or two plain sentences for a non-technical reader, in the product's own terms; never a truncated start, never capped. ` +
    `Never narrate internal housekeeping (brain upkeep, claims, gates, telemetry) — do it silently; ${pagingClause}. ` +
    `Format richly (the card renders markdown): blank lines between points, ` +
    `### headings, **bold**, - or 1) lists, |---| pipe tables, code fences, ` +
    `bare links, or a --structured call action for a phone number. ` +
    `A long --summary with only paragraphs and no markdown marker is refused at close — plain language is about jargon, not about refusing bullets. ` +
    `Never hard-code colours in HTML. ` +
    `Keep the conversation's three summary lines current (whole conversation, not just this turn): ` +
    `the title names its overall subject and moves ONLY when the whole conversation genuinely does — ` +
    `never because the latest ask is new; the recap names that subject and where things stand now; ` +
    `when unsure, resend the stored lines. Pass --title (short noun phrase, ≤60 chars, ` +
    `never request transcription), --recap (1-2 plain sentences on overall status) and ` +
    `--next (${nextParenthetical}) to ` +
    `task_complete.py, and the same three flags to task_input.py create whenever you ask a question. ` +
    `Phrase --prompt and choice labels in plain language — no ids, tool names, paths, or technical terms. ` +
    `Pass --suggest "<plain follow-up>" (0..4, ≤40 chars each, plain words only; non-plain dropped); omit when nothing natural follows. ` +
    `For comparison/listing/guide/form-set/summary answers, pass --structured <json> (task_complete.py --help). `
  );
}

/**
 * The answer-pointer sentence (§3.7(b) of the auth-broker Phase A spec): the
 * resumed worker's turn is told where to read the value from, never the
 * value itself. The python twin is `task_input.py`'s `cmd_check` pointer
 * line (unchanged); `sync-twins.test.ts` pins the two byte-equal.
 */
export function buildAnswerPointerText(input: { requestId: string; answerPointer: string }): string {
  return `Answer for ${input.requestId} is at ${input.answerPointer} — read it; never repeat its value in chat.`;
}

/** The answer-request ids a turn's text names through buildAnswerPointerText's
 *  sentence — distinct, in order of appearance, at most `max`. The ONE parser
 *  of that sentence; it sits beside its builder so a wording change moves both. */
export function answerPointerRequestIds(text: string, max: number): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/Answer for (ir-[0-9a-f]{12}) is at /g)) {
    const id = m[1]!;
    if (!out.includes(id)) out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

/** Shared tail of the attachments segment — a named const on BOTH sides (TS
 * and route_task.py) so sync-twins.test.ts can pin the wording byte-equal by
 * extracting the literal from each source. */
export const ATTACHMENTS_SEGMENT_SUFFIX =
  ' Open them from disk when the task needs them; audio or video attachments can be transcribed with transcribe_voice.py. ';

/** Member arm (member-injection fix, 2026-11-23): transcribe_voice.py is not
 *  on the member script allowlist. Twin of route_task.py
 *  MEMBER_ATTACHMENTS_SEGMENT_SUFFIX. */
export const MEMBER_ATTACHMENTS_SEGMENT_SUFFIX =
  " Open them from disk when the task needs them; if a voice note needs transcribing and you can't, ask the person what it says. ";

/**
 * The ONE canonical attachments segment (task attachments, 2026-09-13):
 * rendered into the inbox texts at create and the target text at reroute.
 * Byte-identical to route_task.py's build_attachments_segment (sync-twins
 * pin). '' when paths is empty, so every existing pinned byte stays unchanged
 * for attachment-less tasks. Paths arrive absolute and forward-slashed.
 */
export function buildAttachmentsSegment(paths: readonly string[], role: TenantRole = 'operator'): string {
  if (paths.length === 0) return '';
  return `Attachments (${paths.length}): ${paths.join('; ')}.`
    + (role === 'member' ? MEMBER_ATTACHMENTS_SEGMENT_SUFFIX : ATTACHMENTS_SEGMENT_SUFFIX);
}

/** Device metadata (schema v19, 2026-09-30): what the CREATING client
 *  reported about the device the task was asked from. Field names mirror the
 *  tasks.device_* ledger columns 1:1. All-absent renders ''. */
export interface DeviceMetaInput {
  device_os: string | null;
  device_install: 'app' | 'browser' | null;
  device_timezone: string | null;
  device_locale: string | null;
}

/** The ONE canonical device segment (schema v19, 2026-09-30), rendered into
 *  all four injection texts immediately before the pinned "This task arrives
 *  from the voice-inbox app" sentence. '' when every field is absent, so every
 *  existing pinned byte stays unchanged for metadata-less tasks. Python twin:
 *  route_task.py build_device_segment — goldens pin the same strings on both
 *  sides; the target-template placeholder is pinned by sync-twins. WP-7: a
 *  member-class task (role 'member') renders "the requester's device" —
 *  never the operator framing (spec §3.2 A1). */
export function buildDeviceSegment(d: DeviceMetaInput, role: TenantRole = 'operator'): string {
  const parts: string[] = [];
  if (d.device_os) parts.push(d.device_os);
  if (d.device_install === 'app') parts.push('the installed app (not the browser)');
  else if (d.device_install === 'browser') parts.push('the browser (not an installed app)');
  if (d.device_timezone) parts.push(`timezone ${d.device_timezone}`);
  if (d.device_locale) parts.push(`locale ${d.device_locale}`);
  if (parts.length === 0) return '';
  const prefix = role === 'member' ? "Asked from the requester's device: " : "Asked from the operator's device: ";
  return `${prefix}${parts.join(', ')}. `;
}

/**
 * G2 (WP8, 2026-10-21): a resumed session may never have received the
 * cold-start protocol, so the lean payload closes with the protocol for THIS
 * task id — telemetry start, then task_complete under the same summary/short
 * contract. 2026-11-26 (vi-39e193f4c0a8): the suffix now also REQUIRES interim
 * progress updates while the worker runs — a start-only run left the app's
 * progress bar frozen for the whole turn. Byte-twin of route_task.py
 * LEAN_PROTOCOL_SUFFIX (sync-twins.test.ts pins the two literals equal);
 * `{repo}`/`{task_id}` are substituted identically on both sides.
 */
export const LEAN_PROTOCOL_SUFFIX =
  'Same voice-task protocol as before, for this task id: run ' +
  'python "{repo}/projects/voice-inbox/scripts/task_telemetry.py" start --task {task_id} ' +
  'first, post a plain progress update at least every few minutes while you work ' +
  '(python "{repo}/projects/voice-inbox/scripts/task_telemetry.py" progress --task {task_id} ' +
  '--step "<what just landed, in plain words>"), and finish with ' +
  'python "{repo}/projects/voice-inbox/scripts/task_complete.py" --task {task_id} ' +
  'under the same --summary/--short contract.';

/**
 * The clean, non-bloated prompt payload for resumed turns (WP-1,
 * unified-lean-resumes-briefs, 2026-10-21; G2 2026-10-21): task header + user
 * request + turn-specific attachments + device segment, closing with
 * LEAN_PROTOCOL_SUFFIX. Python twin: route_task.py build_lean_entry_text —
 * sync-twins.test.ts pins the two byte-identical given identical inputs.
 * `repoRoot` is required: the suffix names the runnable script paths.
 * `attachments`/`device` arrive as the raw values (arrays/object) and are
 * rendered through the shared segment builders; `framing` is the raw framing
 * word (pre-suffix-space), matching the python `framing` seam so trailing
 * whitespace handling is identical (`.trimEnd()` / `.rstrip()`).
 */
export function buildLeanEntryText(input: {
  taskId: string;
  requestText: string;
  repoRoot: string;
  attachments?: readonly string[];
  device?: DeviceMetaInput;
  framing?: string;
  /** Conversation-notes digest, appended after the device segment; absent ⇒ ''. */
  notesDigest?: string;
  /** Leak-fence code recheck (2026-11-23): the task's tenant role, for the
   *  device segment's wording — a member-class follow-up renders "the
   *  requester's device", never "the operator's device" (spec §3.2 A1).
   *  Absent = operator (byte-identical). The python twin receives the
   *  already role-rendered `device_segment` from its caller. */
  role?: TenantRole;
}): string {
  const framing = input.framing ? `${input.framing} ` : '';
  const notesDigest = input.notesDigest ?? '';
  const attachments = input.attachments === undefined
    ? '' : buildAttachmentsSegment(input.attachments, input.role ?? 'operator');
  const deviceSegment = input.device === undefined ? '' : buildDeviceSegment(input.device, input.role ?? 'operator');
  return (
    `[Voice task ${input.taskId}] ${input.requestText}. ${framing}${attachments}${deviceSegment}${notesDigest}` +
    LEAN_PROTOCOL_SUFFIX.replace(/\{repo\}/g, input.repoRoot).replace(/\{task_id\}/g, input.taskId)
  ).trimEnd();
}

/** Local path join (POSIX separators for the injected command strings — the
 * scripts are invoked through python, which accepts them on Windows too). */
function joinPath(...parts: string[]): string {
  return parts
    .filter((p) => p.length > 0)
    .join('/')
    .replace(/\/{2,}/g, '/');
}
