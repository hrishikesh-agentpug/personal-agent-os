/**
 * Follow-ups v2 wiring (2026-11-15): builds the follow-up engine's production
 * dependencies from the channel engine's pa surface and paths. Kept apart from
 * followup-engine.ts so the engine stays a pure function of its deps (the
 * scenario harness injects fakes for every one of them).
 */

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { appendRouteEntry, buildInboxRouteMarkerText } from './bridge-writer.js';
import { splitTopicKey } from './config.js';
import { resolvePythonCommand } from './python-command.js';
import { answerAndResume } from './answer-resume.js';
import { getTask, TERMINAL_TASK_STATES } from './ledger.js';
import { listOpenFollowups, transitionFollowup } from './followups.js';
import { ASK_EVIDENCE_DEFAULT_LIMITS } from './ask-evidence.js';
import { composeFollowupItems, type FollowupEngineDeps, type FollowupLog } from './followup-engine.js';

type ThreadStoreModule = typeof import('../../../pa/dist/src/lib/lane-engine/thread-store.js');
type ThreadRecord = import('../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;
type PendingItem = import('../../../pa/dist/src/lib/lane-engine/thread-store.js').PendingItem;

export interface FollowupPaSurface {
  threadStore: ThreadStoreModule;
  laneEngine: {
    signalThreadInterrupt: (resource: string, runSeq: number) => void;
    clearThreadInterrupt?: (resource: string, runSeq: number) => void;
    isThreadExecutionInFlight: (key: string, id: string) => boolean;
  };
  stopWorkerByResource: (resource: string, deps?: undefined, expectedDispatchId?: string) => Promise<number>;
  voiceInboxTaskStates: (taskIds: readonly string[]) => Map<string, { state: string; routedTo: string | null }>;
  followupClassify?: typeof import('../../../pa/dist/src/lib/model-router/followup-classify.js');
  followupAnswer?: typeof import('../../../pa/dist/src/lib/model-router/followup-answer.js');
  sessionHistory?: typeof import('../../../pa/dist/src/lib/session-history.js');
}

/** The pwa thread store hooks v2 needs: how taken items read to the worker,
 *  and whether a taken item's work is still unanswered (re-deliver). */
export function followupStoreHooks(pa: Pick<FollowupPaSurface, 'voiceInboxTaskStates'>): {
  composePendingItems: (items: readonly PendingItem[]) => string;
  pendingItemLive: (item: PendingItem) => boolean;
} {
  return {
    composePendingItems: (items) => composeFollowupItems(items),
    pendingItemLive: (item) => {
      try {
        const states = pa.voiceInboxTaskStates(item.taskIds);
        // Fail open: an unreadable state keeps the item (re-delivery beats loss).
        return item.taskIds.some((id) => {
          const st = states.get(id)?.state;
          return st === undefined || !TERMINAL_TASK_STATES.has(st);
        });
      } catch {
        return true;
      }
    },
  };
}

/** Child env for the ledger scripts: never the server's stale worker identity. */
function scriptEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith('PA_WORKER_') || k.startsWith('PA_ROUTING_')) continue;
    env[k] = v;
  }
  return env;
}

/** How much of a ledger script's stderr is kept: enough for a refusal message,
 *  never the whole transcript. */
export const STDERR_TAIL_CHARS = 4 * 1024;

export interface LedgerScriptResult {
  /** Exit code; null on spawn error / timeout. */
  code: number | null;
  /** The script's stderr, capped to its last STDERR_TAIL_CHARS characters —
   *  where task_complete.py names why it refused a close. */
  stderr: string;
}

/** Run one voice-inbox ledger script, keeping its exit code AND its stderr
 *  tail. `runLedgerScript` is the exit-code-only view of this. */
export function runLedgerScriptDetailed(repoRoot: string, script: string, args: readonly string[], timeoutMs = 60_000): Promise<LedgerScriptResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let stderr = '';
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      resolvePromise({ code, stderr });
    };
    try {
      const child = spawn(resolvePythonCommand(), [join(repoRoot, 'projects', 'voice-inbox', 'scripts', script), ...args], {
        cwd: repoRoot,
        env: scriptEnv(),
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* already dead */ }
        finish(null);
      }, timeoutMs);
      timer.unref?.();
      child.on('error', () => { clearTimeout(timer); finish(null); });
      child.on('close', (code) => { clearTimeout(timer); finish(code); });
    } catch {
      finish(null);
    }
  });
}

