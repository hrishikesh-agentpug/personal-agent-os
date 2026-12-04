/**
 * Session history reader (follow-ups v2, 2026-11-15) — what a CLI session has
 * been doing, read from files that already exist, for ANY CLI:
 *
 *   1. the CLI's own history file, located by SESSION ID (never "the newest
 *      file in a folder" — the Glance D7 bug):
 *        claude-family  ~/.claude/projects/<cwd slug>/<session_id>.jsonl
 *        codex          ~/.codex/sessions/YYYY/MM/DD/rollout-*-<session_id>.jsonl
 *        agy            ~/.gemini/antigravity-cli/conversations/<id>.pb|.db
 *                       (binary — its UTF-8 text runs are extracted)
 *   2. the dispatch's run-output log (pa's worker tee), which every CLI has
 *      because pa spawns them: stream-JSON lines (claude / codex / kilo /
 *      opencode) are parsed, plain-text lines (agy / devin) are kept as text.
 *
 * Only the END of each file is read (a bounded tail), so live files being
 * appended to are fine: a partial first line is dropped, a partial last line
 * fails to parse and is skipped. Every text is redacted. Never throws —
 * unreadable means `undefined`.
 */

import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { CLAUDE_FAMILY_WORKERS, cwdToClaudeProjectDir } from './session-discovery.js';
import { parseApplyPatchPaths } from './orphan-attribution.js';
import { redactSecrets } from './redact.js';
import { turnTracesPath } from './turn-trace.js';
import { findSessionCopy, sessionCopiesDir } from './session-copies.js';
import { paHome } from '../paths.js';

export type HistoryEventKind = 'said' | 'ran' | 'edited' | 'read' | 'result' | 'error' | 'user';

export interface HistoryEvent {
  kind: HistoryEventKind;
  text: string;
  at?: string;
}

export interface HistorySession {
  worker: string;
  session_id?: string;
  /** The working folder the session ran in (claude's history is keyed by it). */
  cwd?: string;
  /** The run-output log (pa worker tee) of its latest dispatch. */
  outputLog?: string;
}

/** Where a history came from, best first:
 *  'native'     — the CLI's own history file (the source of truth);
 *  'output-log' — pa's own copy: the worker tee of a run's raw output;
 *  'trace'      — pa's run summaries (turn-traces.jsonl: commands, files,
 *                 errors per run) — a summary, used only when neither above
 *                 can be read. */
export type HistorySource = 'native' | 'output-log' | 'trace';

export interface HistoryRead {
  source: HistorySource;
  path: string;
  events: HistoryEvent[];
}

export interface HistoryOptions {
  /** Newest events kept (default 40). */
  maxEvents?: number;
  /** Bytes read from the end of a file (default 256 KiB). */
  maxBytes?: number;
  /** Home directory override (tests). */
  homeDir?: string;
  /** Codex sessions root override (tests; else PA_CODEX_SESSIONS_DIR or ~/.codex/sessions). */
  codexSessionsDir?: string;
  /** pa's worker tee dir override (tests; else <paHome>/logs/worker-tee). */
  teeDir?: string;
  /** pa's run-summary file override (tests; else <paHome>/turn-traces.jsonl). */
  tracesPath?: string;
  /** pa's session copies dir override (tests; else <paHome>/session-copies). */
  copiesDir?: string;
}

const DEFAULT_MAX_EVENTS = 40;
const DEFAULT_MAX_BYTES = 256 * 1024;
const TEXT_CAP = 600;

