/**
 * Delivery demux — the single door for operator-facing output (telegram-optional
 * channel program, W3 WP-1; PWA-ONLY posture since the telegram-elimination
 * wave, WP-06 2026-11-14, SPEC § 1 + § 2.3).
 *
 * Every caller hands {subject, body, destination?, opts?}; this module resolves
 * the destination key, classifies its channel, demotes on a literally-disabled
 * channel, and dispatches to the ONE surviving transport: the pwa card door.
 * NEVER throws: every failure is a typed DeliveryResult reason so callers can
 * map it without a try/catch.
 *
 * Frozen invariants (post-excision restatement of the W3 spec §1 list):
 *  - Resolution order: opts.conversation → opts.topic/topicKeys (caller keys →
 *    PA_ALERTS_CHAT_ID/THREAD_ID) → PA_ALERTS_CONVERSATION →
 *    channels.pwa.default_conversation → no-conversation (error-level log,
 *    never dedup-suppresses — the 2026-07 incident invariant). The pre-wave
 *    telegram tiers (TELEGRAM_CHAT_ID's first entry,
 *    channels.telegram.default_conversation) died with the telegram send arm.
 *  - Demotion succeeds ONLY when the resolved channel is literally
 *    `enabled: false` AND channels.pwa.default_conversation parses AND
 *    resolves to pwa AND pwa is not literally disabled. ANY demotion-check
 *    failure delivers via the resolved channel's own transport (the card door)
 *    + one warn — never silent, never an invented destination. `demotedFrom`
 *    records the original key on a real demotion only; the message BODY is
 *    never mutated (the `fallback_from` doctrine: marker in the record, never
 *    the payload).
 *  - `enabled` checks read the RAW `config.channels` block (literal-false
 *    doctrine), never the normalized ResolvedChannels.
 *  - DLQ append on plausibly-transient failures ONLY (`send-failed`,
 *    `card-failed`); NEVER on `no-conversation`, `disabled`,
 *    `duplicate-deliverable`, `dedup-suppressed`, `card-dedup-suppressed`,
 *    `breaker-open`, `timeout`
 *    (unknown-outcome — a possibly-delivered card must not be replayed).
 *    (`missing-token` died with the telegram arm; DLQ-replay posture is
 *    unchanged: replay re-resolves and rides the card door.)
 *  - Card-door dedup (2026-11-17 card-noise wave, Fix B): a caller that
 *    declares `opts.dedupKey` gets the notify leg's one-problem-one-card
 *    memory at the card mint — a repeat within the suppression window with an
 *    UNCHANGED body hash is suppressed (`card-dedup-suppressed`), and the
 *    suppressed occurrence is COUNTED in the shared alert-state store
 *    (lib/alert-dedup.ts) so the escalation ladder still advances. A changed
 *    body delivers (ladder resets to the base window), and an escalation-
 *    grade severity (`'error'`) is never governed by the door store at all —
 *    no consult, no write. Calls WITHOUT a dedupKey (ad-hoc operator output,
 *    wave report cards, task cards) are NEVER suppressed and never touch the
 *    store. The notify leg keeps its own pre-door dedup and does not forward
 *    a dedupKey here, so no call is ever deduped twice.
 */

import { randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { mkdir, readFile, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { loadSecrets } from '../secrets.js';
import { paHome } from '../paths.js';
import { log } from './log.js';
import { repoRootFromModule } from './git-root.js';
import { mergeNoteSuffix, readNotedKeys, markNoted } from './lane-merge-note.js';
import {
  readTopicRegistry,
  resolveConversationChannel,
  type ConversationChannel,
  type TopicRegistryEntry,
} from './topic-registry.js';
import { appendDeliveryDlq, type DeliveryDlqEntry } from './delivery-dlq.js';
import { shapeFlatProseBody } from './flat-prose-shaper.js';
import { resolvePythonCommand } from './python.js';
import {
  DEFAULT_DEDUP_WINDOW_MS,
  bodyHashOf,
  dedupFilePath,
  escalatedWindowMs,
} from './alert-dedup.js';
import type { ChannelsConfig } from '../types.js';

const MODULE = 'operator-output';

/** A '<chatId>_<threadId>' key — grammar ^-?\d+_\d+$ (same as W2's
 *  route-queue keys; '0_<seq>' is a pwa lane). */
export const CONVERSATION_KEY_RE = /^-?\d+_\d+$/;

export interface DeliveryDestination {
  /** Explicit conversation key — outranks every other source. */
  conversation?: string;
  /** Caller-owned telegram topic (chat + thread) — composes to a key. */
  topic?: { chat_id: string; thread_id?: number };
  /** Caller-specific env/secret key names (PA_SELF_IMPROVER_* family) —
   *  resolved env→secrets BEFORE the generic PA_ALERTS_* pair. */
  topicKeys?: { chatKey?: string; threadKey?: string };
}

export type DeliveryReason =
  | 'sent'
  | 'duplicate-deliverable'   // pwa 24h guard saw an identical card — benign evidence of prior delivery
  | 'card-dedup-suppressed'   // card-door dedup (Fix B): repeat of a dedupKey'd, unchanged body inside its window
  | 'no-conversation'         // no source produced a destination key
  | 'disabled'                // PA_NOTIFY_DISABLED=1
  | 'send-failed'             // card transport failed → DLQ'd
  | 'timeout';                // caller-side race — demux itself never produces this

export interface DeliveryResult {
  delivered: boolean;           // true for 'sent' AND 'duplicate-deliverable'
  channel: ConversationChannel; // channel that carried it (post-demotion)
  requestedChannel: ConversationChannel; // pre-demotion resolution
  key?: string;                 // the destination key used
  reason: DeliveryReason;
  refId?: string;               // the s- minted/propagated ref
  cardRefId?: string;           // pwa arm: the card's own event ref_id
  /** pwa arm: the task id the card transport MINTED (WP-I adoption, 2026-11-05)
   *  — present only when the card created a NEW turn (no originTask); a card
   *  attached to an existing conversation reports `cardRefId` only. Callers
   *  that must record the new turn's id (the lane adoption store) read this. */
  taskId?: string;
  demotedFrom?: string;         // original key on a real demotion only
  dlqQueued?: boolean;          // true when the failure landed in delivery-dlq.jsonl
  detail?: string;              // transport detail (stderr tail / SendResult.reason)
}

export interface DeliveryCallOpts {
  skillName?: string;         // card --skill; default 'pa-delivery'
  quiet?: boolean;            // card --quiet; default true
  short?: string;             // card --short; default derived (subject-clamped first line ≤300)
  refId?: string;             // caller-stamped ref; else minted
  /** The conversation task this output belongs to (`vi-<12 hex>`). The pwa card
   *  transport hands it to the writer as `--origin-task`, so the card joins that
   *  conversation instead of minting a fresh one in the channel inbox
   *  (2026-10-27, delivery-placement WP-01). Absent ⇒ today's argv exactly. */
  originTask?: string;
  /** WP-02 (2026-10-27): when true, the pwa card transport passes
   *  `--machine-turn` to the writer so it stamps `origin: "system"` on the
   *  card's `task.received` payload — the PWA then hides the card (machine
   *  noise, not a real delivery). Set ONLY by machine-watch emitters; a real
   *  delivery leaves this absent so the argv stays byte-identical. */
  machineTurn?: boolean;
  /** WP-L readable triggers (2026-11-06): the user-readable summary of WHAT
   *  this machine card is, passed to the writer as `--trigger-summary` and
   *  stamped on the card's task.received payload. Only meaningful WITH
   *  machineTurn (the writer refuses it otherwise); absent ⇒ argv unchanged. */
  triggerSummary?: string;
  /** 2026-12-10: mint the card in the failed state (the writer's `--create --failed` form:
   *  skill, title, reason, home topic only; it always pages, so quiet does not apply). The
   *  phone apps ring for a brand-new conversation only when it arrives failed, so this is
   *  how an alarm with no conversation of its own reaches the phone (release-flow pages). */
  failed?: boolean;
  /** Card-door dedup (Fix B, 2026-11-17): when present, the card mint
   *  consults the shared alert-state store (lib/alert-dedup.ts — the notify
   *  leg's store, format and escalation ladder). A repeat within the
   *  suppression window with an UNCHANGED body hash is suppressed
   *  (`card-dedup-suppressed`); the suppressed occurrence is counted so the
   *  ladder still advances. Absent ⇒ never suppressed, never a store touch
   *  (ad-hoc operator output, wave report cards, task cards). */
  dedupKey?: string;
  /** Suppression window base for the dedupKey'd call (default: the notify
   *  leg's 1 h). A changed body resets to this base; escalation doubles it
   *  per unchanged occurrence, capped at ESCALATION_CAP_MS. */
  dedupWindowMs?: number;
  /** Severity grade of this output. 'error' is escalation-grade: it is never
   *  governed by the door dedup (no consult, no write) — a page-worthy
   *  condition always mints. Default 'warn' (the notify leg's default). */
  severity?: 'info' | 'warn' | 'error';
  /** Default true. Set false to opt this dedupKey'd call out of escalation:
   *  flat base window, count pinned at 1 (mirrors NotifyOpts.escalate). */
  escalate?: boolean;
  paHomeDir?: string;         // test seam
  // --- injected seams (tests) ---
  cardFn?: CardTransport;                    // default: defaultPwaCardTransport
  loadConfigFn?: () => Promise<{ channels?: ChannelsConfig } | undefined>;
  readSecretsFn?: () => Promise<Record<string, string>>;
  readRegistryFn?: () => TopicRegistryEntry[];
  appendDlqFn?: (entry: DeliveryDlqEntry) => Promise<void>;
  pythonFn?: typeof spawn;    // subprocess seam
  repoRootFn?: () => Promise<string>;        // default repoRootFromModule(__filename)
  nowFn?: () => number;
  quietLog?: boolean;                        // suppress the info-level result log (parsed-stdout callers)
}

export interface DeliverOpts {
  subject: string;
  body: string;
  destination?: DeliveryDestination;
  opts?: DeliveryCallOpts;
}

export interface CardTransport {
  (card: CardInput, opts: {
    repoRoot: string;
    paHomeDir?: string;
    pythonFn?: typeof spawn;
    refId?: string;
  }): Promise<CardResult>;
}

export interface CardInput {
  skill: string; title: string; body: string; short: string;
  homeTopic?: string; quiet: boolean; attach?: string[];
  /** Mint the card failed (see DeliveryCallOpts.failed); the body becomes the
   *  writer's --reason (whitespace-collapsed, at most 300 chars). */
  failed?: boolean;
  /** Conversation task to attach to (`vi-<12 hex>`) — see
   *  DeliveryCallOpts.originTask. Absent ⇒ the writer mints its own. */
  originTask?: string;
  /** When true, the writer stamps `origin: "system"` on the card's
   *  `task.received` payload so the PWA hides it (a machine-minted card with no
   *  operator question, WP-02 2026-10-27). WP-01 owns `originTask`; this owns
   *  `machineTurn`. */
  machineTurn?: boolean;
  /** WP-L (2026-11-06): the card's user-readable trigger summary — passed as
   *  `--trigger-summary` alongside `--machine-turn`. */
  triggerSummary?: string;
}

export interface CardResult {
  ok: boolean; taskId?: string; cardRefId?: string;
  reason?: 'duplicate-deliverable' | 'card-failed'; detail?: string;
}

const DEFAULT_SKILL = 'pa-delivery';
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/; // task_complete.py:1241
const CARD_LONG_MAX = 3500;                        // --long above this rides --long-file
const CARD_SUBPROCESS_TIMEOUT_MS = 60_000;
// The card writer's filing ask (where a homeless card belongs) defaults to a
// 150 s budget inside THIS caller's 60 s cap — the 2026-10-06 card-create
// timeout (AI-420), fixed writer-side by 399d7f5 (task_complete.py run_bounded:
// temp-file stdio + taskkill /T). This caller must hand the writer the same
// budget condition_resume.py's _card_writer_env hands it: strictly below the
// cap, smaller operator value survives. Residual closed 2026-10-17
// (plans/2026-10-17-backlogclear-WP8-REPORT.md).
const CARD_FILING_BUDGET_S = 40;
const DUPLICATE_DELIVERABLE_RE = /duplicate skill deliverable within 24h/;
const FLAT_PROSE_REFUSAL_RE = /unbroken block of prose/;

function mintRef(): string {
  return `s-${randomBytes(6).toString('hex')}`;
}

// ---------------------------------------------------------------------------
// §1.2 destination resolution
// ---------------------------------------------------------------------------

type DestinationVia = 'conversation' | 'topic' | 'env-conversation' | 'channel-default';

interface ResolvedDestination {
  key: string;
  via: DestinationVia;
}

/** notify.ts's pick chain (the function is module-private there — replicating
 *  keeps readSecretsFn driving EVERY secret read, so the injected seam stays
 *  honest). Per-key env→secrets; caller keys before the PA_ALERTS_* pair. The
 *  pre-wave TELEGRAM_CHAT_ID first-entry fallback died with the telegram arm
 *  (WP-06). */
function resolveTopicFromSecrets(
  secrets: Record<string, string>,
  keys?: { chatKey?: string; threadKey?: string },
): { chat_id: string; thread_id: number } {
  const pick = (key: string): string => process.env[key] || secrets[key] || '';
  const pickOptional = (key?: string): string => (key ? pick(key) : '');
  return {
    chat_id:
      pickOptional(keys?.chatKey) ||
      pick('PA_ALERTS_CHAT_ID') ||
      '',
    thread_id:
      Number(pickOptional(keys?.threadKey)) ||
      Number(pick('PA_ALERTS_THREAD_ID')) ||
      0,
  };
}

/** §1.2's frozen order. An invalid explicit `conversation` warns and is
 *  treated as absent — never a silent misroute. */
function resolveDestination(
  destination: DeliveryDestination | undefined,
  secrets: Record<string, string>,
  channelsRaw: ChannelsConfig | undefined,
): ResolvedDestination | null {
  const d = destination ?? {};

  // 1. Explicit key — outranks everything.
  if (d.conversation !== undefined) {
    if (CONVERSATION_KEY_RE.test(d.conversation)) {
      return { key: d.conversation, via: 'conversation' };
    }
    log('warn', MODULE, 'destination.conversation is not a valid key — treated as absent', {
      conversation: d.conversation,
    });
  }

  // 2. Caller topic / caller-specific env keys — and the generic alerts
  // chain. `topic.chat_id` non-empty composes directly; otherwise the FULL
  // pick chain runs verbatim (caller keys → PA_ALERTS_CHAT_ID) — so a bare
  // delivery with no destination lands on the alerts topic, matching
  // notifyUser's default route.
  const topicChat = String(d.topic?.chat_id ?? '').trim();
  if (topicChat) {
    return { key: `${topicChat}_${d.topic?.thread_id ?? 0}`, via: 'topic' };
  }
  const resolved = resolveTopicFromSecrets(secrets, d.topicKeys);
  if (resolved.chat_id) {
    return { key: `${resolved.chat_id}_${resolved.thread_id}`, via: 'topic' };
  }

  // 3. PA_ALERTS_CONVERSATION (env→secrets pick).
  const envConv = (process.env.PA_ALERTS_CONVERSATION || secrets['PA_ALERTS_CONVERSATION'] || '').trim();
  if (envConv) {
    if (CONVERSATION_KEY_RE.test(envConv)) {
      return { key: envConv, via: 'env-conversation' };
    }
    log('warn', MODULE, 'PA_ALERTS_CONVERSATION is not a valid key — treated as absent', {
      value: envConv,
    });
  }

  // 4. Channel default (pwa — the only channel post-WP-06). A malformed
  // default warns and drops — never a misroute.
  for (const c of ['pwa'] as const) {
    const v = channelsRaw?.[c]?.default_conversation;
    if (typeof v === 'string' && v) {
      if (CONVERSATION_KEY_RE.test(v)) return { key: v, via: 'channel-default' };
      log('warn', MODULE, `channels.${c}.default_conversation is not a valid key — treated as absent`, { value: v });
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// §1.4 pwa card transport — createWorkResultCard probe + task_complete.py
// subprocess (the verified default path)
// ---------------------------------------------------------------------------

interface WorkResultCardModule {
  createWorkResultCard?: (input: Record<string, unknown>) => Promise<unknown>;
}

/** First JSON object on a line of `text` (the emit()/fail() contract — both
 *  print a single JSON line; parser.error refuses on stderr instead). */
function firstJsonObject(text: string): Record<string, unknown> | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch { /* keep scanning */ }
  }
  return undefined;
}

interface SubprocessResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  spawnError?: string;
  timedOut?: boolean;
}

/** Mirror of condition_resume.py `_card_writer_env` (fix 399d7f5): the writer
 *  is handed PA_ROUTE_FILING_TIMEOUT_S strictly below this caller's 60 s cap;
 *  a smaller operator-set value survives, everything else (unset, larger,
 *  non-numeric) clamps to 40. The rest of the child env is preserved. */
function cardSubprocessEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const raw = (env.PA_ROUTE_FILING_TIMEOUT_S ?? '').trim();
  if (!/^\d+$/.test(raw) || !(Number(raw) > 0 && Number(raw) < CARD_FILING_BUDGET_S)) {
    env.PA_ROUTE_FILING_TIMEOUT_S = String(CARD_FILING_BUDGET_S);
  }
  return env;
}

/** Tree-kill for the card subprocess (the auth.ts 2026-09-29 doctrine):
 *  taskkill /T /F BEFORE the direct child dies — killing cmd.exe first leaves
 *  taskkill nothing to walk and the grandchild survives — with child.kill()
 *  only as the fallback. An already-exited child gets nothing (its pid may
 *  have been reused). */
function killCardChildTree(child: ReturnType<typeof spawn>): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && typeof child.pid === 'number') {
    try {
      const tk = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      tk.on('error', () => { try { child.kill(); } catch { /* already gone */ } });
      tk.on('exit', (code) => {
        if (code !== 0) { try { child.kill(); } catch { /* already gone */ } }
      });
      return;
    } catch { /* taskkill unspawnable — kill() fallback below */ }
  }
  try { child.kill(); } catch { /* already gone */ }
}

