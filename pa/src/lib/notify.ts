/**
 * Notifier substrate for the PA platform.
 *
 * Single function (`notifyUser`) that all subsystems call when something goes wrong.
 * Default-routed to the alert destination keys (PA_ALERTS_CHAT_ID /
 * PA_ALERTS_THREAD_ID, or the whole-key PA_ALERTS_CONVERSATION), read from
 * process.env FIRST and then from ~/.pa/secrets.env — pwa-only posture since
 * the telegram-elimination wave (WP-06): the destination key resolves to a
 * voice-inbox pwa lane (a "0_<seq>" key) and the only transport is the pwa
 * card door. Dedup keeps noise bounded (1 h default window). Actual delivery
 * is demuxed by `deliverOperatorOutput` (lib/operator-output.ts), which can
 * demote off a literally-disabled pwa channel.
 *
 * DO NOT REGRESS the secrets lookup back to env-only: `loadSecrets()` never
 * writes process.env, and PA_ALERTS_CHAT_ID lives in secrets.env — so the
 * env-only resolver silently produced an EMPTY chat_id for 93% of alerts
 * (2026-07 audit: 2195 of 2354 `notify` rows had `topic.chat_id: ""`, Telegram
 * answered "400 Bad Request: chat_id is empty" 293 times, and ~97 alerts were
 * logged `sent:true` while never arriving). Two other invariants hold that
 * class of bug shut: the topic is resolved BEFORE the forensic 'attempting'
 * log line, and dedup state is written ONLY on a CONFIRMED successful send.
 *
 * Per-instance dedup (2026-09-28, OD-1): `NotifyOpts.dedupInstance` scopes
 * the dedup/escalation STATE to (dedupKey, dedupInstance) so a second,
 * genuinely different instance under the same id-free family key still
 * pages; the LOGGED dedupKey (and therefore alert-census's family grouping)
 * stays the bare dedupKey. The circuit breaker's daily cap is INSTANCE-
 * scoped with a FAMILY-wide backstop (F4, 2026-11-15): each distinct
 * instance gets its own full daily budget, and a family total of
 * BREAKER_DEFAULT_CAP * BREAKER_FAMILY_BACKSTOP_MULTIPLIER still trips —
 * see the breaker comment below. Omitted dedupInstance: identical to
 * pre-2026-09-28 behaviour.
 *
 * Dedup state: ~/.pa/alert-state/<sha1(key).slice(0,16)>.json
 * Format: { "timestamp": "<ISO>", "key": "<raw>", "windowMs": <number>,
 *           "count": <number>, "bodyHash": "<sha1(body).slice(0,16)>" }
 *
 * GC reads the stored windowMs and only deletes if now - timestamp > windowMs.
 * Files without windowMs (legacy) fall back to GC_MAX_AGE_MS (24 h).
 *
 * Escalating dedup (2026-08-23): a confirmed send whose body is UNCHANGED
 * from the stored record doubles the dedup window each time (base → 2x → 4x
 * → ... capped at ESCALATION_CAP_MS/24h), tracked via `count`. A permanently
 * failing condition used to page every flat window forever — restore-drill
 * alone sent 180 alerts in 7.5 days — because the window never grew. A
 * CHANGED body (different bodyHash) resets count to 1 and the window to the
 * caller's base: new information should not wait behind an old alert's
 * escalated window. Legacy records with no `count`/`bodyHash` are treated as
 * same-body (escalate from 1) so the migration is silent. `NotifyOpts.escalate
 * === false` opts a caller out entirely: flat window, count pinned at 1.
 * A send that TIMES OUT (unknown outcome, not confirmed) writes a short
 * TIMEOUT_DEDUP_MS mute instead of the escalated window, without advancing
 * count — see the timeout branch below.
 *
 * Circuit breaker (2026-08-30): per-family daily delivery cap (BREAKER_DEFAULT_CAP,
 * default 3) layered on top of dedup. Dedup bounds unchanged-body repeats; this
 * bounds changed-body chatter (e.g. alerts embedding timestamps). Suppressed
 * attempts stay visible ONLY through the notify 'result' log row (the alert
 * census's feed) — the `~/.pa/alert-digest/` store is retired (2026-11-18,
 * lane-librarian O5: it had no reader; the census never read it) and the
 * breaker writes nothing beyond the log. State tracks day + deliveredToday;
 * resets at midnight.
 * `NotifyOpts.breaker === false` exempts a call from the cap (no current
 * caller; its last user, the retired digest flush, went with the job).
 *
 * Breaker state is INSTANCE-scoped with a FAMILY-wide backstop (F4,
 * 2026-11-15; superseding the 2026-09-28 OD-1 correction that made the cap
 * purely family-scoped): when `dedupInstance` is set, each instance's
 * day/deliveredToday live in its OWN dedup record at
 * `dedupFilePath(dedupKey\0dedupInstance)` — a genuinely distinct stuck task
 * gets its full daily budget instead of inheriting another instance's spent
 * cap (F4: the routed-stale pager's `<task_id>:attempt-<laps>` instances
 * meant 2+ stuck tasks a day exhausted the family's 3 pages before the
 * later tasks paged at all). The family total still accumulates in a
 * SEPARATE record at `dedupFilePath(dedupKey)` (the bare family key), and
 * tripping `BREAKER_DEFAULT_CAP * BREAKER_FAMILY_BACKSTOP_MULTIPLIER` in a
 * day bounds a runaway burst of instances — the breaker remains a storm
 * guard. When `dedupInstance` is absent the two keys coincide, so there is
 * only ever one file and behaviour is byte-identical to pre-2026-09-28.
 */