function clip(text: string, max = TEXT_CAP): string {
  const t = String(redactSecrets(text)).replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

/** The last `maxBytes` of a file, decoded; the partial first line is dropped
 *  when the read started mid-file. undefined when unreadable. */
export function readTail(path: string, maxBytes = DEFAULT_MAX_BYTES): string | undefined {
  let fd: number | undefined;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    fd = openSync(path, 'r');
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    let text = buf.subarray(0, off).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl === -1 ? '' : text.slice(nl + 1);
    }
    return text;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

// --- locating native files ---------------------------------------------------

export function claudeHistoryPath(sessionId: string, cwd: string, home = homedir()): string {
  return join(home, '.claude', 'projects', cwdToClaudeProjectDir(cwd), `${sessionId}.jsonl`);
}

const codexPathCache = new Map<string, string>();

/** The codex rollout for `sessionId`: newest date directories first, bounded
 *  to the last 31 day directories. Cached per id once found. */
export function codexRolloutPath(sessionId: string, sessionsDir?: string): string | undefined {
  if (!/^[0-9a-f-]{8,}$/i.test(sessionId)) return undefined;
  const cached = codexPathCache.get(sessionId);
  if (cached !== undefined && existsSync(cached)) return cached;
  const root = sessionsDir ?? (process.env.PA_CODEX_SESSIONS_DIR?.trim() || join(homedir(), '.codex', 'sessions'));
  try {
    const dayDirs: string[] = [];
    const years = readdirSync(root).filter((y) => /^\d{4}$/.test(y)).sort().reverse();
    for (const y of years) {
      const months = readdirSync(join(root, y)).filter((m) => /^\d{2}$/.test(m)).sort().reverse();
      for (const m of months) {
        const days = readdirSync(join(root, y, m)).filter((d) => /^\d{2}$/.test(d)).sort().reverse();
        for (const d of days) {
          dayDirs.push(join(root, y, m, d));
          if (dayDirs.length >= 31) break;
        }
        if (dayDirs.length >= 31) break;
      }
      if (dayDirs.length >= 31) break;
    }
    const suffix = `${sessionId.toLowerCase()}.jsonl`;
    for (const dir of dayDirs) {
      const hit = readdirSync(dir).find((f) => f.startsWith('rollout-') && f.toLowerCase().endsWith(suffix));
      if (hit !== undefined) {
        const p = join(dir, hit);
        codexPathCache.set(sessionId, p);
        return p;
      }
    }
  } catch {
    /* no codex store */
  }
  return undefined;
}

export function agyConversationPath(sessionId: string, home = homedir()): string | undefined {
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  for (const ext of ['.pb', '.db']) {
    const p = join(dir, `${sessionId}${ext}`);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** The native history file of a session, when one exists on disk. */
export function nativeHistoryPath(session: HistorySession, opts: HistoryOptions = {}): string | undefined {
  const id = session.session_id;
  if (!id) return undefined;
  const home = opts.homeDir ?? homedir();
  if (CLAUDE_FAMILY_WORKERS.has(session.worker)) {
    if (!session.cwd) return undefined;
    const p = claudeHistoryPath(id, session.cwd, home);
    return existsSync(p) ? p : undefined;
  }
  if (session.worker === 'codex') return codexRolloutPath(id, opts.codexSessionsDir);
  if (session.worker === 'agy') return agyConversationPath(id, home);
  return undefined;
}

/** pa's own copy of a session: its durable session copy (session-copies.ts,
 *  kept 2 days past the session's last activity), else the run-output log
 *  (the worker tee of its latest run, kept 24 h). undefined when neither
 *  exists. */
export function paCopyPath(session: HistorySession, opts: HistoryOptions = {}): string | undefined {
  const copy = session.session_id ? findSessionCopy(session.session_id, opts.copiesDir ?? sessionCopiesDir()) : undefined;
  if (copy !== undefined) return copy;
  if (session.outputLog && existsSync(session.outputLog)) return session.outputLog;
  return undefined;
}

/** Where another agent should look for this session's history: the native
 *  file when it is readable text, else pa's copy. */
export function historyPathHint(session: HistorySession, opts: HistoryOptions = {}): string | undefined {
  const native = nativeHistoryPath(session, opts);
  if (native !== undefined && !/\.(pb|db)$/.test(native)) return native;
  return paCopyPath(session, opts) ?? native;
}

// --- parsing ------------------------------------------------------------------

function toolEvent(name: string, input: unknown): HistoryEvent {
  const o = (input !== null && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const str = (k: string): string | undefined => (typeof o[k] === 'string' ? (o[k] as string) : undefined);
  const lower = name.toLowerCase();
  if (lower === 'bash' || lower === 'shell' || lower === 'exec_command' || lower === 'local_shell' || lower === 'run_shell_command' || lower === 'run_command') {
    const cmd = str('command') ?? (Array.isArray(o.command) ? (o.command as unknown[]).join(' ') : undefined) ?? str('cmd') ?? str('CommandLine');
    return { kind: 'ran', text: clip(cmd ?? name, 200) };
  }
  if (['edit', 'write', 'multiedit', 'notebookedit', 'str_replace_based_edit_tool', 'write_file', 'edit_file', 'replace', 'write_to_file', 'replace_file_content'].includes(lower)) {
    return { kind: 'edited', text: clip(str('file_path') ?? str('path') ?? str('filePath') ?? str('TargetFile') ?? name, 200) };
  }
  if (lower === 'apply_patch') {
    const patch = str('input') ?? str('patch') ?? '';
    const paths = parseApplyPatchPaths(patch);
    return { kind: 'edited', text: clip(paths.length > 0 ? paths.join(', ') : 'a patch', 200) };
  }
  if (['read', 'read_file', 'view', 'glob', 'grep', 'ls', 'list_directory', 'search_file_content', 'view_file', 'grep_search', 'find_by_name', 'list_dir'].includes(lower)) {
    return { kind: 'read', text: clip(`${name} ${str('file_path') ?? str('path') ?? str('pattern') ?? str('AbsolutePath') ?? str('Query') ?? str('Pattern') ?? str('DirectoryPath') ?? ''}`, 200) };
  }
  const detail = str('description') ?? str('query') ?? str('url') ?? str('prompt') ?? '';
  return { kind: 'ran', text: clip(detail !== '' ? `${name}: ${detail}` : name, 200) };
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
      .filter((t) => t !== '')
      .join('\n');
  }
  return '';
}

/** What a turn actually asked: a pa dispatch prompt carries lane/rules
 *  boilerplate before its `## Your turn` section — keep only that section. */
function askedPart(prompt: string): string {
  const at = prompt.lastIndexOf('## Your turn');
  if (at === -1) return prompt;
  const turn = prompt.slice(at + '## Your turn'.length);
  const rules = turn.indexOf('\n## Rules');
  return (rules === -1 ? turn : turn.slice(0, rules)).trim() || prompt;
}

/** Claude-family JSONL (native history AND stream-json output share the
 *  assistant/user message shape). */
function claudeEvents(obj: Record<string, unknown>): HistoryEvent[] {
  const out: HistoryEvent[] = [];
  const at = typeof obj.timestamp === 'string' ? obj.timestamp : undefined;
  const message = obj.message as { content?: unknown } | undefined;
  if (obj.type === 'assistant' && message) {
    const content = message.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if (p.type === 'text' && typeof p.text === 'string' && p.text.trim() !== '') out.push({ kind: 'said', text: clip(p.text), ...(at ? { at } : {}) });
        if (p.type === 'tool_use' && typeof p.name === 'string') out.push({ ...toolEvent(p.name, p.input), ...(at ? { at } : {}) });
      }
    } else if (typeof content === 'string' && content.trim() !== '') {
      out.push({ kind: 'said', text: clip(content), ...(at ? { at } : {}) });
    }
  } else if (obj.type === 'user' && message) {
    const content = message.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if (p.type === 'tool_result') {
          const text = contentText(p.content);
          if (text.trim() !== '') out.push({ kind: p.is_error === true ? 'error' : 'result', text: clip(text, 240), ...(at ? { at } : {}) });
        }
      }
    } else if (typeof content === 'string' && content.trim() !== '') {
      out.push({ kind: 'user', text: clip(askedPart(content), 300), ...(at ? { at } : {}) });
    }
  }
  return out;
}

