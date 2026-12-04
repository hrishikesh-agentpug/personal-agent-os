/**
 * Voice-inbox config (AI-201 WP-B): the `voice_inbox:` block of
 * `~/.pa/config.yaml` plus env overrides (§6).
 *
 * Required: `voice_inbox.inbox_topic` — the server refuses to start without
 * it, naming the key. Defaults: port 8787, session_ttl_hours 168 (7 days),
 * pairing_ttl_minutes 10, min_audio_bytes 8192 (AI-223 — a voice upload's
 * audio part under this size is rejected at POST /tasks with 400, no task
 * row, no event). The size/count cap knobs (max_upload_mb,
 * max_task_attachments, max_attachment_total_mb, max_text_chars) are
 * OPT-IN: unset, null, empty, or 0 all mean NO LIMIT (operator direction
 * 2026-09-13 — nothing is rejected or trimmed for size by default); an
 * explicit positive integer enforces exactly. Env wins over the file:
 * VOICE_INBOX_PORT, VOICE_INBOX_INBOX_TOPIC, VOICE_INBOX_MIN_AUDIO_BYTES.
 *
 * Also owns every runtime path under `~/.pa/voice-inbox/` (§1 layout) so the
 * server, tests and dev scripts resolve state from one place. `paHome()` is a
 * local copy of pa's paths.ts resolver (same PA_HOME contract) rather than an
 * import of the compiled pa/dist — this package's gates run in fresh
 * worktrees where pa/dist is not built.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { INSTANCE_ID_RE, normalizeOrigin } from '../relay/gateway-protocol.js';

/** `~/.pa`, honoring PA_HOME — the same contract pa's paths.ts implements. */
export function paHome(): string {
  return process.env.PA_HOME || join(homedir(), '.pa');
}

// --- Runtime state paths (§1: user runtime state lives under ~/.pa) ----------

export function voiceInboxDir(): string {
  return join(paHome(), 'voice-inbox');
}

export function ledgerPath(): string {
  return join(voiceInboxDir(), 'ledger.sqlite');
}

export function routeQueuePath(): string {
  return join(voiceInboxDir(), 'route-queue.jsonl');
}

/** The pwa-channel queue file (channel wave W2 WP-3): same line format, same
 * `<file>.lock` discipline, owned by the channel engine's drain. Writers
 * demux into it via bridge-writer.ts's appendRouteEntry — this path helper
 * stays twin-spelled with pa's ROUTE_QUEUE_PWA_FILENAME (config.ts keeps its
 * module-top-level pa-free doctrine). */
export function routeQueuePwaPath(): string {
  return join(voiceInboxDir(), 'route-queue-pwa.jsonl');
}

export function pairingCodesPath(): string {
  return join(voiceInboxDir(), 'pairing-codes.json');
}

export function answersDir(): string {
  return join(voiceInboxDir(), 'answers');
}

export function filesDir(): string {
  return join(voiceInboxDir(), 'files');
}

/** Web Push subscriptions — SHARED with pa/src/lib/web-push.ts, which reads
 * and writes this exact same file (`~/.pa/voice-inbox/push-subscriptions.json`).
 * See web-push-store.ts's module doc for the compatibility contract. */
export function pushSubscriptionsPath(): string {
  return join(voiceInboxDir(), 'push-subscriptions.json');
}

/** VAPID key pair — SHARED with pa/src/lib/web-push.ts's `getOrCreateVapidKeys`
 * (`~/.pa/voice-inbox/vapid.json`); see web-push-store.ts's module doc. */
export function vapidKeysPath(): string {
  return join(voiceInboxDir(), 'vapid.json');
}

/** JSONL request log (one line per HTTP request; redacted path; 5MB rotation). */
export function requestLogPath(): string {
  return join(voiceInboxDir(), 'logs', 'requests.log');
}

/** W4: JSONL command-audit log — one line per /api/v1/commands POST that
 * reached a command decision (spec §1.7; the command-semantic record on top
 * of requests.log's HTTP lines). Unbounded append-only v1 — rotation is a
 * declared-maintenance-job decision, deferred (D-audit-file-growth). */
export function commandAuditLogPath(): string {
  return join(voiceInboxDir(), 'logs', 'command-audit.jsonl');
}

/** Topic-name registry is shared bot state, not voice-inbox state. */
export function topicNamesPath(): string {
  return join(paHome(), 'telegram-topic-names.json');
}

// --- Config block ------------------------------------------------------------

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Cloud-gateway contract 2: one EC P-256 pass-verification key
 * (`voice_inbox.gateway.pass_keys`), the public halves only — the gateway
 * Worker holds the signing key, this machine only ever verifies. */
