/**
 * Attention channel — RETIRED to opt-in (2026-09-11, vi-08b2360d27b3). The
 * operator-facing channel for "action needed" / "response ready" is now the
 * voice-inbox web app's own browser notifications (client-side, `public/app.js`
 * + `public/sw.js`); nothing fires here unless `PA_ATTENTION_ENABLED=1`. The
 * original two-leg channel is kept intact below so a deliberate re-enable
 * pages over both legs that survive a MUTED Telegram group:
 *
 *  1. Windows toast (desktop) — a native toast via Windows Runtime, raised by
 *     spawning Windows PowerShell 5.1 (`powershell.exe`, NOT pwsh — the WinRT
 *     projection via `ContentType = WindowsRuntime` only loads on 5.1). The
 *     sender AUMID is the Start-Menu PowerShell shortcut
 *     (`{1AC14E77-...}\WindowsPowerShell\v1.0\powershell.exe`), the one
 *     unpackaged AUMID every Windows build accepts; without a registered AUMID
 *     Windows silently drops the toast. The script text rides `-EncodedCommand`
 *     (base64 UTF-16LE) so model-authored titles/bodies can never break quoting.
 *     On macOS the same leg maps to `osascript display notification`; on Linux
 *     to `notify-send`. Where no local channel can fire (unsupported platform,
 *     or a failed POSIX notification), the leg degrades LOUDLY to the log file
 *     plus a local outbox file under `~/.pa/outbox/` — never silent.
 *  2. (DELETED, WP-06 telegram-elimination) the private-chat Telegram mirror —
 *     the phone wake is the webPush leg (3) + the browser notification; the
 *     durable record is the pwa card. `AttentionResult.ping` survives as an
 *     always-`disabled` tombstone only because auth.ts's result logging still
 *     reads it (WP-12-DELETE removes the field with that reader).
 *
 *  3. PWA card (telegram-optional-channel W3) — the durable-record leg: a
 *     work-result card written into the voice-inbox app through
 *     `deliverOperatorOutput` (`skillName 'attention-card'`, quiet). Its ONLY
 *     destination is `channels.pwa.default_conversation` — it never demotes to
 *     telegram, because an attention card demoted there would double-page the
 *     alert that also lands on that channel. The webPush leg dispatches browser
 *     push to stored subscriptions — the wake; the card is the record.
 *
 * Gating (mirrors the PA_NOTIFY_DISABLED convention — "blocks the REAL fetch"):
 *   PA_ATTENTION_ENABLED=1 OPTS IN (default off — the retired default)
 *   PA_NOTIFY_DISABLED=1   gates EVERY leg (absolute kill switch; test suites
 *                          set this globally)
 *   PA_TOAST_DISABLED=1    gates the toast only
 *   PA_PWA_CARD_DISABLED=1 gates the pwa card leg only
 *   (PA_PING_DISABLED died with the private mirror it gated — WP-06.)
 * Channel gates (the raw `channels:` config block, literal-false doctrine):
 *   the pwaCard leg arms ONLY when a channels.pwa block exists and is not
 *   literally disabled — an absent pwa block reports {ok:false,'disabled'}
 *   whenever the leg runs at all (a fully config-less install omits it
 *   entirely, keeping the pre-W3 result shape byte-identical).
 * A gated leg reports `{ok:false, reason:'disabled'}` — never a throw, never a
 * silent success, so callers can log the honest outcome.
 *
 * Every leg is individually best-effort: a toast failure never blocks the ping
 * and neither ever throws into the caller (worker scripts call this on their
 * finish line — the ledger write must stay the source of truth).
 */

import { spawn } from 'child_process';
import { platform } from 'os';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { log } from './log.js';
import { dispatchWebPushToAll } from './web-push.js';
import { paHome } from '../paths.js';
import type { ChannelsConfig } from '../types.js';
import type { CardTransport, DeliveryCallOpts } from './operator-output.js';