/** Codex rollout lines and `codex exec --json` events. */
function codexEvents(obj: Record<string, unknown>): HistoryEvent[] {
  const at = typeof obj.timestamp === 'string' ? obj.timestamp : undefined;
  const stamp = at ? { at } : {};
  const payload = (obj.payload ?? {}) as Record<string, unknown>;
  if (obj.type === 'response_item') {
    if (payload.type === 'message' && payload.role === 'assistant') {
      const text = contentText(payload.content);
      return text.trim() !== '' ? [{ kind: 'said', text: clip(text), ...stamp }] : [];
    }
    if ((payload.type === 'function_call' || payload.type === 'custom_tool_call') && typeof payload.name === 'string') {
      let input: unknown = payload.input;
      if (input === undefined && typeof payload.arguments === 'string') {
        try { input = JSON.parse(payload.arguments); } catch { input = { input: payload.arguments }; }
      }
      if (typeof input === 'string') input = { input };
      return [{ ...toolEvent(payload.name, input), ...stamp }];
    }
    if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      const raw = typeof payload.output === 'string' ? payload.output : contentText(payload.output);
      return raw.trim() !== '' ? [{ kind: 'result', text: clip(raw, 240), ...stamp }] : [];
    }
    return [];
  }
  if (obj.type === 'event_msg' && payload.type === 'agent_message' && typeof payload.message === 'string') {
    return [{ kind: 'said', text: clip(payload.message), ...stamp }];
  }
  // codex exec --json: { type: 'item.completed', item: { type, ... } }
  const item = obj.item as Record<string, unknown> | undefined;
  if (typeof obj.type === 'string' && obj.type.startsWith('item.') && item) {
    if (item.type === 'agent_message' && typeof item.text === 'string') return [{ kind: 'said', text: clip(item.text), ...stamp }];
    if (item.type === 'command_execution' && typeof item.command === 'string') {
      const ev: HistoryEvent[] = [{ kind: 'ran', text: clip(item.command, 200), ...stamp }];
      if (typeof item.aggregated_output === 'string' && item.aggregated_output.trim() !== '' && obj.type === 'item.completed') {
        ev.push({ kind: typeof item.exit_code === 'number' && item.exit_code !== 0 ? 'error' : 'result', text: clip(item.aggregated_output, 240), ...stamp });
      }
      return ev;
    }
    if (item.type === 'file_change' && Array.isArray(item.changes)) {
      const paths = (item.changes as Array<{ path?: unknown }>).map((c) => (typeof c.path === 'string' ? c.path : '')).filter((p) => p !== '');
      return paths.length > 0 ? [{ kind: 'edited', text: clip(paths.join(', '), 200), ...stamp }] : [];
    }
  }
  return [];
}

