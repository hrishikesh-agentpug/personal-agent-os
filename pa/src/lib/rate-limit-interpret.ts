/**
 * rate-limit-interpret (SPEC WP-B1, 2026-09-21) — the LLM interpretation stage
 * for `~/.pa/rate-limit-unparseable.jsonl`.
 *
 * The deterministic classifiers (rate-limits-{claude,gemini,codex,devin}.ts)
 * write an entry to that ledger when the text clearly smells like a rate limit
 * but no pattern produces a verdict. The hourly `rate-limit-retrospective`
 * digest reports those entries verbatim — it stays a deterministic READER with
 * its own cursor. This module is the second consumer: it asks TypeSafe ONE
 * structured question per in-scope entry and, past a confidence floor, writes
 * the interpreted cooldown through `recordRateLimit` — the module's own locked
 * write path, never a second writer to `rate-limit-state.json`.
 *
 * Guard rails (all spec-fixed): only `reason ∈ {no-session-evidence, other}`
 * entries are asked; at most `maxPerSweep` asks per pass; a cooling worker's
 * entry is consumed without an ask; a separate cursor file carries a
 * `processedLines` line index plus a dedup map (acted 6h / skipped 1h TTL);
 * a ledger shorter than the cursor means rotation → reset to 0 and replay,
 * same convention as the digest's cursor.
 *
 * Every dependency is injectable so tests never touch the real state file or
 * the network — same seam shape as `classifyNeeds`' `ask` param.
 */

import { mkdir, readFile, rename, writeFile } from 'fs/promises';
import { createHash, randomBytes } from 'crypto';
import { join, dirname } from 'path';
import { paHome } from '../paths.js';
import { log } from './log.js';
import {
  askSystemOne,
  isTypeSafeConfigured,
  type AskOptions,
  type TypeSafeCriterionDetail,
  type TypeSafeRequest,
  type TypeSafeResult,
} from './typesafe-client.js';
import {
  alertAccountExhausted,
  isWorkerCoolingDown,
  recordRateLimit,
  type RateLimitClassification,
  type RateLimitParseResult,
} from '../rate-limits.js';
import type { MaintenanceJobResult } from './maintenance/types.js';

const LEDGER_FILE = 'rate-limit-unparseable.jsonl';
const CURSOR_FILE = 'rate-limit-interpreter-cursor.json';

/** Only these ledger reasons get a second verdict (spec WP-B1 scope):
 *  `minutes-zero` is a transient retry already handled, `time-hint-unparsed`
 *  belongs to the parser self-heal, `unknown-pattern` already has a recorded
 *  cooldown — none of those are re-asked. */
const IN_SCOPE_REASONS = new Set(['no-session-evidence', 'other']);

/** Ask budget per sweep — a poison entry burns at most this many TypeSafe
 *  calls per pass (15 min cadence). `PA_RATE_LIMIT_INTERPRET_MAX_PER_SWEEP`. */
export const INTERPRET_DEFAULT_MAX_PER_SWEEP = 5;

/** Dedup TTLs: an acted interpretation is never re-asked for 6h; a below-floor
 *  or failed ask may be retried after 1h (never inside the same pass). */
export const INTERPRET_ACT_TTL_MS = 6 * 60 * 60 * 1000;
export const INTERPRET_SKIP_TTL_MS = 60 * 60 * 1000;

/** Act threshold: the classification Choice must clear this confidence AND
 *  name a real class — anything else is recorded skipped, never written. */
export const INTERPRET_CONFIDENCE_FLOOR = 0.75;

/** Deterministic minutes per class when the model does not state a reset
 *  window (spec WP-B1 table). `quota-per-minute`'s 2 min nominal still lands
 *  the 90 s burst override inside `recordRateLimit` — reused, not duplicated. */
