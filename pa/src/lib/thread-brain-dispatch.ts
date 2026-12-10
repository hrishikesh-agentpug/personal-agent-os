/**
 * thread-brain-dispatch — the dispatch half of the per-thread quiet trigger
 * (SPEC: plans/2026-11-17-thread-brain-resume-SPEC.md, WP-A).
 *
 * The maintenance job (`thread-brain-turns`) decides WHEN a conversation's
 * brain needs upkeep; THIS module performs the hidden brain turn itself.
 * Since 2026-11-17 the turn dispatches from here instead of being handed to
 * a work carrier (its only drainer died with the telegram bot's excision):
 *
 * - D2 (in-session continuation): the lane record's captured CLI session is
 *   resumed in-session — the conversation context is the session's own
 *   history. Resume args attach PER HOP (the session's own worker or its
 *   resume-compatible sibling only; every other hop starts fresh), so a
 *   failed-over hop runs fresh-with-briefing, never contextless. The
 *   recorded `mode` names the SERVING worker's attach state: 'resumed' only
 *   when the worker that actually served the turn carried resume args.
 *   A brain whose `covers=` is 0 is never resumed — it always runs
 *   fresh-with-briefing, because the session's memory of having
 *   consolidated cannot be trusted against an empty file.
 * - D4 (briefing always present): every prompt carries a "Turns to
 *   consolidate" block built read-only from the lane records of the
 *   since-covers window, so the fresh arm (no valid captured session) is
 *   never contextless either. The base prompt is the frozen BRAIN task
 *   text, never edited here.
 * - D1 (quiet honesty by construction): this module NEVER writes a lane or
 *   thread store — no record creator, no record updater, no task appender
 *   of any kind appears in this file. The quiet clock reads conversation
 *   turns only, with zero reader cooperation. `onSessionId` is deliberately
 *   OMITTED: the voice-inbox server is the single writer of its own store.
 * - D1 (awareness): a brain turn serves no operator turn and is not a
 *   free-stack lane — it emits no async-work rows and no registry lines.
 *   The maintenance ledger detail and the JSONL trail under
 *   `<paHome>/logs/thread-brain-turns/<key>.jsonl` are the only audit
 *   surfaces.
 * - D5 (double-dispatch guard): one blackboard lock per thread key
 *   (`thread-brain-turn:<key>`), try-once (timeoutMs 0 — the 2026-09-13
 *   firstAttempt semantics make 0 a real try), heartbeat renewal, released
 *   in `finally`. A busy lock reads as skipped/'already-running' — the
 *   loop pass and a manual `pa maintenance run` can never double-spend a
 *   hidden turn on the same thread.
 * - G-FROZEN (frozen-key refusal): only `0_<digits>` keys (the pwa mint
 *   prefix) and their member-suffixed store keys (`0_<digits>.t-<tenantId>`,
 *   WP-10 2026-11-18) are dispatchable. A frozen telegram-era key —
 *   negative-chat, suffixed or not — is refused before any lock, any read
 *   and any dispatch; brain upkeep must never write a frozen brain.
 *
 * Deliberate floor: there is NO routing ask on this dispatch. No
 * `PA_ROUTING_*` env is composed, no candidate order is passed, no
 * model/effort pin is fabricated — an operator turn's `getEnv` carries
 * exactly `{ PA_WORKER_CLI }` and the ladder's fail-open floor picks the
 * worker; a member lane's getEnv additionally carries the tenant stamps
 * (WP-9/WP-10) and the own-space reach dirs `PA_MEMBER_SPACE_DIR` /
 * `PA_COMMON_SPACE_DIR` (WP-4 2026-11-26). Precedent: the
 * cooldown-recovery probe dispatches run unpinned too. This
 * is honest absence, never a made-up decision word.
 */

import { readFile, mkdir, appendFile } from 'fs/promises';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { paHome } from '../paths.js';
import { log } from './log.js';
import { BRAIN_TASK_PROMPT } from './topic-tasks.js';
import { isLaneSessionValid, resumeArgsForWorker } from './lane-engine/session-resume.js';
import { PWA_INBOX_LANE_STORE_KEY_RE, isMemberLaneStoreKey } from './lane-engine/lane-key.js';
import { blackboard, startLockRenewal } from '../blackboard.js';
import { loadSecrets } from '../secrets.js';
import { filterSecretsForMember, memberEnvBlanks } from './member-env.js';
import { memberReachEnv } from './knowledge-spaces.js';
import type { CommandResult, RunOptions } from '../types.js';
import type { ThreadSessionInfo } from './lane-engine/thread-store.js';