/** kilo / opencode `--format json` parts. */
function opencodeEvents(obj: Record<string, unknown>): HistoryEvent[] {
  const part = obj.part as Record<string, unknown> | undefined;
  if (!part) return [];
  if ((obj.type === 'text' || part.type === 'text') && typeof part.text === 'string' && part.text.trim() !== '') {
    return [{ kind: 'said', text: clip(part.text) }];
  }
  if ((obj.type === 'tool_use' || part.type === 'tool') && typeof part.tool === 'string') {
    const state = (part.state ?? {}) as { input?: unknown };
    return [toolEvent(part.tool, state.input)];
  }
  return [];
}

/** agy's stream (`--output-format` json events, what pa's copy of an agy run
 *  holds): `step_update` tool steps when they finish, streamed
 *  `agent_response` text deltas joined into one 'said', error steps, and the
 *  final `result.response` (which replaces the deltas it repeats). */
function agyEvent(o: Record<string, unknown>, said: { text: string }, out: HistoryEvent[]): boolean {
  if (o.event === 'step_update') {
    const su = (o.step_update ?? {}) as Record<string, unknown>;
    if (su.step_type === 'agent_response') {
      if (typeof su.text_delta === 'string') said.text += su.text_delta;
      return true;
    }
    flushAgySaid(said, out);
    if (su.step_type === 'error_message' && typeof su.text_delta === 'string' && su.text_delta.trim() !== '') {
      out.push({ kind: 'error', text: clip(su.text_delta, 240) });
    } else if (su.step_type === 'tool' && (su.state === 'DONE' || su.state === 'ERROR') && typeof su.tool_name === 'string') {
      const info = (su.tool_info ?? {}) as Record<string, unknown>;
      out.push(toolEvent(su.tool_name, info.parameters));
      if (su.state === 'ERROR') {
        const err = info.error as Record<string, unknown> | string | undefined;
        const msg = typeof err === 'string' ? err : typeof err?.message === 'string' ? err.message : 'tool error';
        out.push({ kind: 'error', text: clip(String(msg), 240) });
      }
    }
    return true;
  }
  if (o.event === 'result') {
    const r = (o.result ?? {}) as Record<string, unknown>;
    if (typeof r.response === 'string' && r.response.trim() !== '') said.text = r.response;
    flushAgySaid(said, out);
    if (r.status !== undefined && r.status !== 'SUCCESS') out.push({ kind: 'error', text: clip(String(r.error ?? r.status), 240) });
    return true;
  }
  if (o.event === 'init') return true;
  return false;
}

function flushAgySaid(said: { text: string }, out: HistoryEvent[]): void {
  if (said.text.trim() !== '') out.push({ kind: 'said', text: clip(said.text) });
  said.text = '';
}

