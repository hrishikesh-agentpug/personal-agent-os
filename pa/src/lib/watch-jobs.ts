/**
 * Async job watcher (AI-170).
 *
 * v1 exposes a CLOSED, read-only check vocabulary — file_exists, file_gone,
 * file_newer_than, file_contains, process_gone — and nothing else. No shell,
 * no network, no arbitrary command. This is deliberate: a `watch_job` is
 * ARMED by LLM output (the bot's `watch_job` PA_META action) and then fires
 * unattended on a recurring 60s tick with no further human review. Any
 * check richer than "read a stat/line/pid and compare" would let a single
 * prompt-injected instruction arm a PERSISTENT recurring action — the same
 * failure class as an undeclared hidden timer, but attacker-controlled
 * instead of merely undeclared. Extending the vocabulary is a deliberate,
 * reviewed change, never an LLM-supplied parameter.
 *
 * `process_gone` accepts pid recycling as a known limitation (intent D10):
 * the OS can reassign a pid to an unrelated process between checks, which
 * would read as "still running" (false not-met) or, in the rarer case,
 * "no longer running" for the wrong process. This is bounded by the watch's
 * own deadline — a stale watch terminals (expired or force-terminaled)
 * within days, not indefinitely — and is judged an acceptable v1 trade-off
 * rather than a defect to fix here.
 *
 * All time in this module arrives as an injected `now` parameter, never
 * read from the clock internally. This file sits OUTSIDE the
 * `pa/src/lib/maintenance/` timer-inventory exemption (see
 * pa/tests/timer-inventory.test.ts), so it must never contain a periodic-timer
 * primitive, a `next<X>At`-shaped identifier, or a live-clock deadline
 * comparison — the tick engine (`runWatchTick`) is driven only by the
 * declared `watch-jobs-runner` maintenance job, which supplies `now` from its
 * own context.
 */

import { randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { open, stat } from 'fs/promises';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'path';
import fs from 'fs-extra';
import lockfile from 'proper-lockfile';
import { paHome } from '../paths.js';
import { repoRootFromModule } from './git-root.js';
import { resolvePythonCommand } from './python.js';
import { safeLockOptions } from './safe-lock.js';
import { writeJsonAtomic } from './atomic-write.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';
import { notifyUser } from './notify.js';
import { appendTopicEvent } from './topic-events.js';
import { areProcessesAlive } from '../process-tree.js';
import { withBoundedQueue } from './stall.js';
import { isBuildTier, classifyDeferralShape, BUILD_TIER_DEFERRAL_REFUSAL } from './build-tier-deferral.js';

// WP-J (2026-11-05): the ambiguous-deferral violation writer rides this
// module's re-export so channel-engine's ONE watch seam import stays the
// whitelist surface for it — the writer itself lives in build-tier-deferral.ts.
export { logAmbiguousDeferral } from './build-tier-deferral.js';

// ---------------------------------------------------------------------------
// Types (SPEC §2.1 — frozen, copied verbatim)
// ---------------------------------------------------------------------------

export type WatchCheckType =
  | 'file_exists'
  | 'file_gone'
  | 'file_newer_than'
  | 'file_contains'
  | 'process_gone';

/** Normalized check. Only the fields relevant to `type` are ever set. */
export interface WatchCheck {
  type: WatchCheckType;
  /** Absolute, path.resolve()d. file_exists | file_gone | file_newer_than | file_contains. */
  path?: string;
  /** file_contains only. Compiled with `new RegExp(pattern)` — no flags. */
  pattern?: string;
  /** file_newer_than only. Defaults to registration time at validation. */
  sinceIso?: string;
  /** process_gone only. Positive integer. */
  pid?: number;
}

export interface WatchSource {
  kind: 'pa_meta' | 'cli';
  /** Telegram chat id as a string (may be negative). Required, non-empty. */
  chatId: string;
  /** Forum thread id; 0 = the general topic. */
  threadId: number;
  /** Always null in v1 — see SPEC §1 C3. */
  refId: string | null;
  /** The conversation task that REGISTERED this watch (`vi-<12 hex>`), so a
   *  completion/expiry card lands in that conversation instead of minting a
   *  fresh one in the PWA Inbox (2026-10-27, delivery-placement WP-01).
   *  Optional: absent keeps the pre-2026-10-27 delivery behaviour exactly, so
   *  watch rows written before this field existed keep working. */
  originTaskId?: string;
  /** Member capabilities wave (2026-11-30): the member tenant (`t-<id>`) that
   *  registered this watch. Present ONLY on a member's watch: its terminal
   *  reports then go into the origin conversation as one system turn
   *  (sendMemberReport), never through the operator's delivery door.
   *  Tolerant field: absent on every operator row (byte-identical). */
  tenantId?: string;
}

/** The chatId a member's watch stores (member capabilities wave, 2026-11-30):
 *  non-numeric, so actOnTerminalOutcome's Number() guard writes no topic event
 *  and no operator chat id is ever read for, or printed to, a member. */
export const MEMBER_WATCH_CHAT_ID = 'member';

export type WatchStatus = 'active' | 'reported' | 'expired' | 'cancelled' | 'check-failed';

export interface WatchJob {
  id: string;                    // 'w-' + 8 lowercase hex
  createdAt: string;             // ISO
  description: string;           // <= 200 chars
  source: WatchSource;
  check: WatchCheck;
  intervalMs: number;
  deadlineAt: string;            // ISO
  lastCheckedAt: string | null;
  consecutiveErrors: number;
  status: WatchStatus;
  terminalAt?: string;           // ISO, set with any terminal status
  outcome?: string;               // redacted summary of what was sent, <= 500 chars
  lastError?: string;            // C2 — <= 300 chars
  lastObservation?: string;      // C2 — last successful evaluation's observation
  /** WP-02 escalation stamp (2026-10-29): ISO when the expiry escalation fired
   *  for this watch — queueing a system turn into the origin conversation.
   *  Tolerant field: unknown fields survive store read-modify-write; stamped
   *  once, never reset (a watch expires once). Absent on watches written before
   *  this change or watches without an originTaskId. */
  escalatedAt?: string;
}

export interface WatchStore { watches: WatchJob[] }

/** Caller-facing input, pre-validation. Field names mirror the PA_META action. */
export interface WatchInput {
  description: string;
  check: {
    type: string;
    path?: string;
    pattern?: string;
    sinceIso?: string;
    pid?: number;
  };
  intervalSeconds?: number;
  deadlineMinutes?: number;
  source: WatchSource;
  /** The conversation task registering this watch (`vi-<12 hex>`). Carried
   *  through validation onto `source.originTaskId` when present; omitted
   *  entirely (never `undefined`) when absent. */
  originTaskId?: string;
  /** WP-J (2026-11-05): the serving turn's router tier (the route carry's
   *  `tier` / PA_ROUTING_TIER env). The build-tier deferral policy
   *  (lib/build-tier-deferral.ts) applies ONLY when this names a build tier;
   *  absent/other tiers (interactive `pa watch add`, non-build turns) are
   *  untouched. Not persisted — a validation-time fact only. */
  servingTier?: string;
}

export interface WatchValidated {
  description: string;
  check: WatchCheck;
  intervalMs: number;
  deadlineAt: string;
  /** Present only when the caller supplied one — see WatchInput.originTaskId. */
  originTaskId?: string;
}

export type WatchValidation =
  | { ok: true; value: WatchValidated; ambiguousDeferral?: boolean }
  | { ok: false; error: string };

export interface WatchEvaluation {
  met: boolean;
  /** ALWAYS set. Human-readable current state; persisted as lastObservation. */
  observation: string;
  /** Extra report line when met (matched line, mtime comparison). */
  detail?: string;
}

export type AliveFn = (pids: number[]) => Promise<Map<number, boolean>>;

/** Structural subset of notifyUser — §1.10 AMENDMENT (WP-D2 B.7, 2026-09-02),
 *  post-2026-11-18 state (wave kbtn): the one-time keyboard param the amendment
 *  added is retired — the terminal check-failed and expired reports are plain
 *  cards, and the subset carries no keyboard param, ever. Nothing else about
 *  the subset changes. */
export type WatchNotifyFn = (
  subject: string,
  body: string,
  opts?: {
    dedupKey?: string;
    topic?: { chat_id: string; thread_id?: number };
    severity?: 'info' | 'warn' | 'error';
    /** The conversation task that registered the watch — carried by every
     *  operator-facing terminal report so the delivery lands in that
     *  conversation instead of the channel's inbox (2026-10-27 WP-01).
     *  Absent on an origin-less watch: the notify opts then carry no such
     *  key at all, keeping the delivery byte-identical to before. */
    originTask?: string;
    /** WP-02 (2026-10-27): when true, the pwa card transport stamps
     *  `origin: "system"` on the card's `task.received` payload so the PWA
     *  hides it. Set ONLY by machine-watch emitters; a real delivery leaves
     *  this absent so the argv stays byte-identical. */
    machineTurn?: boolean;
  },
) => Promise<{ sent: boolean; suppressed: boolean }>;

export interface RunWatchTickOptions {
  now?: number;            // default Date.now()
  notify?: WatchNotifyFn;  // default notifyUser
  aliveFn?: AliveFn;       // default (pids) => areProcessesAlive(pids)
  /** WP-02 escalation (2026-10-29): queue a system turn into the conversation
   *  that registered an expired watch (via `create_conversation_task.py --origin
   *  system`). Injected for testing; defaults to a real spawn. */
  queueExpiryEscalation?: (taskId: string, prompt: string) => Promise<boolean>;
}

export interface WatchTickResult {
  checked: number;
  reported: number;
  expired: number;
  failed: number;   // rows terminaled as check-failed
  forced: number;   // rows force-terminaled past deadline + 3d
  pruned: number;
}

// ---------------------------------------------------------------------------
// Constants (SPEC §2.3 — frozen, exported and referenced by name elsewhere)
// ---------------------------------------------------------------------------

export const MAX_ACTIVE_WATCHES = 25;
export const MAX_CHECKS_PER_TICK = 10;
export const MIN_INTERVAL_MS = 60_000;
export const MAX_INTERVAL_MS = 3_600_000;
export const DEFAULT_INTERVAL_MS = 60_000;
export const DEFAULT_DEADLINE_MS = 24 * 3_600_000;
export const MAX_DEADLINE_MS = 7 * 24 * 3_600_000;
export const MAX_DESCRIPTION_CHARS = 200;
export const MAX_PATTERN_CHARS = 200;
export const CONTAINS_TAIL_BYTES = 262_144;          // 256 KB
export const CONTAINS_MAX_LINES = 2_000;
export const CONTAINS_MAX_LINE_CHARS = 4_000;
export const CONTAINS_SNIPPET_CHARS = 200;
export const TERMINAL_RETENTION_MS = 14 * 24 * 3_600_000;
export const FORCE_TERMINAL_GRACE_MS = 3 * 24 * 3_600_000;
export const ERROR_LADDER_LIMIT = 5;                  // consecutive errors before check-failed
export const OUTCOME_MAX_CHARS = 500;
export const LAST_ERROR_MAX_CHARS = 300;

// ---------------------------------------------------------------------------
// Store path + persistence (mirrors pa/src/lib/reservations.ts:129-199)
// ---------------------------------------------------------------------------

export function watchJobsPath(): string {
  return join(paHome(), 'watch-jobs.json');
}

async function ensureFile(path: string): Promise<void> {
  let exists = await fs.pathExists(path);
  if (exists) {
    try {
      const stats = await fs.stat(path);
      if (stats.size === 0) exists = false;
    } catch {
      exists = false;
    }
  }

  if (!exists) {
    await fs.ensureDir(dirname(path));
    try {
      await fs.writeJson(path, { watches: [] }, { flag: 'wx' });
    } catch (err: any) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

async function readStore(path: string): Promise<WatchStore> {
  try {
    const data = await fs.readJson(path);
    if (!data || !Array.isArray(data.watches)) return { watches: [] };
    return data;
  } catch (err) {
    log('error', 'watch-jobs', 'store unreadable — resetting to empty', {
      refId: `s-${randomBytes(6).toString('hex')}`,
      path,
      error: String(err),
    });
    return { watches: [] };
  }
}

/**
 * Read-modify-write a fresh copy of the store under the file lock. Same
 * pattern as reservations.ts's `mutate`: an in-process bounded queue (lib/stall.ts)
 * serializes same-process callers before proper-lockfile ever gets involved
 * (its retry/backoff is built for cross-process contention, far too slow for
 * N same-process calls racing the same mkdir-based lock).
 */

function mutate<T>(fn: (store: WatchStore) => T): Promise<T> {
  const run = async (): Promise<T> => {
    const path = watchJobsPath();
    await ensureFile(path);
    const release = await lockfile.lock(path, safeLockOptions('watch-jobs', { retries: 5 }));
    try {
      const store = await readStore(path);
      const result = fn(store);
      await writeJsonAtomic(path, store, { spaces: 2 });
      return result;
    } finally {
      await release();
    }
  };

  return withBoundedQueue('watch-jobs', run, { store: 'watch-jobs', target: 'watch-jobs.json' });
}

// Built via fromCharCode rather than a Unicode NUL escape sequence written out
// literally: tool-call round-tripping of such an escape has corrupted source
// files on this machine before, arriving as an actual embedded NUL byte.
const NUL_BYTE = String.fromCharCode(0);

/** WP-02 (2026-10-29): the system-turn prompt queued when a watch with an
 *  originTaskId expires without its condition firing. Must be a single line,
 *  <= 500 chars (pa/src/lib/topic-tasks.ts TOPIC_TASK_MAX_PROMPT_CHARS), no
 *  leading slash — `create_conversation_task.py` enforces the same cap. */
export const EXPIRY_ESCALATION_PROMPT =
  `The check registered for this task expired without firing. Verify the underlying work actually finished (read the watch's target file/process), fix or re-arm if not, and report here.`;

/**
 * The default expiry escalation (WP-02, 2026-10-29): spawn
 * `create_conversation_task.py --conversation-id <taskId> --text <prompt>
 * --origin system` so a system turn lands in the conversation that registered
 * the expired watch. Never throws — a failure is `false`, and the watch is
 * still stamped escalatedAt (processed-once).
 */
export async function defaultQueueExpiryEscalation(
  taskId: string,
  prompt: string,
  triggerSummary?: string
): Promise<boolean> {
  try {
    const repoRoot = await repoRootFromModule(__filename);
    const script = join(repoRoot, 'projects', 'voice-inbox', 'scripts', 'create_conversation_task.py');
    const pythonCmd = resolvePythonCommand(process.env);
    const env: NodeJS.ProcessEnv = { ...process.env, PA_HOME: paHome() };
    return new Promise<boolean>((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(pythonCmd, [
          script,
          '--conversation-id', taskId,
          '--text', prompt,
          '--origin', 'system',
          // WP-L (2026-11-06): the user-readable trigger (the watch's
          // description) rides the payload; the raw prompt stays worker-facing.
          ...(triggerSummary ? ['--trigger-summary', triggerSummary] : []),
        ], {
          windowsHide: true,
          env,
        });
      } catch {
        resolve(false);
        return;
      }
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
    });
  } catch (err: any) {
    log('warn', 'watch-jobs', 'expiry escalation spawn failed', { error: err?.message ?? String(err) });
    return false;
  }
}

/**
 * Normalize a check path: null when `raw` is not a usable absolute path
 * (not a string, empty, contains a NUL byte, or not absolute); otherwise
 * `resolvePath(raw)`. On win32 `isAbsolute('/x')` is true and `resolvePath`
 * handles both slash styles — that is intended.
 */
function normalizeWatchPath(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes(NUL_BYTE) || !isAbsolute(raw)) {
    return null;
  }
  return resolvePath(raw);
}

// ---------------------------------------------------------------------------
// Validation (SPEC §2.4 — frozen error strings)
// ---------------------------------------------------------------------------

const VALID_CHECK_TYPES: WatchCheckType[] = [
  'file_exists',
  'file_gone',
  'file_newer_than',
  'file_contains',
  'process_gone',
];

export function validateWatchInput(input: WatchInput, now: number = Date.now()): WatchValidation {
  const description = typeof input?.description === 'string' ? input.description.trim() : '';
  if (!description) {
    return { ok: false, error: 'description is required' };
  }
  if (description.length > MAX_DESCRIPTION_CHARS) {
    return { ok: false, error: 'description exceeds 200 characters' };
  }

  // WP-J build-tier deferral policy (2026-11-05): on a build-tier serving turn
  // (rich_toolchain / deep_reasoning, via input.servingTier), a pure
  // relative-timer deferral description is REFUSED at this arming seam;
  // external callbacks and business-time schedules stay allowed; an ambiguous
  // shape FAILS OPEN and is flagged so the arming call site logs ONE
  // rules-violations.jsonl row (lib/build-tier-deferral.ts logAmbiguousDeferral
  // — the flag is the validator's verdict, the logging is the caller's, so a
  // validate-then-add call sequence never writes the row twice). Interactive/
  // CLI arms pass no servingTier, and every non-build tier is untouched.
  let ambiguousDeferral = false;
  const servingTier = typeof input?.servingTier === 'string' ? input.servingTier : undefined;
  if (isBuildTier(servingTier)) {
    const shape = classifyDeferralShape(description);
    if (shape === 'pure-timer') {
      return { ok: false, error: BUILD_TIER_DEFERRAL_REFUSAL };
    }
    ambiguousDeferral = shape === 'ambiguous';
  }

  const chatId = input?.source?.chatId;
  if (typeof chatId !== 'string' || chatId.length === 0) {
    return { ok: false, error: 'source.chatId is required' };
  }

  const rawType = input?.check?.type;
  if (!VALID_CHECK_TYPES.includes(rawType as WatchCheckType)) {
    return {
      ok: false,
      error: `unknown check type: ${rawType} (allowed: file_exists, file_gone, file_newer_than, file_contains, process_gone)`,
    };
  }
  const type = rawType as WatchCheckType;

  let check: WatchCheck;

  if (type === 'process_gone') {
    const pid = input.check?.pid;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
      return { ok: false, error: 'check.pid must be a positive integer' };
    }
    check = { type, pid };
  } else {
    const rawPath = input.check?.path;
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      return { ok: false, error: `check.path is required for ${type}` };
    }
    const path = normalizeWatchPath(rawPath);
    if (path === null) {
      return { ok: false, error: 'check.path must be absolute' };
    }

    if (type === 'file_contains') {
      const pattern = input.check?.pattern;
      if (typeof pattern !== 'string' || pattern.length === 0) {
        return { ok: false, error: 'check.pattern is required for file_contains' };
      }
      if (pattern.length > MAX_PATTERN_CHARS) {
        return { ok: false, error: 'check.pattern exceeds 200 characters' };
      }
      try {
        new RegExp(pattern);
      } catch (err: any) {
        return { ok: false, error: `check.pattern is not a valid regular expression: ${err.message}` };
      }
      check = { type, path, pattern };
    } else if (type === 'file_newer_than') {
      let sinceIso: string;
      if (input.check?.sinceIso !== undefined) {
        if (typeof input.check.sinceIso !== 'string' || !Number.isFinite(Date.parse(input.check.sinceIso))) {
          return { ok: false, error: 'check.sinceIso is not a valid ISO timestamp' };
        }
        sinceIso = input.check.sinceIso;
      } else {
        sinceIso = new Date(now).toISOString();
      }
      check = { type, path, sinceIso };
    } else {
      // file_exists | file_gone
      check = { type, path };
    }
  }

  const intervalSeconds = input.intervalSeconds ?? 60;
  const intervalMs = intervalSeconds * 1000;
  if (intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) {
    return { ok: false, error: 'interval_seconds must be between 60 and 3600' };
  }

  const deadlineMinutes = input.deadlineMinutes ?? 1440;
  if (deadlineMinutes < 1 || deadlineMinutes > 10080) {
    return { ok: false, error: 'deadline_minutes must be between 1 and 10080' };
  }
  const deadlineAt = new Date(now + deadlineMinutes * 60_000).toISOString();

  // Origin link (delivery-placement WP-01, 2026-10-27): the conversation task
  // that registered this watch rides through VERBATIM — its shape is enforced
  // by the entry points that accept it (`pa watch add --origin-task`, and
  // task_complete.py's own ^vi-[0-9a-f]{12}$ check at the delivery seam).
  // Both spellings are read so the in-process PA_META path can set either the
  // top-level field or `source.originTaskId`. Absent (or blank) omits the key
  // entirely — never an `undefined` written into the store.
  const originTaskId = input?.originTaskId ?? input?.source?.originTaskId;

  return {
    ok: true,
    value: {
      description,
      check,
      intervalMs,
      deadlineAt,
      ...(originTaskId ? { originTaskId } : {}),
    },
    ...(ambiguousDeferral ? { ambiguousDeferral: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Check evaluation (operator-facing observations, plain-language per the
// 2026-10-26 lane-visibility directive: no ISO timestamps, byte counts, pids
// or watch ids in delivered text — machine detail stays in the store/logs)
// ---------------------------------------------------------------------------

/**
 * Plain-language age of a file change, computed ONLY from the tick's injected
 * `now` and the stat mtime — never a live-clock read. Under a minute reads
 * "just now"; under 90 minutes, whole minutes; else hours with one decimal.
 */
function relativeAge(ms: number): string {
  if (ms < 60_000) return 'just now';
  if (ms < 90 * 60_000) {
    const minutes = Math.floor(ms / 60_000);
    return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  }
  return `${(ms / 3_600_000).toFixed(1)} hours ago`;
}

/** Trim a matched line, then strip leading/trailing markdown punctuation
 *  (`*`, `_`, backtick, `#`) so the delivered snippet reads as text, not markup. */
function stripMarkdownEdges(line: string): string {
  return line
    .trim()
    .replace(/^[*_#`]+/, '')
    .replace(/[*_#`]+$/, '');
}

export async function evaluateCheck(
  check: WatchCheck,
  now: number,
  deps?: { aliveFn?: AliveFn },
): Promise<WatchEvaluation> {
  switch (check.type) {
    case 'file_exists':
    case 'file_gone':
    case 'file_newer_than':
    case 'file_contains': {
      let st;
      try {
        st = await stat(check.path!);
      } catch (err: any) {
        if (err?.code === 'ENOENT') {
          if (check.type === 'file_gone') {
            return { met: true, observation: 'the file is gone' };
          }
          return { met: false, observation: 'does not exist yet' };
        }
        throw err;
      }

      if (check.type === 'file_exists') {
        return { met: true, observation: 'the file is there' };
      }

      if (check.type === 'file_gone') {
        return { met: false, observation: 'the file is still there' };
      }

      if (check.type === 'file_newer_than') {
        const sinceIso = check.sinceIso!;
        if (st.mtimeMs > Date.parse(sinceIso)) {
          return { met: true, observation: `the file updated ${relativeAge(now - st.mtimeMs)}` };
        }
        return { met: false, observation: 'no update yet' };
      }

      // file_contains
      const scanned = Math.min(st.size, CONTAINS_TAIL_BYTES);
      const buf = Buffer.alloc(scanned);
      if (scanned > 0) {
        const handle = await open(check.path!, 'r');
        try {
          await handle.read(buf, 0, scanned, st.size - scanned);
        } finally {
          await handle.close();
        }
      }
      const text = buf.toString('utf8');
      const lines = text.split(/\r?\n/).slice(-CONTAINS_MAX_LINES);
      const re = new RegExp(check.pattern!);
      for (const raw of lines) {
        const candidate = raw.slice(0, CONTAINS_MAX_LINE_CHARS);
        if (re.test(candidate)) {
          const snippet = stripMarkdownEdges(candidate).slice(0, CONTAINS_SNIPPET_CHARS);
          return {
            met: true,
            observation: 'the expected line appeared',
            detail: `It now reads: ${snippet}`,
          };
        }
      }
      return { met: false, observation: 'nothing new yet' };
    }

    case 'process_gone': {
      const aliveFn = deps?.aliveFn ?? ((pids: number[]) => areProcessesAlive(pids));
      const alive = await aliveFn([check.pid!]);
      const met = alive.get(check.pid!) !== true;
      if (met) {
        return { met: true, observation: 'the background job has finished or stopped' };
      }
      return { met: false, observation: 'the background job is still running' };
    }
  }
}

// ---------------------------------------------------------------------------
// Store operations
// ---------------------------------------------------------------------------

export async function addWatchJob(
  input: WatchInput,
  now: number = Date.now(),
): Promise<{ ok: true; watch: WatchJob } | { ok: false; error: string }> {
  const validation = validateWatchInput(input, now);
  if (!validation.ok) {
    return { ok: false, error: validation.error };
  }

  return mutate((store) => {
    const activeCount = store.watches.filter((w) => w.status === 'active').length;
    if (activeCount >= MAX_ACTIVE_WATCHES) {
      return {
        ok: false as const,
        error: 'watch limit reached (25 active) — cancel one with `pa watch rm <id>`',
      };
    }

    // Persist the origin link on the SOURCE (the only place the tick reads it
    // from) and only when one was supplied: the key is deleted rather than set
    // to `undefined`, so an origin-less watch writes exactly the row it always
    // wrote.
    const source: WatchSource = { ...input.source };
    const originTaskId = validation.value.originTaskId;
    if (originTaskId) source.originTaskId = originTaskId;
    else delete source.originTaskId;

    const watch: WatchJob = {
      id: `w-${randomBytes(4).toString('hex')}`,
      createdAt: new Date(now).toISOString(),
      description: validation.value.description,
      source,
      check: validation.value.check,
      intervalMs: validation.value.intervalMs,
      deadlineAt: validation.value.deadlineAt,
      lastCheckedAt: null,
      consecutiveErrors: 0,
      status: 'active',
    };
    store.watches.push(watch);
    log('info', 'watch-jobs', 'watch registered', {
      id: watch.id,
      type: watch.check.type,
      kind: input.source.kind,
      deadlineAt: watch.deadlineAt,
    });
    return { ok: true as const, watch };
  });
}

export async function listWatchJobs(): Promise<WatchJob[]> {
  const path = watchJobsPath();
  await ensureFile(path);
  const store = await readStore(path);
  return store.watches;
}

export async function cancelWatchJob(
  id: string,
  now: number = Date.now(),
): Promise<{ ok: boolean; error?: string }> {
  return mutate((store) => {
    const row = store.watches.find((w) => w.id === id);
    if (!row) {
      return { ok: false, error: `no watch with id ${id}` };
    }
    if (row.status !== 'active') {
      return { ok: false, error: `watch ${id} is already ${row.status}` };
    }
    row.status = 'cancelled';
    row.terminalAt = new Date(now).toISOString();
    return { ok: true };
  });
}

function updateWatch(id: string, patch: Partial<WatchJob>): Promise<void> {
  return mutate((store) => {
    const row = store.watches.find((w) => w.id === id);
    if (row) Object.assign(row, patch);
  });
}

/**
 * Send one terminal report. The body reaches the operator's own chat UNREDACTED
 * (AI-184, 2026-09-03 — supersedes SPEC §2.6's send-side scrub for the delivered
 * body: redacting here scrubbed the operator's name out of their own chat). The
 * scrub survives on the persistence side: the stored `outcome` stays redacted.
 * Never throws — a notify rejection maps to a not-delivered result so the
 * caller's send-then-persist decision still runs.
 * `originTask` (WP-01, 2026-10-27) rides the send when provided, so the card
 * attaches to the conversation that registered the watch.
 */
async function sendReport(
  subject: string,
  rawBody: string,
  dedupKey: string,
  severity: 'info' | 'warn' | 'error',
  topic: { chat_id: string; thread_id?: number } | undefined,
   notify: WatchNotifyFn,
   opts?: {
     /** `w.source.originTaskId` — omitted (not undefined) when the watch was
      *  registered without one, so the notify opts stay byte-identical. */
     originTask?: string;
     machineTurn?: boolean;
     /** WP-L (2026-11-06): the machine card's user-readable trigger summary —
      *  the watch's own description, what this follow-up IS in plain language. */
     triggerSummary?: string;
   },
): Promise<{ delivered: boolean; outcome: string }> {
  let result: { sent: boolean; suppressed: boolean };
  try {
    result = await notify(subject, rawBody, {
      dedupKey,
      topic,
      severity,
      ...(opts?.originTask ? { originTask: opts.originTask } : {}),
      ...(opts?.machineTurn ? { machineTurn: opts.machineTurn } : {}),
      ...(opts?.machineTurn && opts?.triggerSummary ? { triggerSummary: opts.triggerSummary } : {}),
    });
  } catch {
    result = { sent: false, suppressed: false };
  }
  const delivered = result.sent === true || result.suppressed === true;
  const outcome = (redactSecrets(`${subject}\n${rawBody}`) as string).slice(0, OUTCOME_MAX_CHARS);
  return { delivered, outcome };
}

/** WP-L readable triggers (2026-11-06): a machine watch card's trigger IS the
 *  watch's description — what this follow-up is, already stored plain and
 *  single-line. Collapse whitespace, cap at the writer's 300 (the writer
 *  re-sanitizes; this keeps the argv bounded). */
function watchTriggerSummary(w: WatchJob): string {
  return w.description.replace(/\s+/g, ' ').trim().slice(0, 300);
}

/** Member capabilities wave (2026-11-30): a member's watch never reaches the
 *  operator's delivery door (notifyUser resolves the card's tenant from the
 *  maintenance loop's env - the operator - so a member origin would miss and a
 *  new card would land in the operator's inbox). Every terminal report is ONE
 *  system turn queued into the conversation that registered the watch, through
 *  the same create_conversation_task.py seam as the expiry escalation; that
 *  script resolves the tenant from the task row itself. Never throws. */
async function sendMemberReport(
  w: WatchJob,
  subject: string,
  body: string,
  queue: (taskId: string, prompt: string, triggerSummary?: string) => Promise<boolean>,
): Promise<{ delivered: boolean; outcome: string }> {
  const text = `${subject}: ${body}`.replace(/\s+/g, ' ').trim().slice(0, 500);
  let delivered = false;
  if (w.source.originTaskId) {
    try {
      delivered = await queue(w.source.originTaskId, text, watchTriggerSummary(w));
    } catch {
      delivered = false;
    }
  }
  const outcome = (redactSecrets(text) as string).slice(0, OUTCOME_MAX_CHARS);
  return { delivered, outcome };
}

/**
 * WP-D2 ADDITION (operator directive, 2026-09-02): a terminal watch outcome must
 * ACT, not just report. Success ⇒ one `wave_done` event on the registering topic
 * (the report itself is the notification — no task). Failure ⇒ a `task_failed`
 * event only; the failure report card sent above is the operator's notice (the
 * auto-filed reaction task died with the bot's drain, 2026-11-17). ALL
 * best-effort: never throws, never blocks the tick, and adds NO fields to WatchTickResult (its shape is frozen —
 * the 'never throws when store path is a directory' test deepEquals it).
 */
async function actOnTerminalOutcome(w: WatchJob, failureReason: string | null): Promise<void> {
  const chatId = Number(w.source.chatId);
  const threadId = w.source.threadId;
  if (!Number.isFinite(chatId)) return; // never a valid topic target
  try {
    if (failureReason === null) {
      await appendTopicEvent(chatId, threadId, {
        kind: 'wave_done',
        ref: w.id,
        detail: w.description,
      });
      return;
    }
    await appendTopicEvent(chatId, threadId, {
      kind: 'task_failed',
      ref: w.id,
      detail: failureReason,
    });
  } catch (err: any) {
    log('warn', 'watch-jobs', 'terminal-outcome action failed (best-effort)', {
      id: w.id,
      error: String(err?.message ?? err),
    });
  }
}

// ---------------------------------------------------------------------------
// Tick engine (SPEC §4.1 — FROZEN algorithm)
// ---------------------------------------------------------------------------

export async function runWatchTick(opts: RunWatchTickOptions = {}): Promise<WatchTickResult> {
  const now = opts.now ?? Date.now();
  const notify = opts.notify ?? notifyUser;
  const queueExpiryEscalation = opts.queueExpiryEscalation ?? defaultQueueExpiryEscalation;
  const result: WatchTickResult = { checked: 0, reported: 0, expired: 0, failed: 0, forced: 0, pruned: 0 };

  try {
    const path = watchJobsPath();
    await ensureFile(path);
    const store = await readStore(path);

    const due = store.watches
      .filter((w) => w.status === 'active')
      .filter((w) => w.lastCheckedAt === null || now - Date.parse(w.lastCheckedAt) >= w.intervalMs)
      .sort((a, b) => {
        if (a.lastCheckedAt === null) return b.lastCheckedAt === null ? 0 : -1;
        if (b.lastCheckedAt === null) return 1;
        return Date.parse(a.lastCheckedAt) - Date.parse(b.lastCheckedAt);
      })
      .slice(0, MAX_CHECKS_PER_TICK);

    for (const w of due) {
      // SEQUENTIALLY — D: is a 5400rpm HDD, never Promise.all.
      result.checked++;
      const nowIso = new Date(now).toISOString();
      const topic = { chat_id: w.source.chatId, thread_id: w.source.threadId };

      // (a) force-terminal — a terminal send that has never confirmed for
      // 3 days past the deadline.
      if (now >= Date.parse(w.deadlineAt) + FORCE_TERMINAL_GRACE_MS) {
        log('error', 'watch-jobs', 'watch force-terminaled', {
          id: w.id,
          description: w.description,
          deadlineAt: w.deadlineAt,
        });
        if (w.source.tenantId) {
          await sendMemberReport(w, 'A background follow-up was closed without reporting', `${w.description} — its time limit passed days ago with no confirmed delivery.`, queueExpiryEscalation);
        } else {
          await sendReport(
            'A background follow-up was closed without reporting',
            `${w.description} — its time limit passed days ago with no confirmed delivery.`,
            `watch-force-terminal:${w.id}`,
            'error',
            undefined,
            notify,
            { originTask: w.source.originTaskId, machineTurn: true, triggerSummary: watchTriggerSummary(w) },
          );
        }
        await updateWatch(w.id, {
          status: 'check-failed',
          terminalAt: nowIso,
          lastError: 'terminal send never confirmed within 3 days of deadline',
        });
        result.forced++;
        // ADDITION failure lane: the watch is terminaled regardless of send
        // delivery here, so the terminal event is written unconditionally too.
        await actOnTerminalOutcome(w, 'terminal send never confirmed within 3 days of deadline');
        continue;
      }

      // (b) evaluate
      let ev: WatchEvaluation;
      try {
        ev = await evaluateCheck(w.check, now, { aliveFn: opts.aliveFn });
      } catch (err: any) {
        const errors = w.consecutiveErrors + 1;
        const lastError = String(err?.message ?? err).slice(0, LAST_ERROR_MAX_CHARS);
        if (errors >= ERROR_LADDER_LIMIT) {
          const { delivered, outcome } = w.source.tenantId ? await sendMemberReport(w, `⚠️ Your background check kept failing`, `Giving up after ${ERROR_LADDER_LIMIT} failed attempts. Last problem: ${lastError}`, queueExpiryEscalation) : await sendReport(
            `⚠️ Your background check kept failing`,
            `Giving up after ${ERROR_LADDER_LIMIT} failed attempts. Last problem: ${lastError}`,
            `watch:${w.id}:check-failed`,
            'warn',
            topic,
            notify,
            { originTask: w.source.originTaskId, machineTurn: true, triggerSummary: watchTriggerSummary(w) },
          );
          if (delivered) {
            await updateWatch(w.id, {
              status: 'check-failed',
              terminalAt: nowIso,
              lastCheckedAt: nowIso,
              consecutiveErrors: errors,
              lastError,
              outcome,
            });
            result.failed++;
            // ADDITION failure lane (WP-D2, 2026-09-02): the executor lane reacts.
            await actOnTerminalOutcome(w, `5 consecutive check errors: ${lastError}`);
          } else {
            await updateWatch(w.id, { lastCheckedAt: nowIso, consecutiveErrors: errors, lastError });
          }
        } else {
          await updateWatch(w.id, { lastCheckedAt: nowIso, consecutiveErrors: errors, lastError });
        }
        continue; // errors NEVER page per-tick (D3)
      }

      // (c) met wins over the deadline
      if (ev.met) {
        // Plain-sentence body: capitalize the observation's first letter and add
        // the closing period; the detail (when present) rides on its own line.
        // No watch id / registration footer in delivered text (2026-10-26).
        const sentence = ev.observation.charAt(0).toUpperCase() + ev.observation.slice(1) + '.';
        const body = ev.detail ? `${sentence}\n${ev.detail}` : sentence;
        const { delivered, outcome } = w.source.tenantId ? await sendMemberReport(w, `✅ Your background check finished`, body, queueExpiryEscalation) : await sendReport(
          `✅ Your background check finished`,
          body,
          `watch:${w.id}:reported`,
          'info',
          topic,
          notify,
          { originTask: w.source.originTaskId, machineTurn: true, triggerSummary: watchTriggerSummary(w) },
        );
        if (delivered) {
          await updateWatch(w.id, {
            status: 'reported',
            terminalAt: nowIso,
            lastCheckedAt: nowIso,
            consecutiveErrors: 0,
            lastObservation: ev.observation,
            outcome,
          });
          result.reported++;
          // ADDITION success lane (WP-D2, 2026-09-02): the report IS the
          // notification — only the wave_done event is added.
          await actOnTerminalOutcome(w, null);
        } else {
          await updateWatch(w.id, {
            lastCheckedAt: nowIso,
            consecutiveErrors: 0,
            lastObservation: ev.observation,
          });
        }
        continue;
      }

      // (d) deadline reached, condition still false — the mandatory branch
      if (now >= Date.parse(w.deadlineAt)) {
        await updateWatch(w.id, { lastObservation: ev.observation }); // so the body reads current state
        const body = `Its time limit passed with no result. Last checked: ${ev.observation}.`;
        const { delivered, outcome } = w.source.tenantId ? await sendMemberReport(w, `⏰ Your background check ran out of time`, body, queueExpiryEscalation) : await sendReport(
          `⏰ Your background check ran out of time`,
          body,
          `watch:${w.id}:expired`,
          'warn',
          topic,
          notify,
          { originTask: w.source.originTaskId },
        );
        if (delivered) {
          await updateWatch(w.id, {
            status: 'expired',
            terminalAt: nowIso,
            lastCheckedAt: nowIso,
            consecutiveErrors: 0,
            outcome,
          });
          result.expired++;
          // ADDITION failure lane (WP-D2, 2026-09-02): expiry is a terminal
          // failure to complete — the executor lane reacts.
          await actOnTerminalOutcome(w, `deadline ${w.deadlineAt} passed without completing`);

          // WP-02 escalation (2026-10-29): a watch WITH an origin_task binding
          // that expired without its condition firing must pull the operator
          // back into the conversation — otherwise the expiry report can sit
          // unread and the underlying work is never verified. A watch IS expired
          // once (the `active` filter excludes it on later ticks), but the
          // escalatedAt stamp is belt-and-suspenders: processed-once, per the
          // design's dedup clause.
          if (w.source.originTaskId && w.escalatedAt === undefined && !w.source.tenantId) {
            await queueExpiryEscalation(w.source.originTaskId, EXPIRY_ESCALATION_PROMPT, watchTriggerSummary(w));
            await updateWatch(w.id, { escalatedAt: nowIso });
          }
        } else {
          await updateWatch(w.id, { lastCheckedAt: nowIso, consecutiveErrors: 0 });
        }
        continue;
      }

      // (e) still pending
      await updateWatch(w.id, { lastCheckedAt: nowIso, consecutiveErrors: 0, lastObservation: ev.observation });
    }

    // prune, one final mutate — always reads FRESH state (per-row updates
    // above happened through their own locked mutate() calls, so the `store`
    // read at the top of this function is stale by now).
    const pruned = await mutate((s) => {
      const before = s.watches.length;
      s.watches = s.watches.filter((w) => {
        if (w.status === 'active') return true;
        if (!w.terminalAt) return true;
        return Date.parse(w.terminalAt) >= now - TERMINAL_RETENTION_MS;
      });
      return before - s.watches.length;
    });
    result.pruned = pruned;

    return result;
  } catch (err: any) {
    log('error', 'watch-jobs', 'runWatchTick failed', { error: String(err?.message ?? err) });
    return { checked: 0, reported: 0, expired: 0, failed: 0, forced: 0, pruned: 0 };
  }
}