const MODULE = 'thread-brain-dispatch';

// --- Constants ------------------------------------------------------------

/** The hidden-turn contract bounds one brain turn at 20 minutes. */
export const BRAIN_TURN_TIMEOUT_MS = 20 * 60_000;
/** The dispatch resource prefix — namespaces the per-thread worker slot and
 *  the concurrent-dispatch hold away from lane resources. */
export const BRAIN_TURN_RESOURCE_PREFIX = 'pwa-brain-';
/** The D5 per-key blackboard lock prefix. */
export const BRAIN_TURN_LOCK_PREFIX = 'thread-brain-turn:';
/** Briefing selection caps (D4): at most 20 turns and 16 000 chars total. */
export const BRAIN_BRIEFING_TURN_CAP = 20;
export const BRAIN_BRIEFING_MAX_CHARS = 16_000;
/** Per-turn excerpt caps inside the briefing block (D4). */
export const BRIEFING_GOAL_EXCERPT_CHARS = 800;
export const BRIEFING_RESULT_EXCERPT_CHARS = 1600;
/** A dispatchable thread key: `0_<digits>` (chatId 0, the pwa mint prefix),
 *  or — WP-10, member-tenant leak fence, 2026-11-18 — a member lane's
 *  suffixed store key `0_<digits>.t-<tenantId>` (her brain turn dispatches
 *  with the member env stamps; see getEnv). Any other key shape is the
 *  frozen telegram family — never dispatched. Chat-0 anchored
 *  (PWA_INBOX_LANE_STORE_KEY_RE): the FULL store-key grammar would also
 *  admit negative-chat TELEGRAM keys. The trigger validates with the SAME
 *  shared constant (one import each side — the twin pattern, now
 *  drift-proof). */
export const LANE_KEY_RE = PWA_INBOX_LANE_STORE_KEY_RE;

/** The tenant id a member store key carries (`0_5.t-1700000000001` →
 *  `t-1700000000001`, the `t-` prefix rides the suffix), or undefined for an
 *  unsuffixed (operator) key. */
export function tenantIdOfStoreKey(key: string): string | undefined {
  const m = /\.t-(\d+)$/.exec(key);
  return m ? `t-${m[1]}` : undefined;
}

// --- The stamp grammar (moved VERBATIM from the trigger job) --------------

/** `<!-- topic-brain: consolidated=<iso> covers=<iso> [folded-into=<key>] -->`
 *  — the stamp grammar `pa/scripts/topic_brains.py` writes and reads (its own
 *  reader searches the file HEADER, not line 1: when the brain opens with an
 *  H1 the stamp lands on line 2, which is the shape of every real BRAIN.md on
 *  this machine). One regex, one parse. */
export const STAMP_RE = /<!-- topic-brain: consolidated=([^\s]+) covers=([^\s]+)(?: folded-into=([^\s]+))? ?-->/;
/** The stamp lives in the header block. 4 KiB is the window topic_brains.py
 *  itself reads — a stamp pushed past it is not the stamp of this brain. */
export const STAMP_HEADER_CHARS = 4096;

export interface BrainStamp {
  coversMs: number;
  covers: string;
  foldedInto: string | null;
}

/**
 * Parse the `<!-- topic-brain: … -->` stamp out of a BRAIN.md header.
 * No stamp, an unreadable one, or an unparseable `covers=` value all read as
 * covers = epoch 0 — i.e. STALE. That is the safe direction: the hidden turn
 * re-covers and advances the stamp, whereas guessing "fresh" would strand a
 * thread's brain forever.
 */
export function parseBrainStamp(content: string): BrainStamp {
  const header = String(content).slice(0, STAMP_HEADER_CHARS);
  const m = STAMP_RE.exec(header);
  if (!m) return { coversMs: 0, covers: '', foldedInto: null };
  const coversMs = Date.parse(m[2]);
  return {
    coversMs: Number.isFinite(coversMs) ? coversMs : 0,
    covers: m[2],
    foldedInto: m[3] ?? null,
  };
}

// --- Types ----------------------------------------------------------------

export interface BrainTurnInput {
  key: string;
  turnTsMs: number;
  coversMs: number;
}

export interface BrainTurnOutcome {
  key: string;
  mode: 'resumed' | 'fresh' | 'skipped';
  worker?: string;
  ok: boolean;
  coversBeforeMs: number;
  coversAfterMs?: number;
  reason?: string;
  outputHead?: string;
}