export interface GatewayPassKey {
  kid: string;
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

/** Cloud-gateway contract 2 (`voice_inbox.gateway`): this instance's entry
 * in the gateway directory. `url` is the gateway's own origin (the pass
 * `iss`); `instanceId` is the pass audience; `passKeys` verify passes at
 * POST /api/v1/auth/pass. Origins are normalized (trailing slash and case
 * stripped). Optional block: absent ⇒ every gateway surface disabled —
 * zero upgrade change. There is NO `owner` key (DP-5c): the owner link
 * lives only in the gateway's enrol index, written from the personal home;
 * a leftover `owner:` line is an unknown key — inert. */
export interface GatewayConfig {
  url: string;
  instanceId: string;
  label: string;
  directOrigin: string;
  relayOrigin?: string;
  passKeys: ReadonlyArray<GatewayPassKey>;
  publish: boolean;
}

export interface VoiceInboxConfig {
  /** TCP port; binds 127.0.0.1 only (§6). */
  port: number;
  /** REQUIRED `<chatId>_<threadId>` key of the inbox topic (§6/§7). */
  inboxTopic: string;
  /** Multipart/attachment per-file upload cap, MB. Optional cap knob:
   * unset/0 = no limit (default); an explicit value enforces (1..1024). */
  maxUploadMb?: number;
  /** Bearer session TTL, hours (§6: 168 = 7 days). */
  sessionTtlHours: number;
  /** Pairing code TTL, minutes (§6: 10). */
  pairingTtlMinutes: number;
  /** AI-223: an audio upload part under this many bytes is rejected at
   * POST /tasks (400, no task row, no event) rather than being transcribed.
   * NOT a size cap — it stays defaulted (and stays disable-able via an
   * explicit 0) while the cap knobs around it went opt-in. Optional so an
   * existing hand-built `VoiceInboxConfig` test fixture that predates this
   * field keeps compiling unmodified — `loadConfig()` always populates a
   * real value, and the one runtime reader (routes.ts) falls back to
   * `CONFIG_DEFAULTS.minAudioBytes` when a fixture omits it. */
  minAudioBytes?: number;
  /** Task attachments: max count per POST /tasks. Optional cap knob:
   * unset/0 = no limit (default); an explicit value enforces (1..100). */
  maxTaskAttachments?: number;
  /** Task attachments: max TOTAL bytes across all files parts, MB. Optional
   * cap knob: unset/0 = no limit (default); an explicit value enforces
   * (1..1024). */
  maxAttachmentTotalMb?: number;
  /** Typed text cap, chars, on POST /tasks (both JSON and multipart text
   * parts). Optional cap knob: unset/0 = no limit (default); an explicit
   * value enforces (1..1_000_000). Replaces the old hardcoded 4000. */
  maxTextChars?: number;
  /** AI-246: shared secret the screencast bridge sends as Bearer on the frame
   * ingest (POST /api/v1/live/:taskId/frame) and clear (DELETE
   * /api/v1/live/:taskId) routes — PA injects the same value into the worker
   * env as PA_SCREENCAST_INGEST_TOKEN. Optional: unset = screencast disabled
   * (the ingest/clear routes answer 503). Env override
   * VOICE_INBOX_SCREENCAST_INGEST_TOKEN. */
  screencastIngestToken?: string;
  /** AI-246: live-frame freshness window, seconds (default 30; 5..300).
   * Optional for the same fixture-compat reason as minAudioBytes —
   * loadConfig always populates it. */
  screencastFrameTtlSeconds?: number;
  /** AI-246: per-frame byte cap on ingest (default 512*1024; 64KB..2MB).
   * Same optional-for-fixtures contract as screencastFrameTtlSeconds. */
  screencastMaxFrameBytes?: number;
  /** AI-246 v2: operator input injection (the intervention half) — an
   * in-memory per-task command queue the bridge long-polls. Optional same
   * as above; `false` disables BOTH input endpoints (POST 503, GET 503)
   * while the watch-only frame path keeps working. Default true. */
  screencastInputEnabled?: boolean;
  /** AI-246 v2: per-task queued-command cap (default 64; 1..4096). Overflow
   * drops the OLDEST command — the queue never rejects for fullness. */
  screencastInputMaxQueue?: number;
  /** AI-246 v2: `type`-command text cap, chars (default 4096; 1..65536). */
  screencastInputMaxText?: number;
  /** AI-246 v2: `navigate`-command url cap, chars (default 2048; 1..65536). */
  screencastInputMaxUrl?: number;
  /** AI-246 v2: max POSTed commands per task inside a sliding 1 s window
   * (default 20; 1..1000); over-budget POSTs answer 413. */
  screencastInputRatePerSec?: number;
  /** WP-8 (2026-09-22): an awaiting-decision signal (pending input request,
   * parked awaiting_input member, stored next_action) older than this many
   * ms reads Waiting, not Needs You — a parked ask never outranks fresh
   * ready/work rows. Optional for fixture compat like the screencast knobs;
   * loadConfig always populates it; the status derivation falls back to
   * NEEDS_YOU_STALE_MS (24 h) when a fixture omits it. Env override
   * VOICE_INBOX_NEEDS_YOU_STALE_MS. */
  needsYouStaleMs?: number;
  /** AI-431 (`voice_inbox.steer_resume`): Redirect-now on a resumable
   *  same-CLI session stops and resumes the captured session instead of
   *  cancelling it (gate: decideSteerResume; foreign-CLI heads downgrade to
   *  queue). Default TRUE since follow-ups v2 (2026-11-15): a redirect
   *  continues the same CLI thread; `false` restores the cancel arm.
   *  Optional for fixture compat; loadConfig always populates it. Twin: pa
   *  voice-inbox-routing-config.ts — ONE reader each, pwa-only consumer,
   *  no python twin. */
  steerResume?: boolean;
  /** Follow-ups v2 (`voice_inbox.followups_undo_seconds`): the undo window of
   *  an AUTOMATIC redirect (1..120, default 10). */
  followupsUndoSeconds?: number;
  /** Follow-ups v2 (`voice_inbox.followups_decide_seconds`): the whole budget
   *  for the routing brain to decide what a message is (TypeSafe, then the
   *  cheapest model, then Groq), before it waits as After this (10..180,
   *  default 30). */
  followupsDecideSeconds?: number;
  /** Follow-ups v2 (`voice_inbox.followups_answer_seconds`): the budget for
   *  writing an Ask answer (the cheapest model, then Groq), before the plain
   *  progress-log answer (15..300, default 60). */
  followupsAnswerSeconds?: number;
  /** Conversation Notes + Ask side thread tuning (the `thread_notes_*` keys;
   *  the feature itself is always on). Keys and defaults: CONTRACTS.md
   *  "Conversation notes and Ask side thread". Optional for fixture compat;
   *  loadConfig always populates them. */
  /** `thread_notes_quiet_seconds`: quiet period before a refresh (5..600, default 45). */
  threadNotesQuietSeconds?: number;
  /** `thread_notes_daily_calls`: model calls per UTC day for refreshes (0..5000, default 400). */
  threadNotesDailyCalls?: number;
  /** `thread_notes_answer_seconds`: budget for one thread Ask answer (10..120, default 30). */
  threadNotesAnswerSeconds?: number;
  /** `thread_notes_history_max_chars`: ceiling of the history an Ask reads (20000..3000000, default 800000). */
  threadNotesHistoryMaxChars?: number;
  /** `thread_notes_groq_fallback`: allow the Groq rung for notes and Asks (default false). */
  threadNotesGroqFallback?: boolean;
  /** `thread_notes_spoken_save`: "save this to notes" said in a turn becomes an operator note (default true). */
  threadNotesSpokenSave?: boolean;
  /** `ask_reader_seconds`: whole time per reader ask (30..900, default 300). */
  askReaderSeconds?: number;
  /** `ask_reader_rounds`: the reader's --max-turns (4..100, default 24). */
  askReaderRounds?: number;
  /** `ask_reader_max_cents`: US cents per reader call (5..1000, default 100). */
  askReaderMaxCents?: number;
  /** `ask_reader_concurrency`: reader processes server-wide (1..8, default 3). */
  askReaderConcurrency?: number;
  /** `ask_reader_evidence_mb`: evidence folder ceiling (4..512, default 64). */
  askReaderEvidenceMb?: number;
  /** Relay speed RS2 (`voice_inbox.conditional_get`): 200 JSON GET responses
   *  carry a weak ETag and answer 304 to a matching If-None-Match. Default
   *  true; false = no ETag, never 304 (the rollback). Optional for fixture
   *  compat; loadConfig always populates it. */
  conditionalGet?: boolean;
  /** Telegram-elimination WP-01 (`voice_inbox.sso.redirect_origins`): the
   *  exact-match allowlist of full origins (scheme + host + port) a Google
   *  SSO sign-in may be launched from — the Host header of
   *  GET /api/v1/auth/sso/google/start must match one, and the matched origin
   *  builds the OAuth redirect_uri. Origins are CONFIG-DRIVEN: adding a
   *  tailscale/custom-domain origin later is a list edit + a Google Console
   *  redirect-URI row, never a code change. Optional: an absent `sso` block
   *  (or an absent key) leaves this undefined ⇒ every SSO surface disabled —
   *  zero upgrade change. */
  ssoRedirectOrigins?: string[];
  /** Telegram-elimination WP-01 (`voice_inbox.sso.allowlist`): who may sign
   *  in — emails stored LOWERCASED, each with the role ('operator' | 'member')
   *  its SSO tenant gets. An EMPTY array is valid config: the server starts
   *  and every login is refused at callback time (fail closed). Optional: an
   *  absent `sso` block leaves this undefined, treated the same as empty. */
  ssoAllowlist?: ReadonlyArray<{ email: string; role: 'operator' | 'member' }>;
  /** Cloud-gateway contract 2 (`voice_inbox.gateway`): the gateway-door
   * block. Optional — absent ⇒ the pass door answers 404 and /auth/options
   * reports nulls (zero upgrade change). */
  gateway?: GatewayConfig;
}

export const CONFIG_DEFAULTS: Required<
  Pick<VoiceInboxConfig, 'port' | 'sessionTtlHours' | 'pairingTtlMinutes' | 'minAudioBytes' | 'screencastFrameTtlSeconds' | 'screencastMaxFrameBytes' | 'screencastInputEnabled' | 'screencastInputMaxQueue' | 'screencastInputMaxText' | 'screencastInputMaxUrl' | 'screencastInputRatePerSec' | 'needsYouStaleMs' | 'followupsUndoSeconds' | 'followupsDecideSeconds' | 'followupsAnswerSeconds'>
> = {
  port: 8787,
  sessionTtlHours: 168,
  pairingTtlMinutes: 10,
  minAudioBytes: 8192,
  screencastFrameTtlSeconds: 30,
  screencastMaxFrameBytes: 512 * 1024,
  screencastInputEnabled: true,
  screencastInputMaxQueue: 64,
  screencastInputMaxText: 4096,
  screencastInputMaxUrl: 2048,
  screencastInputRatePerSec: 20,
  needsYouStaleMs: 24 * 60 * 60 * 1000,
  followupsUndoSeconds: 10,
  followupsDecideSeconds: 30,
  followupsAnswerSeconds: 60,
};

function intField(
  block: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = block[key];
  if (raw === undefined) return fallback;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(
      `config error: voice_inbox.${key} must be an integer ${min}..${max}, got ${JSON.stringify(raw)}`
    );
  }
  return n;
}