const POWERSHELL_EXE = process.env.WINDIR
  ? `${process.env.WINDIR}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  : 'powershell.exe';

/** Start-Menu Windows PowerShell AUMID — the unpackaged toast sender Windows accepts. */
const TOAST_AUMID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

const TOAST_TIMEOUT_MS = 8_000;
const TOAST_TITLE_MAX = 60;
const TOAST_BODY_MAX = 200;

export interface ToastResult {
  ok: boolean;
  reason?: 'disabled' | 'spawn-failed' | 'timeout' | 'no-powershell'
    | 'unsupported-platform' | 'degraded-outbox';
}
/** WP-06 TOMBSTONE: the leg it reported is deleted; `ping` is always
 *  `{ sent: false, reason: 'disabled' }`. WP-12-DELETE removes the field with
 *  its last reader (auth.ts's notifyAttention result logging). */
export interface PingResult {
  sent: boolean;
  reason?: 'disabled';
}
export interface WebPushResult {
  sent: number;
  failed: number;
  pruned: number;
  reason?: 'disabled' | 'no-subscriptions' | 'error';
}
export interface PwaCardResult {
  ok: boolean;
  reason?: string;
  taskId?: string;
}
export interface AttentionResult {
  toast: ToastResult;
  ping: PingResult;
  webPush: WebPushResult;
  /** Present whenever the pwa-card leg is meaningfully in play (a channels
   *  block exists, the caller named `opts.pwaCard`, or an env kill is set). A
   *  fully config-less install omits it — the pre-W3 result shape stays
   *  byte-identical there. */
  pwaCard?: PwaCardResult;
}

export interface AttentionOpts {
  toast?: boolean;
  /** WP-06 TOMBSTONE: accepted for shape stability, ignored — the private
   *  mirror it opted into is deleted (WP-12-DELETE with its callers). */
  ping?: boolean;
  webPush?: boolean;
  /** pwa card leg opt-out (`pa ping --no-pwacard`). */
  pwaCard?: boolean;
  /** Test seam — resolves the raw `channels:` config block; the default lazily
   *  imports `../config.js` (this module deliberately carries no top-level
   *  config import, so an absent/unreadable config resolves `undefined`, the
   *  same as a config with no channels block). */
  channelsFn?: () => Promise<any>;
  /** Test seam — demux opt pass-through for the pwaCard leg (the WP-2
   *  notify.ts delivery-bag precedent; the leg's pinned opts win over the
   *  bag). */
  delivery?: DeliveryCallOpts;
  /** Test seam — the default spawns powershell.exe with windowsHide:true. */
  execFn?: typeof spawn;
  /** Test seam — overrides the OS dispatch (WP-C6 branch: the toast leg is
   *  per-OS; the degraded path is forced per-OS in tests). */
  platformFn?: () => NodeJS.Platform;
  /** Skip the final info-level result log. Callers whose stdout is a parsed
   *  JSON contract (`pa auth request --json` prints ONE §3.8 line) must pass
   *  false — log() echoes info lines to stdout, which would corrupt it. */
  quiet?: boolean;
  /** Storage directory for push-subscriptions and vapid keys (test seam). */
  storageDir?: string;
  /** Custom fetch implementation (test seam). */
  fetchFn?: typeof fetch;
  /** Deep-link target the push payload carries as data.url (SW opens it on
   *  notification tap; e.g. './#c=<conversation_id>' opens that thread).
   *  Absent ⇒ the app's default './'. */
  pushUrl?: string;
  /** Notification tag. Distinct tags stack as separate rows in the phone's
   *  notification shade (WhatsApp-style: one collapsed group, each row
   *  tappable); the same tag replaces. Absent ⇒ derived from the pushUrl's
   *  conversation id, else from the subject, so unrelated events never
   *  overwrite each other under one shared tag. */
  pushTag?: string;
  /** Member capabilities wave (2026-11-30): push to exactly this tenant's own
   *  subscriptions (dispatchWebPushToAll's `tenantId`). Set ONLY by `pa ping`
   *  for a member worker; absent => the operator audience, byte-identical. */
  pushTenantId?: string;
  /** Overrides the degraded-mode outbox directory (test seam). */
  outboxDir?: string;
}

function toastEnabled(): boolean {
  return process.env.PA_ATTENTION_ENABLED === '1'
    && process.env.PA_NOTIFY_DISABLED !== '1'
    && process.env.PA_TOAST_DISABLED !== '1';
}

export function webPushEnabled(): boolean {
  return process.env.PA_NOTIFY_DISABLED !== '1'
    && process.env.PA_WEBPUSH_DISABLED !== '1';
}

/** The §7-binding pwaCard arm test: default-on like webPush, master-mute and
 *  its own kill switch honored, and — decisively — a channels.pwa block must
 *  EXIST and not be literally `enabled:false`. An absent pwa block reads as
 *  disabled (pwa resolves off on upgrade), never armed. */
function pwaCardEnabled(opts: AttentionOpts | undefined, channelsRaw: ChannelsConfig | undefined): boolean {
  return opts?.pwaCard !== false
    && process.env.PA_NOTIFY_DISABLED !== '1'
    && process.env.PA_PWA_CARD_DISABLED !== '1'
    && channelsRaw?.pwa != null
    && channelsRaw.pwa.enabled !== false;
}

/** Whether the result object carries a pwaCard entry at all: whenever the leg
 *  could matter (a channels block was loaded, the caller named the flag, or an
 *  env kill is set). A fully config-less install omits it — the pre-W3 result
 *  shape stays byte-identical on deployments that never adopted `channels:`. */
function pwaCardRelevant(opts: AttentionOpts | undefined, channelsRaw: ChannelsConfig | undefined): boolean {
  return channelsRaw != null
    || opts?.pwaCard !== undefined
    || process.env.PA_PWA_CARD_DISABLED === '1'
    || process.env.PA_NOTIFY_DISABLED === '1';
}

/** One shared read of the raw `channels:` block for both the ping and pwaCard
 *  channel gates. The lazy `../config.js` import is the D-config-load
 *  precedent (this module stays importable on a config-less context); a throw
 *  or absent block resolves `undefined`. */
async function loadChannelsRaw(opts?: AttentionOpts): Promise<ChannelsConfig | undefined> {
  const fn = opts?.channelsFn ?? (async () => {
    try {
      const mod = await import('../config.js');
      const cfg = await mod.loadConfig().catch(() => undefined);
      return cfg?.channels;
    } catch {
      return undefined;
    }
  });
  try {
    return (await fn()) as ChannelsConfig | undefined;
  } catch {
    return undefined; // a throwing seam reads as absent config, never a crash
  }
}

/** The pwaCard leg: a durable-record card into `channels.pwa.
 *  default_conversation` through the delivery demux — `skillName
 *  'attention-card'`, `quiet:true`, and NEVER demoted to telegram (the leg
 *  calls the demux once with the pwa key only; a transport failure lands in
 *  the delivery-DLQ via the demux's own failure arm and reports honestly).
 *  Never throws. */
async function firePwaCard(subject: string, body: string, opts: AttentionOpts | undefined,
  channelsRaw: ChannelsConfig): Promise<PwaCardResult> {
  const conversation = channelsRaw.pwa?.default_conversation;
  if (typeof conversation !== 'string' || !/^-?\d+_\d+$/.test(conversation)) {
    return { ok: false, reason: 'no-conversation' };
  }
  try {
    const { deliverOperatorOutput, defaultPwaCardTransport } = await import('./operator-output.js');
    let cardTaskId: string | undefined;
    const baseCardFn = opts?.delivery?.cardFn ?? defaultPwaCardTransport;
    const cardFn: CardTransport = async (card, cardOpts) => {
      // DeliveryResult drops the card's task id (WP-2 addendum) — wrap the
      // transport to capture it for this leg's result, same as notify.ts.
      const r = await baseCardFn(card, cardOpts);
      cardTaskId = r.taskId;
      return r;
    };
    const delivery = await deliverOperatorOutput({
      subject,
      body,
      destination: { conversation },
      opts: {
        ...(opts?.delivery ?? {}),
        // Pinned: the leg evaluated its gate against THIS channels block — the
        // demux's own channel checks must see the same view.
        loadConfigFn: async () => ({ channels: channelsRaw }),
        skillName: 'attention-card',
        quiet: true,
        cardFn,
      },
    });
    if (delivery.delivered === true) {
      return cardTaskId !== undefined ? { ok: true, taskId: cardTaskId } : { ok: true };
    }
    return { ok: false, reason: delivery.reason };
  } catch (err: any) {
    log('warn', 'attention', 'pwa card leg threw', { error: err?.message });
    return { ok: false, reason: 'send-failed' };
  }
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function clamp(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** The PowerShell toast script for (title, body). Exposed for the sync test —
 *  the payload is XML-escaped text inside a ToastText02 template, and the
 *  caller base64-encodes it as UTF-16LE for -EncodedCommand. */
export function buildToastScript(title: string, body: string): string {
  return [
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
    "$t = $xml.GetElementsByTagName('text')",
    `$null = $t.Item(0).AppendChild($xml.CreateTextNode('${xmlEscape(clamp(title, TOAST_TITLE_MAX))}'))`,
    `$null = $t.Item(1).AppendChild($xml.CreateTextNode('${xmlEscape(clamp(body, TOAST_BODY_MAX))}'))`,
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${TOAST_AUMID}').Show($toast)`,
  ].join('\n');
}

