/**
 * Channel-agnostic drain for `~/.pa/voice-inbox/../pending-reminder-resume.json`
 * (G1 of plans/2026-10-18-callback-intersection-DIAGNOSIS.md, vi-953fc3ceb92b).
 *
 * The pending-reminder-resume queue was once drained by the telegram bot's
 * own reminder-resume drain (projects/telegram-bot/src/reminder-resume-drain.ts)
 * under a bot-mode gate; the bot died at WP-12 (telegram-elimination) and its
 * mode gate died with it — THIS job is now the queue's ONLY consumer, on
 * every pass (the historical bot-mode-gate handover note is retired).
 *
 * Scope per record: ONLY `voice_inbox_resume` records are consumed. A
 * `topic_resume` record is TELEGRAM-GATED BY DESIGN (its delivery target was
 * a Telegram topic that does not exist without the bot) and is LEFT in the
 * queue forever — the frozen store stays byte-untouched.
 *
 * Semantics mirror the bot drain exactly: pop-first (the remainder is
 * persisted BEFORE any injection is attempted, at-most-once, crash window is
 * milliseconds), validate-then-drop on an invalid record, fail-open per
 * record on spawn/parse failure, and injection through
 * create_conversation_task.py — never a hand-built ledger write. A lost
 * injection is logged, never thrown; the drain must not crash the pass.
 * (The G2 durable failure surface for lost injections is a separate item.)
 */

import { readFile } from 'fs/promises';
import { execFile } from 'child_process';
import { join } from 'path';
import { promisify } from 'util';
import { log } from '../../log.js';
import { paHome } from '../../../paths.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { resolvePythonCommand } from '../../python.js';
import { repoRootFromModule } from '../../git-root.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'reminder-resume-drain';
const MINUTE = 60_000;

/** The script's contract is "one JSON line on stdout either way"; ok:false
 *  still exits 1. Mirrors the bot drain's tryParseScriptResult verbatim. */