/**
 * AI-246 v2 input knobs: DEFENSIVE variant of intField — a malformed value
 * (non-numeric) is IGNORED in favor of the fallback, and an in-shape but
 * out-of-range value is CLAMPED into min..max, rather than throwing. The
 * input endpoints must survive a hand-edited config file: a fat-fingered
 * bound can never keep the whole server down.
 */
function clampedIntField(
  block: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = block[key];
  if (raw === undefined || raw === null) return fallback;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

/** Same defensive contract as clampedIntField, for booleans: accepts real
 * booleans plus the usual string spellings; anything else falls back. */
function boolField(
  block: Record<string, unknown>,
  key: string,
  fallback: boolean
): boolean {
  const raw = block[key];
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  return fallback;
}

/**
 * Optional cap knob (2026-09-13 uncapped-create): absent, null, an empty or
 * whitespace-only string, or an explicit 0 all resolve to undefined = NO
 * LIMIT — never a zero limit. An explicit integer in min..max enforces
 * exactly. Anything else throws ConfigError with the same message shape as
 * intField. The 0 check comes BEFORE the range check so "explicit off" works
 * even when min > 0.
 */
function capField(
  block: Record<string, unknown>,
  key: string,
  min: number,
  max: number
): number | undefined {
  const raw = block[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string' && raw.trim() === '') return undefined;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (Number.isInteger(n) && n === 0) return undefined;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(
      `config error: voice_inbox.${key} must be an integer ${min}..${max}, got ${JSON.stringify(raw)}`
    );
  }
  return n;
}

