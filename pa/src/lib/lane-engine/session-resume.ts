/**
 * WP-1 (PWA continuation + batch semantics spec §2.3) — session capture,
 * validity and resume-args helpers for the unified lane engine. Port of the
 * Telegram bot's `session.ts` capture/validity half + `session-capture.ts`'s
 * `captureSessionForResult`.
 *
 * TWIN-GONE (AI-425, 2026-10-10): the bot's local capture/validity bodies
 * were deleted with the re-point — `session.ts`/`session-capture.ts` are
 * re-export shims over pa-core, so a change to resume compatibility or the
 * 24 h TTL lands HERE once and moves every consumer same-build. The "TWIN
 * of bot `<file>`" notes below are shape provenance, not sync duties.
 *
 * 2026-12-05: the kilo/opencode arms are keyed on the session STORE, not the
 * literal worker name. A renamed worker with config `stream_dialect: kilo`
 * resolves through `storeFamilyFor` (state_pattern opencode.db or kilo.db, at
 * its state_dir). It resumes only its own sessions.
 */

import { open, stat } from 'fs/promises';
import { readFileSync } from 'fs';
import { basename, join } from 'path';
import { homedir } from 'os';
import { sqliteQuery } from '../db.js';
import { logger } from '../log.js';
import { CLAUDE_FAMILY_WORKERS, claudeConfigRoot, cwdToClaudeProjectDir, devinSessionExists, devinSessionsDbPath, expandHomeDir, kiloSessionExists, kiloSessionsDbPath, opencodeSessionExists, opencodeSessionsDbPath } from '../session-discovery.js';
import { parseConfigText } from '../../config.js';
import { configPath } from '../../paths.js';
import type { CommandResult, WorkerConfig } from '../../types.js';
import type { ThreadSessionInfo } from './thread-store.js';

/** Resume-compatible worker pairs. Re-pointed (AI-425): the bot's
 * `thread-executor.ts` IMPORTS this map from pa-core (single source; the bot
 * kept a copy until 2026-09-12, live-probed then; `claude --resume <id>
 * --model <m> --effort <e>` re-probed live 2026-10-01, CF report pass 2), so
 * a captured session may hand its `--resume` args to its sibling worker.
 * LIVE-VERIFIED semantics — do NOT extend to agy/codex (their flags are
 * foreign to every other CLI; the 2026-09-11 static-extraArgs exhaustion
 * incident). */
export const RESUME_COMPATIBLE: Record<string, string> = { claude: 'zclaude', zclaude: 'claude' };

/** The 24 h resume TTL. TWIN of bot `session.ts` `SESSION_TTL_MS`. This is
 * the RESUME validity window, NOT session-gc's 30 d retention
 * (`../session-gc.ts` `GC_RETENTION_MS`) — never merge the two. */
export const LANE_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

// --- Home resolution (the test seam) ---

let sessionHomeOverride: string | undefined;

/** `~` for every session path below; overridable so tests can fake
 * `~/.claude/projects/...` (the `_setStoreDirForTest` precedent). */
function sessionHomeDir(): string {
  return sessionHomeOverride ?? homedir();
}

/** Test seam: point the session paths at a temp home. `undefined` restores `homedir()`. */
export function _setSessionHomeDirForTest(dir: string | undefined): void {
  sessionHomeOverride = dir;
}

// --- Session store family ---

interface StoreFamily {
  cli: 'kilo' | 'opencode';
  dbPath: string;
}

/** Last parsed worker list, keyed by the config path and its text, so the sync
 *  callers below neither re-parse nor repeat `[config]` warnings. */
let configCache: { path: string; raw: string; workers: WorkerConfig[] } | undefined;

function configuredWorker(name: string): WorkerConfig | undefined {
  const path = configPath();
  const raw = readFileSync(path, 'utf8');
  const cached = configCache?.path === path && configCache.raw === raw
    ? configCache
    : (configCache = { path, raw, workers: parseConfigText(raw, path).workers });
  return cached.workers.find((w) => w.name === name);
}