/** Raise one Windows toast. Never throws. */
export async function fireWindowsToast(title: string, body: string, opts?: AttentionOpts): Promise<ToastResult> {
  if (!toastEnabled()) return { ok: false, reason: 'disabled' };
  if (!title.trim() && !body.trim()) return { ok: false, reason: 'spawn-failed' };

  // WP-C6 branch: the local-notification leg is per-OS. Windows keeps the
  // PowerShell WinRT toast; macOS maps to osascript; Linux maps to notify-send.
  // Everywhere none of those can fire (an unsupported platform, or a spawn
  // failure on a POSIX desktop), the leg degrades LOUDLY to the log file plus
  // a local outbox file — never a missing feature silently (WB row: attention).
  const os = opts?.platformFn ? opts.platformFn() : platform();
  if (os === 'win32') return fireToastWindows(title, body, opts);
  if (os === 'darwin') {
    const escaped = (t: string) => t.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const script = `display notification "${escaped(clamp(body, TOAST_BODY_MAX))}" with title "${escaped(clamp(title, TOAST_TITLE_MAX))}"`;
    return fireToastPosix(title, body, opts, 'osascript', ['-e', script], `osascript notification failed`);
  }
  if (os === 'linux') {
    return fireToastPosix(title, body, opts, 'notify-send',
      [clamp(title, TOAST_TITLE_MAX), clamp(body, TOAST_BODY_MAX)], 'notify-send failed');
  }
  await loudDegradedToOutbox(title, body, `unsupported platform "${os}" — no local notification channel`, opts?.outboxDir);
  return { ok: false, reason: 'unsupported-platform' };
}