/** Parse JSONL / stream-JSON / plain-text lines into events (oldest first). */
export function parseHistoryLines(text: string): HistoryEvent[] {
  const out: HistoryEvent[] = [];
  let plain: string[] = [];
  const agySaid = { text: '' };
  // pa's session copy: the current run's end time, given to that run's
  // undated events (so "since your last turn" can select whole runs).
  let runAt: string | undefined;
  let stampFrom = 0;
  const stamp = (): void => {
    if (runAt !== undefined) {
      for (let i = stampFrom; i < out.length; i++) if (out[i].at === undefined) out[i] = { ...out[i], at: runAt };
    }
    stampFrom = out.length;
  };
  const flushPlain = (): void => {
    const para = plain.join(' ').trim();
    if (para !== '') out.push({ kind: 'said', text: clip(para) });
    plain = [];
  };
  for (const raw of text.split(/\r?\n/)) {
    stamp();
    const line = raw.trim();
    if (line === '') { flushPlain(); continue; }
    if (line.startsWith('{')) {
      let obj: unknown;
      try { obj = JSON.parse(line); } catch { obj = undefined; }
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        flushPlain();
        const o = obj as Record<string, unknown>;
        if (typeof o.pa_copy === 'string') {
          // pa's session copy (session-copies.ts): a run header dates the run's
          // undated output lines; the prompt pa sent reads as "was asked".
          flushAgySaid(agySaid, out);
          stamp();
          if (o.pa_copy === 'run') runAt = typeof o.ended_at === 'string' ? o.ended_at : undefined;
          if (o.pa_copy === 'prompt' && typeof o.text === 'string' && o.text.trim() !== '') {
            out.push({ kind: 'user', text: clip(askedPart(o.text), 300), ...(runAt !== undefined ? { at: runAt } : {}) });
          }
          continue;
        }
        if (typeof o.event === 'string' && agyEvent(o, agySaid, out)) continue;
        flushAgySaid(agySaid, out);
        const ev = o.type === 'assistant' || o.type === 'user'
          ? claudeEvents(o)
          : o.type === 'response_item' || o.type === 'event_msg' || (typeof o.type === 'string' && o.type.startsWith('item.'))
            ? codexEvents(o)
            : opencodeEvents(o);
        out.push(...ev);
        continue;
      }
    }
    plain.push(line);
  }
  flushPlain();
  flushAgySaid(agySaid, out);
  stamp();
  return out;
}

/** UTF-8 text runs of a binary file's tail (agy's protobuf store), newest last. */
export function extractTextRuns(buf: Buffer, minLen = 24): HistoryEvent[] {
  const text = buf.toString('utf8');
  const runs = text.split(/[\u0000-\u0008\u000e-\u001f\ufffd]+/).map((r) => r.replace(/\s+/g, ' ').trim());
  return runs.filter((r) => r.length >= minLen && /[a-z]{3,}/i.test(r)).map((r) => ({ kind: 'said' as const, text: clip(r) }));
}

function readBinaryTail(path: string, maxBytes: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fd = openSync(path, 'r');
    readSync(fd, buf, 0, buf.length, start);
    return buf;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function readEvents(path: string, maxBytes: number): HistoryEvent[] | undefined {
  if (/\.(pb|db)$/.test(path)) {
    const buf = readBinaryTail(path, maxBytes);
    return buf === undefined ? undefined : extractTextRuns(buf);
  }
  const text = readTail(path, maxBytes);
  return text === undefined ? undefined : parseHistoryLines(text);
}

/** pa's run summaries for one session id (turn-traces.jsonl, the live
 *  file's tail): each run's commands, files and errors as events, oldest
 *  first. [] when none. Never throws. */
export function readTraceEvents(sessionId: string, opts: HistoryOptions = {}): HistoryEvent[] {
  const text = readTail(opts.tracesPath ?? turnTracesPath(), 4 * 1024 * 1024);
  if (text === undefined || !text.includes(sessionId)) return [];
  const out: HistoryEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes(sessionId)) continue;
    let t: Record<string, unknown>;
    try { t = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (t.session_id !== sessionId) continue;
    const at = typeof t.ts_end === 'string' ? t.ts_end : undefined;
    const stamp = at !== undefined ? { at } : {};
    const strs = (k: string): string[] => (Array.isArray(t[k]) ? (t[k] as unknown[]).filter((x): x is string => typeof x === 'string') : []);
    const outcome = typeof t.outcome === 'string' ? t.outcome : 'unknown';
    out.push({ kind: 'result', text: clip(`a ${String(t.worker ?? 'CLI')} run ended (${outcome}) after ${Math.round(Number(t.duration_ms ?? 0) / 1000)} s`, 200), ...stamp });
    for (const c of strs('commands')) out.push({ kind: 'ran', text: clip(c, 200), ...stamp });
    for (const f of strs('files')) out.push({ kind: 'edited', text: clip(f, 200), ...stamp });
    for (const e of strs('errors')) out.push({ kind: 'error', text: clip(e, 240), ...stamp });
  }
  return out;
}

/** pa's own copies of a session, best first: its durable session copy, then
 *  worker tee files that carry `sessionId` (the CLIs' stream/JSON output names
 *  the session in its first events), newest first — only the first 64 KiB of
 *  each tee file is checked. Never throws. */
export function findPaCopies(sessionId: string, opts: HistoryOptions = {}): string[] {
  const copy = findSessionCopy(sessionId, opts.copiesDir ?? sessionCopiesDir());
  return [...(copy !== undefined ? [copy] : []), ...findTeeCopies(sessionId, opts)];
}