export const INTERPRET_CLASS_DEFAULT_MINUTES: Record<RateLimitClassification, number> = {
  'account-exhausted': 360,
  'free-tier-exhausted': 120,
  'quota-daily': 240,
  'usage-limit-session': 300,
  'quota-exhausted': 360,
  'quota-per-minute': 2,
  'server-overload': 1,
  'auth-error': 120,
  unknown: 2,
};

export type InterpretResetWindow = 'under_15m' | 'under_1h' | 'under_6h' | 'under_24h' | 'over_24h' | 'not_stated';

/** Stated reset-window floors in minutes (spec WP-B1 table). */
export const INTERPRET_WINDOW_MINUTES: Record<Exclude<InterpretResetWindow, 'not_stated'>, number> = {
  under_15m: 10,
  under_1h: 45,
  under_6h: 240,
  under_24h: 720,
  over_24h: 1440,
};

const VALID_CLASSES = new Set<string>(Object.keys(INTERPRET_CLASS_DEFAULT_MINUTES));
const VALID_WINDOWS = new Set<string>(['not_stated', ...Object.keys(INTERPRET_WINDOW_MINUTES)]);

interface UnparseableEntry {
  worker: string;
  raw: string;
  session_id?: string;
  reason?: string;
}

interface CursorRecent {
  at: number;
  kind: 'acted' | 'skipped';
}

interface InterpretCursor {
  processedLines: number;
  recent: Record<string, CursorRecent>;
  updatedAt?: string;
}

export interface InterpretDeps {
  ask?: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>;
  recordRateLimitFn?: typeof recordRateLimit;
  alertFn?: (worker: string, result: RateLimitParseResult) => Promise<void>;
  isCoolingFn?: (worker: string) => Promise<boolean>;
  configuredFn?: (nowMs?: number) => boolean;
  nowFn?: () => number;
  paHomeFn?: () => string;
  maxPerSweep?: number;
}

function dedupKey(worker: string, raw: string): string {
  return createHash('sha256').update(`${worker}\n${raw.slice(0, 300)}`).digest('hex').slice(0, 16);
}

async function loadCursor(path: string): Promise<InterpretCursor> {
  // Missing or corrupt cursor = a fresh one (same fail-safe as the digest's
  // cursor: never trust a raw field that fails validation).
  try {
    const data = JSON.parse(await readFile(path, 'utf8')) as Partial<InterpretCursor> | null;
    if (!data || typeof data !== 'object') return { processedLines: 0, recent: {} };
    const processedLines =
      typeof data.processedLines === 'number' && Number.isInteger(data.processedLines) && data.processedLines >= 0
        ? data.processedLines
        : 0;
    const recent: Record<string, CursorRecent> = {};
    if (data.recent && typeof data.recent === 'object') {
      for (const [k, v] of Object.entries(data.recent)) {
        if (
          v &&
          typeof v === 'object' &&
          typeof (v as CursorRecent).at === 'number' &&
          ((v as CursorRecent).kind === 'acted' || (v as CursorRecent).kind === 'skipped')
        ) {
          recent[k] = v as CursorRecent;
        }
      }
    }
    return { processedLines, recent, updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : undefined };
  } catch {
    return { processedLines: 0, recent: {} };
  }
}

async function saveCursor(path: string, cursor: InterpretCursor, nowMs: number): Promise<void> {
  // TTL-prune on write so the dedup map stays bounded by its own lifetimes.
  for (const [k, v] of Object.entries(cursor.recent)) {
    const ttl = v.kind === 'acted' ? INTERPRET_ACT_TTL_MS : INTERPRET_SKIP_TTL_MS;
    if (nowMs - v.at >= ttl) delete cursor.recent[k];
  }
  const payload: InterpretCursor = { ...cursor, updatedAt: new Date(nowMs).toISOString() };
  await mkdir(dirname(path), { recursive: true });
  // Unique per-write tmp name (rate-limits saveState idiom — a fixed tmp path
  // races concurrent writers on Windows).
  const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
  await rename(tmp, path);
}