/**
 * Which kilo/opencode session store holds `worker`'s sessions, if any. The
 * names 'kilo'/'opencode' use their default stores; any other name needs
 * config `stream_dialect: kilo` plus a state_pattern of opencode.db or kilo.db.
 * Never throws: a config lookup error means "no family".
 */
function storeFamilyFor(worker: string): StoreFamily | undefined {
  if (worker === 'kilo') return { cli: 'kilo', dbPath: kiloSessionsDbPath(sessionHomeDir()) };
  if (worker === 'opencode') return { cli: 'opencode', dbPath: opencodeSessionsDbPath(sessionHomeDir()) };
  if (CLAUDE_FAMILY_WORKERS.has(worker) || worker === 'codex' || worker === 'agy' || worker === 'devin') return undefined;
  try {
    const config = configuredWorker(worker);
    if (config?.stream_dialect !== 'kilo') return undefined;
    const cli = config.state_pattern === 'opencode.db' ? 'opencode' : config.state_pattern === 'kilo.db' ? 'kilo' : undefined;
    if (cli === undefined) return undefined;
    const fallback = cli === 'opencode' ? opencodeSessionsDbPath(sessionHomeDir()) : kiloSessionsDbPath(sessionHomeDir());
    return { cli, dbPath: config.state_dir ? join(expandHomeDir(config.state_dir), basename(config.state_pattern!)) : fallback };
  } catch {
    return undefined;
  }
}

// --- Paths ---

/**
 * Derive the Claude project directory name from a cwd path. The body moved to
 * `../session-discovery.js` (2026-10-24) so worker-exec can discover a
 * claude-family session from the transcript when the stream parse misses the
 * id; this export keeps the public API (bot `session.ts`, state-monitor,
 * tests) stable.
 *
 * Claude maps cwd to a project dir by replacing EVERY non-alphanumeric
 * character with "-" (the drive prefix's ":" and "\" each become one "-", so
 * "C:/" -> "C--"). LIVE-VERIFIED 2026-10-11 against claude 2.1.217: the real
 * transcript for workdir "C:\Users\user\.pa\topic-brains\0_0" lives at the
 * project dir "C--Users-user--pa-topic-brains-0-0" — the older rule here
 * (which kept "." and "_") derived a directory that never exists, so every
 * sessionFileExists/isLaneSessionValid check failed and lane continuation
 * always spawned fresh (BUGWAVE-CONTINUATION incident vi-bd75c5fa1afa).
 */
export { cwdToClaudeProjectDir };

/** TWIN of bot `session.ts` `claudeSessionPath` (spec §2.3 lists it as an export).
 *  The transcript root is `claudeConfigRoot()` (profile/env `CLAUDE_CONFIG_DIR`,
 *  else `~/.claude`); the test seam `sessionHomeOverride` still pins
 *  `<home>/.claude`. */
export function claudeSessionPath(sessionId: string, cwd?: string): string {
  // No DEFAULT_CLAUDE_PROJECT_DIR twin: the lane engine always knows its
  // record's workdir, so `cwd` is always passed in practice.
  const root = sessionHomeOverride !== undefined ? join(sessionHomeOverride, '.claude') : claudeConfigRoot();
  return join(root, 'projects', cwdToClaudeProjectDir(cwd ?? process.cwd()), `${sessionId}.jsonl`);
}

/** The on-disk transcript/conversation artifact for a captured session, or
 *  undefined when neither live-format nor fallback file exists. claude/
 *  zclaude: the JSONL transcript keyed by cwd. codex: the state_5.sqlite
 *  store (a pointer, not prose — DURABILITY.md documents readability).
 *  agy: the .pb conversation, falling back to .db. Async: two stats for
 *  agy, none for claude/codex (path derived, existence unchecked — the
 *  pointer is advisory briefing text). Never throws. */