import { mkdirSync, readdirSync, existsSync } from 'fs';
import { readFile, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { loadSecrets } from '../secrets.js';
import { isLogOnlyAlertFamily } from './alert-demotion.js';
import {
  alertStateDir,
  bodyHashOf,
  dedupFilePath,
  escalatedWindowMs,
  ESCALATION_CAP_MS,
  GC_MAX_AGE_MS,
  DEFAULT_DEDUP_WINDOW_MS,
} from './alert-dedup.js';
import { log } from './log.js';
import { paHome } from '../paths.js';
import {
  deliverOperatorOutput,
  defaultPwaCardTransport,
  type CardTransport,
  type DeliveryCallOpts,
} from './operator-output.js';

// The dedicated destination for automated PA alerts. NOT the human
// conversation lanes — pa-support stays separate so user replies don't get
// drowned by skill-failure / worker-exit / rate-limit notifications. The
// alert destination resolves per-key env → secrets.env via
// `resolveAlertRoute()`/`resolveNotifyTopic()` below; the pre-wave sync
// env-only getters (getPaAlertsChatId/getPaAlertsThreadId and their module
// snapshots) died with the telegram-elimination wave (WP-06) — they had no
// in-repo callers and their env-only resolution was the 2026-07 empty-chat_id
// defect class.

export interface AlertRoute {
  topic: { chat_id: string; thread_id: number };
}

/**
 * Caller-specific route keys checked BEFORE the generic pa-alerts pair, e.g.
 * the self-improver's PA_SELF_IMPROVER_CHAT_ID / PA_SELF_IMPROVER_THREAD_ID.
 * Both are optional and independent — a deployment that configures only the
 * thread key (the real ~/.pa/secrets.env does exactly that) still gets the
 * pa-alerts chat with its own thread.
 */
export interface TopicKeys {
  chatKey?: string;
  threadKey?: string;
}

async function readSecrets(): Promise<Record<string, string>> {
  try {
    return await loadSecrets();
  } catch {
    return {}; // unreadable secrets.env — env-only resolution still applies
  }
}

/**
 * Pure route resolution over an already-loaded secrets record, so a caller that
 * needs both the topic and the token (`resolveAlertRoute`) reads secrets.env once.
 *
 * Precedence is per-key process.env → secrets.env → empty: an env var always
 * beats the same key in secrets (existing env-based deployments and tests are
 * unaffected), but the SPECIFIC key always beats the generic one. Chat and
 * thread resolve SYMMETRICALLY. (The pre-wave TELEGRAM_CHAT_ID
 * fallback died with the telegram-elimination wave — WP-06: the alert
 * destination is a conversation key, pwa lanes on a pwa-only install.)
 */
function resolveTopicFrom(
  secrets: Record<string, string>,
  keys?: TopicKeys,
): { chat_id: string; thread_id: number } {
  const pick = (key: string): string => process.env[key] || secrets[key] || '';
  const pickOptional = (key?: string): string => (key ? pick(key) : '');

  return {
    chat_id:
      pickOptional(keys?.chatKey) ||
      pick('PA_ALERTS_CHAT_ID') ||
      '',
    // Each `||` also absorbs a non-numeric value (Number('x') is NaN), matching
    // the pre-existing PA_ALERTS_THREAD_ID behavior: an unusable thread id
    // degrades to the next source rather than poisoning the send with NaN.
    thread_id:
      Number(pickOptional(keys?.threadKey)) ||
      Number(pick('PA_ALERTS_THREAD_ID')) ||
      0,
  };
}

/**
 * Async, secrets-aware topic resolution for callers that own a dedicated topic
 * (`self-improver.ts`, `commands/notify-cmd.ts`). Await this and pass the
 * result to `notifyUser` as a `topic` override.
 *
 * Callers MUST NOT hand-roll `process.env.X || getPaAlertsThreadId()`: that
 * reads the caller-specific key from the environment only, and skills spawned
 * as `cmd:` without `secrets:` frontmatter get no secrets in their environment.
 */
export async function resolveNotifyTopic(
  keys?: TopicKeys,
): Promise<{ chat_id: string; thread_id: number }> {
  return resolveTopicFrom(await readSecrets(), keys);
}

/**
 * Full route (topic) for `notifyUser`. A `topic` override whose chat_id
 * is empty is treated as a thread hint only and falls back to the resolved
 * alerts chat. (The pre-wave `token` field died with the telegram send arm —
 * WP-06; the only transport is the pwa card door, which needs no secret.)
 */
export async function resolveAlertRoute(
  override?: { chat_id: string; thread_id?: number },
): Promise<AlertRoute> {
  const secrets = await readSecrets();
  const resolved = resolveTopicFrom(secrets);
  const overrideChatId = String(override?.chat_id || '').trim();

  return {
    topic: overrideChatId
      ? { chat_id: overrideChatId, thread_id: override?.thread_id || 0 }
      : { chat_id: resolved.chat_id, thread_id: override?.thread_id || resolved.thread_id },
  };
}

// telegram-residue sweep (2026-11-17, item 5): the dedup-store constants and
// helpers (alertStateDir/dedupFilePath/bodyHashOf/escalatedWindowMs +
// DEFAULT_DEDUP_WINDOW_MS/ESCALATION_CAP_MS/GC_MAX_AGE_MS) are imported from
// lib/alert-dedup.ts (Fix B's extraction — ONE store owner) and re-exported
// here for notify's existing importers. TIMEOUT_DEDUP_MS and the send/breaker
// knobs below are notify-leg behavior, not store format — they stay local.
export { DEFAULT_DEDUP_WINDOW_MS, ESCALATION_CAP_MS, GC_MAX_AGE_MS };
export const TIMEOUT_DEDUP_MS = 10 * 60_000;       // short mute after timeout-unknown-outcome
export const DEFAULT_SEND_TIMEOUT_MS = 5_000; // hard cap on a single alert send
/** Circuit breaker (2026-08-30): max DELIVERED alerts per dedupKey per local
 *  calendar day. Dedup bounds unchanged-body repeats (escalating window);
 *  this bounds changed-body chatter. Suppressed attempts are visible only in
 *  the notify 'result' log row (the census feed) — no digest store is written. */
export const BREAKER_DEFAULT_CAP = 3;
/** F4 (2026-11-15): with `dedupInstance` set the daily cap is INSTANCE-scoped
 *  (each distinct instance gets BREAKER_DEFAULT_CAP); this multiplier sets the
 *  FAMILY-wide backstop cap that still bounds a runaway burst of instances.
 *  Emitters without dedupInstance are untouched (bare-key breaker, cap 3). */
export const BREAKER_FAMILY_BACKSTOP_MULTIPLIER = 3;

function sendTimeoutMs(): number {
  // Overridable so tests can exercise the timeout path without a 5 s wait.
  return Number(process.env.PA_NOTIFY_TIMEOUT_MS) || DEFAULT_SEND_TIMEOUT_MS;
}

/** A `_Ref: <prefix>-<hex>_` trailer already stamped on the composed alert
 *  text (e.g. catchup's lock-lost alert mints its ref before calling). Same
 *  regex the demux applies — passing it explicitly keeps the delivery's refId
 *  and the trailer the send flies identical (one ref per message; the
 *  WP-1-verifier opts.refId-vs-stamp divergence can never open here). */
function extractStampedRef(text: string): string | undefined {
  return /_Ref: ([a-z]+-[0-9a-f]{4,16})_\s*$/.exec(text.trimEnd())?.[1];
}

interface NotifyOpts {
  dedupKey?: string;
  /** Optional per-task/per-instance discriminator (2026-09-28, OD-1). When
   *  present, the dedup STATE (window, escalation count, bodyHash — the
   *  suppression check itself) is keyed by (dedupKey, dedupInstance) instead
   *  of dedupKey alone, so a genuinely new instance (a different task_id/
   *  ref_id) always pages even when another instance under the SAME id-free
   *  dedupKey is still inside its suppression window; only an exact repeat of
   *  the SAME instance is suppressed. The logged/census family key stays
   *  dedupKey verbatim (unaffected) — grouping for alert-census
   *  purposes is deliberately still by family. The circuit breaker's daily
   *  cap is INSTANCE-scoped (F4, 2026-11-15): each distinct instance gets
   *  its own full BREAKER_DEFAULT_CAP budget, and the family-wide backstop
   *  (BREAKER_DEFAULT_CAP * BREAKER_FAMILY_BACKSTOP_MULTIPLIER, counted in a
   *  separate record at the bare dedupKey) still bounds a runaway burst.
   *  Omitted dedupInstance: behaviour is byte-identical to today (both the
   *  dedup state and the breaker state collapse onto the single dedupKey
   *  file, as before). */
  dedupInstance?: string;
  dedupWindowMs?: number;
  topic?: { chat_id: string; thread_id?: number };
  /** Explicit '<chatId>_<threadId>' destination key (grammar ^-?\d+_\d+$) —
   *  outranks every other resolution tier inside the demux; '0_<seq>' keys
   *  reach the pwa card transport. Additive (2026-09-26, W3 WP-2). */
  conversation?: string;
  /** Card-transport `--skill` override (default 'pa-delivery'); `pa notify`
   *  passes 'pa-notify'. Free-form dedupKeys are NOT derived into this —
   *  they could collide under the card's 24 h duplicate guard. */
  skillName?: string;
  /** Pass-through into the demux's call opts — test seams (cardFn,
   *  loadConfigFn, readRegistryFn, appendDlqFn, paHomeDir, quietLog).
   *  `quiet`/`refId`/`skillName` are pinned by the explicit fields below and
   *  cannot be overridden through this bag. */
  delivery?: DeliveryCallOpts;
  severity?: 'info' | 'warn' | 'error';
  /** 2026-12-10: mint the pwa card failed (DeliveryCallOpts.failed) — the one
   *  shape the phone apps ring for on a brand-new conversation. `pa notify --failed`. */
  failed?: boolean;
  runbook?: string; // Optional runbook slug to append as "Runbook: <slug>"
  /** Default true. Set false to opt out of the escalating-window behavior for
   *  this call: the dedup window stays flat at dedupWindowMs and count stays
   *  pinned at 1 regardless of repetition. */
  escalate?: boolean;
  /** The conversation task this output belongs to (`vi-<12 hex>`) — forwarded
   *  into the demux so a pwa card joins that conversation instead of minting a
   *  fresh one (2026-10-27, delivery-placement WP-01). Absent ⇒ the demux's call
   *  opts carry no origin-task at all. */
  originTask?: string;
  /** WP-02 (2026-10-27): when true, the pwa card transport stamps
   *  `origin: "system"` on the card's `task.received` payload so the PWA hides
   *  it. Set ONLY by machine-watch emitters. */
  machineTurn?: boolean;
  /** WP-L readable triggers (2026-11-06): the machine card's user-readable
   *  trigger summary (`--trigger-summary` at the writer). Only meaningful
   *  with machineTurn; absent ⇒ the delivery opts carry no key. */
  triggerSummary?: string;
  /** Default true. Set false to exempt this call from the per-family daily
   *  delivery cap (BREAKER_DEFAULT_CAP). No current caller: its user, the
   *  retired digest flush, went with the alert-digest job (2026-11-17). */
  breaker?: boolean;
}

interface NotifyResult {
  sent: boolean;
  suppressed: boolean;
  /** Same value as the `reason` field on the 'result' log line. Additive — existing callers read only sent/suppressed. */
  reason?: NotifyReason;
  /** pwa-arm only: the created ledger task id (`vi-<12hex>`) — the demux's
   *  DeliveryResult does not carry it (frozen at 27e8a6e), so the card
   *  transport is wrapped to capture it. Additive (W3 WP-2). */
  taskId?: string;
}

export type NotifyReason =
  | 'sent'
  | 'dedup-suppressed'
  | 'breaker-open'
  | 'disabled'
  | 'no-chat-id'
  | 'send-failed'
  | 'timeout-unknown-outcome'
  | 'log-only';

// alertStateDir / dedupFilePath / bodyHashOf / escalatedWindowMs moved to
// lib/alert-dedup.ts (Fix B store owner; imported at the top and re-exported
// alongside its constants).

/** Local calendar day as 'YYYY-MM-DD'. Local on purpose (R5): the operator's
 *  day is this machine's own wall clock; no dependency additions — plain date math. */
function localDayKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

// --- Staleness migration (one-time) ---
let migrated = false;

export async function migrateStalenessAlertFile(): Promise<void> {
  if (migrated) return;
  migrated = true;

  const oldPath = join(paHome(), 'last-staleness-alert.json');
  const newPath = dedupFilePath('staleness');

  try {
    if (!existsSync(oldPath)) return;

    const oldExists = existsSync(oldPath);
    const newExists = existsSync(newPath);

    if (oldExists && !newExists) {
      const raw = await readFile(oldPath, 'utf8');
      const parsed = JSON.parse(raw);
      mkdirSync(alertStateDir(), { recursive: true });
      await writeFile(newPath, JSON.stringify({ timestamp: parsed.timestamp, key: 'staleness' }), 'utf8');
    }

    // In all cases where old exists, try to delete it
    if (oldExists) {
      await unlink(oldPath).catch(() => {}); // ENOENT race is fine
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT' && err?.code !== 'EEXIST') {
      log('warn', 'notify', 'Staleness migration error', { error: err?.message });
    }
  }
}

// --- Dedup GC ---
/** Returns the number of dedup state files unlinked (including malformed
 * files, which are always treated as stale and removed). */
export async function gcAlertState(): Promise<number> {
  const dir = alertStateDir();
  let removed = 0;
  try {
    const files = readdirSync(dir);
    const now = Date.now();

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const filePath = join(dir, file);

      try {
        const raw = await readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        const ts = new Date(parsed.timestamp).getTime();

        const storedWindow = typeof parsed.windowMs === 'number' ? parsed.windowMs : GC_MAX_AGE_MS;
        if (isNaN(ts) || now - ts > storedWindow) {
          try {
            await unlink(filePath);
            removed++;
          } catch {
            // ENOENT race is fine — file already gone
          }
        }
      } catch {
        // Malformed or corrupt file — treat as stale and delete
        try {
          await unlink(filePath);
          removed++;
        } catch {
          // already gone
        }
      }
    }
  } catch {
    // Directory doesn't exist yet — nothing to GC
  }
  return removed;
}