const CLASS_CRITERIA: Record<RateLimitClassification, TypeSafeCriterionDetail> = {
  'account-exhausted': {
    what: 'a TERMINAL provider-side billing or account fault: balance/credit exhausted, no resource package, subscription or account quota dead — it never self-heals without operator action',
    not_for: 'any time-boxed rate limit that resets on its own (daily quota, per-minute burst, session limit) or transient server errors',
    examples: ['Insufficient balance or no resource package', 'Individual quota reached', 'out of credit'],
  },
  'free-tier-exhausted': {
    what: "a provider's FREE-model allowance is exhausted for this account/workspace/network — every free model shares it, so switching models does not help and it clears only when the provider restores the allowance",
    not_for: 'paid per-minute bursts, daily quotas on a paid plan, or terminal billing faults',
    examples: ['Free usage limit reached. Subscribe to OpenCode Go', 'FreeUsageLimitError'],
  },
  'quota-daily': {
    what: 'a DAILY quota window exhausted — resets at a day boundary (midnight, Pacific midnight, rolling 24h)',
    not_for: 'per-minute bursts, session-scoped limits, billing faults',
    examples: ['PerDay quota metric', 'daily limit reached', 'quota resets at midnight'],
  },
  'usage-limit-session': {
    what: 'a session- or window-scoped usage limit that names its own reset time ("resets 6pm", "until <time>")',
    not_for: 'daily quotas or unbounded account faults',
    examples: ['usage limit reached, resets 18:00', "You've hit your usage limit"],
  },
  'quota-exhausted': {
    what: 'a quota exhausted WITH a server-provided retry delay or reset hint that is not clearly daily',
    not_for: 'terminal billing faults (account-exhausted) or clean per-minute bursts',
    examples: ['RESOURCE_EXHAUSTED retry in 3h', 'quota exhausted, try again later'],
  },
  'quota-per-minute': {
    what: 'a per-request-rate / too-many-requests burst limit — correct response is retrying shortly, not parking',
    not_for: 'daily quotas, billing faults, stated-end-time session limits',
    examples: ['PerMinute quota metric', 'too many requests', 'rate limit exceeded'],
  },
  'server-overload': {
    what: 'a transient upstream capacity/server error wearing a 429 costume — overload, capacity, 5xx',
    not_for: 'real quota or billing limits',
    examples: ['MODEL_CAPACITY_EXHAUSTED', 'overloaded', 'internal server error'],
  },
  'auth-error': {
    what: 'an authentication/permission failure (403, PERMISSION_DENIED, invalid key) — not a quota at all',
    not_for: 'any real rate limit or quota',
    examples: ['403 PERMISSION_DENIED', 'invalid api key'],
  },
  unknown: {
    what: 'rate-limit-shaped text that fits none of the above classes confidently',
    not_for: 'anything that clearly matches a named class',
    examples: ['a garbled 429 with no recognizable wording'],
  },
};

const WINDOW_CRITERIA: Record<InterpretResetWindow, TypeSafeCriterionDetail> = {
  under_15m: { what: 'the message states or implies a reset inside ~15 minutes' },
  under_1h: { what: 'the stated/ implied reset is between ~15 minutes and ~1 hour' },
  under_6h: { what: 'the stated/ implied reset is between ~1 and ~6 hours' },
  under_24h: { what: 'the stated/ implied reset is between ~6 and ~24 hours' },
  over_24h: { what: 'the stated/ implied reset is longer than ~24 hours away' },
  not_stated: {
    what: 'no reset time or retry delay is stated or implied in the text',
    not_for: 'any message naming a concrete time, delay or window — pick the matching bucket instead',
  },
};

