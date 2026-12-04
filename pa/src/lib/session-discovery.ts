/**
 * Session discovery for workers that never print their session id on stdout.
 *
 * Two stores, one contract — find the session THIS run created by matching
 * the prompt it sent inside a spawn-time window:
 *
 * - devin: plain-text output only (no JSON mode), but it records every prompt
 *   in `prompt_history(session_id, content, timestamp)` next to
 *   `sessions(id, working_directory, ...)`.
 * - claude-family workers (claude/zclaude/kgzclaude/kgqclaude): the id
 *   normally arrives in the stream-json init event, but a wrapper configured
 *   without `--output-format stream-json` — or a stream parse that missed it —
 *   leaves nothing on stdout. The CLI still writes
 *   `~/.claude/projects/<slug>/<uuid>.jsonl` with the prompt as its first
 *   user message, so the transcript names the session.
 *
 * Prompt matching (not "newest session for this workdir") is what makes this
 * race-free: two lanes can share one topic workdir, but their prompts differ.
 *
 * Only Windows is live-verified for the devin store (2026-10-24, devin
 * 3000.11.3); the claude transcript format is live-verified against real
 * transcripts (2026-10-24, claude 2.1.x). Every path is fail-open: a wrong
 * path or an unparsed file means "no discovery", never a wrong session.
 */

import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { sqliteQuery } from './db.js';
import { resolveProfileCliEnvSync } from './profiles.js';

/** How much of the prompt is compared. Long enough to be unique per turn,
 *  short enough that a stored truncation still matches. */
const PROMPT_PREFIX_CHARS = 200;

/** Seconds of slack before the spawn clock: prompt_history timestamps are
 *  whole seconds, and the CLI may round down. */
const CLOCK_SLACK_SECONDS = 10;

/** How much of a claude transcript is read to find its first user message. */
const TRANSCRIPT_HEAD_BYTES = 128 * 1024;

/** Newest transcripts considered for one run (a burst of concurrent runs in
 *  the same cwd would otherwise cost a read per file). */
const MAX_TRANSCRIPT_CANDIDATES = 5;

/** Workers that ARE Claude Code (the real binary or a wrapper over it) and
 *  therefore share `~/.claude/projects/<slug>/<session>.jsonl`. */
export const CLAUDE_FAMILY_WORKERS: ReadonlySet<string> = new Set([
  'claude',
  'zclaude',
  'kgzclaude',
  'kgqclaude',
]);

/** Claude's cwd → project-directory slug: EVERY non-alphanumeric char becomes
 *  "-" (the drive prefix's ":" and "\" each become one, so "C:/" -> "C--").
 *  LIVE-VERIFIED 2026-10-11 against claude 2.1.217 (BUGWAVE-CONTINUATION
 *  incident vi-bd75c5fa1afa: a keep-dots-and-underscores rule derived a
 *  directory that never exists, so every validity check failed and lanes
 *  always spawned fresh).
 *  e.g. "C:/My Project" -> "C--My-Project"; "C:/code/claude-demo" -> "C--code-claude-demo". */
export function cwdToClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** Claude's config root, where transcripts live under `projects/`. Precedence
 *  mirrors the worker spawn env (`{...process.env, ...profile.cli_env}` in
 *  worker-exec/workers.ts, so the profile pin OVERRIDES an ambient value and is
 *  where claude actually writes): the pa profile's `cli_env.CLAUDE_CONFIG_DIR`
 *  (config.yaml `profile:`, read via PA_HOME) > process env `CLAUDE_CONFIG_DIR`
 *  > `~/.claude`. A leading `~` expands. Fail-open: any profile read error ->
 *  the next rung. */
export function claudeConfigRoot(): string {
  try {
    const fromProfile = resolveProfileCliEnvSync().CLAUDE_CONFIG_DIR;
    if (fromProfile && fromProfile.trim() !== '') return join(expandHomeDir(fromProfile.trim()));
  } catch {
    // fall through to env / the default
  }
  const fromEnv = process.env.CLAUDE_CONFIG_DIR;
  if (fromEnv && fromEnv.trim() !== '') return join(expandHomeDir(fromEnv.trim()));
  return join(homedir(), '.claude');
}

/** The directory holding every claude-family transcript for `cwd`. An explicit
 *  `homeDir` keeps the legacy `<home>/.claude` layout (test/glance seam);
 *  omitted, it follows `claudeConfigRoot()` so a profile-pinned
 *  CLAUDE_CONFIG_DIR is honoured. */
export function claudeProjectDir(cwd: string, homeDir?: string): string {
  const root = homeDir !== undefined ? join(homeDir, '.claude') : claudeConfigRoot();
  return join(root, 'projects', cwdToClaudeProjectDir(cwd));
}

/** `~` and `~/x` expansion for a configured state dir (the config's
 *  `state_dir` is stored unexpanded). */
export function expandHomeDir(dir: string): string {
  return dir.replace(/^~(?=$|[\\/])/, homedir());
}