/**
 * Load and validate the `voice_inbox:` config block. Throws ConfigError,
 * naming the key, when `inbox_topic` is missing (neither the config file nor
 * VOICE_INBOX_INBOX_TOPIC supplies it) or any value is out of range. A
 * missing config file behaves like an empty block — the required-key error is
 * the same.
 */
export function loadConfig(
  configFilePath: string = join(paHome(), 'config.yaml'),
  env: NodeJS.ProcessEnv = process.env
): VoiceInboxConfig {
  let block: Record<string, unknown> = {};
  let raw: string | undefined;
  try {
    raw = readFileSync(configFilePath, 'utf8');
  } catch {
    raw = undefined; // absent file → empty block; the required-key check below reports it
  }
  if (raw !== undefined) {
    let parsed: unknown;
    try {
      parsed = parseYaml(raw);
    } catch (e) {
      throw new ConfigError(
        `config error: ${configFilePath} is not valid YAML: ${e instanceof Error ? e.message : String(e)}`
      );
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const candidate = (parsed as Record<string, unknown>)['voice_inbox'];
      if (candidate !== undefined && candidate !== null) {
        if (typeof candidate !== 'object' || Array.isArray(candidate)) {
          throw new ConfigError('config error: voice_inbox must be a mapping block');
        }
        block = candidate as Record<string, unknown>;
      }
    }
  }

  // Env overrides win over the file (§6).
  const envPort = env.VOICE_INBOX_PORT?.trim();
  const envTopic = env.VOICE_INBOX_INBOX_TOPIC?.trim();
  const envMinAudioBytes = env.VOICE_INBOX_MIN_AUDIO_BYTES?.trim();
  const envIngestToken = env.VOICE_INBOX_SCREENCAST_INGEST_TOKEN?.trim();
  const envInputEnabled = env.VOICE_INBOX_SCREENCAST_INPUT_ENABLED?.trim();
  const envInputMaxQueue = env.VOICE_INBOX_SCREENCAST_INPUT_MAX_QUEUE?.trim();
  const envInputMaxText = env.VOICE_INBOX_SCREENCAST_INPUT_MAX_TEXT?.trim();
  const envInputMaxUrl = env.VOICE_INBOX_SCREENCAST_INPUT_MAX_URL?.trim();
  const envInputRate = env.VOICE_INBOX_SCREENCAST_INPUT_RATE_PER_SEC?.trim();
  const envNeedsYouStale = env.VOICE_INBOX_NEEDS_YOU_STALE_MS?.trim();

  const port = envPort
    ? intField({ port: envPort }, 'port', CONFIG_DEFAULTS.port, 1, 65535)
    : intField(block, 'port', CONFIG_DEFAULTS.port, 1, 65535);

  const inboxTopic = envTopic || (typeof block['inbox_topic'] === 'string' ? (block['inbox_topic'] as string).trim() : '');
  if (!inboxTopic) {
    throw new ConfigError(
      'config error: voice_inbox.inbox_topic is required — set it to the inbox topic key ' +
        '"<chatId>_<threadId>" in ~/.pa/config.yaml (or env VOICE_INBOX_INBOX_TOPIC); the server refuses to start without it'
    );
  }
  if (!/^-?\d+_\d+$/.test(inboxTopic)) {
    throw new ConfigError(
      `config error: voice_inbox.inbox_topic must look like "<chatId>_<threadId>", got "${inboxTopic}"`
    );
  }

  // AI-246: the ingest token is a plain shared secret (not a cap/int knob) —
  // env wins, then the yaml key; an absent/blank/non-string value leaves it
  // unset, which disables the screencast routes (503).
  const fileIngestToken = block['screencast_ingest_token'];
  const screencastIngestToken =
    envIngestToken !== undefined && envIngestToken !== ''
      ? envIngestToken
      : typeof fileIngestToken === 'string' && fileIngestToken.trim() !== ''
        ? fileIngestToken.trim()
        : undefined;

  // Telegram-elimination WP-01: the `voice_inbox.sso` mapping block. Absent
  // (or null) ⇒ both fields stay undefined ⇒ every SSO surface disabled
  // (zero upgrade change). Malformed shapes throw ConfigError NAMING the
  // offending key — an SSO misconfiguration must never silently disable the
  // feature or half-enable it.
  const ssoRaw = block['sso'];
  let ssoRedirectOrigins: string[] | undefined;
  let ssoAllowlist: ReadonlyArray<{ email: string; role: 'operator' | 'member' }> | undefined;
  if (ssoRaw !== undefined && ssoRaw !== null) {
    if (typeof ssoRaw !== 'object' || Array.isArray(ssoRaw)) {
      throw new ConfigError('config error: voice_inbox.sso must be a mapping block');
    }
    const sso = ssoRaw as Record<string, unknown>;
    const originsRaw = sso['redirect_origins'];
    if (originsRaw !== undefined && originsRaw !== null) {
      if (
        !Array.isArray(originsRaw) ||
        originsRaw.some((o) => typeof o !== 'string' || (o as string).trim() === '')
      ) {
        throw new ConfigError(
          `config error: voice_inbox.sso.redirect_origins must be an array of non-empty origin strings, got ${JSON.stringify(originsRaw)}`
        );
      }
      ssoRedirectOrigins = (originsRaw as string[]).map((o) => o.trim());
    }
    const allowRaw = sso['allowlist'];
    if (allowRaw !== undefined && allowRaw !== null) {
      if (!Array.isArray(allowRaw)) {
        throw new ConfigError(
          `config error: voice_inbox.sso.allowlist must be an array of {email, role} mappings, got ${JSON.stringify(allowRaw)}`
        );
      }
      const seen = new Set<string>();
      const list: Array<{ email: string; role: 'operator' | 'member' }> = [];
      for (const entry of allowRaw) {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new ConfigError(
            `config error: voice_inbox.sso.allowlist entries must be mappings carrying email + role, got ${JSON.stringify(entry)}`
          );
        }
        const email = (entry as Record<string, unknown>)['email'];
        const role = (entry as Record<string, unknown>)['role'];
        if (typeof email !== 'string' || email.trim() === '') {
          throw new ConfigError(
            `config error: voice_inbox.sso.allowlist entries must carry a non-empty email, got ${JSON.stringify(entry)}`
          );
        }
        if (role !== 'operator' && role !== 'member') {
          throw new ConfigError(
            `config error: voice_inbox.sso.allowlist entries must carry role 'operator' or 'member', got ${JSON.stringify(entry)}`
          );
        }
        const lowered = email.trim().toLowerCase();
        if (seen.has(lowered)) {
          throw new ConfigError(
            `config error: voice_inbox.sso.allowlist carries the duplicate email "${lowered}" (emails are matched case-insensitively)`
          );
        }
        seen.add(lowered);
        list.push({ email: lowered, role });
      }
      ssoAllowlist = list;
    }
  }

  // Cloud-gateway contract 2: the `voice_inbox.gateway` mapping block.
  // Absent (or null) ⇒ `gateway` stays undefined ⇒ every gateway surface
  // disabled (zero upgrade change). Malformed shapes throw ConfigError
  // NAMING `voice_inbox.gateway.<key>` — a gateway misconfiguration must
  // never silently half-enable the door. Unknown keys inside the block are
  // ignored (the `sso` block precedent) — which is exactly what makes a
  // leftover `owner:` line inert (DP-5c: the owner link is enrol-index-only,
  // never instance config).
  const gwRaw = block['gateway'];
  let gateway: GatewayConfig | undefined;
  if (gwRaw !== undefined && gwRaw !== null) {
    if (typeof gwRaw !== 'object' || Array.isArray(gwRaw)) {
      throw new ConfigError('config error: voice_inbox.gateway must be a mapping block');
    }
    const gw = gwRaw as Record<string, unknown>;
    const gwOrigin = (key: string, required: boolean): string => {
      const raw = gw[key];
      if ((raw === undefined || raw === null) && !required) return '';
      const normalized = normalizeOrigin(raw);
      if (normalized === null) {
        throw new ConfigError(
          `config error: voice_inbox.gateway.${key} must be an https origin (http only for 127.0.0.1 or localhost), no path — got ${JSON.stringify(raw)}`
        );
      }
      return normalized;
    };
    const url = gwOrigin('url', true);
    const directOrigin = gwOrigin('direct_origin', true);
    const relayOriginRaw = gw['relay_origin'];
    const relayOrigin = relayOriginRaw === undefined || relayOriginRaw === null ? undefined : gwOrigin('relay_origin', true);
    if (directOrigin === url) {
      throw new ConfigError(
        `config error: voice_inbox.gateway.direct_origin must differ from voice_inbox.gateway.url (both normalized to ${url})`
      );
    }
    if (relayOrigin !== undefined && (relayOrigin === url || relayOrigin === directOrigin)) {
      throw new ConfigError(
        `config error: voice_inbox.gateway.relay_origin must differ from voice_inbox.gateway.url and voice_inbox.gateway.direct_origin`
      );
    }
    const instanceIdRaw = gw['instance_id'];
    if (typeof instanceIdRaw !== 'string' || !INSTANCE_ID_RE.test(instanceIdRaw)) {
      throw new ConfigError(
        `config error: voice_inbox.gateway.instance_id must match /^[a-z0-9][a-z0-9-]{2,31}$/, got ${JSON.stringify(instanceIdRaw)}`
      );
    }
    const labelRaw = gw['label'];
    const label =
      typeof labelRaw === 'string'
        ? labelRaw
        : '';
    if (label.length < 1 || label.length > 40 || /[\u0000-\u001f\u007f]/.test(label)) {
      throw new ConfigError(
        `config error: voice_inbox.gateway.label must be 1..40 characters without control characters, got ${JSON.stringify(labelRaw)}`
      );
    }
    const keysRaw = gw['pass_keys'];
    if (!Array.isArray(keysRaw) || keysRaw.length < 1 || keysRaw.length > 4) {
      throw new ConfigError(
        `config error: voice_inbox.gateway.pass_keys must be an array of 1..4 EC P-256 public JWKs, got ${JSON.stringify(keysRaw)}`
      );
    }
    const seenKids = new Set<string>();
    const passKeys: GatewayPassKey[] = [];
    for (const entry of keysRaw) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new ConfigError(
          `config error: voice_inbox.gateway.pass_keys entries must be {kid, kty, crv, x, y} mappings, got ${JSON.stringify(entry)}`
        );
      }
      const e = entry as Record<string, unknown>;
      // Exactly the five contract-2 fields (RECHECK-1: the same exact-keys
      // strictness validateDescriptor applies to descriptor grants) — an
      // extra key is a typo, never a feature.
      const entryKeys = Object.keys(e);
      if (
        entryKeys.length !== 5 ||
        !['kid', 'kty', 'crv', 'x', 'y'].every((k) => entryKeys.includes(k))
      ) {
        throw new ConfigError(
          `config error: voice_inbox.gateway.pass_keys entries must be exactly {kid, kty, crv, x, y} mappings, got ${JSON.stringify(entry)}`
        );
      }
      const kid = e['kid'];
      const x = e['x'];
      const y = e['y'];
      if (
        typeof kid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(kid) ||
        e['kty'] !== 'EC' || e['crv'] !== 'P-256' ||
        typeof x !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(x) ||
        typeof y !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(y)
      ) {
        throw new ConfigError(
          `config error: voice_inbox.gateway.pass_keys entries must carry kid (1..64 url-safe chars), kty 'EC', crv 'P-256' and 43-char b64url x/y coordinates, got ${JSON.stringify(entry)}`
        );
      }
      if (seenKids.has(kid)) {
        throw new ConfigError(
          `config error: voice_inbox.gateway.pass_keys carries the duplicate kid "${kid}"`
        );
      }
      seenKids.add(kid);
      passKeys.push({ kid, kty: 'EC', crv: 'P-256', x, y });
    }
    gateway = {
      url,
      instanceId: instanceIdRaw,
      label,
      directOrigin,
      relayOrigin,
      passKeys,
      publish: boolField(gw, 'publish', true),
    };
  }

  return {
    port,
    inboxTopic,
    maxUploadMb: capField(block, 'max_upload_mb', 1, 1024),
    sessionTtlHours: intField(block, 'session_ttl_hours', CONFIG_DEFAULTS.sessionTtlHours, 1, 24 * 365),
    pairingTtlMinutes: intField(block, 'pairing_ttl_minutes', CONFIG_DEFAULTS.pairingTtlMinutes, 1, 60 * 24),
    minAudioBytes: envMinAudioBytes
      ? intField({ min_audio_bytes: envMinAudioBytes }, 'min_audio_bytes', CONFIG_DEFAULTS.minAudioBytes, 0, 100_000_000)
      : intField(block, 'min_audio_bytes', CONFIG_DEFAULTS.minAudioBytes, 0, 100_000_000),
    maxTaskAttachments: capField(block, 'max_task_attachments', 1, 100),
    maxAttachmentTotalMb: capField(block, 'max_attachment_total_mb', 1, 1024),
    maxTextChars: capField(block, 'max_text_chars', 1, 1_000_000),
    screencastIngestToken,
    screencastFrameTtlSeconds: intField(block, 'screencast_frame_ttl_seconds', CONFIG_DEFAULTS.screencastFrameTtlSeconds, 5, 300),
    screencastMaxFrameBytes: intField(block, 'screencast_max_frame_bytes', CONFIG_DEFAULTS.screencastMaxFrameBytes, 64 * 1024, 2 * 1024 * 1024),
    // AI-246 v2 input knobs: env wins (parsed through the same tolerant
    // helpers), then the yaml key; malformed → default, out-of-range →
    // clamped. An empty-string env behaves like an absent one (the tolerant
    // parse falls back either way).
    screencastInputEnabled: boolField(
      envInputEnabled !== undefined && envInputEnabled !== '' ? { screencast_input_enabled: envInputEnabled } : block,
      'screencast_input_enabled',
      CONFIG_DEFAULTS.screencastInputEnabled
    ),
    screencastInputMaxQueue: clampedIntField(
      envInputMaxQueue !== undefined && envInputMaxQueue !== '' ? { screencast_input_max_queue: envInputMaxQueue } : block,
      'screencast_input_max_queue',
      CONFIG_DEFAULTS.screencastInputMaxQueue,
      1,
      4096
    ),
    screencastInputMaxText: clampedIntField(
      envInputMaxText !== undefined && envInputMaxText !== '' ? { screencast_input_max_text: envInputMaxText } : block,
      'screencast_input_max_text',
      CONFIG_DEFAULTS.screencastInputMaxText,
      1,
      65_536
    ),
    screencastInputMaxUrl: clampedIntField(
      envInputMaxUrl !== undefined && envInputMaxUrl !== '' ? { screencast_input_max_url: envInputMaxUrl } : block,
      'screencast_input_max_url',
      CONFIG_DEFAULTS.screencastInputMaxUrl,
      1,
      65_536
    ),
    screencastInputRatePerSec: clampedIntField(
      envInputRate !== undefined && envInputRate !== '' ? { screencast_input_rate_per_sec: envInputRate } : block,
      'screencast_input_rate_per_sec',
      CONFIG_DEFAULTS.screencastInputRatePerSec,
      1,
      1000
    ),
    // WP-8: the needs-you decay window — env wins, then the yaml key;
    // malformed → default, out-of-range → clamped (same defensive contract as
    // the screencast input knobs; 1 min .. 30 days).
    needsYouStaleMs: clampedIntField(
      envNeedsYouStale !== undefined && envNeedsYouStale !== '' ? { needs_you_stale_ms: envNeedsYouStale } : block,
      'needs_you_stale_ms',
      CONFIG_DEFAULTS.needsYouStaleMs,
      60_000,
      30 * 24 * 60 * 60 * 1000
    ),
    steerResume: boolField(block, 'steer_resume', true),
    followupsUndoSeconds: clampedIntField(block, 'followups_undo_seconds', CONFIG_DEFAULTS.followupsUndoSeconds, 1, 120),
    followupsDecideSeconds: clampedIntField(block, 'followups_decide_seconds', CONFIG_DEFAULTS.followupsDecideSeconds, 10, 180),
    followupsAnswerSeconds: clampedIntField(block, 'followups_answer_seconds', CONFIG_DEFAULTS.followupsAnswerSeconds, 15, 300),
    threadNotesQuietSeconds: clampedIntField(block, 'thread_notes_quiet_seconds', 45, 5, 600),
    threadNotesDailyCalls: clampedIntField(block, 'thread_notes_daily_calls', 400, 0, 5000),
    threadNotesAnswerSeconds: clampedIntField(block, 'thread_notes_answer_seconds', 30, 10, 120),
    threadNotesHistoryMaxChars: clampedIntField(block, 'thread_notes_history_max_chars', 800000, 20000, 3000000),
    threadNotesGroqFallback: boolField(block, 'thread_notes_groq_fallback', false),
    threadNotesSpokenSave: boolField(block, 'thread_notes_spoken_save', true),
    askReaderSeconds: clampedIntField(block, 'ask_reader_seconds', 300, 30, 900),
    askReaderRounds: clampedIntField(block, 'ask_reader_rounds', 24, 4, 100),
    askReaderMaxCents: clampedIntField(block, 'ask_reader_max_cents', 100, 5, 1000),
    askReaderConcurrency: clampedIntField(block, 'ask_reader_concurrency', 3, 1, 8),
    askReaderEvidenceMb: clampedIntField(block, 'ask_reader_evidence_mb', 64, 4, 512),
    conditionalGet: boolField(block, 'conditional_get', true),
    ssoRedirectOrigins,
    ssoAllowlist,
    gateway,
  };
}

/** Split a `<chatId>_<threadId>` topic key, validating both halves. */
export function splitTopicKey(key: string): { chatId: number; threadId: number } | undefined {
  const match = /^(-?\d+)_(\d+)$/.exec(key);
  if (!match) return undefined;
  return { chatId: Number(match[1]), threadId: Number(match[2]) };
}