function findTeeCopies(sessionId: string, opts: HistoryOptions): string[] {
  const dir = opts.teeDir ?? join(paHome(), 'logs', 'worker-tee');
  const hits: Array<{ path: string; mtime: number }> = [];
  try {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.out')) continue;
      const p = join(dir, f);
      let fd: number | undefined;
      try {
        const st = statSync(p);
        const buf = Buffer.alloc(Math.min(st.size, 64 * 1024));
        fd = openSync(p, 'r');
        readSync(fd, buf, 0, buf.length, 0);
        if (buf.toString('utf8').includes(sessionId)) hits.push({ path: p, mtime: st.mtimeMs });
      } catch {
        /* unreadable — skip */
      } finally {
        if (fd !== undefined) { try { closeSync(fd); } catch { /* closed */ } }
      }
    }
  } catch {
    /* no tee dir */
  }
  return hits.sort((a, b) => b.mtime - a.mtime).map((h) => h.path);
}

/**
 * pa's copy of a session, read: the durable session copy, plus a run-output
 * log (`teePath`) that finished after the copy's last append — the run still
 * going has not been copied yet. undefined when neither yields an event.
 */
export function readPaCopy(sessionId: string | undefined, teePath: string | undefined, opts: HistoryOptions = {}): HistoryRead | undefined {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const copy = sessionId ? findSessionCopy(sessionId, opts.copiesDir ?? sessionCopiesDir()) : undefined;
  const tee = teePath !== undefined && existsSync(teePath) ? teePath : undefined;
  let copyMtime = Number.NEGATIVE_INFINITY;
  let events: HistoryEvent[] = [];
  if (copy !== undefined) {
    try { copyMtime = statSync(copy).mtimeMs; } catch { /* vanished */ }
    events = readEvents(copy, maxBytes) ?? [];
  }
  let teeUsed = false;
  if (tee !== undefined) {
    let teeMtime = Number.POSITIVE_INFINITY;
    try { teeMtime = statSync(tee).mtimeMs; } catch { /* keep */ }
    if (teeMtime > copyMtime) {
      const teeEvents = readEvents(tee, maxBytes) ?? [];
      if (teeEvents.length > 0) { events = [...events, ...teeEvents]; teeUsed = true; }
    }
  }
  if (events.length === 0) return undefined;
  return { source: 'output-log', path: copy ?? (teeUsed ? (tee as string) : ''), events };
}

/**
 * What a session has been doing, from the best source that can be read:
 *   1. the CLI's own history file (the source of truth) — except a binary
 *      store (agy's .pb/.db), which only yields loose text fragments, so pa's
 *      copy is preferred over it when one exists;
 *   2. pa's own copy: its durable session copy (session-copies.ts, 2 days
 *      past last activity), plus the current run's output log
 *      (`session.outputLog`, the worker tee) when that is newer;
 *   3. pa's run summaries for the session id (turn-traces.jsonl).
 * Newest `maxEvents` events, oldest first. undefined when none is readable.
 */
export function readSessionHistory(session: HistorySession, opts: HistoryOptions = {}): HistoryRead | undefined {
  const maxEvents = opts.maxEvents ?? DEFAULT_MAX_EVENTS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  try {
    const native = nativeHistoryPath(session, opts);
    const binary = native !== undefined && /\.(pb|db)$/.test(native);
    const fromNative = (): HistoryRead | undefined => {
      if (native === undefined) return undefined;
      const events = readEvents(native, maxBytes);
      return events !== undefined && events.length > 0 ? { source: 'native', path: native, events: events.slice(-maxEvents) } : undefined;
    };
    const fromCopy = (): HistoryRead | undefined => {
      const read = readPaCopy(session.session_id, session.outputLog, opts);
      return read !== undefined ? { ...read, events: read.events.slice(-maxEvents) } : undefined;
    };
    const first = binary ? (fromCopy() ?? fromNative()) : (fromNative() ?? fromCopy());
    if (first !== undefined) return first;
    if (session.session_id) {
      const events = readTraceEvents(session.session_id, opts);
      if (events.length > 0) return { source: 'trace', path: opts.tracesPath ?? turnTracesPath(), events: events.slice(-maxEvents) };
    }
  } catch {
    /* fail open */
  }
  return undefined;
}

// --- sessions the operator names in a message ----------------------------------------

/** Every CLI name an operator might write beside a session id. */
const CLI_WORDS: Record<string, string> = {
  claude: 'claude', zclaude: 'zclaude', kgzclaude: 'kgzclaude', kgqclaude: 'kgqclaude',
  codex: 'codex', agy: 'agy', antigravity: 'agy', gemini: 'agy',
  devin: 'devin', kilo: 'kilo', opencode: 'opencode',
};
const SESSION_ID_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|ses_[A-Za-z0-9]{8,})\b/gi;