function runCardSubprocess(
  pythonFn: typeof spawn,
  python: string,
  argv: string[],
): Promise<SubprocessResult> {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let settled = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = pythonFn(python, argv, {
        windowsHide: true,
        env: cardSubprocessEnv(),
      } as Parameters<typeof spawn>[2]);
    } catch (e) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', spawnError: (e as Error).message });
      return;
    }
    // The caller bound is NOT Node's built-in spawn `timeout`: that kills only
    // the direct child, and on Windows (npm .cmd shims) the grandchild
    // survives holding the inherited stdio pipes — `close` then never fires
    // (the exact AI-420 shape). The writer's own filing budget (env above)
    // bounds the ask at 40 s via run_bounded's tree-kill; this timer is the
    // backstop for a writer hung any other way, and it tree-kills FIRST, then
    // force-closes our pipe ends so `close` cannot wait on a survivor.
    const timer = setTimeout(() => {
      timedOut = true;
      killCardChildTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
    }, CARD_SUBPROCESS_TIMEOUT_MS);
    const done = (r: SubprocessResult) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve(r);
    };
    child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr?.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('error', (e: Error) => {
      done({ code: null, signal: null, stdout: out, stderr: err, spawnError: e.message });
    });
    child.on('close', (code: number | null, signal: string | null) => {
      done({ code, signal, stdout: out, stderr: err, timedOut });
    });
  });
}