/** Default failover entry: the lazy import mirrors workers.ts's own lazy
 *  pattern (worker-exec.js is heavy; the maintenance lane must not pay for
 *  it on a skip path). */
async function runWithFailoverDefault(
  prompt: string,
  options: RunOptions,
): Promise<{ result: CommandResult; worker: string }> {
  const { runWithFailover } = await import('../workers.js');
  return runWithFailover(prompt, options);
}

/** Default audit trail: one JSONL line per turn under
 *  `<paHome>/logs/thread-brain-turns/<key>.jsonl`. */
async function appendTrailDefault(key: string, line: Record<string, unknown>): Promise<void> {
  const trailDir = join(paHome(), 'logs', 'thread-brain-turns');
  await mkdir(trailDir, { recursive: true });
  await appendFile(join(trailDir, `${key}.jsonl`), `${JSON.stringify(line)}\n`, 'utf8');
}

export interface BrainDispatchDeps {
  /** Reads the brain and lane files. Default: real fs read. */
  readFileFn?: (path: string) => Promise<string>;
  /** 24 h TTL + transcript existence. Default: the lane engine's validator. */
  laneSessionValidFn?: (session: ThreadSessionInfo, cwd?: string) => Promise<boolean>;
  /** The per-hop compat gate (own worker or RESUME_COMPATIBLE sibling only).
   *  Default: `resumeArgsForWorker`. */
  resumeArgsFn?: (session: ThreadSessionInfo, workerName: string) => string[] | undefined;
  /** The failover dispatch. Default: lazy `runWithFailover`. */
  runWithFailoverFn?: (
    prompt: string,
    options: RunOptions,
  ) => Promise<{ result: CommandResult; worker: string }>;
  /** Default: `loadSecrets` (the secret_allowlist seam consumes it). */
  loadSecretsFn?: () => Promise<Record<string, string>>;
  /** The D5 guard. Default: `blackboard.acquireLock` (try-once at 0 ms). */
  acquireLockFn?: (
    resource: string,
    agent: string,
    pid: number,
    timeoutMs: number,
    contextId?: string,
  ) => Promise<boolean>;
  /** The D5 guard's release (always paired with acquireLockFn). Default:
   *  `blackboard.releaseLock`. */
  releaseLockFn?: (resource: string, agent: string, contextId?: string) => Promise<void>;
  /** Clock seam — timestamps the trail line. Default: `new Date()`. */
  nowFn?: () => Date;
  /** Audit trail writer. Default: appends
   *  `<paHome>/logs/thread-brain-turns/<key>.jsonl`. */
  appendTrailFn?: (key: string, line: Record<string, unknown>) => Promise<void>;
  /** Stamp reader seam (tests stub it). Default: the moved export. */
  parseBrainStampFn?: (content: string) => BrainStamp;
}

// --- Pure helpers ---------------------------------------------------------

/** Excerpt helper: clip on a hard cap (the briefing never cuts mid-record). */
function excerpt(text: unknown, cap: number): string {
  const s = typeof text === 'string' ? text : '';
  return s.length > cap ? s.slice(0, cap) : s;
}

/**
 * The newest record carrying a captured `session` among records whose status
 * is NOT running/queued (a live turn's session is mid-flight — resuming it
 * would race the conversation's own worker). Workdir: that record's
 * `workdir` when non-empty, else the thread's own topic-brains dir (the
 * same default the lane engine uses for continuation turns).
 */
export function pickSessionAndWorkdir(
  records: Array<Record<string, unknown>>,
  key: string,
): { session?: ThreadSessionInfo; workdir: string } {
  const fallbackWorkdir = join(paHome(), 'topic-brains', key);
  let best: { tsMs: number; session: ThreadSessionInfo; workdir: string } | undefined;
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    const status = typeof rec.status === 'string' ? rec.status : '';
    if (status === 'running' || status === 'queued') continue;
    const tsMs = Date.parse(typeof rec.updatedAt === 'string' ? rec.updatedAt : '');
    if (!Number.isFinite(tsMs)) continue;
    const session = rec.session as ThreadSessionInfo | undefined;
    if (!session || typeof session !== 'object') continue;
    if (typeof session.session_id !== 'string' || session.session_id.length === 0) continue;
    if (typeof session.worker !== 'string' || session.worker.length === 0) continue;
    if (!best || tsMs > best.tsMs) {
      const workdir =
        typeof rec.workdir === 'string' && rec.workdir.length > 0 ? rec.workdir : fallbackWorkdir;
      best = { tsMs, session, workdir };
    }
  }
  return best ? { session: best.session, workdir: best.workdir } : { workdir: fallbackWorkdir };
}