export async function laneSessionTranscriptPath(
  session: ThreadSessionInfo,
  cwd?: string,
): Promise<string | undefined> {
  try {
    if (CLAUDE_FAMILY_WORKERS.has(session.worker)) {
      return claudeSessionPath(session.session_id, cwd);
    }
    if (session.worker === 'codex') {
      return join(sessionHomeDir(), '.codex', 'state_5.sqlite');
    }
    if (session.worker === 'agy') {
      // Same dir constants sessionFileExists uses (copied join expressions).
      const agyDir = join(sessionHomeDir(), '.gemini', 'antigravity-cli', 'conversations');
      try {
        await stat(join(agyDir, `${session.session_id}.pb`));
        return join(agyDir, `${session.session_id}.pb`);
      } catch {
        await stat(join(agyDir, `${session.session_id}.db`));
        return join(agyDir, `${session.session_id}.db`);
      }
    }
    // devin and the kilo/opencode store family (`storeFamilyFor`): the
    // conversation is rows in the CLI's own sqlite store, not a prose file a worker could read — no advisory pointer
    // (fail open).
    return undefined;
  } catch {
    return undefined;
  }
}

// --- Expiry ---

/** TWIN of bot `session.ts` `isSessionExpired`, against `LANE_SESSION_TTL_MS`. */
export function isLaneSessionExpired(session: ThreadSessionInfo): boolean {
  return Date.now() - new Date(session.started_at).getTime() >= LANE_SESSION_TTL_MS;
}

// --- File existence ---

/** TWIN of bot `session.ts` `codexSessionExists`: the conversation state is a
 * binary SQLite store; the `threads` row is the only proof. Any failure
 * (missing file, corrupt DB, locked) reports "no session". */
async function codexSessionExists(sessionId: string): Promise<boolean> {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(sessionId)) return false;
  try {
    const rows = sqliteQuery<{ hit: number }>(
      join(sessionHomeDir(), '.codex', 'state_5.sqlite'),
      'SELECT 1 AS hit FROM threads WHERE id = ? AND archived = 0 LIMIT 1',
      [sessionId],
    );
    return rows.length === 1;
  } catch {
    return false;
  }
}

/** TWIN of bot `session.ts` `sessionFileExists`. Every failure -> `false`
 * (fail to "no session"). */
export async function sessionFileExists(session: ThreadSessionInfo, cwd?: string): Promise<boolean> {
  try {
    if (CLAUDE_FAMILY_WORKERS.has(session.worker)) {
      await stat(claudeSessionPath(session.session_id, cwd));
      return true;
    } else if (session.worker === 'codex') {
      return codexSessionExists(session.session_id);
    } else if (session.worker === 'agy') {
      // .pb is the live format; fall back to .db for sessions from older installs.
      const agyDir = join(sessionHomeDir(), '.gemini', 'antigravity-cli', 'conversations');
      try {
        await stat(join(agyDir, `${session.session_id}.pb`));
        return true;
      } catch {
        await stat(join(agyDir, `${session.session_id}.db`));
        return true;
      }
    } else if (session.worker === 'devin') {
      // No transcript file: the conversation lives in devin's own sessions.db
      // (row existence is the proof, the same contract codex uses).
      return devinSessionExists(session.session_id, devinSessionsDbPath(sessionHomeDir()));
    }
    // kilo/opencode store family: the session row (not archived) is the proof
    // (opencode is kilo's parent project, same store shape).
    const family = storeFamilyFor(session.worker);
    if (family?.cli === 'kilo') return kiloSessionExists(session.session_id, family.dbPath);
    if (family?.cli === 'opencode') return opencodeSessionExists(session.session_id, family.dbPath);
    return false;
  } catch {
    return false;
  }
}

// --- Session validity ---

/** TWIN of bot `session.ts` `isSessionValid`: within the 24 h TTL AND the
 * backing conversation still exists on disk. */
export async function isLaneSessionValid(session: ThreadSessionInfo, cwd?: string): Promise<boolean> {
  if (isLaneSessionExpired(session)) return false;
  if (!(await sessionFileExists(session, cwd))) return false;
  // Code Mode guard (2026-12-02): the sibling gate in resumeArgsForWorker
  // reads this fact. Non-claude-family sessions record nothing.
  if (CLAUDE_FAMILY_WORKERS.has(session.worker)) await rememberCodeMode(session, cwd);
  return true;
}