/** Run one voice-inbox ledger script; resolves the exit code (null on spawn
 *  error / timeout). */
export async function runLedgerScript(repoRoot: string, script: string, args: readonly string[], timeoutMs = 60_000): Promise<number | null> {
  const res = await runLedgerScriptDetailed(repoRoot, script, args, timeoutMs);
  return res.code;
}

/** A stderr tail as one log line: a refusal is multi-line prose. */
export function stderrLine(stderr: string): string {
  const one = stderr.trim().replace(/\s*\n+\s*/g, ' | ');
  return one === '' ? '(no stderr)' : one;
}

/**
 * The --glance close (the follow-up engine's reader answer). A refusal used to
 * vanish — the script's stderr was piped and thrown away — so the engine could
 * only retry blindly with a shorter text (2026-12-01, vi-a22d5deef5eb: the
 * cut copy became the stored answer). Now the reason is logged with the task.
 */
export async function runGlanceClose(input: {
  repoRoot: string;
  taskId: string;
  summary: string;
  short: string;
  glanceFor?: string;
  log: FollowupLog;
  timeoutMs?: number;
}): Promise<boolean> {
  const res = await runLedgerScriptDetailed(input.repoRoot, 'task_complete.py', [
    '--task', input.taskId, '--glance', '--summary', input.summary, '--short', input.short,
    ...(input.glanceFor !== undefined ? ['--glance-for', input.glanceFor] : []),
  ], input.timeoutMs);
  if (res.code !== 0) {
    input.log('warn', `glance close refused: ${stderrLine(res.stderr)}`, { task_id: input.taskId });
  }
  return res.code === 0;
}

/** The ordinary placement entry for a task (what POST /tasks appends for a
 *  message into an idle conversation). */