/**
 * The D4 briefing block, built READ-ONLY from the lane records: every turn
 * with `updatedAt` strictly after `coversMs`, newest-first selection capped
 * at BRAIN_BRIEFING_TURN_CAP turns / BRAIN_BRIEFING_MAX_CHARS total (a turn
 * that does not fit is dropped whole), reversed to chronological order. An
 * empty window renders as '' (the prompt stays the bare frozen text).
 */
export function buildBriefingSection(
  records: Array<Record<string, unknown>>,
  coversMs: number,
): string {
  interface WindowTurn {
    updatedAt: string;
    text: string;
  }
  const windowTurns: WindowTurn[] = [];
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    const updatedAt = typeof rec.updatedAt === 'string' ? rec.updatedAt : '';
    const tsMs = Date.parse(updatedAt);
    if (!Number.isFinite(tsMs) || tsMs <= coversMs) continue;
    const goal = excerpt(rec.goal, BRIEFING_GOAL_EXCERPT_CHARS);
    const lastResult = excerpt(rec.lastResult, BRIEFING_RESULT_EXCERPT_CHARS);
    const text =
      `## ${updatedAt}\n` +
      `Request: ${goal}\n` +
      `Reply: ${lastResult.length > 0 ? lastResult : '(none)'}`;
    windowTurns.push({ updatedAt, text });
  }
  if (windowTurns.length === 0) return '';
  windowTurns.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const picked: string[] = [];
  let total = 0;
  for (const t of windowTurns) {
    if (picked.length >= BRAIN_BRIEFING_TURN_CAP) break;
    if (total + t.text.length > BRAIN_BRIEFING_MAX_CHARS) continue; // dropped whole
    picked.push(t.text);
    total += t.text.length;
  }
  if (picked.length === 0) return '';
  picked.reverse();
  return `## Turns to consolidate (since covers=${new Date(coversMs).toISOString()})\n${picked.join('\n')}`;
}

/**
 * The prompt: the frozen BRAIN task text verbatim, then the briefing block.
 * The base prompt is never edited here (its 500-char cap and the contract
 * test's identity pin both bind).
 */
export function buildBrainTurnPrompt(briefing: string): string {
  return briefing.length > 0 ? `${BRAIN_TASK_PROMPT}\n\n${briefing}` : BRAIN_TASK_PROMPT;
}

// --- The dispatch ---------------------------------------------------------

/**
 * The single entry point. Order: frozen-key refusal → brain read (covers)
 * → D5 lock (try-once, renewed, released in finally) → lane read (tolerant)
 * → pre-dispatch re-check (the race closer) → session pick + validation →
 * failover dispatch (resume args per hop, no routing ask) → covers re-read
 * → trail line (fail-open). Skipped outcomes never dispatch and count as
 * `ok: false`.
 */