// --- Code Mode guard (2026-12-02, operator vi-bc1b0fd53563) ---

/** Sessions whose Code Mode fact `isLaneSessionValid` recorded: session_id →
 *  true when the transcript opens with a `repl-mode` record. Bounded; the
 *  oldest entry is evicted past the cap. A session's Code Mode never changes,
 *  so an eviction only costs one re-probe. */
const codeModeMemory = new Map<string, boolean>();

/** Upper bound on `codeModeMemory` entries. Exported for the tests. */
export const CODE_MODE_MEMORY_CAP = 256;

/** Bytes of the transcript head the Code Mode probe reads. */
const CODE_MODE_PROBE_BYTES = 256 * 1024;

/**
 * True when a claude-family session was STARTED in Code Mode — the
 * experimental Claude Code mode (setting CLAUDE_CODE_EXPERIMENTAL_CODE_MODE)
 * whose transcript opens with a `repl-mode` record. Such a session resumes
 * only on the CLI that started it: Claude Code refuses it through a gateway
 * or proxy ("Failed to resume session: This session was started in Code
 * Mode (experimental) … so it can't be resumed"), so a hop on the sibling
 * dies at once with zero turns. Fail-open: a non-claude-family session, a
 * blank id, a missing file, a blank or unparsable head → false.
 */