export interface SessionReference {
  id: string;
  /** The CLI named just before the id, when the operator named one. */
  worker?: string;
}

/** Session ids the operator wrote in a message (UUIDs, opencode/kilo
 *  `ses_…`), each with the CLI named within the 60 characters before it.
 *  At most `max` (default 3), first mention first, deduped. */
export function findSessionReferences(text: string, max = 3): SessionReference[] {
  const out: SessionReference[] = [];
  let prevEnd = 0;
  for (const m of text.matchAll(SESSION_ID_RE)) {
    const id = m[1];
    const start = m.index ?? 0;
    // Look back at most 60 characters, never past the previous id (a CLI
    // named for one id is not the CLI of the next).
    const before = text.slice(Math.max(prevEnd, start - 60), start).toLowerCase();
    prevEnd = start + id.length;
    if (out.some((r) => r.id.toLowerCase() === id.toLowerCase())) continue;
    let worker: string | undefined;
    let bestAt = -1;
    for (const [word, cli] of Object.entries(CLI_WORDS)) {
      const re = new RegExp(`\\b${word}\\b`, 'g');
      for (const w of before.matchAll(re)) {
        if ((w.index ?? -1) >= bestAt) { bestAt = w.index ?? -1; worker = cli; }
      }
    }
    out.push({ id, ...(worker !== undefined ? { worker } : {}) });
    if (out.length >= max) break;
  }
  return out;
}

/** A claude-family transcript by id, in ANY project folder (the operator's
 *  own terminal sessions run in other folders). */
export function findClaudeHistoryById(sessionId: string, home = homedir()): string | undefined {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return undefined;
  const root = join(home, '.claude', 'projects');
  try {
    for (const dir of readdirSync(root)) {
      const p = join(root, dir, `${sessionId}.jsonl`);
      if (existsSync(p)) return p;
    }
  } catch {
    /* no claude store */
  }
  return undefined;
}

export interface ReferencedSession {
  id: string;
  /** The CLI whose store holds it (or the one the operator named). */
  worker?: string;
  /** 'none' = found nowhere. */
  source: HistorySource | 'none';
  path?: string;
  /** Digest lines, newest last ('' when found nowhere). */
  text: string;
  /** The CLI's own history file, when one exists (also when a better-readable
   *  copy was used instead — a binary store). */
  nativePath?: string;
}

/**
 * Read a session the operator named: find it in the CLIs' own stores (the
 * named CLI first, else every CLI), else in pa's copies of run output
 * (`knownCopies` — e.g. the lane record's lineage — then a scan of the tee
 * dir), else in pa's run summaries. Never throws.
 */
export function readReferencedSession(
  ref: SessionReference,
  opts: HistoryOptions & { maxChars?: number; knownCopies?: ReadonlyMap<string, { worker: string; outputLog?: string }> } = {},
): ReferencedSession {
  const maxChars = opts.maxChars ?? 3000;
  try {
    const home = opts.homeDir ?? homedir();
    const known = opts.knownCopies?.get(ref.id);
    const order = [...new Set([ref.worker, known?.worker, 'claude', 'codex', 'agy'].filter((w): w is string => typeof w === 'string'))];
    let worker: string | undefined;
    let nativePath: string | undefined;
    for (const w of order) {
      const p = CLAUDE_FAMILY_WORKERS.has(w)
        ? findClaudeHistoryById(ref.id, home)
        : w === 'codex' ? codexRolloutPath(ref.id, opts.codexSessionsDir)
          : w === 'agy' ? agyConversationPath(ref.id, home)
            : undefined;
      if (p !== undefined) { worker = w; nativePath = p; break; }
    }
    // pa's copy: the durable session copy (+ the lineage's newer run log),
    // else the newest tee file that names the session.
    const teeForCopy = known?.outputLog !== undefined && existsSync(known.outputLog) ? known.outputLog : findTeeCopies(ref.id, opts)[0];
    const read = (() => {
      const binary = nativePath !== undefined && /\.(pb|db)$/.test(nativePath);
      const nativeRead = (): HistoryRead | undefined => {
        if (nativePath === undefined) return undefined;
        const ev = readEvents(nativePath, opts.maxBytes ?? DEFAULT_MAX_BYTES);
        return ev !== undefined && ev.length > 0 ? { source: 'native', path: nativePath, events: ev } : undefined;
      };
      const copyRead = (): HistoryRead | undefined => readPaCopy(ref.id, teeForCopy, opts);
      const first = binary ? (copyRead() ?? nativeRead()) : (nativeRead() ?? copyRead());
      if (first !== undefined) return first;
      const tr = readTraceEvents(ref.id, opts);
      return tr.length > 0 ? { source: 'trace' as const, path: opts.tracesPath ?? turnTracesPath(), events: tr } : undefined;
    })();
    const copyFile = findSessionCopy(ref.id, opts.copiesDir ?? sessionCopiesDir());
    const copyWorker = copyFile !== undefined ? /([a-z0-9_-]+)--[^\\/]+\.jsonl$/.exec(copyFile)?.[1] : undefined;
    const who = worker ?? known?.worker ?? copyWorker ?? ref.worker;
    if (read === undefined) {
      return { id: ref.id, ...(who !== undefined ? { worker: who } : {}), source: 'none', text: '', ...(nativePath !== undefined ? { nativePath } : {}) };
    }
    return {
      id: ref.id,
      ...(who !== undefined ? { worker: who } : {}),
      source: read.source,
      path: read.path,
      text: digestHistory(read.events.slice(-120), maxChars),
      ...(nativePath !== undefined ? { nativePath } : {}),
    };
  } catch {
    return { id: ref.id, ...(ref.worker !== undefined ? { worker: ref.worker } : {}), source: 'none', text: '' };
  }
}