/**
 * The pwa transport. (a) probe projects/voice-inbox/dist/work-result-card.js
 * for the optional `createWorkResultCard` export — probe failure/absent export
 * falls to (b) the task_complete.py --create subprocess (THE default today;
 * the W3 E2E exercises it). A landed-but-throwing helper returns card-failed —
 * DLQ'd, never crashes and never double-writes through the subprocess.
 */
export const defaultPwaCardTransport: CardTransport = async (card, opts) => {
  // (a) Optional-export probe (§1.5): failure/absent ⇒ subprocess, never an error.
  try {
    const modPath = join(opts.repoRoot, 'projects', 'voice-inbox', 'dist', 'work-result-card.js');
    const mod = (await import(pathToFileURL(modPath).href)) as WorkResultCardModule;
    if (typeof mod.createWorkResultCard === 'function') {
      try {
        // ADOPTION SEAM (§1.5): the one place W3's CardInput maps onto the
        // landed helper's real signature. If the AI-346 wave lands a
        // different shape, adapt HERE only.
        const res = await mod.createWorkResultCard({
          kind: 'delivery',
          ref: opts.refId,
          skill: card.skill,
          title: card.title,
          body: card.body,
          short: card.short,
          homeTopic: card.homeTopic,
          quiet: card.quiet,
          // Same name as the writer's --origin-task flag (WP-01, 2026-10-27).
          // No work-result-card helper exists in this tree today, so this probe
          // stays dormant and the subprocess below is the live path; the key is
          // carried here so a landed helper receives the origin rather than
          // silently losing it.
          ...(card.originTask ? { originTask: card.originTask } : {}),
        });
        const r = res as { taskId?: string; refId?: string; ok?: boolean } | undefined;
        if (r && typeof r.taskId === 'string') {
          return { ok: true, taskId: r.taskId, cardRefId: r.refId };
        }
        return { ok: false, reason: 'card-failed', detail: 'createWorkResultCard returned no taskId' };
      } catch (e) {
        // A landed-but-throwing helper is a transport failure — DLQ'd upstream.
        return { ok: false, reason: 'card-failed', detail: `createWorkResultCard threw: ${(e as Error).message}`.slice(0, 300) };
      }
    }
  } catch {
    // probe failure — subprocess path below.
  }

  // (b) Subprocess — spec §1.4's verbatim spawn contract.
  const pythonFn = opts.pythonFn ?? spawn;
  // G2 (2026-11-13 Mac spike): the shared resolver, never a bare 'python' —
  // its POSIX branch probes python3 first, which macOS needs (no `python`).
  const python = process.env.PA_PYTHON ?? resolvePythonCommand();
  const taskCompletePath = join(opts.repoRoot, 'projects', 'voice-inbox', 'scripts', 'task_complete.py');

  const attempt = async (body: string): Promise<SubprocessResult> => {
    if (card.failed) {
      // The writer's failed form takes only skill/title/reason/home-topic (its
      // --reason is capped at 300 chars) and always pages.
      const reason = (body.replace(/\s+/g, ' ').trim() || card.short || card.title).slice(0, 300);
      const fargv: string[] = [taskCompletePath, '--create', '--skill', card.skill, '--title', card.title, '--failed', '--reason', reason];
      if (card.homeTopic) fargv.push('--home-topic', card.homeTopic);
      return await runCardSubprocess(pythonFn, python, fargv);
    }
    const argv: string[] = [
      taskCompletePath,
      '--create',
      '--skill', card.skill,
      '--title', card.title,
      '--short', card.short,
    ];
    if (card.quiet) argv.push('--quiet');
    if (card.homeTopic) argv.push('--home-topic', card.homeTopic);
    // WP-01 (2026-10-27): attach the card to the conversation that produced
    // this output. Never an empty arg and never the literal `undefined` — an
    // origin-less call keeps today's argv byte-for-byte.
    if (card.originTask) argv.push('--origin-task', card.originTask);
    if (card.machineTurn) argv.push('--machine-turn');
    // WP-L (2026-11-06): the writer REFUSES --trigger-summary without
    // --machine-turn, so this never rides a real delivery's argv.
    if (card.machineTurn && card.triggerSummary) argv.push('--trigger-summary', card.triggerSummary);
    let tmpPath: string | undefined;
    if (body.length > CARD_LONG_MAX) {
      // --long-file: keeps a multi-KB body out of the argv word (Windows cmd
      // line limits + readable `pa ref` forensics).
      const dir = join(opts.paHomeDir ?? paHome(), 'voice-inbox');
      await mkdir(dir, { recursive: true });
      tmpPath = join(dir, `delivery-long-${process.pid.toString(36)}-${randomBytes(4).toString('hex')}.txt`);
      await writeFile(tmpPath, body, 'utf8');
      argv.push('--long-file', tmpPath);
    } else {
      argv.push('--long', body);
    }
    for (const a of card.attach ?? []) argv.push('--attach', a);
    try {
      return await runCardSubprocess(pythonFn, python, argv);
    } finally {
      if (tmpPath) await unlink(tmpPath).catch(() => {}); // tmp file cleanup always
    }
  };

  const ackOf = (res: SubprocessResult): CardResult => {
    if (res.code === 0) {
      const ack = firstJsonObject(res.stdout);
      return {
        ok: true,
        ...(typeof ack?.task_id === 'string' ? { taskId: ack.task_id } : {}),
        ...(typeof ack?.ref_id === 'string' ? { cardRefId: ack.ref_id } : {}),
      };
    }
    // emit()/fail() print their JSON line on STDOUT; argparse errors go to
    // stderr. Both refusal classes must scan the combined text (spec's
    // "stderr matching" is loose — fail() never writes stderr).
    const combined = `${res.stdout}\n${res.stderr}`;
    if (DUPLICATE_DELIVERABLE_RE.test(combined)) {
      // The 24h guard saw this exact card already — benign evidence of prior
      // delivery; counts as delivered upstream, never DLQ'd.
      return { ok: true, reason: 'duplicate-deliverable' };
    }
    const detail = (
      res.spawnError ??
      (res.timedOut ? `subprocess timed out after ${CARD_SUBPROCESS_TIMEOUT_MS}ms` : `${res.stderr || res.stdout}`)
    ).slice(0, 300);
    return { ok: false, reason: 'card-failed', detail };
  };

  try {
    const first = await attempt(card.body);
    const combined = `${first.stdout}\n${first.stderr}`;
    if (first.code !== 0 && FLAT_PROSE_REFUSAL_RE.test(combined) && !DUPLICATE_DELIVERABLE_RE.test(combined)) {
      // ONE retry, with the body RESHAPED into blank-line-separated
      // paragraphs (flat-prose-shaper.ts) rather than the old `> `-per-line
      // wrap. Wrapping adds no blank line, so a genuinely one-paragraph body
      // could NEVER pass the guard — it just quarantined forever in the DLQ
      // (2026-09-28 storm incident). Reshaping breaks at the strongest
      // available natural boundary and never drops a word.
      const shaped = shapeFlatProseBody(card.body);
      const second = await attempt(shaped);
      return ackOf(second);
    }
    return ackOf(first);
  } catch (e) {
    return { ok: false, reason: 'card-failed', detail: (e as Error).message.slice(0, 300) };
  }
};

