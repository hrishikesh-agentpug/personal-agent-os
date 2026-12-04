/**
 * pa's own copy of each CLI session (2026-11-16, voice-inbox follow-ups v2 r9).
 *
 * The worker tee (`logs/worker-tee/<contextId>.out`) holds ONE run's raw
 * output and is deleted after 24 h, so a conversation picked up a day later
 * had only pa's run summaries left when the CLI's own history was unreadable
 * (agy's binary store, a moved or deleted file, another machine's session).
 * This keeps ONE file per CLI session instead: at the end of every run pa
 * appends the prompt it sent and the run's output to
 * `<paHome>/session-copies/<worker>--<sessionId>.jsonl`, so a lookup by
 * session id is direct and the copy lives as long as the session is in use.
 *
 * Retention: 2 days since the session was last active (the file's mtime is
 * its newest append) — the `session-copies-gc` maintenance job. Each run's
 * output is capped at its newest RUN_COPY_MAX_BYTES; every line is redacted.
 *
 * File format (JSONL, read by session-history.ts parseHistoryLines):
 *   {"pa_copy":"run","run_id":…,"worker":…,"session_id":…,"started_at":…,"ended_at":…,"outcome":…,"tee":"<tee file name>"}
 *   {"pa_copy":"prompt","at":<started_at>,"text":"<the prompt pa sent, redacted>"}
 *   …the run's output lines, verbatim but redacted…
 *   {"pa_copy":"truncated","dropped_bytes":N}   (only when the cap cut the head)
 * Never throws.
 */

import { appendFile, mkdir, open, stat } from 'fs/promises';
import { existsSync, readdirSync } from 'fs';
import { basename, join } from 'path';
import { paHome } from '../paths.js';
import { redactSecrets } from './redact.js';

/** How long a session's copy lives after its last activity. */
export const SESSION_COPY_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
/** The most of ONE run's output a copy keeps (its newest part). */
export const RUN_COPY_MAX_BYTES = 8 * 1024 * 1024;
/** The most of a prompt a copy keeps. */
const PROMPT_COPY_MAX_CHARS = 20_000;

export const SESSION_COPY_FILE_RE = /^[a-z0-9_-]{1,32}--[A-Za-z0-9_.-]{4,128}\.jsonl$/;
const SAFE_WORKER_RE = /^[a-z0-9_-]{1,32}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_.-]{4,128}$/;

export function sessionCopiesDir(): string {
  return join(paHome(), 'session-copies');
}

/** The copy file for one session, or undefined for an unsafe worker/id. */
export function sessionCopyPath(worker: string, sessionId: string, dir: string = sessionCopiesDir()): string | undefined {
  const w = worker.toLowerCase();
  if (!SAFE_WORKER_RE.test(w) || !SAFE_ID_RE.test(sessionId)) return undefined;
  return join(dir, `${w}--${sessionId}.jsonl`);
}

/** The copy of a session by id alone (any CLI). Never throws. */
export function findSessionCopy(sessionId: string, dir: string = sessionCopiesDir()): string | undefined {
  if (!SAFE_ID_RE.test(sessionId)) return undefined;
  const suffix = `--${sessionId}.jsonl`;
  try {
    const hit = readdirSync(dir).find((f) => f.endsWith(suffix) && SESSION_COPY_FILE_RE.test(f));
    return hit !== undefined ? join(dir, hit) : undefined;
  } catch {
    return undefined;
  }
}

async function readRunOutput(teePath: string, maxBytes: number, offset = 0): Promise<{ text: string; dropped: number } | undefined> {
  let fh;
  try {
    const size = (await stat(teePath)).size;
    const from = offset > 0 && offset <= size ? offset : 0;
    const start = Math.max(from, size - maxBytes);
    fh = await open(teePath, 'r');
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    let dropped = start - from;
    if (start > from) {
      const nl = text.indexOf('\n');
      dropped += nl === -1 ? buf.length : Buffer.byteLength(text.slice(0, nl + 1));
      text = nl === -1 ? '' : text.slice(nl + 1);
    }
    return { text, dropped };
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export interface SessionCopyRun {
  worker: string;
  sessionId: string;
  runId: string;
  prompt: string;
  /** The run's raw output (the worker tee file). */
  teePath?: string;
  /** Where this run's output starts in `teePath` (a failover hop shares the
   *  dispatch's tee file with the hops before it). Default 0. */
  teeOffset?: number;
  startedAt: string;
  endedAt: string;
  outcome: string;
  /** Test seam: the copies dir. */
  dir?: string;
  /** Test seam: the per-run output cap. */
  maxRunBytes?: number;
}

/** Append one finished run to its session's copy. Returns the copy path, or
 *  undefined when nothing was written. Never throws. */
export async function appendSessionCopy(run: SessionCopyRun): Promise<string | undefined> {
  try {
    const dir = run.dir ?? sessionCopiesDir();
    const path = sessionCopyPath(run.worker, run.sessionId, dir);
    if (path === undefined) return undefined;
    const output = run.teePath !== undefined && existsSync(run.teePath)
      ? await readRunOutput(run.teePath, run.maxRunBytes ?? RUN_COPY_MAX_BYTES, run.teeOffset ?? 0)
      : undefined;
    const lines: string[] = [
      JSON.stringify({
        pa_copy: 'run',
        run_id: run.runId,
        worker: run.worker,
        session_id: run.sessionId,
        started_at: run.startedAt,
        ended_at: run.endedAt,
        outcome: run.outcome,
        ...(run.teePath !== undefined ? { tee: basename(run.teePath) } : {}),
      }),
      JSON.stringify({
        pa_copy: 'prompt',
        at: run.startedAt,
        text: String(redactSecrets(run.prompt.length > PROMPT_COPY_MAX_CHARS ? run.prompt.slice(-PROMPT_COPY_MAX_CHARS) : run.prompt)),
      }),
    ];
    if (output !== undefined && output.dropped > 0) lines.push(JSON.stringify({ pa_copy: 'truncated', dropped_bytes: output.dropped }));
    if (output !== undefined) {
      for (const line of output.text.split(/\r?\n/)) {
        if (line.trim() === '') continue;
        lines.push(String(redactSecrets(line)));
      }
    }
    await mkdir(dir, { recursive: true });
    await appendFile(path, `${lines.join('\n')}\n`, 'utf8');
    return path;
  } catch {
    return undefined;
  }
}
