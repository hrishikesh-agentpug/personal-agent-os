/**
 * thread-brain-turns — the per-thread quiet trigger for hidden brain-upkeep
 * turns (SPEC: plans/2026-11-17-thread-brain-resume-SPEC.md, WP-B).
 *
 * The operator's requirement (2026-11-06): the brain update for each CLI
 * thread runs as a TURN IN THAT THREAD, hidden from every user surface — not
 * as one central process reading all threads' histories.
 *
 * Vehicle (since 2026-11-17): this job DISPATCHES the hidden turn itself,
 * through `lib/thread-brain-dispatch.ts` — an in-session continuation of the
 * lane record's captured CLI session (a hop that loses the session runs
 * fresh-with-briefing, never contextless). The topic-task `kind:'brain'`
 * carrier is retired: its only drainer died with the telegram bot's
 * excision, so enqueuing into it was work nothing would ever pick up. The
 * thread/selector arm is retired too: its source is the frozen conversation
 * archive (frozen 2026-11-14/15) — post-bot it emits no new turns and would
 * feed frozen telegram threads forever, bounded only by the retry cap. The
 * job never rewrites a brain — it only SEEDS a minimal one when none exists;
 * the update-brain skill under pa/docs/thread-brain-turn-contract.md advances
 * the `covers=` stamp.
 *
 * Provenance: this job originally reused the platform's GLOBAL operator-idle
 * window (runWhen:'idle') as its trigger. That gate was removed by operator
 * directive 2026-11-13 — per-thread quiet replaces it: a thread is a
 * candidate only when its NEWEST turn is at least the quiet window old
 * (15 min default), regardless of whether the operator is active elsewhere.
 * Activity in one thread must not block a quiet thread's upkeep.
 *
 * Loop guards (operator directive 2026-11-13, "avoid the infinite loop"),
 * kept through the retarget: (A) a thread whose topic-brains dir has NO
 * BRAIN.md is NOT skipped — it is SEEDED a minimal brain on its first quiet
 * pass (nothing else creates a lane brain: nightly consolidation ignores
 * lane turns); a failed seed write spends no attempt; a `mergedInto`
 * registry entry still skips; (B) an in-process retry cap bounds
 * dispatch attempts to 2 per (thread key, newest-turn timestamp) burst
 * (reason 'retry-cap' beyond that) because a failed brain turn's outcome is
 * invisible to this job. A dispatch-time 'already-running' skip (another
 * process holds the per-key lock) counts as an attempt, and so does a
 * dispatch that THROWS without ever resolving into an outcome (2026-11-18
 * deep-recheck: a throw recorded nowhere re-candidated every pass forever) —
 * same rationale as the old deduped-append note: the work is held elsewhere
 * or invisibly failing, which is exactly the state the cap bounds.
 *
 * Turn source: the unified lane records ONLY
 * (`<paHome>/voice-inbox/lane-threads/<key>.json` — the vi server's thread
 * store) for keys matching topic-brains dirs with a `0_<digits>` prefix (the
 * pwa mint prefix; chatId 0). Each lane record IS one turn, so the lane's
 * newest-seen turn is the max `updatedAt` across the store file's records.
 * The frozen telegram-keyed dirs (any other key shape) are NEVER
 * dispatched — they go quiet naturally; the executor refuses them
 * independently (the twin-regex pattern: one guard each side).
 *
 * Ordering invariant (WP-A's lesson carried into the funnel): the BRAIN.md
 * read happens BEFORE the lane read and before any lock interaction; a
 * brainless thread's seed is written only after every funnel gate passes.
 *
 * Idempotence with the central skill (INTAKE decision 9): both writers honour
 * the `covers=` stamp, so whichever covers to T first makes the other a no-op.
 *
 * The funnel itself writes nothing; its effects are the seed write (only
 * for a brainless lane that passed every gate) and the dispatch (whose
 * executor never writes a lane store — the quiet clock stays honest by
 * construction). A broken read is a WARN, never a crash: this runs inside
 * the catchup maintenance lane, where a throw is a failed job.
 */