function tryParseScriptResult(stdout: string): any {
  const line = stdout.trim().split('\n').pop();
  if (!line) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export const VOICE_INBOX_RESUME_MAX_PROMPT_CHARS = 500;
/** WP-L (2026-11-06): mirrors create_conversation_task.py's
 *  TRIGGER_SUMMARY_MAX_CHARS — the payload writer truncates to the same cap. */
export const TRIGGER_SUMMARY_MAX_CHARS = 300;
const VOICE_INBOX_CONVERSATION_ID_RE = /^vi-[0-9a-f]{12}$/;

/** Mirrors telegram-bot oauth.ts validateVoiceInboxResumeAction: exact key
 *  set (plus the optional WP-L trigger_summary), conversation-id shape,
 *  single-line bounded non-command prompt. Error strings byte-identical
 *  across all three validators — their pin suites move as one. */
export function validateVoiceInboxResumeAction(
  action: any
): { ok: true; conversationId: string; prompt: string; triggerSummary?: string } | { ok: false; error: string } {
  if (!action || action.type !== 'voice_inbox_resume') {
    return { ok: false, error: 'not a voice_inbox_resume action' };
  }
  const keys = Object.keys(action).sort();
  const coreKeys = keys.filter((k) => k === 'conversation_id' || k === 'prompt' || k === 'type');
  const unknownKeys = keys.filter((k) => k !== 'conversation_id' && k !== 'prompt' && k !== 'type' && k !== 'trigger_summary');
  if (coreKeys.length !== 3 || unknownKeys.length > 0) {
    return { ok: false, error: 'voice_inbox_resume must have exactly the keys "type", "conversation_id" and "prompt" (plus optional "trigger_summary")' };
  }
  const conversationId = action.conversation_id;
  if (typeof conversationId !== 'string' || !VOICE_INBOX_CONVERSATION_ID_RE.test(conversationId)) {
    return { ok: false, error: 'voice_inbox_resume.conversation_id must match "vi-<12 hex>"' };
  }
  const prompt = action.prompt;
  if (typeof prompt !== 'string') {
    return { ok: false, error: 'voice_inbox_resume.prompt must be a string' };
  }
  if (!prompt.trim()) {
    return { ok: false, error: 'voice_inbox_resume.prompt must not be empty' };
  }
  if (/[\r\n]/.test(prompt)) {
    return { ok: false, error: 'voice_inbox_resume.prompt must be a single line' };
  }
  if (prompt.length > VOICE_INBOX_RESUME_MAX_PROMPT_CHARS) {
    return { ok: false, error: 'voice_inbox_resume.prompt exceeds 500 characters' };
  }
  if (prompt.trim().startsWith('/')) {
    return { ok: false, error: 'voice_inbox_resume.prompt must not start with "/"' };
  }
  let triggerSummary: string | undefined;
  const rawTrigger = action.trigger_summary;
  if (rawTrigger !== undefined) {
    if (typeof rawTrigger !== 'string') {
      return { ok: false, error: 'voice_inbox_resume.trigger_summary must be a string' };
    }
    if (!rawTrigger.trim()) {
      return { ok: false, error: 'voice_inbox_resume.trigger_summary must not be empty' };
    }
    if (/[\r\n]/.test(rawTrigger)) {
      return { ok: false, error: 'voice_inbox_resume.trigger_summary must be a single line' };
    }
    if (rawTrigger.length > TRIGGER_SUMMARY_MAX_CHARS) {
      return { ok: false, error: `voice_inbox_resume.trigger_summary exceeds ${TRIGGER_SUMMARY_MAX_CHARS} characters` };
    }
    if (rawTrigger.trim().startsWith('/')) {
      return { ok: false, error: 'voice_inbox_resume.trigger_summary must not start with "/"' };
    }
    triggerSummary = rawTrigger.trim();
  }
  return { ok: true, conversationId, prompt: prompt.trim(), ...(triggerSummary !== undefined ? { triggerSummary } : {}) };
}

/** One record in PA_HOME/pending-reminder-resume.json — the same shape the
 *  bot drain reads (chat_id/thread_id arrive as JSON round-trips). */
export interface PendingReminderResumeRecord {
  id?: string;
  queued_at?: string;
  chat_id?: unknown;
  thread_id?: unknown;
  resume_action?: any;
}

/** Injectable dependencies — tests override runnerFn/readQueueFn/writeQueueFn
 *  to drive the pop-first drain and the spawn without touching the real queue
 *  or firing a real task. (The loadConfigFn seam died with the bot-mode gate
 *  at WP-12.) */
export interface ReminderResumeDrainDeps {
  runnerFn?: (file: string, args: readonly string[], opts: { cwd: string; timeout: number; windowsHide: boolean; encoding: string }) => Promise<{ stdout: string }>;
  readQueueFn?: (path: string) => Promise<string>;
  writeQueueFn?: (path: string, data: string) => Promise<void>;
  queuePath?: string;
  scriptPath?: string;
}

const CREATE_CONVERSATION_TASK_TIMEOUT_MS = 30_000;

async function defaultRunner(
  file: string,
  args: readonly string[],
  opts: { cwd: string; timeout: number; windowsHide: boolean; encoding: string }
): Promise<{ stdout: string }> {
  try {
    // `encoding: 'utf8'` in opts makes the runtime return strings; the
    // promisified overload's type loses that, so the shape is asserted once.
    return (await promisify(execFile)(file, args as string[], opts as any)) as unknown as {
      stdout: string;
    };
  } catch (err: any) {
    // The script reports failure as ok:false + exit 1 with parseable JSON on
    // stdout — surface that shape to the caller instead of a bare rejection
    // (the bot drain's runScript precedent, never trust the exit code alone).
    if (typeof err?.stdout === 'string' && err.stdout.trim()) return { stdout: err.stdout };
    throw err;
  }
}

/** Fire ONE voice_inbox_resume through create_conversation_task.py. Returns
 *  true only when the script reported ok:true with a task id. Never throws. */
export async function resumeVoiceInboxConversation(
  conversationId: string,
  prompt: string,
  deps?: ReminderResumeDrainDeps,
  triggerSummary?: string
): Promise<boolean> {
  const repoRoot = await repoRootFromModule(__filename);
  const script =
    deps?.scriptPath ??
    process.env.PA_VOICE_INBOX_RESUME_SCRIPT ??
    join(repoRoot, 'projects', 'voice-inbox', 'scripts', 'create_conversation_task.py');
  const runner = deps?.runnerFn ?? defaultRunner;
  try {
    const { stdout } = await runner(resolvePythonCommand(process.env), [
      script,
      '--conversation-id',
      conversationId,
      '--text',
      prompt,
      // WP-L (2026-11-06): the record's optional user-readable trigger
      // summary rides to the writer, which stamps it on the task.received
      // payload — the machine prompt stays the worker-facing request text.
      ...(triggerSummary ? ['--trigger-summary', triggerSummary] : []),
    ], { cwd: repoRoot, timeout: CREATE_CONVERSATION_TASK_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' });
    const result = tryParseScriptResult(stdout);
    if (!result || result.ok !== true || typeof result.task_id !== 'string') {
      log('warn', MODULE, 'voice_inbox_resume script reported failure', { conversationId, result: result ?? null });
      return false;
    }
    log('info', MODULE, 'injected voice_inbox_resume turn', { conversationId, taskId: result.task_id });
    return true;
  } catch (err: any) {
    log('warn', MODULE, 'voice_inbox_resume script failed', { conversationId, error: err?.message ?? String(err) });
    return false;
  }
}

export async function runReminderResumeDrain(
  ctx: MaintenanceJobContext,
  deps?: ReminderResumeDrainDeps
): Promise<MaintenanceJobResult> {
  // The bot-mode gate ('full' ⇒ skip — the bot's own reminder-resume drain
  // owns the queue) died with the bot at WP-12: this job is now the ONLY
  // consumer of the pending-reminder-resume queue, on every pass.

  const queuePath = deps?.queuePath ?? join(paHome(), 'pending-reminder-resume.json');
  const readQueue = deps?.readQueueFn ?? (async (p: string) => readFile(p, 'utf8'));
  const writeQueue = deps?.writeQueueFn ?? writeFileAtomic;

  let records: PendingReminderResumeRecord[];
  try {
    const parsed = JSON.parse(await readQueue(queuePath));
    records = Array.isArray(parsed) ? (parsed as PendingReminderResumeRecord[]) : [];
  } catch {
    return { touched: 0 }; // absent or invalid queue file — nothing to drain
  }

  // Partition: ONLY voice_inbox_resume records are consumed here. Everything
  // else (topic_resume, malformed payloads) stays byte-untouched in the file
  // for its own channel's consumer.
  const consumable: PendingReminderResumeRecord[] = [];
  const remaining: PendingReminderResumeRecord[] = [];
  for (const record of records) {
    if (record?.resume_action?.type === 'voice_inbox_resume') consumable.push(record);
    else remaining.push(record);
  }
  if (consumable.length === 0) return { touched: 0 };

  // POP-FIRST: persist the remainder BEFORE any injection (at-most-once).
  // A crash between the write and a spawn loses that record the same way the
  // bot drain can — logged below, never silently.
  if (remaining.length !== records.length) {
    await writeQueue(queuePath, JSON.stringify(remaining, null, 2));
  }

  let touched = 0;
  const dropped: Record<string, string> = {};
  for (const record of consumable) {
    const check = validateVoiceInboxResumeAction(record.resume_action);
    if (!check.ok) {
      log('warn', MODULE, `reminder_resume rejected at drain time: ${check.error}`, { id: record.id ?? null });
      dropped[String(record.id ?? 'unknown')] = check.error;
      continue;
    }
    const resumed = await resumeVoiceInboxConversation(check.conversationId, check.prompt, deps, check.triggerSummary);
    if (resumed) {
      touched++;
    } else {
      dropped[String(record.id ?? check.conversationId)] = 'injection-failed';
    }
  }
  return { touched, detail: Object.keys(dropped).length ? { dropped } : undefined };
}

export const reminderResumeDrainJob: MaintenanceJob = {
  name: 'reminder-resume-drain',
  host: 'pa',
  everyMs: 1 * MINUTE,
  description:
    'Channel-agnostic consumer of pending-reminder-resume.json for the voice_inbox_resume leg while the telegram bot is not in full mode (bot mode gate: full = no-op, the bot owns the queue).',
  destructive: false,
  shedWhenDegraded: false,
  targets: [],
  runWhen: 'always',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runReminderResumeDrain(ctx);
  },
};