/** Loud-degraded floor (WP-C6): write the attention text to the local outbox
 *  and WARN to the log file. Never throws; the outbox write failing still
 *  leaves the warn in the log, so the degradation is never silent. */
async function loudDegradedToOutbox(title: string, body: string, detail: string, outboxDir?: string): Promise<void> {
  log('warn', 'attention', `local notification unavailable (${detail}) — degraded to the local outbox`, { title });
  try {
    const dir = outboxDir ?? join(paHome(), 'outbox');
    await mkdir(dir, { recursive: true });
    const safe = title.replace(/[^a-z0-9-_.]+/gi, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40) || 'attention';
    await writeFile(join(dir, `attention-${Date.now()}-${safe}.md`), `${title}\n\n${body}\n`, 'utf8');
  } catch (err: any) {
    log('warn', 'attention', 'degraded outbox write failed', { error: err?.message });
  }
}

async function fireToastWindows(title: string, body: string, opts?: AttentionOpts): Promise<ToastResult> {
  const script = buildToastScript(title, body);
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const execFn = opts?.execFn ?? spawn;

  return await new Promise<ToastResult>((resolve) => {
    let settled = false;
    const done = (r: ToastResult) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    try {
      const child = execFn(POWERSHELL_EXE, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded,
      ], { windowsHide: true, stdio: 'ignore' });
      const timer = setTimeout(() => {
        done({ ok: false, reason: 'timeout' });
        try { child.kill(); } catch { /* already gone */ }
      }, TOAST_TIMEOUT_MS);
      child.on('error', (err) => {
        clearTimeout(timer);
        log('warn', 'attention', 'toast spawn failed', { error: err.message });
        done({ ok: false, reason: 'no-powershell' });
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) done({ ok: true });
        else {
          log('warn', 'attention', 'toast script exited non-zero', { code });
          done({ ok: false, reason: 'spawn-failed' });
        }
      });
    } catch (err: any) {
      log('warn', 'attention', 'toast spawn threw', { error: err?.message });
      done({ ok: false, reason: 'spawn-failed' });
    }
  });
}

/** Fire one POSIX desktop notification (osascript / notify-send). Never throws;
 *  a spawn failure degrades LOUDLY to the log + outbox. */