import { mkdir, readFile, readdir, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { paHome } from '../../../paths.js';
import { log } from '../../log.js';
import { PWA_INBOX_LANE_STORE_KEY_RE, routingKeyOfStoreKey, isMemberLaneStoreKey } from '../../lane-engine/lane-key.js';
import {
  dispatchBrainTurn,
  parseBrainStamp,
  type BrainTurnInput,
  type BrainTurnOutcome,
} from '../../thread-brain-dispatch.js';
import { readTopicRegistry } from '../../topic-registry.js';
import type { TopicRegistryEntry } from '../../topic-registry.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'thread-brain-turns';
const MINUTE = 60_000;

/** Declared cadence: 15 minutes, unconditional (the central memory update runs
 *  daily since 2026-11-08; this job is the per-thread rhythm; the quiet
 *  window, not an idle gate, decides which threads fire). */
export const EVERY_MS = 15 * MINUTE;
/** Per-thread quiet window default: a thread is a candidate only when its
 *  NEWEST turn is at least this old (operator directive 2026-11-13).
 *  Overridable per config via `idle.idle_after_minutes` (the same field the
 *  global idle gate reads — one definition). */
export const DEFAULT_THREAD_QUIET_MS = 15 * MINUTE;
/** Per-pass dispatch cap. A first pass after a long quiet spell must not
 *  spawn a fleet of hidden turns at once; the next pass takes the next five. */
export const MAX_DISPATCHES_PER_PASS = 5;
/** Retry cap (operator directive 2026-11-13): at most this many dispatch
 *  attempts per (thread key, newest-turn timestamp) per process lifetime. A
 *  failed turn's outcome is invisible to this job — the covers stamp never
 *  advances — so without the cap the same work would re-dispatch every pass,
 *  forever. Deliberately per-process only: a restart wipes the guard, which
 *  costs one bounded re-learn attempt and adds no durable state. Map growth
 *  is bounded by distinct threads seen (hundreds at most); no eviction
 *  needed. */
const RETRY_CAP_PER_TURN = 2;
const lastDispatchByThread = new Map<string, { turnTsMs: number; count: number }>();

/** Test seam: wipes the per-process retry guard so state cannot leak between
 *  tests (or between bursts a test wants to start fresh). */
export function _resetRetryGuardForTest(): void {
  lastDispatchByThread.clear();
}

const BRAIN_DIR = 'topic-brains';
/** The lane store location (telegram-elimination WP-10): the same path rule
 *  the vi server's thread store writes and voice-inbox-fallback.ts reads for
 *  `0_<seq>` keys — `<paHome>/voice-inbox/lane-threads/<key>.json`. */
const LANE_THREADS_SUBDIR = join('voice-inbox', 'lane-threads');
/** A lane-keyed topic-brains dir: `0_<digits>` (chatId 0, the pwa mint
 *  prefix), or — WP-10, member-tenant leak fence, 2026-11-18 — a member
 *  lane's suffixed store key `0_<digits>.t-<tenantId>` (member lanes join
 *  the nightly walk into HER brain dir + HER lane store file). Any other
 *  key shape is the frozen telegram family, never dispatched. Chat-0
 *  anchored (PWA_INBOX_LANE_STORE_KEY_RE): the FULL store-key grammar
 *  (PWA_LANE_STORE_KEY_RE) would also admit negative-chat TELEGRAM topics
 *  into the pwa walk. The executor validates with the SAME shared constant
 *  (one import each side — the twin pattern, now drift-proof). */
const LANE_KEY_RE = PWA_INBOX_LANE_STORE_KEY_RE;

export interface ThreadBrainTurnsDeps {
  readFileFn?: (path: string) => Promise<string>;
  readdirFn?: (path: string) => Promise<string[]>;
  /** The executor seam: performs one hidden brain turn for the candidate.
   *  Default: the real `dispatchBrainTurn` from
   *  `lib/thread-brain-dispatch.ts`. Tests inject a recording fake — the
   *  executor's own suite (thread-brain-dispatch.test.ts) owns the real
   *  dispatch behavior. */
  dispatchBrainTurnFn?: (input: BrainTurnInput) => Promise<BrainTurnOutcome>;
  /** The per-thread quiet window in ms (a thread is a candidate only when its
   *  newest turn is at least this old). Default reads
   *  `idle.idle_after_minutes` like `loadResolvedIdleConfig` does, 15 min on
   *  any failure. */
  quietMsFn?: () => Promise<number>;
  /** Clock seam (ctx.now in production; no Date.now() in the job body). */
  nowFn?: () => Date;
  /** Seed-write seam: create a minimal BRAIN.md for a brainless lane that
   *  passed every funnel gate. Default mkdirs `dirname(path)` recursively
   *  then writes `content` utf8 with flag 'wx' — the `wx` flag is the race
   *  guard: a brain created by anyone else in the meantime is never
   *  overwritten. An `EEXIST` rejection is not a failure (dispatch anyway);
   *  any other rejection skips the pass for this lane without spending an
   *  attempt. */
  writeSeedFn?: (path: string, content: string) => Promise<void>;
  /** Topic-registry seam (sync, fail-open): consulted for a brainless
   *  OPERATOR lane only — `mergedInto` skips, a registry `name` titles the
   *  seed. NEVER consulted for a member key. Default `readTopicRegistry`
   *  (returns [] on a missing/corrupt file). */
  readRegistryFn?: () => TopicRegistryEntry[];
}

// ---------------------------------------------------------------------------
// Defaults — every one of them is the production implementation
// ---------------------------------------------------------------------------

/** Production seed write: mkdir the brain dir recursively, then exclusive-
 *  create BRAIN.md (`flag: 'wx'` never overwrites a brain created in the
 *  meantime). */
async function writeSeedDefault(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, { encoding: 'utf8', flag: 'wx' });
}