function buildRequest(entry: UnparseableEntry): TypeSafeRequest {
  return {
    state: { worker: entry.worker, raw: entry.raw.slice(0, 1200), session_id: entry.session_id },
    questions: {
      classification: {
        type: 'choice',
        instructions:
          'A worker CLI emitted this output that deterministic rate-limit parsers could not classify. ' +
          'Classify what kind of rate limit or fault it actually is. account-exhausted is reserved for ' +
          'TERMINAL billing/account faults that never self-heal; quota-* classes are time-boxed windows ' +
          'that reset on their own; quota-per-minute is a burst limit to retry shortly; server-overload ' +
          'is a transient capacity error; auth-error is not a quota at all; unknown is for text that ' +
          'confidently fits no class.',
        criteria: CLASS_CRITERIA,
      },
      reset_window: {
        type: 'choice',
        instructions:
          'How far away is the reset/retry time this message states or implies? Pick the bucket its ' +
          'wording supports; if it names no concrete time, delay or window, answer not_stated.',
        criteria: WINDOW_CRITERIA,
      },
    },
  };
}

function minutesFor(cls: RateLimitClassification, win: string | undefined): number {
  const classDefault = INTERPRET_CLASS_DEFAULT_MINUTES[cls];
  if (!win || win === 'not_stated' || !VALID_WINDOWS.has(win)) return classDefault;
  const floor = INTERPRET_WINDOW_MINUTES[win as Exclude<InterpretResetWindow, 'not_stated'>];
  return Math.max(floor, classDefault);
}

/**
 * One interpretation pass over the unparseable ledger. Returns the
 * MaintenanceJobResult shape directly — the job wrapper is a thin caller.
 * `touched` counts entries that produced a written cooldown.
 */