async function appendPlacementEntry(
  db: Database.Database,
  routeQueuePath: string,
  inboxTopic: string | undefined,
  tenantId: string,
  taskId: string,
): Promise<boolean> {
  const inbox = inboxTopic !== undefined ? splitTopicKey(inboxTopic) : undefined;
  const task = getTask(db, tenantId, taskId);
  if (inbox === undefined || task === undefined) return false;
  try {
    await appendRouteEntry(routeQueuePath, {
      taskId,
      tenantId,
      chatId: inbox.chatId,
      threadId: inbox.threadId,
      text: buildInboxRouteMarkerText(taskId),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * The follow-up engine did not start while some follow-ups were still
 * undecided: each is released (state `released`, compare-and-set)
 * and sent down the ordinary placement path, so none waits forever with no
 * engine to decide it. Follow-ups already on a lane record are left alone —
 * the record delivers its items regardless. Returns how many were
 * released. Never throws.
 */
export async function releaseUndecidedFollowups(
  db: Database.Database,
  input: { voiceInboxDir: string; inboxTopic: string | undefined; log: FollowupLog },
): Promise<number> {
  let released = 0;
  try {
    const routeQueuePath = join(input.voiceInboxDir, 'route-queue.jsonl');
    for (const row of listOpenFollowups(db)) {
      if (!['new', 'deciding', 'decided', 'answering'].includes(row.state)) continue;
      const task = getTask(db, row.tenant_id, row.task_id);
      // A voice follow-up still transcribing gets its entry now, exactly as
      // POST /tasks gives an ordinary voice message one at create (the drain
      // holds it until the transcript lands).
      if (task === undefined) continue;
      const moved = transitionFollowup(db, row.tenant_id, row.task_id, [row.state], { state: 'released', lease_until: null });
      if (moved === undefined) continue;
      if (!TERMINAL_TASK_STATES.has(task.state)) {
        await appendPlacementEntry(db, routeQueuePath, input.inboxTopic, row.tenant_id, row.task_id);
      }
      released++;
    }
    if (released > 0) input.log('info', `follow-ups did not start: released ${released} undecided follow-up(s) to ordinary placement`);
  } catch (err) {
    input.log('warn', `follow-up release failed: ${(err as Error).message}`);
  }
  return released;
}

const CLI_LABEL: Record<string, string> = {
  claude: 'Claude', zclaude: 'Z-Claude', kgzclaude: 'Claude', kgqclaude: 'Claude', codex: 'Codex', agy: 'Antigravity',
  devin: 'Devin', kilo: 'Kilo', opencode: 'opencode',
};

/** Where a history read came from, in plain words (the Ask's source line and the deep-search labels). */
function historyLabel(worker: string, source: 'native' | 'output-log' | 'trace'): string {
  const label = CLI_LABEL[worker] ?? worker;
  return source === 'native'
    ? `${label} session`
    : source === 'output-log'
      ? `the copy pa keeps of the ${label} session`
      : 'the run summaries pa keeps';
}

/** pa's answer carries `usage` as a typed record; the engines mirror it as a plain number map. */
export function evidenceAnswerLike<T extends { usage?: object }>(a: T): Omit<T, 'usage'> & { usage?: Record<string, number> } {
  const { usage, ...rest } = a;
  const nums = usage === undefined ? undefined : Object.fromEntries(Object.entries(usage).filter(([, v]) => typeof v === 'number')) as Record<string, number>;
  return { ...rest, ...(nums !== undefined ? { usage: nums } : {}) };
}

export function followupEngineDeps(input: {
  pa: FollowupPaSurface;
  db: Database.Database;
  voiceInboxDir: string;
  paHomeDir: string;
  repoRoot: string;
  inboxTopic: string | undefined;
  undoMs: number;
  decideBudgetMs?: number;
  answerBudgetMs?: number;
  pump: (key: string) => Promise<void>;
  fire: (key: string, recs: ThreadRecord[]) => Promise<void>;
  /** restart-adoption's isAdoptionWatched. */
  isWatched?: (key: string, recId: string) => boolean;
  /** False while the lane reconciler re-dispatches orphans (lane-reconcile A3). */
  ownsOrphans?: () => boolean;
  /** Conversation Notes + Ask side thread (the notes engine's busy-time hooks). */
  askThread?: FollowupEngineDeps['askThread'];
  /** Reading agent for Asks (slice B): built only when set AND pa carries the
   *  evidence answerer. Absent = today's answerer. */
  reader?: { budgetMs: number; maxRounds: number; maxBudgetUsd: number; maxConcurrent: number; evidenceMb: number };
  log: FollowupLog;
}): FollowupEngineDeps {
  const { pa, db } = input;
  const store = pa.threadStore;
  const laneEngine = pa.laneEngine;
  const routeQueuePath = join(input.voiceInboxDir, 'route-queue.jsonl');
  const answersDir = join(input.voiceInboxDir, 'answers');
  const fa = pa.followupAnswer;
  const rd = input.reader;
  const reader: FollowupEngineDeps['reader'] | undefined =
    rd !== undefined && fa?.answerFromEvidence !== undefined && fa.redactEvidenceText !== undefined
      ? {
          answer: async (i) => evidenceAnswerLike(await fa.answerFromEvidence({
            ...i,
            limits: { maxRounds: rd.maxRounds, maxBudgetUsd: rd.maxBudgetUsd },
            maxConcurrent: rd.maxConcurrent,
            allowGroq: false,
          })),
          evidence: {
            rootDir: join(input.voiceInboxDir, 'ask-evidence'),
            filesDir: join(input.voiceInboxDir, 'files'),
            repoRoot: input.repoRoot,
            paHomeDir: input.paHomeDir,
            redact: (t) => fa.redactEvidenceText(t),
            denyGlobs: fa.READER_DENY_GLOBS,
            limits: { ...ASK_EVIDENCE_DEFAULT_LIMITS, maxTotalBytes: rd.evidenceMb * 1024 * 1024 },
          },
          budgetMs: rd.budgetMs,
        }
      : undefined;
  return {
    ...(reader !== undefined ? { reader } : {}),
    db,
    store,
    signalInterrupt: (resource, runSeq) => laneEngine.signalThreadInterrupt(resource, runSeq),
    clearInterrupt: (resource, runSeq) => laneEngine.clearThreadInterrupt?.(resource, runSeq),
    isInFlight: (key, id) => laneEngine.isThreadExecutionInFlight(key, id),
    ...(input.isWatched !== undefined ? { isWatched: input.isWatched } : {}),
    ...(input.ownsOrphans !== undefined ? { ownsOrphans: input.ownsOrphans } : {}),
    ...(input.askThread !== undefined ? { askThread: input.askThread } : {}),
    stopWorker: (resource, dispatchId) => pa.stopWorkerByResource(resource, undefined, dispatchId),
    pump: input.pump,
    fire: input.fire,
    classify: async (ev, budgetMs) => {
      if (pa.followupClassify === undefined) return { kind: 'queue', by: 'fallback', reason: 'assistant unavailable' };
      return pa.followupClassify.classifyFollowup(ev, { budgetMs });
    },
    answer: async (ev, budgetMs) => {
      if (pa.followupAnswer === undefined) {
        const step = ev.running?.steps[ev.running.steps.length - 1];
        const text = step ? `It's still working. The latest step: ${step}` : "It's still working.";
        return { ack: false, summary: text, short: text, by: 'template', source: 'From the progress log' };
      }
      return pa.followupAnswer.answerFollowupQuestion(ev, { budgetMs });
    },
    ...(pa.sessionHistory !== undefined
      ? {
          readHistory: (s: { worker: string; session_id?: string; cwd: string; outputLog?: string }) => {
            const mod = pa.sessionHistory!;
            const read = mod.readSessionHistory(s);
            if (read === undefined) return undefined;
            return { digest: mod.digestHistory(read.events), source: historyLabel(s.worker, read.source) };
          },
          readSessionFull: (s: { worker: string; session_id?: string; cwd: string; outputLog?: string }) => {
            const mod = pa.sessionHistory!;
            const read = mod.readSessionHistory(s, { maxEvents: 4000, maxBytes: 2 * 1024 * 1024 });
            if (read === undefined) return undefined;
            const digest = mod.digestHistory(read.events, Number.MAX_SAFE_INTEGER);
            return { lines: digest === '' ? [] : digest.split('\n'), label: historyLabel(s.worker, read.source) };
          },
        }
      : {}),
    ...(pa.sessionHistory !== undefined
      ? {
          readNamedSessions: (text: string) => {
            const mod = pa.sessionHistory!;
            const refs = mod.findSessionReferences(text);
            if (refs.length === 0) return undefined;
            const lines: string[] = [];
            for (const ref of refs) {
              const r = mod.readReferencedSession(ref, { maxChars: 1500 });
              // A bare id found nowhere is most likely not a session: skip it.
              if (r.source === 'none' && ref.worker === undefined) continue;
              const who = `${r.worker ?? 'a CLI'} session ${r.id}`;
              if (r.source === 'none') { lines.push(`${who}: not found in any CLI history, pa copy or pa run summary`); continue; }
              const from = r.source === 'native' ? 'its own history' : r.source === 'output-log' ? "pa's copy of its output" : "pa's run summaries";
              lines.push(`${who} (from ${from}):\n${r.text}`);
            }
            return lines.length > 0 ? lines.join('\n') : undefined;
          },
        }
      : {}),
    completeGlance: ({ taskId, summary, short, glanceFor }) =>
      runGlanceClose({
        repoRoot: input.repoRoot, taskId, summary, short, log: input.log,
        ...(glanceFor !== undefined ? { glanceFor } : {}),
      }),
    answerInput: async (tenantId, taskId, requestId, text) => {
      try {
        await answerAndResume(db, tenantId, taskId, requestId, { kind: 'value', value: text }, { routeQueuePath, answersDir });
        return true;
      } catch (err) {
        input.log('warn', `follow-up answer failed: ${(err as Error).message}`, { task_id: taskId, request_id: requestId });
        return false;
      }
    },
    releaseToPlacement: (tenantId, taskId) => appendPlacementEntry(db, routeQueuePath, input.inboxTopic, tenantId, taskId),
    repoRoot: input.repoRoot,
    workdirFor: (key) => join(input.paHomeDir, 'topic-brains', key),
    filesDir: join(input.voiceInboxDir, 'files'),
    undoMs: input.undoMs,
    ...(input.decideBudgetMs !== undefined ? { decideBudgetMs: input.decideBudgetMs } : {}),
    ...(input.answerBudgetMs !== undefined ? { answerBudgetMs: input.answerBudgetMs } : {}),
    correctionsPath: join(input.voiceInboxDir, 'logs', 'followup-corrections.jsonl'),
    log: input.log,
  };
}