export async function dispatchBrainTurn(
  input: BrainTurnInput,
  deps: BrainDispatchDeps = {},
): Promise<BrainTurnOutcome> {
  const readFileFn = deps.readFileFn ?? ((p: string) => readFile(p, 'utf8'));
  const laneSessionValidFn = deps.laneSessionValidFn ?? isLaneSessionValid;
  const resumeArgsFn = deps.resumeArgsFn ?? resumeArgsForWorker;
  const runWithFailoverFn = deps.runWithFailoverFn ?? runWithFailoverDefault;
  const loadSecretsFn = deps.loadSecretsFn ?? loadSecrets;
  const acquireLockFn = deps.acquireLockFn ?? blackboard.acquireLock.bind(blackboard);
  const releaseLockFn = deps.releaseLockFn ?? blackboard.releaseLock.bind(blackboard);
  const nowFn = deps.nowFn ?? (() => new Date());
  const appendTrailFn = deps.appendTrailFn ?? appendTrailDefault;
  const parseBrainStampFn = deps.parseBrainStampFn ?? parseBrainStamp;

  const skip = (reason: string, coversBeforeMs: number): BrainTurnOutcome => ({
    key: input.key,
    mode: 'skipped',
    ok: false,
    coversBeforeMs,
    reason,
  });

  // (a) G-FROZEN: refuse before any lock, any read, any dispatch.
  if (!LANE_KEY_RE.test(input.key)) {
    log('warn', MODULE, 'refused a frozen (non-pwa) thread key — brain upkeep never touches the frozen family', {
      key: input.key,
    });
    return skip('frozen-key', input.coversMs);
  }

  // (b) the brain's covers stamp
  const brainPath = join(paHome(), 'topic-brains', input.key, 'BRAIN.md');
  let brainRaw: string;
  try {
    brainRaw = await readFileFn(brainPath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      // The trigger seeds a minimal BRAIN.md before dispatch; a missing file
      // here is a race (or a brain deleted mid-flight) and still skips.
      log('debug', MODULE, 'no BRAIN.md — seeded upstream; a missing file here is a race, skipping', { key: input.key });
      return skip('no-brain-file', input.coversMs);
    }
    log('warn', MODULE, 'BRAIN.md unreadable; skipping this thread', { key: input.key, error: err?.message ?? String(err) });
    return skip('brain-unreadable', input.coversMs);
  }
  const coversBeforeMs = parseBrainStampFn(brainRaw).coversMs;

  // (c) the D5 per-key lock: try-once (timeout 0 is a real try), renewed
  // while the dispatch runs, released in `finally`.
  const contextId = `brain-${input.key}-${randomBytes(4).toString('hex')}`;
  const lockResource = `${BRAIN_TURN_LOCK_PREFIX}${input.key}`;
  const acquired = await acquireLockFn(lockResource, MODULE, process.pid, 0, contextId);
  if (!acquired) {
    log('info', MODULE, 'another brain turn holds this thread — skipping (already-running)', { key: input.key });
    return skip('already-running', coversBeforeMs);
  }
  const renewal = startLockRenewal(lockResource, MODULE, contextId);
  try {
    // (d) the lane file — tolerant parse, fail-open to a skip (a garbage
    // store must never turn into a contextless dispatch).
    const lanePath = join(paHome(), 'voice-inbox', 'lane-threads', `${input.key}.json`);
    let laneRaw: string;
    try {
      laneRaw = await readFileFn(lanePath);
    } catch (err: any) {
      log('warn', MODULE, 'lane store unreadable; skipping this thread', { key: input.key, error: err?.message ?? String(err) });
      return skip('lane-store-unreadable', coversBeforeMs);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(laneRaw);
    } catch {
      return skip('lane-store-unreadable', coversBeforeMs);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return skip('lane-store-unreadable', coversBeforeMs);
    }
    const records = Object.values(parsed as Record<string, unknown>).filter(
      (r): r is Record<string, unknown> => r !== null && typeof r === 'object',
    );

    // (e) the pre-dispatch re-check — the race closer: a turn landed (or a
    // worker went live) between the trigger's funnel and this dispatch.
    const inFlight = records.some((r) => r.status === 'running' || r.status === 'queued');
    let maxTsMs = -Infinity;
    for (const r of records) {
      const t = Date.parse(typeof r.updatedAt === 'string' ? r.updatedAt : '');
      if (Number.isFinite(t) && t > maxTsMs) maxTsMs = t;
    }
    if (inFlight || maxTsMs !== input.turnTsMs) {
      log('info', MODULE, 'the lane became active between trigger and dispatch — skipping', {
        key: input.key,
        inFlight,
        maxTsMs,
        turnTsMs: input.turnTsMs,
      });
      return skip('lane-became-active', coversBeforeMs);
    }

    // (f) session pick + validation
    const { session, workdir } = pickSessionAndWorkdir(records, input.key);
    // A brain that has never been consolidated (covers=0: just seeded, or a
    // stamp-less file) is never RESUMED. A resumed session carries its own
    // memory of having consolidated; at covers=0 that memory is exactly what
    // is false, and it is what produced the 2026-12-05 no-op turns on a
    // freshly seeded brain (six ok=true outcomes, coversAfter still 0).
    // workdir still comes from the pick; only the session attach is skipped.
    const attached =
      coversBeforeMs > 0 && session && (await laneSessionValidFn(session, workdir)) ? session : undefined;
    if (coversBeforeMs === 0 && session) {
      log('info', MODULE, 'covers=0 — dispatching fresh instead of resuming the captured session', {
        key: input.key,
      });
    }

    // (g') Member reach (WP-4, account-isolation wave W3, 2026-11-26): resolve
    // her own-space folders BEFORE the dispatch. A member lane whose reach
    // cannot be resolved — a malformed tenant id, or the member dir cannot be
    // created (memberReachEnv returns null and never throws) — never spawns a
    // worker: a turn dispatched with no write target would consolidate
    // contextlessly. The operator path never touches this branch.
    const memberKey = isMemberLaneStoreKey(input.key);
    const reach = memberKey ? memberReachEnv(tenantIdOfStoreKey(input.key) ?? '') : undefined;
    if (memberKey && reach === null) {
      log('warn', MODULE, 'member reach unresolvable — skipping before the dispatch', { key: input.key });
      return skip('member-reach-unavailable', coversBeforeMs);
    }

    // (g) the dispatch — resume args REPLACE the hop-args slot (no router
    // bag, no hop args, no routing ask: deliberate floor, see the header).
    const prompt = buildBrainTurnPrompt(buildBriefingSection(records, coversBeforeMs));
    // Member gates (2026-11-23): a member lane's brain turn gets ONLY the AI-CLI
    // login keys (default-deny allowlist); operator keys keep the full map.
    const rawSecrets = await loadSecretsFn();
    const out = await runWithFailoverFn(prompt, {
      cwd: workdir,
      env: memberKey ? filterSecretsForMember(rawSecrets) : rawSecrets,
      timeout: BRAIN_TURN_TIMEOUT_MS,
      resource: `${BRAIN_TURN_RESOURCE_PREFIX}${input.key}`,
      contextId,
      ...(attached ? { preferredWorker: attached.worker } : {}),
      getExtraArgs: (w) => {
        if (!attached) return undefined;
        const ra = resumeArgsFn(attached, w.name);
        return ra && ra.length > 0 ? [...ra] : undefined;
      },
      getEnv: (w) => {
        // Operator keys keep the byte-identical floor: exactly
        // { PA_WORKER_CLI } (the deliberate no-routing-ask absence). Member
        // keys add the tenant stamps the WP-9 hook fence reads
        // (PA_WORKER_TENANT_ROLE) and task_complete.py's A-D13 attribution
        // rule reads (PA_VOICE_INBOX_TENANT).
        const env: Record<string, string> = { PA_WORKER_CLI: w.name };
        if (memberKey) {
          // Ambient copies of personal secrets in the base env are blanked too.
          Object.assign(env, memberEnvBlanks(rawSecrets));
          env.PA_WORKER_TENANT_ROLE = 'member';
          const tenantId = tenantIdOfStoreKey(input.key);
          if (tenantId !== undefined) env.PA_VOICE_INBOX_TENANT = tenantId;
          // WP-4 (2026-11-26): the reach stamps — her own space plus the
          // family's shared notes (read only). reach was resolved in (g') and
          // a null reach skipped the dispatch, so it is non-null here.
          Object.assign(env, reach);
        }
        return env;
      },
    });

    // (h) mode from the SERVING worker: 'resumed' only when the worker that
    // actually served the turn carried this session's resume args.
    const servedResumeArgs = attached ? resumeArgsFn(attached, out.worker) : undefined;
    const mode: 'resumed' | 'fresh' =
      attached !== undefined && servedResumeArgs !== undefined && servedResumeArgs.length > 0
        ? 'resumed'
        : 'fresh';
    const ok = out.result.success === true;

    // (i) covers re-read (fail-soft: an unreadable post-state is undefined)
    let coversAfterMs: number | undefined;
    try {
      coversAfterMs = parseBrainStampFn(await readFileFn(brainPath)).coversMs;
    } catch {
      coversAfterMs = undefined;
    }
    const outputHead = excerpt(String(out.result.output ?? '').split(/\r?\n/)[0] ?? '', 200);

    // (j) the trail line — fail-open (a trail write error is one warn)
    const line: Record<string, unknown> = {
      ts: nowFn().toISOString(),
      key: input.key,
      mode,
      worker: out.worker,
      ok,
      coversBefore: coversBeforeMs,
      coversAfter: coversAfterMs,
      outputHead,
    };
    try {
      await appendTrailFn(input.key, line);
    } catch (err: any) {
      log('warn', MODULE, 'trail write failed (fail-open)', { key: input.key, error: err?.message ?? String(err) });
    }

    return {
      key: input.key,
      mode,
      worker: out.worker,
      ok,
      coversBeforeMs,
      ...(coversAfterMs !== undefined ? { coversAfterMs } : {}),
      outputHead,
    };
  } finally {
    renewal.stop();
    try {
      await releaseLockFn(lockResource, MODULE, contextId);
    } catch (err: any) {
      log('warn', MODULE, 'lock release failed; the row ages toward the stale reap', {
        key: input.key,
        error: err?.message ?? String(err),
      });
    }
  }
}