/** Devin's CLI state directory (holds `sessions.db`). */
export function devinStateDir(homeDir: string = homedir()): string {
  if (process.platform === 'win32') return join(homeDir, 'AppData', 'Roaming', 'devin', 'cli');
  if (process.platform === 'darwin') return join(homeDir, 'Library', 'Application Support', 'devin', 'cli');
  return join(homeDir, '.config', 'devin', 'cli');
}

/** Devin's sessions store: `sessions` + `prompt_history`. */
export function devinSessionsDbPath(homeDir: string = homedir()): string {
  return join(devinStateDir(homeDir), 'sessions.db');
}

/**
 * The devin session id created by the run that sent `prompt`, or undefined.
 * Fails open on every error (missing db, locked db, schema drift).
 */
export function discoverDevinSession(opts: {
  prompt: string;
  sinceMs: number;
  dbPath?: string;
}): string | undefined {
  if (!opts.prompt) return undefined;
  const dbPath = opts.dbPath ?? devinSessionsDbPath();
  if (!existsSync(dbPath)) return undefined;
  try {
    const rows = sqliteQuery<{ session_id: string }>(
      dbPath,
      `SELECT session_id FROM prompt_history
        WHERE session_id IS NOT NULL
          AND timestamp >= ?
          AND substr(content, 1, ${PROMPT_PREFIX_CHARS}) = ?
        ORDER BY timestamp DESC, id DESC
        LIMIT 1`,
      [Math.floor(opts.sinceMs / 1000) - CLOCK_SLACK_SECONDS, opts.prompt.slice(0, PROMPT_PREFIX_CHARS)],
    );
    return rows[0]?.session_id;
  } catch {
    return undefined;
  }
}

/** True when the devin store still holds this session id. */
export function devinSessionExists(sessionId: string, dbPath?: string): boolean {
  if (!sessionId) return false;
  const path = dbPath ?? devinSessionsDbPath();
  if (!existsSync(path)) return false;
  try {
    const rows = sqliteQuery<{ hit: number }>(path, 'SELECT 1 AS hit FROM sessions WHERE id = ? LIMIT 1', [sessionId]);
    return rows.length === 1;
  } catch {
    return false;
  }
}

/** XDG data home: `$XDG_DATA_HOME` when set (the CLI's own rule), else
 *  `~/.local/share`. */
function xdgDataHome(homeDir: string): string {
  const xdg = process.env.XDG_DATA_HOME;
  return xdg && xdg.trim() !== '' ? xdg : join(homeDir, '.local', 'share');
}

/** Kilo's data directory (holds `kilo.db`). */
export function kiloStateDir(homeDir: string = homedir()): string {
  return join(xdgDataHome(homeDir), 'kilo');
}

/** Kilo's sessions store (`session` table). */
export function kiloSessionsDbPath(homeDir: string = homedir()): string {
  return join(kiloStateDir(homeDir), 'kilo.db');
}

/** True when the kilo store still holds this session and it is not archived. */
export function kiloSessionExists(sessionId: string, dbPath?: string): boolean {
  return storeHasSession(sessionId, dbPath ?? kiloSessionsDbPath());
}

/** opencode's data directory (holds `opencode.db`). */
export function opencodeStateDir(homeDir: string = homedir()): string {
  return join(xdgDataHome(homeDir), 'opencode');
}

/** opencode's sessions store — the SAME schema as kilo's (kilo is a fork). */
export function opencodeSessionsDbPath(homeDir: string = homedir()): string {
  return join(opencodeStateDir(homeDir), 'opencode.db');
}

/** True when the opencode store still holds this session and it is not archived. */
export function opencodeSessionExists(sessionId: string, dbPath?: string): boolean {
  return storeHasSession(sessionId, dbPath ?? opencodeSessionsDbPath());
}

/** opencode's own log file (the CLI writes `stream error` lines here). */
export function opencodeLogPath(stateDir?: string): string {
  const dir = stateDir ? expandHomeDir(stateDir) : opencodeStateDir();
  return join(dir, 'log', 'opencode.log');
}

/** How much of the log tail is scanned. The file grows to ~100 MB; the run's
 *  lines are always at the end. */
const OPENCODE_LOG_TAIL_BYTES = 512 * 1024;

/** How far before the spawn clock a log line may be stamped (the CLI writes
 *  the error a second or two after start; concurrent runs interleave). */
const OPENCODE_LOG_SLACK_MS = 15_000;

/**
 * True when opencode's own log recorded a free-tier limit for a run that
 * started at/after `sinceMs`. This is the reliable signal: the CLI logs the
 * `FreeUsageLimitError` to its file and then HANGS — it does not print it on
 * stderr (verified 2026-10-24 across `--log-level ERROR/WARN/INFO`), so a
 * stderr watcher never sees it.
 */