const KIND_LABEL: Record<HistoryEventKind, string> = {
  said: 'said',
  ran: 'ran',
  edited: 'edited',
  read: 'looked at',
  result: 'result',
  error: 'error',
  user: 'was asked',
};

/** A compact, newest-last digest of events for a prompt, within `maxChars`
 *  (the oldest lines are dropped first). */
export function digestHistory(events: readonly HistoryEvent[], maxChars = 2500): string {
  const lines = events.map((e) => `- ${KIND_LABEL[e.kind]}: ${e.text}`);
  const kept: string[] = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const add = lines[i].length + 1;
    if (kept.length > 0 && total + add > maxChars) break;
    kept.unshift(lines[i].length > maxChars ? `${lines[i].slice(0, maxChars - 1)}…` : lines[i]);
    total += add;
  }
  return kept.join('\n');
}

/** What one session did, for another CLI's prompt. */
export interface SessionDigest {
  /** Newest-last digest lines (`- ran: npm test`), within the budget. */
  text: string;
  /** 'native' = the CLI's own history file; 'output-log' = pa's own copy of the run's output. */
  source: HistoryRead['source'];
  path: string;
  /** true = only events after `sinceIso` (the reader could date them);
   *  false = the newest events, undated (e.g. a plain-text output log). */
  sinceApplied: boolean;
}

/**
 * The part of a session another CLI has not seen: its events after
 * `sinceIso` (that CLI's own last run) when the history carries timestamps,
 * else its newest events — always within `maxChars`. Reads the CLI's own
 * history file first and pa's own output log when that is unreadable (agy's
 * binary store, a moved file). undefined when neither can be read or nothing
 * happened since. Never throws.
 */
export function digestSessionSince(
  session: HistorySession & { started_at?: string },
  sinceIso: string | undefined,
  opts: HistoryOptions & { maxChars?: number } = {},
): SessionDigest | undefined {
  try {
    const read = readSessionHistory(session, { ...opts, maxEvents: opts.maxEvents ?? 120 });
    if (read === undefined) return undefined;
    let events = read.events;
    let sinceApplied = false;
    const sinceMs = sinceIso !== undefined ? Date.parse(sinceIso) : NaN;
    const startedMs = session.started_at !== undefined ? Date.parse(session.started_at) : NaN;
    if (!Number.isNaN(sinceMs)) {
      if (!Number.isNaN(startedMs) && startedMs >= sinceMs) {
        sinceApplied = true; // the whole session is newer than the other CLI's last run
      } else if (events.some((e) => e.at !== undefined)) {
        // Undated events inherit the time of the dated event before them.
        let lastAt = Number.NEGATIVE_INFINITY;
        events = events.filter((e) => {
          const t = e.at !== undefined ? Date.parse(e.at) : Number.NaN;
          if (!Number.isNaN(t)) lastAt = t;
          return lastAt > sinceMs;
        });
        sinceApplied = true;
      }
    }
    if (events.length === 0) return undefined;
    const text = digestHistory(events, opts.maxChars ?? 1200);
    if (text.trim() === '') return undefined;
    return { text, source: read.source, path: read.path, sinceApplied };
  } catch {
    return undefined;
  }
}

/** Test seam: forget cached codex paths. */
export function _resetSessionHistoryCacheForTest(): void {
  codexPathCache.clear();
}