export async function isLaneSessionCodeMode(session: ThreadSessionInfo, cwd?: string): Promise<boolean> {
  if (!CLAUDE_FAMILY_WORKERS.has(session.worker) || !session.session_id) return false;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(claudeSessionPath(session.session_id, cwd), 'r');
    const buffer = Buffer.alloc(CODE_MODE_PROBE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, CODE_MODE_PROBE_BYTES, 0);
    const head = buffer.subarray(0, bytesRead).toString('utf8');
    if (head.trim() === '') return false;
    const newline = head.indexOf('\n');
    if (newline !== -1) {
      const record = JSON.parse(head.slice(0, newline));
      return record?.type === 'repl-mode' || record?.replMode === true;
    }
    // The first record is longer than the probe window (a long opening
    // prompt): decide on the record's leading text instead of parsing it.
    return /^\s*\{\s*"type"\s*:\s*"repl-mode"/.test(head) || /"replMode"\s*:\s*true/.test(head);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Record `session`'s Code Mode fact for `resumeArgsForWorker`'s sibling
 *  gate. Called by `isLaneSessionValid` once a claude-family session passed
 *  the TTL and file checks. Never throws. */
async function rememberCodeMode(session: ThreadSessionInfo, cwd?: string): Promise<void> {
  const known = await isLaneSessionCodeMode(session, cwd);
  codeModeMemory.delete(session.session_id);
  codeModeMemory.set(session.session_id, known);
  while (codeModeMemory.size > CODE_MODE_MEMORY_CAP) {
    const oldest = codeModeMemory.keys().next().value;
    if (oldest === undefined) break;
    codeModeMemory.delete(oldest);
  }
}

/** Test seam: forget every recorded Code Mode fact. */
export function _clearCodeModeMemoryForTest(): void {
  codeModeMemory.clear();
}

// --- Resume args ---

/** TWIN of bot `session.ts` `buildResumeArgs`: the per-CLI resume syntax. */
export function buildLaneResumeArgs(session: ThreadSessionInfo): string[] {
  if (session.worker === 'codex') {
    // Codex uses subcommand syntax: `codex exec ... resume <id> -`
    return ['resume', session.session_id];
  }
  if (session.worker === 'agy') {
    // Antigravity CLI uses --conversation instead of --resume.
    return ['--conversation', session.session_id];
  }
  if (session.worker === 'devin') {
    // Devin CLI: `-r/--resume [<SESSION_ID>]` (live-verified 2026-10-24).
    return ['-r', session.session_id];
  }
  if (storeFamilyFor(session.worker) !== undefined) {
    // Kilo Code / opencode: `-s/--session <id>` (live-verified for kilo
    // 2026-10-24 — `-s` after the prompt positional resumes correctly).
    return ['-s', session.session_id];
  }
  // Claude-family CLIs take --resume <uuid>.
  return ['--resume', session.session_id];
}

/**
 * The per-hop gate `prepareLaneDispatch` consumes (the ONLY compat lookup on
 * the lane path — keeps voice-inbox pa-free). The session's args attach to
 * its OWN worker or the `RESUME_COMPATIBLE` sibling only; every other hop
 * gets `undefined` and starts fresh (the vi-2638f25056ba rule — a failed-over
 * hop must never receive a foreign CLI's flags). TWIN of the bot
 * `thread-executor.ts` per-hop resume-args gate. A session known to have been
 * started in Code Mode (see `isLaneSessionCodeMode`) is never handed to the
 * sibling.
 */
export function resumeArgsForWorker(session: ThreadSessionInfo, workerName: string): string[] | undefined {
  if (workerName === session.worker) {
    return buildLaneResumeArgs(session);
  }
  if (RESUME_COMPATIBLE[session.worker] === workerName) {
    // Code Mode guard (2026-12-02): a session started in Code Mode resumes
    // only on the CLI that started it. The fact comes from the
    // isLaneSessionValid call every consumer makes first; a caller that
    // skipped it keeps the earlier behavior.
    if (codeModeMemory.get(session.session_id) === true) return undefined;
    return buildLaneResumeArgs(session);
  }
  return undefined;
}

// --- Capture ---

/**
 * TWIN of bot `session-capture.ts` `captureSessionForResult` (minus the empty
 * AGY_NATIVE_RESUME_EXCLUDED_TOPICS list — pwa resources never appear in it).
 * claude-family (claude/zclaude/kgzclaude/kgqclaude), codex, devin, kilo and
 * the kilo/opencode store family (`storeFamilyFor`) take `result.sessionId`
 * unconditionally; agy ONLY on
 * `result.success` + the `.pb`/`.db` file-exists check.
 *
 * devin never prints its id on stdout, and a claude-family run whose stream
 * parse missed the init event has none either: worker-exec discovers those ids
 * from the CLI's own store (session-discovery.ts) and sets `result.sessionId`,
 * so the unconditional branch here is honest — the id came from the store
 * itself. kilo's id arrives on its own `--format json` events.
 *
 * Kill-drop rule: cancelled dispatches are handled by the caller's
 * cancellation exits; the success gate here rejects non-zero exits — a failed
 * agy run may still carry a conversation_id captured mid-stream, and resuming
 * a conversation that died mid-run risks corrupt state. So a sessionId
 * arriving here means the dispatch completed successfully. (Integrator fix
 * 2026-08-17: the success gate is load-bearing; claude/zclaude/codex keep
 * their pre-existing capture-without-success-gate behavior, unchanged on
 * purpose.) The file check (2026-08-17) prevents resuming a conversation
 * whose file is already gone (external deletion or agy's own GC), which
 * would fail the next dispatch with "conversation not found".
 */
export async function captureLaneSession(
  worker: string,
  result: CommandResult,
  resource: string,
): Promise<ThreadSessionInfo | undefined> {
  void resource;
  let sessionId: string | undefined;
  if (CLAUDE_FAMILY_WORKERS.has(worker) || worker === 'codex' || worker === 'devin' || storeFamilyFor(worker) !== undefined) {
    sessionId = result.sessionId;
  } else if (worker === 'agy' && result.success && result.sessionId) {
    const agyDir = join(sessionHomeDir(), '.gemini', 'antigravity-cli', 'conversations');
    let sessionFileExists = false;
    try {
      await stat(join(agyDir, `${result.sessionId}.pb`));
      sessionFileExists = true;
    } catch {
      try {
        await stat(join(agyDir, `${result.sessionId}.db`));
        sessionFileExists = true;
      } catch {
        // Neither file exists
      }
    }
    if (sessionFileExists) {
      sessionId = result.sessionId;
    } else {
      logger.warn('session-resume', 'agy native-resume: session file missing, dropping session', {
        sessionId: result.sessionId,
      });
    }
  }
  if (sessionId) return { session_id: sessionId, worker, started_at: new Date().toISOString() };
  return undefined;
}