// ---------------------------------------------------------------------------
// §1.1 the door
// ---------------------------------------------------------------------------

async function defaultLoadConfig(): Promise<{ channels?: ChannelsConfig } | undefined> {
  // D-config-load: lazy import keeps this module usable in a config-less
  // context (the defaultMintPolicyConfigLoader precedent). loadConfig throws
  // when config.yaml is absent — an absent config is NOT an error here.
  const mod = await import('../config.js');
  return mod.loadConfig().catch(() => undefined);
}

export async function deliverOperatorOutput(input: {
  subject: string;
  body: string;
  destination?: DeliveryDestination;
  opts?: DeliveryCallOpts;
}): Promise<DeliveryResult> {
  const o = input.opts ?? {};
  // D-ref: a body already carrying a `_Ref: x_` trailer propagates THAT ref —
  // it outranks a caller-passed opts.refId (WP-1-verifier flag: reporting the
  // opt while the stamp flies forks `pa ref` traceability — one ref per
  // message, and it is the stamped one). Caller refId next; else mint.
  const stamped = /_Ref: ([a-z]+-[0-9a-f]{4,16})_\s*$/.exec(input.body.trimEnd());
  let refId = stamped?.[1] ?? o.refId ?? mintRef();
  if (stamped && o.refId && stamped[1] !== o.refId) {
    log('warn', MODULE, 'opts.refId differs from the body-stamped _Ref trailer — the stamped ref flies', {
      refIdOpt: o.refId,
      refIdStamped: stamped[1],
      subject: input.subject,
    });
    refId = stamped[1];
  }
  const subject = input.subject;
  // libn WP-L1 (§2.2): an arm-0 merged_into delivery mutates the body ONCE —
  // the one-time merge note. The dedup consult, the DLQ entry and the card
  // all read this SAME local body (one noted bytes everywhere); a legacy-arm
  // delivery leaves it byte-identical to input.body.
  let body = input.body;
  try {
    // Injected seams degrade like their defaults — a throwing readSecretsFn or
    // loadConfigFn reads as absent config, never a crash (never-throws contract).
    const secrets = await (o.readSecretsFn ?? loadSecrets)().catch((): Record<string, string> => ({}));
    const cfg = await (o.loadConfigFn ?? defaultLoadConfig)().catch((): { channels?: ChannelsConfig } | undefined => undefined);
    const channelsRaw = cfg?.channels;
    const home = o.paHomeDir ?? paHome();
    let registry: TopicRegistryEntry[];
    try {
      registry = o.readRegistryFn
        ? o.readRegistryFn()
        : readTopicRegistry(join(home, 'telegram-topic-names.json'));
    } catch {
      registry = [];
    }

    // --- §1.2 resolution ---
    const resolved = resolveDestination(input.destination, secrets, channelsRaw);
    if (!resolved) {
      // Error level + never dedup-suppresses (the 2026-07 invariant): an alert
      // no route was found for must surface loudly, not age out silently.
      log('error', MODULE, 'delivery failed — no destination resolved', { subject, refId, reason: 'no-conversation' });
      return {
        delivered: false,
        channel: 'pwa',
        requestedChannel: 'pwa',
        reason: 'no-conversation',
        refId,
      };
    }
    // telegram-residue sweep (2026-11-17, item 2): a topic key that
    // classifies DEAD per the re-home wave's §1 rule (isDeadTopicKey — the
    // WP-C classification) AND has a live pwa successor (successorForDeadTopic,
    // the SPEC §1 order) delivers to the SUCCESSOR; no successor ⇒ today's
    // behavior byte-identical. This is the ONE seam every notify caller's
    // telegram-era coordinates flow through (resolveAlertRoute composes the
    // topic, notifyUser hands it here, direct door callers included). The
    // successor helpers live in the maintenance job module — imported
    // LAZILY so the hot path (every delivery) never loads it, and only for
    // non-zero-chat keys (chat-0 rows are never dead, so no lookup can fire).
    let resolvedKey = resolved.key; // PRE-demotion key — what the DLQ stores.
    // libn WP-L1 (§2.2): set only for an arm-0 (merged-into) remap — the
    // dead key + frozen name the one-time merge note rides on. Legacy arms
    // (link/name) attach no note.
    let mergeNoteKey: string | undefined;
    let mergeNoteName: string | undefined;
    {
      const chatPart = resolvedKey.slice(0, resolvedKey.lastIndexOf('_'));
      if (CONVERSATION_KEY_RE.test(resolvedKey) && chatPart !== '0') {
        try {
          const { isDeadTopicKey, successorForDeadTopicDetailed } = await import('./maintenance/jobs/voice-inbox-fallback.js');
          if (isDeadTopicKey(resolvedKey, registry)) {
            const deadKey = resolvedKey;
            const successor = successorForDeadTopicDetailed(resolvedKey, registry);
            if (successor) {
              log('warn', MODULE, 'dead topic key remapped to its live pwa successor (SPEC §1 successor order)', {
                key: resolvedKey,
                successor: successor.key,
                how: successor.how,
                refId,
              });
              resolvedKey = successor.key;
              if (successor.how === 'merged-into') {
                mergeNoteKey = deadKey;
                mergeNoteName = registry.find((e) => e.key === deadKey)?.name;
              }
              // The ONE-TIME merge note (libn §2.2): appended right after the
              // remap, at the top of the delivery path — the dedup hash, the
              // DLQ body and the card body all carry the SAME noted bytes.
              // A noted key delivers the plain body. flushDeliveryDlq replays
              // the DLQ's stored body VERBATIM, and a failed attempt noted
              // that body without writing a marker — an idempotence guard
              // keeps the replay at exactly ONE suffix (deep-recheck pass 2,
              // 2026-11-18).
              if (
                mergeNoteKey !== undefined && mergeNoteName !== undefined &&
                !readNotedKeys(home).has(mergeNoteKey)
              ) {
                const noteSuffix = mergeNoteSuffix(mergeNoteName);
                if (!body.endsWith(noteSuffix)) {
                  body = body + noteSuffix;
                }
              }
            }
          }
        } catch {
          // Successor module unimportable / lookup fault — today's behavior.
        }
      }
    }
    const requestedChannel = resolveConversationChannel(resolvedKey, registry).channel;

    // --- §1.3 channel-off demotion (the W2 write-side rule, mirrored; the
    // demote TARGET is pwa-only post-WP-06 — there is no other transport to
    // demote to) ---
    let channel = requestedChannel;
    let deliverKey = resolvedKey;
    let demotedFrom: string | undefined;
    if (channelsRaw?.[requestedChannel]?.enabled === false) {
      const k2 = channelsRaw?.pwa?.default_conversation;
      if (
        typeof k2 === 'string' &&
        CONVERSATION_KEY_RE.test(k2) &&
        resolveConversationChannel(k2, registry).channel === 'pwa' &&
        channelsRaw?.pwa?.enabled !== false
      ) {
        deliverKey = k2;
        channel = 'pwa';
        demotedFrom = resolvedKey;
        log('warn', MODULE, `delivery demoted ${requestedChannel}→pwa`, { key: resolvedKey, newKey: k2, refId });
      } else {
        // Fail-open: the resolved channel's own transport anyway + one warn —
        // delivery never silently dies and never invents a destination.
        log('warn', MODULE, `channel ${requestedChannel} disabled but demotion checks failed — delivering on own transport`, {
          key: resolvedKey, refId,
        });
      }
    }

    // --- disabled gate (PA_NOTIFY_DISABLED=1) ---
    if (process.env.PA_NOTIFY_DISABLED === '1') {
      const result: DeliveryResult = {
        delivered: false, channel, requestedChannel, key: deliverKey, reason: 'disabled', refId,
        ...(demotedFrom ? { demotedFrom } : {}),
      };
      if (!o.quietLog) log('info', MODULE, 'result', { ...result, via: resolved.via, subject });
      return result;
    }

    // --- card-door dedup (Fix B, 2026-11-17 card-noise wave) ---
    // The notify leg's one-problem-one-card memory, applied at the card mint.
    // Consulted ONLY when the caller declares a dedupKey and the severity is
    // not escalation-grade ('error' is never governed by the door store — no
    // consult, no write). The store is read exactly once per call:
    // prevCount/sameBody and the notify-leg breaker fields ride to the
    // confirmed-send write below, never re-read.
    const nowMs = (o.nowFn ?? Date.now)();
    const dedupBaseMs = o.dedupWindowMs ?? DEFAULT_DEDUP_WINDOW_MS;
    let dedupPrevCount = 0;
    let dedupSameBody = true;
    let dedupStoredDay = '';
    let dedupPrevDeliveredToday = 0;
    if (o.dedupKey !== undefined && o.severity !== 'error') {
      try {
        const raw = await readFile(dedupFilePath(o.dedupKey, home), 'utf8');
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const ts = new Date(parsed.timestamp as string).getTime();
        const newHash = bodyHashOf(body);
        dedupSameBody = typeof parsed.bodyHash === 'string' ? parsed.bodyHash === newHash : true;
        const storedWindow = typeof parsed.windowMs === 'number' ? parsed.windowMs : dedupBaseMs;
        // A CHANGED body resets to the caller's base window (it is new
        // information) but never bypasses that base window — the same rule
        // the notify leg applies, so a timestamp-bearing body cannot defeat
        // the suppression by changing every cycle.
        const effectiveWindow = dedupSameBody ? storedWindow : Math.min(storedWindow, dedupBaseMs);
        dedupPrevCount = Number(parsed.count) || 0;
        dedupStoredDay = typeof parsed.day === 'string' ? parsed.day : '';
        dedupPrevDeliveredToday = typeof parsed.deliveredToday === 'number' ? parsed.deliveredToday : 0;
        if (!isNaN(ts) && nowMs - ts < effectiveWindow) {
          // Suppressed — and the occurrence COUNTS toward escalation (the
          // ladder advances even though nothing was sent; the anchor stays
          // the confirmed delivery, never the suppression). The notify-leg
          // breaker fields are carried through, never clobbered.
          const count = o.escalate === false ? dedupPrevCount : dedupPrevCount + 1;
          const windowMs = o.escalate === false ? dedupBaseMs : escalatedWindowMs(dedupBaseMs, count);
          try {
            await mkdir(join(home, 'alert-state'), { recursive: true });
            await writeFile(dedupFilePath(o.dedupKey, home), JSON.stringify({
              timestamp: new Date(ts).toISOString(),
              key: o.dedupKey,
              windowMs,
              count,
              bodyHash: newHash,
              ...(dedupStoredDay ? { day: dedupStoredDay, deliveredToday: dedupPrevDeliveredToday } : {}),
            }), 'utf8');
          } catch { /* store write failure — the suppression verdict stands */ }
          const result: DeliveryResult = {
            delivered: false,
            channel,
            requestedChannel,
            key: deliverKey,
            reason: 'card-dedup-suppressed',
            refId,
            ...(demotedFrom ? { demotedFrom } : {}),
          };
          if (!o.quietLog) log('info', MODULE, 'result', { ...result, via: resolved.via, subject, dedupKey: o.dedupKey });
          return result;
        }
      } catch {
        // No record / corrupt record / unreadable store — proceed to mint.
      }
    }

    const skill = (o.skillName && SKILL_NAME_RE.test(o.skillName)) ? o.skillName : DEFAULT_SKILL;

    const finish = async (result: DeliveryResult, failureClass?: 'send-failed' | 'card-failed'): Promise<DeliveryResult> => {
      if (failureClass) {
        // Plausibly-transient failures land in the delivery DLQ; every other
        // reason class is terminal or benign and is NEVER queued (D-dlq-severity).
        const entry: DeliveryDlqEntry = {
          ts: new Date((o.nowFn ?? Date.now)()).toISOString(),
          destination: resolvedKey, // the intent — pre-demotion; replay re-resolves
          subject,
          body,
          ref_id: refId,
          reason: failureClass,
          skill,
        };
        try {
          const append = o.appendDlqFn ?? ((e: DeliveryDlqEntry) => appendDeliveryDlq(e, { paHomeDir: home }));
          await append(entry);
          result.dlqQueued = true;
        } catch (e) {
          log('warn', MODULE, 'delivery DLQ append failed', { refId, error: (e as Error).message });
        }
      }
      if (!o.quietLog) log('info', MODULE, 'result', { ...result, via: resolved.via, subject });
      return result;
    };

    // --- §1.4 transport (pwa card door — the ONLY transport post-WP-06) ---
    // pwa — card transport.
    const title = subject.trim() || 'Delivery';
    const firstLine = (s: string): string => (s.split('\n').map((l) => l.trim()).find((l) => l) ?? '');
    const short = o.short ?? (firstLine(subject) || firstLine(body) || title).slice(0, 300);
    const card: CardInput = {
      skill,
      title,
      body,
      short,
      ...(deliverKey ? { homeTopic: deliverKey } : {}),
      quiet: o.failed ? false : (o.quiet ?? true),
      ...(o.failed ? { failed: true } : {}),
      ...(o.originTask ? { originTask: o.originTask } : {}),
      ...(o.machineTurn ? { machineTurn: o.machineTurn } : {}),
      ...(o.machineTurn && o.triggerSummary ? { triggerSummary: o.triggerSummary } : {}),
    };
    const cardFn = o.cardFn ?? defaultPwaCardTransport;
    const repoRoot = o.repoRootFn ? await o.repoRootFn() : await repoRootFromModule(__filename);
    const cardResult = await cardFn(card, {
      repoRoot,
      paHomeDir: home,
      ...(o.pythonFn ? { pythonFn: o.pythonFn } : {}),
      refId,
    });
    if (cardResult.ok) {
      // libn WP-L1 (§2.2): the merge-note marker is written ONLY after a
      // confirmed card — sent AND duplicate-deliverable both count. A failed
      // card writes no marker, so the next delivery re-attaches the note.
      if (mergeNoteKey !== undefined) {
        await markNoted(mergeNoteKey, home);
      }
      // Confirmed delivery (a benign duplicate-deliverable counts too — the
      // same verdict the notify leg records): write the dedup record with the
      // notify leg's confirmed-send math. An unchanged body advances the
      // ladder from the count read above; a changed body resets it to the
      // base window. Escalation-grade severities never reach here (no
      // consult, no write — see the consult block above).
      if (o.dedupKey !== undefined && o.severity !== 'error') {
        try {
          const count = o.escalate === false ? 1 : (dedupSameBody ? dedupPrevCount + 1 : 1);
          const windowMs = o.escalate === false ? dedupBaseMs : escalatedWindowMs(dedupBaseMs, count);
          await mkdir(join(home, 'alert-state'), { recursive: true });
          await writeFile(dedupFilePath(o.dedupKey, home), JSON.stringify({
            timestamp: new Date(nowMs).toISOString(),
            key: o.dedupKey,
            windowMs,
            count,
            bodyHash: bodyHashOf(body),
            ...(dedupStoredDay ? { day: dedupStoredDay, deliveredToday: dedupPrevDeliveredToday } : {}),
          }), 'utf8');
        } catch { /* dedup write failure — non-critical */ }
      }
      if (cardResult.reason === 'duplicate-deliverable') {
        return finish({
          delivered: true, channel, requestedChannel, key: deliverKey, reason: 'duplicate-deliverable', refId,
          ...(cardResult.cardRefId ? { cardRefId: cardResult.cardRefId } : {}),
          ...(cardResult.taskId ? { taskId: cardResult.taskId } : {}),
          ...(demotedFrom ? { demotedFrom } : {}),
        });
      }
      return finish({
        delivered: true, channel, requestedChannel, key: deliverKey, reason: 'sent', refId,
        ...(cardResult.cardRefId ? { cardRefId: cardResult.cardRefId } : {}),
        ...(cardResult.taskId ? { taskId: cardResult.taskId } : {}),
        ...(demotedFrom ? { demotedFrom } : {}),
      });
    }
    return finish({
      delivered: false, channel, requestedChannel, key: deliverKey, reason: 'send-failed', refId,
      ...(demotedFrom ? { demotedFrom } : {}),
      ...(cardResult.detail ? { detail: cardResult.detail } : {}),
    }, 'card-failed');
  } catch (e) {
    // Never throws — an unexpected defect reports as a transient-class failure
    // and is still DLQ'd best-effort.
    const detail = (e as Error).message.slice(0, 300);
    log('error', MODULE, 'delivery failed with an unexpected error', { refId, detail, subject });
    try {
      const append = o.appendDlqFn ?? ((entry: DeliveryDlqEntry) => appendDeliveryDlq(entry, { paHomeDir: o.paHomeDir ?? paHome() }));
      await append({
        ts: new Date().toISOString(),
        destination: input.destination?.conversation ?? '',
        subject,
        body,
        ref_id: refId,
        reason: 'send-failed',
        skill: (o.skillName && SKILL_NAME_RE.test(o.skillName)) ? o.skillName : DEFAULT_SKILL,
      });
      return {
        delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'send-failed', refId,
        dlqQueued: true, detail,
      };
    } catch {
      return { delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'send-failed', refId, detail };
    }
  }
}