/**
 * Send an alert to the user. Default route: the pa-alerts chat/thread resolved
 * by `resolveAlertRoute()` (env first, then ~/.pa/secrets.env).
 * Never throws. Returns { sent, suppressed, reason } to indicate outcome —
 * `sent: true` means the transport CONFIRMED delivery (the 24 h card
 * duplicate guard counts too), never merely "we tried".
 *
 * When dedupKey is undefined: skip dedup entirely, always attempt send.
 * This is used by callers that manage their own suppression (e.g. Phase 4's
 * per-PID lastRepeatBucket gate).
 */
export async function notifyUser(
  subject: string,
  body: string,
  opts?: NotifyOpts,
): Promise<NotifyResult> {
  const dedupKey = opts?.dedupKey;
  const dedupWindowMs = opts?.dedupWindowMs ?? DEFAULT_DEDUP_WINDOW_MS;
  const severity = opts?.severity ?? 'warn';

  // Route resolution happens FIRST — before the forensic 'attempting' line, so
  // that line records the REAL topic the message will go to (it used to record
  // an env-only topic whose chat_id was empty, which is how the outage stayed
  // invisible in app.log.jsonl for weeks).
  const { topic } = await resolveAlertRoute(opts?.topic);

  // Forensic trail: phase 1 — attempting
  log('info', 'notify', 'attempting', { subject, dedupKey, severity, topic });

  // --- Log-only demotion (operator directive 2026-11-17, card-noise wave Fix C) ---
  // Background-run machinery and machine-internal system-health families never
  // page. The two log rows above and below ARE the alert-census feed, so this
  // gate splits the census emit from the page — the family stays in the census
  // (as an 'other'/reason:'log-only' attempt) while the card is never minted.
  // Sits BEFORE dedup/breaker state on purpose: a demoted family writes no
  // alert-state files and never reaches a suppression path at all.
  if (isLogOnlyAlertFamily(subject)) {
    log('info', 'notify', 'result', { subject, dedupKey, sent: false, suppressed: false, reason: 'log-only' });
    return { sent: false, suppressed: false, reason: 'log-only' };
  }

  // --- Dedup check (only when dedupKey is provided) ---
  // Dedup keys stay CHANNEL-FREE (D-dedup-domain): the dedup domain is alert
  // identity, not route — a channel flap must not re-page a suppressed alert.
  // prevCount/sameBody/newHash are carried forward to the WRITE step below so
  // the dedup file is read exactly once per call.
  let prevCount = 0;
  let sameBody = true;
  const newHash = bodyHashOf(body);
  let storedDay = '';
  let prevDeliveredToday = 0;
  // The FAMILY backstop counters (F4, 2026-11-15): read only on the
  // instance-scoped path, from the bare-dedupKey record. Meaningless when
  // the breaker and dedup records coincide (no dedupInstance).
  let familyStoredDay = '';
  let familyDeliveredToday = 0;
  // Per-instance state key (OD-1, 2026-09-28): when dedupInstance is set, the
  // suppression check / escalation record — and since F4 (2026-11-15) this
  // instance's OWN breaker accounting (day/deliveredToday) — lives under a
  // key scoped to this specific instance, not the bare (grouped) dedupKey.
  // Absent dedupInstance degrades this to dedupKey verbatim — byte-identical
  // to pre-2026-09-28 behaviour. `breakerKey` is ALWAYS the bare dedupKey:
  // on the instance-scoped path it names the FAMILY backstop record (see the
  // circuit-breaker comment near the top of the file); it coincides with
  // dedupStateKey exactly when dedupInstance is absent, in which case there
  // is only ever one file on disk, same as before.
  const dedupStateKey = dedupKey !== undefined && opts?.dedupInstance !== undefined
    ? `${dedupKey}\u0000${opts.dedupInstance}`
    : dedupKey;
  const breakerKey = dedupKey;
  const breakerIsSeparateFile = dedupKey !== undefined && dedupStateKey !== breakerKey;
  if (dedupKey !== undefined) {
    try {
      const filePath = dedupFilePath(dedupStateKey!);
      try {
        const raw = await readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        const ts = new Date(parsed.timestamp).getTime();
        sameBody = typeof parsed.bodyHash === 'string' ? parsed.bodyHash === newHash : true;
        const storedWindow = typeof parsed.windowMs === 'number' ? parsed.windowMs : dedupWindowMs;
        // A CHANGED body resets to the caller's base window (it is new information),
        // but never bypasses that base window — otherwise a body carrying a
        // timestamp would defeat dedup entirely.
        const effectiveWindow = sameBody ? storedWindow : Math.min(storedWindow, dedupWindowMs);
        prevCount = Number(parsed.count) || 0;
        // This record carries the breaker fields for ITS OWN scope: the
        // instance's own daily count on the instance-scoped path, the single
        // family count when the two keys coincide (pre-2026-09-28 shape).
        storedDay = typeof parsed.day === 'string' ? parsed.day : '';
        prevDeliveredToday = typeof parsed.deliveredToday === 'number' ? parsed.deliveredToday : 0;
        if (!isNaN(ts) && Date.now() - ts < effectiveWindow) {
          log('info', 'notify', 'result', { subject, dedupKey, sent: false, suppressed: true, reason: 'dedup-suppressed' });
          return { sent: false, suppressed: true, reason: 'dedup-suppressed' };
        }
      } catch {
        // File doesn't exist or is corrupt — proceed to send
      }
    } catch {
      // Dedup check failure — proceed to send anyway
    }
  }

  // The FAMILY backstop counters (F4, 2026-11-15): read only when the family
  // record is a separate file from the dedup record above (i.e.
  // dedupInstance was set). Read failures degrade to day='' /
  // deliveredToday=0 — same "proceed as if never delivered today" fallback
  // the combined-record path already used. (On the no-instance path the
  // family record IS the combined record already read above; these stay at
  // their zero defaults and the check below uses storedDay/prevDeliveredToday
  // directly, byte-identical to pre-F4.)
  if (breakerIsSeparateFile) {
    try {
      const raw = await readFile(dedupFilePath(breakerKey!), 'utf8');
      const parsed = JSON.parse(raw);
      familyStoredDay = typeof parsed.day === 'string' ? parsed.day : '';
      familyDeliveredToday = typeof parsed.deliveredToday === 'number' ? parsed.deliveredToday : 0;
    } catch {
      // File doesn't exist or is corrupt — treat as no family deliveries recorded today
    }
  }

  // --- Circuit breaker (2026-08-30 alert-circuit-breaker SPEC; F4 2026-11-15) ---
  // Daily delivery cap layered ON TOP of dedup: dedup bounds unchanged-body
  // repeats (escalating window); this bounds changed-body chatter too (a body
  // embedding a timestamp used to page once per base window forever). Applies
  // to every dedupKey'd call unless breaker: false. A breaker-open attempt is
  // visible only through its 'result' log row (the census feed) — the digest
  // store write is retired (2026-11-18, lane-librarian O5). No dedup-state write on this path
  // (state only ever written on confirmed sends — existing invariant), and
  // the breaker only advances on confirmed sends, so a day with zero
  // deliveries never trips it.
  // Scope (F4, 2026-11-15): instance-scoped calls trip on EITHER their own
  // full BREAKER_DEFAULT_CAP budget OR the family-wide backstop
  // (BREAKER_DEFAULT_CAP * BREAKER_FAMILY_BACKSTOP_MULTIPLIER) — distinct
  // instances page independently, a runaway burst still trips. No-instance
  // calls keep the single bare-key cap, byte-identical to pre-F4.
  const todayKey = localDayKey(new Date());
  if (dedupKey !== undefined && opts?.breaker !== false) {
    const deliveredToday = storedDay === todayKey ? prevDeliveredToday : 0;
    const familyToday = familyStoredDay === todayKey ? familyDeliveredToday : 0;
    const backstopCap = BREAKER_DEFAULT_CAP * BREAKER_FAMILY_BACKSTOP_MULTIPLIER;
    const tripped = breakerIsSeparateFile
      ? (deliveredToday >= BREAKER_DEFAULT_CAP || familyToday >= backstopCap)
      : deliveredToday >= BREAKER_DEFAULT_CAP;
    if (tripped) {
      log('info', 'notify', 'result', {
        subject, dedupKey, sent: false, suppressed: true, reason: 'breaker-open', deliveredToday,
        ...(breakerIsSeparateFile ? { familyDeliveredToday: familyToday } : {}),
      });
      return { sent: false, suppressed: true, reason: 'breaker-open' };
    }
  }

  // --- Send ---
  if (process.env.PA_NOTIFY_DISABLED === '1') {
    log('info', 'notify', 'result', { subject, dedupKey, sent: false, suppressed: false, reason: 'disabled' });
    return { sent: false, suppressed: false, reason: 'disabled' };
  }

  const fullText = body ? `${subject}\n\n${body}` : subject;

  // Append runbook link if provided
  const textWithRunbook = opts?.runbook
    ? `${fullText}\n\nRunbook: ${opts.runbook}`
    : fullText;

  // W3 WP-2 (spec §1.8): the transport moved below the demux seam.
  // deliverOperatorOutput resolves the destination (opts.conversation → caller
  // topic → PA_ALERTS_CONVERSATION → the pwa channel default), demotes off a
  // literally-disabled channel, and owns the no-conversation arm — the only
  // transport is the pwa card door (WP-06), which needs no secret. The
  // destination topic is the route COMPOSED above by resolveAlertRoute:
  // an explicit opts.topic wins verbatim, an empty-chat override still repairs
  // to the alerts chat with its thread hint preserved, and an absent override
  // feeds the resolved alerts topic — the callers'-topic-beats-everything
  // order §1.8's `topicIsCallers` comment names.
  let cardTaskId: string | undefined;
  const baseCardFn = opts?.delivery?.cardFn ?? defaultPwaCardTransport;
  const cardFn: CardTransport = async (card, cardOpts) => {
    // The demux's frozen DeliveryResult drops the card's task id; wrap the
    // transport to capture it for NotifyResult.taskId (`pa notify` prints
    // 'Alert sent (pwa card <taskId>).' from it).
    const r = await baseCardFn(card, cardOpts);
    cardTaskId = r.taskId;
    return r;
  };

  try {
    const deliveryPromise = deliverOperatorOutput({
      subject,
      body: textWithRunbook,
      destination: { conversation: opts?.conversation, topic },
      opts: {
        ...(opts?.delivery ?? {}),
        skillName: opts?.skillName ?? opts?.delivery?.skillName ?? 'pa-delivery',
        quiet: !opts?.failed,
        ...(opts?.failed ? { failed: true } : {}),
        refId: extractStampedRef(textWithRunbook),
        cardFn,
        // WP-01: the demux hands this to the card transport as --origin-task.
        ...(opts?.originTask ? { originTask: opts.originTask } : {}),
        // WP-02: machine-turn flag for watch outcomes.
        ...(opts?.machineTurn ? { machineTurn: opts.machineTurn } : {}),
        // WP-L (2026-11-06): the machine card's user-readable trigger summary.
        ...(opts?.machineTurn && opts?.triggerSummary ? { triggerSummary: opts.triggerSummary } : {}),
      },
    });

    // Hard timeout so a wedged send can't hang a skill run. The race does NOT
    // cancel the underlying request, so a timeout means UNKNOWN OUTCOME, not
    // failure — 3 of the 30 'timeout' rows in the 2026-07 audit window were
    // provably delivered anyway. Hence the honest reason string.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), sendTimeoutMs());
    });

    const delivery = await Promise.race([deliveryPromise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer); // don't hold the event loop open for a CLI run
    });

    if (delivery === 'timeout') {
      // Short mute (2026-08-23), NOT the escalated window and NOT a no-op: the
      // notifier races the send against a 5 s timeout (sendTimeoutMs) while
      // telegram.ts honours real retry_after waits of 27-61 s on a 429, so a
      // timed-out send used to re-fire on every per-minute catchup tick into an
      // already-throttled chat (the 429 loop of review §5.4) because dedup was
      // written only on confirmed success. `count` is deliberately NOT
      // incremented — a timeout is not a confirmed send, so it must not
      // consume an escalation step — and TIMEOUT_DEDUP_MS (10 min) is short
      // enough that a genuinely new condition is never silenced for long.
      if (dedupKey !== undefined) {
        try {
          mkdirSync(alertStateDir(), { recursive: true });
          await writeFile(dedupFilePath(dedupStateKey!), JSON.stringify({
            timestamp: new Date().toISOString(), key: dedupKey, windowMs: TIMEOUT_DEDUP_MS, count: prevCount ?? 0, bodyHash: newHash,
            // A timeout is not a delivery: carry THIS record's breaker count
            // through unchanged (and drop it entirely on a day rollover).
            // The separate FAMILY backstop record (breakerIsSeparateFile) is
            // simply left untouched — a timeout never advances deliveredToday
            // either way.
            ...(storedDay === todayKey ? { day: storedDay, deliveredToday: prevDeliveredToday } : {}),
          }), 'utf8');
        } catch {
          // Dedup write failure — non-critical
        }
      }
      log('warn', 'notify', 'result', { subject, dedupKey, sent: false, suppressed: false, reason: 'timeout-unknown-outcome' });
      return { sent: false, suppressed: false, reason: 'timeout-unknown-outcome' };
    }

    // DeliveryResult → NotifyResult map (spec §1.8, verbatim):
    //   'no-conversation' ⇒ 'no-chat-id' (error level, no dedup — the 2026-07
    //     invariant: an alert no route was found for surfaces loudly, never
    //     ages out silently)
    //   'disabled'        ⇒ 'disabled' (unreachable from here — the
    //     PA_NOTIFY_DISABLED guard above already returned)
    //   'sent'/'duplicate-deliverable' ⇒ sent:true + dedup write (the 24 h
    //     card guard is benign evidence of prior delivery)
    if (delivery.reason === 'no-conversation') {
      log('error', 'notify', 'result', {
        subject, dedupKey, sent: false, suppressed: false, reason: 'no-chat-id', refId: delivery.refId,
      });
      return { sent: false, suppressed: false, reason: 'no-chat-id' };
    }
    if (delivery.reason === 'disabled') {
      log('info', 'notify', 'result', {
        subject, dedupKey, sent: false, suppressed: false, reason: delivery.reason, refId: delivery.refId,
      });
      return { sent: false, suppressed: false, reason: delivery.reason };
    }
    if (!delivery.delivered) {
      log('error', 'notify', 'result', {
        subject,
        dedupKey,
        sent: false,
        suppressed: false,
        reason: 'send-failed',
        failure: delivery.reason,
        channel: delivery.channel,
        key: delivery.key,
        detail: delivery.detail,
        dlqQueued: delivery.dlqQueued === true,
        refId: delivery.refId,
      });
      return { sent: false, suppressed: false, reason: 'send-failed' };
    }

    // Write dedup state ONLY on a confirmed send (only when dedupKey is provided).
    // Escalating window (2026-08-23): an UNCHANGED body (same bodyHash) doubles
    // its dedup window on every confirmed repeat, capped at ESCALATION_CAP_MS —
    // a permanently failing condition used to page every flat window forever
    // (restore-drill: 180 sends in 7.5 days, review §3.1). A CHANGED body resets
    // count to 1 and the window to the caller's base. Callers already passing a
    // 24h dedupWindowMs (skill-parked, maintenance-skipped, public-sync) are
    // unaffected: min(24h * 2^n, 24h) === 24h. `escalate: false` opts out
    // entirely (flat window, count pinned at 1).
    if (dedupKey !== undefined) {
      try {
        mkdirSync(alertStateDir(), { recursive: true });
        const count = opts?.escalate === false ? 1 : (sameBody ? prevCount + 1 : 1);
        const windowMs = opts?.escalate === false ? dedupWindowMs : escalatedWindowMs(dedupWindowMs, count);
        const dayNow = localDayKey(new Date());
        const deliveredToday = (storedDay === dayNow ? prevDeliveredToday : 0) + 1;
        const nowIso = new Date().toISOString();
        if (breakerIsSeparateFile) {
          // Instance-scoped (F4, 2026-11-15): the instance record carries its
          // OWN dedup + breaker fields (a distinct instance gets its full
          // daily budget); the family record below accumulates the burst
          // total for the backstop (cap = 3× BREAKER_DEFAULT_CAP).
          await writeFile(dedupFilePath(dedupStateKey!), JSON.stringify({
            timestamp: nowIso, key: dedupKey, windowMs, count, bodyHash: newHash,
            day: dayNow, deliveredToday,
          }), 'utf8');
          const familyDeliveredTodayNow = (familyStoredDay === dayNow ? familyDeliveredToday : 0) + 1;
          await writeFile(dedupFilePath(breakerKey!), JSON.stringify({
            timestamp: nowIso, key: dedupKey, day: dayNow, deliveredToday: familyDeliveredTodayNow,
          }), 'utf8');
        } else {
          // No instance scoping — one combined record, byte-identical to
          // pre-2026-09-28 behaviour.
          await writeFile(dedupFilePath(dedupStateKey!), JSON.stringify({
            timestamp: nowIso, key: dedupKey, windowMs, count, bodyHash: newHash,
            day: dayNow, deliveredToday,
          }), 'utf8');
        }
      } catch {
        // Dedup write failure — non-critical
      }
    }

    log('info', 'notify', 'result', {
      subject, dedupKey, sent: true, suppressed: false, reason: 'sent',
      channel: delivery.channel, key: delivery.key, refId: delivery.refId,
      ...(delivery.reason === 'duplicate-deliverable' ? { detail: 'duplicate-deliverable' } : {}),
      ...(delivery.demotedFrom ? { demotedFrom: delivery.demotedFrom } : {}),
      ...(cardTaskId ? { taskId: cardTaskId } : {}),
    });
    return { sent: true, suppressed: false, reason: 'sent', ...(cardTaskId !== undefined ? { taskId: cardTaskId } : {}) };
  } catch (err: any) {
    // deliverOperatorOutput never throws, so this is a belt-and-braces path only.
    log('error', 'notify', 'result', { subject, dedupKey, sent: false, suppressed: false, reason: 'send-failed', detail: err?.message });
    return { sent: false, suppressed: false, reason: 'send-failed' };
  }
}

// --- Daily digest flush helpers RETIRED with their store (2026-11-18, lane-librarian O5):
// appendToDigest / collectUnflushedDigests / formatDigestMessage / markDigestFlushed and
// the DigestDayFile/DigestFamilyEntry types are gone — no reader existed after the
// alert-digest maintenance job was deleted (2026-11-17); the alert census and the
// self-improver feed from the notify 'attempting'/'result' LOG rows (lib/alert-census.ts),
// never from this store.