export async function interpretUnparseableEntries(deps: InterpretDeps = {}): Promise<MaintenanceJobResult> {
  const ask = deps.ask ?? askSystemOne;
  const recordRateLimitFn = deps.recordRateLimitFn ?? recordRateLimit;
  const alertFn = deps.alertFn ?? alertAccountExhausted;
  const isCoolingFn = deps.isCoolingFn ?? isWorkerCoolingDown;
  const configuredFn = deps.configuredFn ?? isTypeSafeConfigured;
  const nowFn = deps.nowFn ?? Date.now;
  const paHomeFn = deps.paHomeFn ?? paHome;
  const maxPerSweep = deps.maxPerSweep ?? INTERPRET_DEFAULT_MAX_PER_SWEEP;

  if (!configuredFn()) {
    return { touched: 0, detail: { skipped: 'typesafe-unconfigured' } };
  }

  const home = paHomeFn();
  const ledgerPath = join(home, LEDGER_FILE);
  const cursorPath = join(home, CURSOR_FILE);

  let lines: string[];
  try {
    const text = await readFile(ledgerPath, 'utf8');
    lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  } catch {
    lines = []; // no ledger yet — nothing to interpret
  }

  const cursor = await loadCursor(cursorPath);
  // Rotation convention (shared with the digest): a file shorter than the
  // cursor was rotated or truncated — replay it rather than silently skipping.
  const rotated = lines.length < cursor.processedLines;
  let processed = rotated ? 0 : cursor.processedLines;

  const acted: { worker: string; cls: string; minutes: number }[] = [];
  let belowFloor = 0;
  let askFailed = 0;
  let skippedCooling = 0;
  let skippedDedup = 0;
  let skippedOutOfScope = 0;
  let malformed = 0;
  let asksUsed = 0;
  let capHit = false;

  while (processed < lines.length) {
    const rawLine = lines[processed];

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      parsed = undefined;
    }
    const entry = (parsed && typeof parsed === 'object' ? parsed : null) as Record<string, unknown> | null;
    const valid =
      entry !== null &&
      typeof entry.worker === 'string' &&
      entry.worker.length > 0 &&
      typeof entry.raw === 'string' &&
      entry.raw.length > 0;
    if (!valid) {
      malformed++;
      processed++;
      continue;
    }
    const worker = entry.worker as string;
    const raw = entry.raw as string;
    const reason = typeof entry.reason === 'string' ? entry.reason : '';
    const sessionId = typeof entry.session_id === 'string' ? entry.session_id : undefined;

    if (!IN_SCOPE_REASONS.has(reason)) {
      skippedOutOfScope++;
      processed++;
      continue;
    }

    const key = dedupKey(worker, raw);
    const stamp = cursor.recent[key];
    if (stamp) {
      const ttl = stamp.kind === 'acted' ? INTERPRET_ACT_TTL_MS : INTERPRET_SKIP_TTL_MS;
      if (nowFn() - stamp.at < ttl) {
        skippedDedup++;
        processed++;
        continue;
      }
      // Expired stamp: eligible to be asked again (pruned on write).
    }

    // Ask budget: the guard that keeps a poison ledger from hammering TypeSafe.
    // Everything remaining — cheap skips included — waits for the next pass so
    // processedLines is a clean "consumed prefix" boundary.
    if (asksUsed >= maxPerSweep) {
      capHit = true;
      break;
    }

    let cooling = false;
    try {
      cooling = await isCoolingFn(worker);
    } catch {
      cooling = true; // cannot prove it is free — do not stamp a cooldown over an unknown state
    }
    if (cooling) {
      skippedCooling++;
      cursor.recent[key] = { at: nowFn(), kind: 'skipped' };
      processed++;
      continue;
    }

    asksUsed++;
    let result: TypeSafeResult;
    try {
      result = await ask(buildRequest({ worker, raw, session_id: sessionId }), {
        purpose: 'rate-limit-interpret',
        lenient: true,
      });
    } catch {
      result = { ok: false, error: 'network', latencyMs: 0, retries: 0 };
    }
    if (!result.ok) {
      askFailed++;
      cursor.recent[key] = { at: nowFn(), kind: 'skipped' };
      processed++;
      continue;
    }

    const clsAns = result.answers.classification;
    const winAns = result.answers.reset_window;
    const cls =
      clsAns && clsAns.type === 'choice' && VALID_CLASSES.has(clsAns.choice)
        ? (clsAns.choice as RateLimitClassification)
        : 'unknown';
    const confidence = clsAns && clsAns.type === 'choice' ? clsAns.confidence : 0;
    const win =
      winAns && winAns.type === 'choice' && VALID_WINDOWS.has(winAns.choice) ? winAns.choice : undefined;

    if (cls === 'unknown' || confidence < INTERPRET_CONFIDENCE_FLOOR) {
      belowFloor++;
      cursor.recent[key] = { at: nowFn(), kind: 'skipped' };
      processed++;
      continue;
    }

    const minutes = minutesFor(cls, win);
    await recordRateLimitFn(worker, minutes, `interpreted unparseable output: ${cls}`, cls);
    if (cls === 'account-exhausted') {
      await alertFn(worker, { minutes, classification: cls, source: 'llm-interpret', raw });
    }
    log('info', 'rate-limits', 'interpreted unparseable entry', {
      worker,
      classification: cls,
      minutes,
      reset_window: win ?? 'not_stated',
      confidence: Math.round(confidence * 1000) / 1000,
      session_id: sessionId,
    });
    acted.push({ worker, cls, minutes });
    cursor.recent[key] = { at: nowFn(), kind: 'acted' };
    processed++;
  }

  if (processed > 0 || rotated || Object.keys(cursor.recent).length > 0) {
    cursor.processedLines = processed;
    await saveCursor(cursorPath, cursor, nowFn());
  }

  return {
    touched: acted.length,
    detail: {
      processed,
      acted,
      below_floor: belowFloor,
      ask_failed: askFailed,
      skipped_cooling: skippedCooling,
      skipped_dedup: skippedDedup,
      skipped_out_of_scope: skippedOutOfScope,
      malformed,
      cap_hit: capHit,
      ...(rotated ? { rotated: true } : {}),
    },
  };
}