async function fireToastPosix(title: string, body: string, opts: AttentionOpts | undefined,
  exe: string, args: string[], detail: string): Promise<ToastResult> {
  const execFn = opts?.execFn ?? spawn;
  return await new Promise<ToastResult>((resolve) => {
    let settled = false;
    const done = (r: ToastResult) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    const degrade = () => {
      loudDegradedToOutbox(title, body, detail, opts?.outboxDir).catch(() => {});
      done({ ok: false, reason: 'degraded-outbox' });
    };
    try {
      const child = execFn(exe, args, { windowsHide: true, stdio: 'ignore' });
      const timer = setTimeout(() => {
        done({ ok: false, reason: 'timeout' });
        try { child.kill(); } catch { /* already gone */ }
      }, TOAST_TIMEOUT_MS);
      child.on('error', (err) => {
        clearTimeout(timer);
        log('warn', 'attention', detail, { error: err.message });
        degrade();
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) done({ ok: true });
        else {
          log('warn', 'attention', `${exe} exited non-zero`, { code });
          degrade();
        }
      });
    } catch (err: any) {
      log('warn', 'attention', `${exe} spawn threw`, { error: err?.message });
      degrade();
    }
  });
}

/**
 * Fire Web Push to all active subscriptions. Never throws.
 */
export function derivePushTag(subject: string, opts?: AttentionOpts): string {
  if (opts?.pushTag) return opts.pushTag;
  const conv = /#c=([A-Za-z0-9_-]+)/.exec(opts?.pushUrl || '');
  if (conv) return 'pa-' + conv[1];
  let h = 5381;
  for (const ch of subject.trim().toLowerCase()) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return 'pa-' + h.toString(36);
}

export async function fireWebPush(subject: string, body: string, opts?: AttentionOpts): Promise<WebPushResult> {
  if (!webPushEnabled()) return { sent: 0, failed: 0, pruned: 0, reason: 'disabled' };
  try {
    const res = await dispatchWebPushToAll(subject, body, {
      storageDir: opts?.storageDir,
      fetchFn: opts?.fetchFn,
      url: opts?.pushUrl,
      tag: derivePushTag(subject, opts),
      ...(opts?.pushTenantId ? { tenantId: opts.pushTenantId } : {}),
    });
    return {
      sent: res.sent,
      failed: res.failed,
      pruned: res.pruned,
      reason: res.reason,
    };
  } catch (err: any) {
    log('warn', 'attention', 'web push dispatch threw', { error: err?.message });
    return { sent: 0, failed: 1, pruned: 0, reason: 'error' };
  }
}

/**
 * Fire attention legs for one event (Web Push enabled by default; the Windows
 * toast remains opt-in under PA_ATTENTION_ENABLED=1; the private Telegram ping
 * leg is DELETED — WP-06). Never throws.
 */
export async function notifyAttention(subject: string, body: string, opts?: AttentionOpts): Promise<AttentionResult> {
  const wantToast = opts?.toast !== false;
  const wantWebPush = opts?.webPush !== false;
  // One raw `channels:` read for the pwaCard channel gate. (The ping gate
  // died with the private mirror — WP-06.)
  const channelsRaw = await loadChannelsRaw(opts);
  const pwaCardArmed = pwaCardEnabled(opts, channelsRaw);
  const wantPwaCard = pwaCardArmed || pwaCardRelevant(opts, channelsRaw);
  // WP-06 TOMBSTONE: the ping leg is deleted; the result field stays
  // always-'disabled' for its remaining reader (see PingResult).
  const ping: PingResult = { sent: false, reason: 'disabled' };
  const [toast, webPush, pwaCard] = await Promise.all([
    wantToast ? fireWindowsToast(subject, body, opts) : Promise.resolve({ ok: false, reason: 'disabled' as const }),
    wantWebPush ? fireWebPush(subject, body, opts) : Promise.resolve({ sent: 0, failed: 0, pruned: 0, reason: 'disabled' as const }),
    wantPwaCard
      ? (pwaCardArmed ? firePwaCard(subject, body, opts, channelsRaw!) : Promise.resolve({ ok: false, reason: 'disabled' as const }))
      : Promise.resolve(undefined),
  ]);
  if (!opts?.quiet) {
    log('info', 'attention', 'result', {
      subject,
      toastOk: toast.ok,
      pingSent: ping.sent,
      toastReason: toast.reason,
      pingReason: ping.reason,
      webPushSent: webPush.sent,
      webPushFailed: webPush.failed,
      webPushPruned: webPush.pruned,
      webPushReason: webPush.reason,
      ...(pwaCard !== undefined ? { pwaCardOk: pwaCard.ok, pwaCardReason: pwaCard.reason } : {}),
    });
  }
  return pwaCard !== undefined ? { toast, ping, webPush, pwaCard } : { toast, ping, webPush };
}