export function opencodeFreeLimitSince(opts: { sinceMs: number; stateDir?: string }): string | undefined {
  const path = opencodeLogPath(opts.stateDir);
  if (!existsSync(path)) return undefined;
  let tail: string;
  try {
    const fd = openSync(path, 'r');
    try {
      const size = statSync(path).size;
      const start = Math.max(0, size - OPENCODE_LOG_TAIL_BYTES);
      const buf = Buffer.alloc(Math.min(OPENCODE_LOG_TAIL_BYTES, size - start));
      readSync(fd, buf, 0, buf.length, start);
      tail = buf.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const floor = opts.sinceMs - OPENCODE_LOG_SLACK_MS;
  for (const line of tail.split('\n')) {
    if (!/free\s*usage\s*limit|freeusagelimiterror/i.test(line)) continue;
    const m = /timestamp=(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(line);
    if (!m) continue;
    const at = Date.parse(m[1]);
    if (Number.isFinite(at) && at >= floor) return line.trim();
  }
  return undefined;
}

/** Shared existence check for the opencode-family stores (`session` table with
 *  `id` + `time_archived`). Fails to "no session" on every error. */
function storeHasSession(sessionId: string, dbPath: string): boolean {
  if (!sessionId) return false;
  if (!existsSync(dbPath)) return false;
  try {
    const rows = sqliteQuery<{ hit: number }>(
      dbPath,
      'SELECT 1 AS hit FROM session WHERE id = ? AND time_archived IS NULL LIMIT 1',
      [sessionId],
    );
    return rows.length === 1;
  } catch {
    return false;
  }
}

/** Claude session ids are UUIDs; anything else in the project dir is not a
 *  session file (a `memory/` dir, editor scratch, a partial write). */
const CLAUDE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The text of a transcript entry when it is a user message, else undefined. */
function userTextOf(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const e = entry as { type?: unknown; message?: { content?: unknown } };
  if (e.type !== 'user') return undefined;
  const content = e.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'object' && part !== null) {
        const p = part as { type?: unknown; text?: unknown };
        if (p.type === 'text' && typeof p.text === 'string') return p.text;
      }
    }
  }
  return undefined;
}

/** Newline-normalized head, so a CLI that rewrites CRLF to LF still matches. */
function promptHead(text: string): string {
  return text.replace(/\r\n/g, '\n').slice(0, PROMPT_PREFIX_CHARS);
}

/**
 * The claude-family session id created by the run that sent `prompt`, read
 * from the transcript the CLI writes for `cwd`. Used when no id reached
 * stdout: a claude wrapper configured without `--output-format stream-json`,
 * or a stream parse that missed the init event.
 *
 * Matching is on the prompt head inside a spawn-time window, the same
 * race-free contract as devin's store probe: two runs in one cwd produce two
 * files, and only the one carrying this prompt matches. Any failure yields
 * undefined (fail open to today's fresh spawn).
 */
export function discoverClaudeFamilySession(opts: {
  prompt: string;
  sinceMs: number;
  cwd: string;
  homeDir?: string;
}): string | undefined {
  if (!opts.prompt || !opts.cwd) return undefined;
  const dir = claudeProjectDir(opts.cwd, opts.homeDir);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.jsonl') && CLAUDE_SESSION_ID_RE.test(n.slice(0, -'.jsonl'.length)));
  } catch {
    return undefined;
  }
  const sinceMs = opts.sinceMs - CLOCK_SLACK_SECONDS * 1000;
  const candidates: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of names) {
    try {
      const st = statSync(join(dir, name));
      if (st.mtimeMs >= sinceMs) candidates.push({ name, mtimeMs: st.mtimeMs });
    } catch {
      // A file that vanished between readdir and stat is simply not a candidate.
    }
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const wanted = promptHead(opts.prompt);
  for (const candidate of candidates.slice(0, MAX_TRANSCRIPT_CANDIDATES)) {
    const head = readFileHead(join(dir, candidate.name));
    if (head === undefined) continue;
    for (const line of head.split('\n')) {
      if (line.trim() === '') continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        // A truncated final line (the head cut mid-entry) is expected.
        continue;
      }
      const text = userTextOf(entry);
      if (text === undefined) continue;
      // The FIRST user message is the prompt this run sent; a later user
      // message is a tool result or a queued follow-up, never a match.
      if (promptHead(text) === wanted) return candidate.name.slice(0, -'.jsonl'.length);
      break;
    }
  }
  return undefined;
}

/** The first TRANSCRIPT_HEAD_BYTES of a file, or undefined when unreadable. */
function readFileHead(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(TRANSCRIPT_HEAD_BYTES);
    const read = readSync(fd, buf, 0, TRANSCRIPT_HEAD_BYTES, 0);
    return buf.subarray(0, read).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** The worker-exec entry: the session id this run created, when the worker
 *  has a discovery strategy. Undefined for every other worker. */
export function discoverSessionId(input: {
  worker: string;
  prompt: string;
  sinceMs: number;
  cwd?: string;
  stateDir?: string;
  homeDir?: string;
}): string | undefined {
  if (input.worker === 'devin') {
    const dbPath = input.stateDir
      ? join(expandHomeDir(input.stateDir), 'sessions.db')
      : devinSessionsDbPath(input.homeDir);
    return discoverDevinSession({ prompt: input.prompt, sinceMs: input.sinceMs, dbPath });
  }
  if (CLAUDE_FAMILY_WORKERS.has(input.worker) && input.cwd) {
    return discoverClaudeFamilySession({
      prompt: input.prompt,
      sinceMs: input.sinceMs,
      cwd: input.cwd,
      ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
    });
  }
  return undefined;
}