/** Resolves the per-thread quiet window through the same config surface
 *  `loadResolvedIdleConfig` reads — dynamic import of config.js, the
 *  `cfg.idle?.idle_after_minutes` access path, defaults on any failure — so
 *  both readers stay one definition. The fallback differs on purpose: the
 *  quiet window defaults to 15 min (operator directive 2026-11-13), not the
 *  idle gate's 30-min DEFAULT_IDLE_AFTER_MINUTES. */
async function quietMsDefault(): Promise<number> {
  try {
    const { loadConfig } = await import('../../../config.js');
    const cfg = await loadConfig();
    return (cfg.idle?.idle_after_minutes ?? DEFAULT_THREAD_QUIET_MS / MINUTE) * MINUTE;
  } catch (err: any) {
    log('warn', MODULE, 'config unreadable; thread quiet window defaults to 15 min', { error: err?.message ?? String(err) });
    return DEFAULT_THREAD_QUIET_MS;
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** A topic-brains dir name (a lane STORE key, WP-10: possibly member-
 *  suffixed `0_5.t-<tenantId>`) → its ROUTING parts. The `.t-<id>` suffix is
 *  stripped BEFORE splitting so the extracted chat/thread parts stay the
 *  routing parts — a naive split of `0_0.t-<id>` yields the malformed thread
 *  id `0.t-<id>`. The thread id is the suffix after the LAST underscore
 *  (chat ids are negative numbers, never underscored). */
export function splitTopicBrainDir(dirName: string): { chatId: number; threadId: string } | null {
  const key = routingKeyOfStoreKey(dirName);
  const idx = key.lastIndexOf('_');
  if (idx <= 0 || idx === key.length - 1) return null;
  const chatId = Number(key.slice(0, idx));
  const threadId = key.slice(idx + 1);
  if (!Number.isFinite(chatId)) return null;
  return { chatId, threadId };
}

/**
 * The newest turn in a lane store file's raw JSON: the max `updatedAt` across
 * its records (each lane record IS one turn). Records with a
 * missing/unparseable `updatedAt` are skipped; a file with none left, a
 * non-object, or unparseable JSON yields null — the lane contributes nothing
 * this pass (the fail-open direction; the caller warns and moves on).
 */
export function newestLaneTurn(raw: string): { tsMs: number; ts: string } | null {
  let obj: unknown;
  try {
    obj = JSON.parse(String(raw));
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
  let best: { tsMs: number; ts: string } | null = null;
  for (const rec of Object.values(obj as Record<string, unknown>)) {
    if (!rec || typeof rec !== 'object') continue;
    const ts = (rec as Record<string, unknown>).updatedAt;
    if (typeof ts !== 'string') continue;
    const tsMs = Date.parse(ts);
    if (!Number.isFinite(tsMs)) continue;
    if (best === null || tsMs > best.tsMs) best = { tsMs, ts };
  }
  return best;
}

/** Whether any lane record in the raw store JSON is `running`/`queued` — a
 *  live turn owns the thread until it settles, and dispatching a brain turn
 *  under it would race the conversation's own worker. Tolerant: an
 *  unparseable file reads as no live record (the newest-turn skip already
 *  handled that shape). */
function laneHasLiveRecord(raw: string): boolean {
  let obj: unknown;
  try {
    obj = JSON.parse(String(raw));
  } catch {
    return false;
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return false;
  for (const rec of Object.values(obj as Record<string, unknown>)) {
    if (!rec || typeof rec !== 'object') continue;
    const status = (rec as Record<string, unknown>).status;
    if (status === 'running' || status === 'queued') return true;
  }
  return false;
}

/** A dispatch candidate: the funnel output plus whether THIS pass must seed
 *  a minimal brain first (`seed` is true only when BRAIN.md was missing). */
interface Candidate extends BrainTurnInput {
  seed: boolean;
}

/** The seeded `covers=` value: epoch, which the stamp parser reads as
 *  covers=0 (stale) — the turn re-covers from the start. */
const SEED_COVERS_ISO = '1970-01-01T00:00:00.000Z';

/** Seed title, in this order: a member key → `Conversation <threadId>`
 *  (never the registry — the WP-5 fence); an operator key with a registry
 *  entry whose `name` trims non-empty AND whose `tenant` is undefined → that
 *  trimmed name; otherwise `Conversation <threadId>`. */
function seedTitleFor(key: string, readRegistryFn: () => TopicRegistryEntry[]): string {
  const parts = splitTopicBrainDir(key);
  const fallback = `Conversation ${parts?.threadId ?? key}`;
  if (isMemberLaneStoreKey(key)) return fallback;
  const entry = readRegistryFn().find((e) => e.key === key);
  const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
  if (name.length > 0 && entry?.tenant === undefined) return name;
  return fallback;
}

/** The minimal seeded brain: title line first, stamp second, one trailing
 *  newline. `consolidated=` is the job's own clock; `covers=` is epoch. */
function seedContent(title: string, nowMs: number): string {
  return `# ${title}\n<!-- topic-brain: consolidated=${new Date(nowMs).toISOString()} covers=${SEED_COVERS_ISO} -->\n`;
}

/** The `threadId` recorded on a skippedThreads entry. */
function threadIdOf(key: string): string {
  return splitTopicBrainDir(key)?.threadId ?? key;
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

export async function runThreadBrainTurns(
  ctx: MaintenanceJobContext,
  deps: ThreadBrainTurnsDeps = {},
): Promise<MaintenanceJobResult> {
  const nowMs = deps.nowFn ? deps.nowFn().getTime() : ctx.now;
  const readFileFn = deps.readFileFn ?? ((p: string) => readFile(p, 'utf8'));
  const readdirFn = deps.readdirFn ?? ((p: string) => readdir(p));
  const dispatchBrainTurnFn = deps.dispatchBrainTurnFn ?? dispatchBrainTurn;
  const writeSeedFn = deps.writeSeedFn ?? writeSeedDefault;
  const readRegistryFn = deps.readRegistryFn ?? readTopicRegistry;

  const warnings: string[] = [];
  const warn = (message: string, context?: Record<string, unknown>): void => {
    warnings.push(message);
    log('warn', MODULE, message, context);
  };
  /** Keys actually seeded this pass (always an array in the detail). */
  const seeded: string[] = [];
  const result = (items: number, extra: Record<string, unknown> = {}): MaintenanceJobResult => ({
    touched: items,
    detail: { items, seeded, ...(warnings.length > 0 ? { warnings } : {}), ...extra },
  });

  // --- 1. the topic-brains dirs ------------------------------------------
  const brainsRoot = join(paHome(), BRAIN_DIR);
  let dirNames: string[];
  try {
    dirNames = await readdirFn(brainsRoot);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      log('debug', MODULE, 'no topic-brains directory — nothing to cover', { path: brainsRoot });
      return result(0, { skipped: 'no-brain-dirs' });
    }
    warn(`topic-brains directory unreadable (${err?.message ?? String(err)}); nothing dispatched this pass`);
    return result(0, { skipped: 'brain-dirs-unreadable' });
  }

  // --- 2. the funnel (lane source only): stale covers, not folded, settled,
  //        and quiet for at least the quiet window → a dispatch candidate
  const candidates: Candidate[] = [];
  const skipped: Array<{ threadId: string; reason: string }> = [];

  let quietMs = DEFAULT_THREAD_QUIET_MS;
  try {
    quietMs = await (deps.quietMsFn ?? quietMsDefault)();
  } catch (err: any) {
    warn(`thread quiet-window read failed (${err?.message ?? String(err)}); defaulting to 15 min`);
  }

  let laneConsidered = 0;
  for (const name of dirNames) {
    if (!LANE_KEY_RE.test(name)) continue;
    const parts = splitTopicBrainDir(name);
    if (!parts) continue;
    laneConsidered += 1;

    // The BRAIN.md read comes FIRST — before the lane read, before any lock
    // interaction (WP-A's ordering lesson: a brainless thread must never
    // churn lock rows).
    let content: string;
    let brainMissing = false;
    try {
      content = await readFileFn(join(brainsRoot, name, 'BRAIN.md'));
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        warn(`BRAIN.md unreadable in ${name} (${err?.message ?? String(err)}); skipping it this pass`);
        skipped.push({ threadId: parts.threadId, reason: 'brain-unreadable' });
        continue;
      }
      // Guard A reworked (2026-12-05): a missing BRAIN.md is NOT skipped —
      // it becomes a SEED candidate. The trigger seeds a minimal brain on
      // this first quiet pass because no other path creates a lane brain
      // (nightly consolidation ignores lane turns); a failed seed write
      // spends no attempt; a `mergedInto` registry entry still skips.
      brainMissing = true;
      content = '';
    }

    const stamp = brainMissing
      ? { coversMs: 0, covers: '', foldedInto: null }
      : parseBrainStamp(content);
    if (stamp.foldedInto !== null) {
      skipped.push({ threadId: parts.threadId, reason: `folded-into:${stamp.foldedInto}` });
      continue;
    }

    // Merged lanes: only a brainless OPERATOR lane consults the registry
    // (member keys NEVER do — the WP-5 fence: the operator's registry row
    // must not surface in a member lane). A registry lane merged away is
    // never seeded.
    if (brainMissing && !isMemberLaneStoreKey(name)) {
      const entry = readRegistryFn().find((e) => e.key === name);
      const mergedInto = typeof entry?.mergedInto === 'string' && entry.mergedInto.length > 0 ? entry.mergedInto : null;
      if (mergedInto !== null) {
        skipped.push({ threadId: parts.threadId, reason: `merged-into:${mergedInto}` });
        continue;
      }
    }

    // The lane read (fail-open): no lane store file = the lane never produced
    // turns; a quiet skip. An unreadable store only removes this lane's
    // candidate, never the pass.
    let raw: string;
    try {
      raw = await readFileFn(join(paHome(), LANE_THREADS_SUBDIR, `${name}.json`));
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        warn(`lane record unreadable for ${name} (${err?.message ?? String(err)}); skipping it this pass`);
        skipped.push({ threadId: parts.threadId, reason: 'lane-record-unreadable' });
      }
      continue;
    }
    const newest = newestLaneTurn(raw);
    if (newest === null) {
      warn(`lane record for ${name} has no parseable turn timestamps; skipping it this pass`);
      skipped.push({ threadId: parts.threadId, reason: 'lane-turns-unparseable' });
      continue;
    }

    if (newest.tsMs <= stamp.coversMs) {
      skipped.push({ threadId: parts.threadId, reason: 'covered' });
      continue;
    }

    // A lane record still running/queued owns the thread — a brain turn
    // dispatched under it would race the conversation's own worker.
    if (laneHasLiveRecord(raw)) {
      skipped.push({ threadId: parts.threadId, reason: 'lane-turn-in-flight' });
      continue;
    }

    // Per-thread quiet (operator directive 2026-11-13): the lane's NEWEST
    // turn (user or assistant — no role filter) must be at least the quiet
    // window old. No warn for this skip — it is the common case for busy
    // threads; the skippedThreads entry suffices.
    if (nowMs - newest.tsMs < quietMs) {
      skipped.push({ threadId: parts.threadId, reason: 'thread-active' });
      continue;
    }

    // Loop guard B: with the newest turn UNCHANGED, at most RETRY_CAP_PER_TURN
    // attempts per process. Beyond that the same work is almost certainly
    // failing invisibly (a failed turn never advances the covers stamp) —
    // stop burning a hidden turn on it every pass. The cap resets naturally
    // when a genuinely newer turn arrives (different ts → fresh burst).
    const prior = lastDispatchByThread.get(name);
    if (prior !== undefined && prior.turnTsMs === newest.tsMs && prior.count >= RETRY_CAP_PER_TURN) {
      skipped.push({ threadId: parts.threadId, reason: 'retry-cap' });
      continue;
    }

    candidates.push({ key: name, coversMs: stamp.coversMs, turnTsMs: newest.tsMs, seed: brainMissing });
  }

  // --- 3. seed brainless lanes, then dispatch, oldest brain first, in parallel
  candidates.sort((a, b) => a.coversMs - b.coversMs);
  const take = candidates.slice(0, MAX_DISPATCHES_PER_PASS);
  const dispatches: BrainTurnOutcome[] = [];
  /** Dispatches that finished ok but did NOT advance the covers stamp. */
  const stalled: string[] = [];
  let dispatched = 0;
  // Phase A — seed every seeded candidate first (parallel); a failed seed
  // write spends no attempt and removes ONLY that lane from dispatch.
  const seedFailed = new Set<string>();
  await Promise.all(
    take.map(async (c) => {
      if (!c.seed) return;
      // Seed before dispatch: a minimal brain for a brainless lane, written
      // only after EVERY funnel gate passed. `wx` is the race guard.
      const brainPath = join(brainsRoot, c.key, 'BRAIN.md');
      const content = seedContent(seedTitleFor(c.key, readRegistryFn), nowMs);
      try {
        await writeSeedFn(brainPath, content);
        seeded.push(c.key);
      } catch (err: any) {
        if (err?.code === 'EEXIST' || String(err?.message ?? err).includes('EEXIST')) {
          // Someone created the brain in the meantime — dispatch anyway.
          log('debug', MODULE, 'seed target already exists — dispatching without seeding', { key: c.key });
        } else {
          // NOTHING was attempted — no dispatch, no retry-cap spend; the
          // next pass retries.
          warn(`seed write failed for ${c.key} (${err?.message ?? String(err)})`);
          skipped.push({ threadId: threadIdOf(c.key), reason: 'seed-write-failed' });
          seedFailed.add(c.key);
        }
      }
    }),
  );

  // Phase B — dispatch, oldest brain first, in parallel (take order).
  const dispatchable = take.filter((c) => !seedFailed.has(c.key));
  await Promise.all(
    dispatchable.map(async (c) => {
      try {
        const out = await dispatchBrainTurnFn({ key: c.key, turnTsMs: c.turnTsMs, coversMs: c.coversMs });
        dispatches.push(out);
        if (out.mode !== 'skipped') {
          dispatched += 1;
        } else {
          log('info', MODULE, 'dispatch skipped for this thread', { key: c.key, reason: out.reason ?? 'unknown' });
        }
        // Stall visibility (no behaviour change): a finished, ok turn that
        // did not advance the covers stamp past where it started. The
        // attempt still counts against the retry cap.
        if (out.mode !== 'skipped' && out.ok === true && out.coversAfterMs !== undefined && out.coversAfterMs <= c.coversMs) {
          warn('brain turn finished without advancing the covers stamp', { key: c.key });
          stalled.push(c.key);
        }
      } catch (err: any) {
        warn(`dispatch failed for ${c.key} (${err?.message ?? String(err)})`);
      } finally {
        // EVERY outcome — including a skipped/'already-running' AND a dispatch
        // that THREW (no outcome at all) — counts as an attempt: the work is
        // held elsewhere or invisibly failing, which is exactly the state the
        // cap is bounding (the old deduped-append note, same rationale). A
        // throw recorded nowhere would re-candidate every pass forever.
        const prev = lastDispatchByThread.get(c.key);
        lastDispatchByThread.set(c.key, {
          turnTsMs: c.turnTsMs,
          count: prev !== undefined && prev.turnTsMs === c.turnTsMs ? prev.count + 1 : 1,
        });
      }
    }),
  );

  if (dispatched > 0) {
    log('info', MODULE, 'dispatched hidden brain turns', {
      dispatched,
      candidates: candidates.length,
      keys: dispatches.filter((d) => d.mode !== 'skipped').map((d) => d.key),
    });
  }

  return result(dispatched, {
    dispatches,
    laneConsidered,
    ...(stalled.length > 0 ? { stalled } : {}),
    ...(skipped.length > 0 ? { skippedThreads: skipped } : {}),
  });
}

export const threadBrainTurnsJob: MaintenanceJob = {
  name: 'thread-brain-turns',
  host: 'pa',
  everyMs: EVERY_MS,
  description:
    'Per-thread quiet trigger for the hidden brain-upkeep turns: every 15 min, unconditionally, ' +
    'dispatches (not enqueues) one hidden brain turn per `0_<seq>` lane (or member-suffixed `0_<seq>.t-<id>` ' +
    'store key — WP-10, 2026-11-18: member lanes consolidate into HER brain dir) whose BRAIN.md covers= stamp ' +
    'lags its newest lane turn AND whose newest turn is at least the quiet window old (15 min default; cap 5 ' +
    'per pass, oldest covers first, in parallel). A lane with no brain is seeded on its first quiet pass ' +
    '(a minimal BRAIN.md — title from the topic registry for operator lanes, `Conversation <n>` for member ' +
    'lanes, covers at epoch) and dispatched; a failed seed write spends no attempt; merged-into registry lanes ' +
    'are skipped. Since 2026-11-17 the dispatch runs through ' +
    'lib/thread-brain-dispatch.ts — an in-session continuation of the captured CLI session, ' +
    'fresh-with-briefing fallback, 20-min bound, blackboard-locked per key; the topic-task brain carrier is ' +
    'retired (2026-11-17). ' +
    'Frozen telegram dirs (any non-chat-0 key shape, suffixed or not) are never dispatched. ' +
    'The operator-idle gate was removed by operator directive 2026-11-13 — per-thread quiet replaces it.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  runWhen: 'always',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runThreadBrainTurns(ctx);
  },
};
