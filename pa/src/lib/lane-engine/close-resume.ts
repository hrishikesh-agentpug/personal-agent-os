/**
 * Resume-on-close primitive (answer-completeness 2026-10-30, SPEC §2.4).
 *
 * A settled record's still-open voice tasks are never closed with the worker's
 * last text. Instead ONE nudge is queued into the record's pendingInput; the
 * executor core's resumed-turn drain then resumes the captured session and asks
 * for a proper final answer. Bound: CLOSE_RESUME_MAX per record, counted on
 * ThreadRecord.closeResumes under the store's key lock. The ask, progress and
 * defer seams are channel adapters; this module is channel-neutral.
 *
 * Auto-rescue wave (2026-11-13): when the nudge is spent, armCloseResume queues
 * up to AUTO_RESCUE_MAX automatic rescues (ThreadRecord.autoRescues) before the
 * adapter's operator ask — each rescue rides AUTO_RESCUE_NOTE and steps the
 * dispatch to a different hop via the same machinery an operator "Try again"
 * uses (carriesRetryNote).
 */

import { logger } from '../log.js';
import { addExcludedHop, queueAutoRescueInput, queueCloseResumeInput, readThreadsSnapshot, type ThreadRecord } from './thread-store.js';
import { applyHopExclusions, type DispatchBag, type ExcludedHop, type HopExclusionResult } from '../model-router/dispatch-hops.js';
import { loadModelResolutionDeps } from '../model-router/model-resolution.js';

export const CLOSE_RESUME_MAX = 1;

export const CLOSE_RESUME_PROGRESS_NOTE =
  'Picking this back up: the last attempt stopped before it recorded an answer, so the assistant is finishing it now.';

export const CLOSE_RESUME_EXHAUSTED_PROMPT =
  'The assistant stopped again before it finished answering this. What it found so far is in the work log.';

export const CLOSE_RESUME_EXHAUSTED_OPTIONS = ['Try again', 'Answer with what you have'] as const;

/** Try-again wave (2026-11-08): the sentence the answer path (voice-inbox
 *  answerAndResume) puts in the steer text when the operator picks "Try again"
 *  on the exhausted ask. It does two jobs: the executor reads it as the signal
 *  to re-dispatch on a different hop (retryExcludedHops), and the worker reads
 *  it as an INSTRUCTION, never as the task's answer (a worker once closed a
 *  task with "answer 'Try again'"). Twinned verbatim in voice-inbox
 *  answer-resume.ts (pin: answer-resume-exhausted.test.ts). */
export const CLOSE_RESUME_TRY_AGAIN_NOTE =
  'The operator chose "Try again": that is an instruction to retry the work, not the answer to the task. Do the work again and finish with task_complete.py. Never report "Try again" as the result. A different helper may be picking this up, so rely on the task text and the work log.';

/** The "Answer with what you have" counterpart: an instruction, never the answer. Twinned in answer-resume.ts. */
export const CLOSE_RESUME_ANSWER_NOW_NOTE =
  'The operator chose "Answer with what you have": that is an instruction, not the answer to the task. Write the best answer you can from what has been found so far, say plainly what is missing, and close with task_complete.py. Never report "Answer with what you have" as the result.';

/** Plain-register progress line for a retry dispatch; names the model (operator directive: progress lines name models). */
export function buildRetryProgressNote(head: { worker: string; model?: string } | undefined): string {
  if (head === undefined) return 'Trying again with a different helper.';
  return head.model !== undefined
    ? `Trying again on a different model: ${head.model}.`
    : `Trying again with a different helper: ${head.worker}.`;
}

/** True when the text carries the Try-again note (the operator's retry instruction). */
export function carriesTryAgainNote(text: string | undefined): boolean {
  return text !== undefined && text.includes(CLOSE_RESUME_TRY_AGAIN_NOTE);
}

/** Auto-rescue wave (2026-11-13): the sentence armCloseResume queues when the
 *  nudge is spent, so the executor re-dispatches on a different hop WITHOUT an
 *  operator press. Same two jobs as the Try-again note — the retryExcludedHops
 *  signal (carriesRetryNote) and a worker instruction that is never the answer. */
export const AUTO_RESCUE_NOTE =
  'System note (not from the operator): the previous helper stopped before it recorded an answer, so this task is being rescued automatically. That is an instruction to retry the work on a different helper, not the answer to the task. Do the work again and finish with task_complete.py. Never report this note as the result. A different helper may be picking this up, so rely on the task text and the work log.';

/** Auto-rescue wave (2026-11-13): rescues per record after the nudge is spent (counted on ThreadRecord.autoRescues). */
export const AUTO_RESCUE_MAX = 2;

/** True when the text carries EITHER retry instruction: the operator's Try-again
 *  note or the automatic AUTO_RESCUE_NOTE. Both trigger the identical
 *  hop-exclusion path (selectRetryExclusions / retryExcludedHops). */
export function carriesRetryNote(text: string | undefined): boolean {
  return carriesTryAgainNote(text) || (text !== undefined && text.includes(AUTO_RESCUE_NOTE));
}

/**
 * The hops a dispatch must avoid (pure). The answer steer reaches a settled
 * record in one of two shapes, and the exclusions live on RECORDS that share
 * the voice task, so the picker reads the lane's sibling records:
 *   - the note rides this turn's DRAINED text (a wake of the same record):
 *     exclude the record's own stopped hops plus its siblings';
 *   - the note rides the record's GOAL (the steer spawned a fresh record,
 *     which is what a redelivery of an answered task does): exclude the
 *     siblings' hops on EVERY dispatch of that record, never its own — its
 *     nudge turn must stay on the model the retry moved to;
 *   - neither (the nudge, a plain follow-up, "Answer with what you have"):
 *     nothing excluded, the model keeps its place.
 */
export function selectRetryExclusions(
  rec: Pick<ThreadRecord, 'id' | 'goal' | 'excludedHops' | 'voiceTaskIds'>,
  mode: 'fresh' | 'resumed',
  drainedText: string,
  siblings: ReadonlyArray<Pick<ThreadRecord, 'id' | 'excludedHops' | 'voiceTaskIds'>>,
): ExcludedHop[] {
  const inTurn = mode === 'resumed' && carriesRetryNote(drainedText);
  if (!inTurn && !carriesRetryNote(rec.goal)) return [];
  const mine = new Set(rec.voiceTaskIds ?? []);
  const out: ExcludedHop[] = [];
  const add = (hops: readonly ExcludedHop[] | undefined): void => {
    for (const h of hops ?? []) {
      if (!out.some((o) => o.worker === h.worker && o.model === h.model)) out.push({ ...h });
    }
  };
  for (const sib of siblings) {
    if (sib.id === rec.id) continue;
    if (!(sib.voiceTaskIds ?? []).some((v) => mine.has(v))) continue;
    add(sib.excludedHops);
  }
  if (inTurn) add(rec.excludedHops);
  return out;
}

/** selectRetryExclusions over the lane store's current records; fail-open to [] (no exclusion). */
export async function retryExcludedHops(
  key: string,
  rec: Pick<ThreadRecord, 'id' | 'goal' | 'excludedHops' | 'voiceTaskIds'>,
  mode: 'fresh' | 'resumed',
  drainedText: string,
): Promise<ExcludedHop[]> {
  try {
    if (!carriesRetryNote(drainedText) && !carriesRetryNote(rec.goal)) return [];
    return selectRetryExclusions(rec, mode, drainedText, await readThreadsSnapshot(key));
  } catch {
    return [];
  }
}

/** applyHopExclusions over a fresh read of the catalog/prefs stores; fail-open
 *  (any fault returns the bag unchanged). */
export function applyRetryExclusions(bag: DispatchBag, excluded: readonly ExcludedHop[]): HopExclusionResult {
  try {
    return applyHopExclusions(bag, excluded, loadModelResolutionDeps(), undefined, { prefer: 'strong' });
  } catch (err) {
    logger.warn('lane-close-resume', `retry exclusion failed open: ${(err as Error).message}`);
    return { bag, changed: false, exhaustedAll: false };
  }
}

// --- served-hop trace --------------------------------------------------------
// Which model did the run that just stopped use? The router's per-hop model
// rides RunOptions.getEnv as PA_WORKER_MODEL (every failover hop evaluates it
// with its own WorkerConfig), so wrapping getEnv observes the model of each hop
// that STARTED. The last worker observed for a record is the run's serving hop.
const hopTrace = new Map<string, Map<string, string | undefined>>();
const HOP_TRACE_MAX_RECORDS = 500;

/** Wrap a dispatch's getEnv so the record's served hops are observed. Pass-through when `getEnv` is absent. */
export function observeHopEnv<W extends { name: string }, R extends Record<string, string | undefined> | undefined>(
  key: string,
  id: string,
  getEnv: ((w: W) => R) | undefined,
): ((w: W) => R) | undefined {
  if (getEnv === undefined) return undefined;
  return (w: W) => {
    const env = getEnv(w);
    try {
      const k = `${key}/${id}`;
      let m = hopTrace.get(k);
      if (m === undefined) {
        if (hopTrace.size >= HOP_TRACE_MAX_RECORDS) hopTrace.delete(hopTrace.keys().next().value as string);
        m = new Map();
        hopTrace.set(k, m);
      }
      m.set(w.name, env?.PA_WORKER_MODEL || undefined);
    } catch {
      /* the trace is best-effort; it never touches the env the worker gets */
    }
    return env;
  };
}

/** The hop a worker served on for this record, or undefined when nothing was observed (a restart loses the trace; then nothing is excluded). */
export function observedHop(key: string, id: string, worker: string): ExcludedHop | undefined {
  const m = hopTrace.get(`${key}/${id}`);
  if (m === undefined || !m.has(worker)) return undefined;
  const model = m.get(worker);
  return model !== undefined ? { worker, model } : { worker };
}

export function _resetHopTraceForTest(): void {
  hopTrace.clear();
}

export function buildCloseResumeNudge(taskIds: readonly string[]): string {
  const many = taskIds.length > 1;
  const label = many ? `tasks ${taskIds.join(', ')}` : `task ${taskIds[0]}`;
  const obj = many ? 'each of them' : 'it';
  const already = many ? 'they are' : 'it is';
  return `System note (not from the operator): your previous run ended before an answer was recorded for ${label}, and anything it left running in the background stopped when the run ended. Finish now, in this run. If you still need a result from a tool, run it again here and wait for it. Then close ${obj} with task_complete.py: the --short IN SHORT line answers the question with what you know now, and the --summary is the full answer and says plainly what could not be done. Arm anything that must happen later as a new turn of this conversation with condition_resume.py arm, and say so in the answer. If ${already} already closed, reply with one line saying so.`;
}

export type CloseResumeOutcome = 'queued' | 'auto-rescued' | 'exhausted' | 'skipped-pending-input' | 'missing' | 'invalid';

export async function armCloseResume(a: {
  key: string;
  id: string;
  openTaskIds: readonly string[];
  postProgress: (taskId: string, step: string) => Promise<unknown>;
  /** The worker whose run just stopped before answering. When the trace saw its
   *  model, that hop joins the record's excluded set (queued, exhausted AND
   *  auto-rescued), so a later retry re-dispatches elsewhere. Absent = nothing
   *  recorded. */
  servedWorker?: string;
}): Promise<CloseResumeOutcome> {
  let outcome: CloseResumeOutcome = 'invalid';
  try {
    if (a.openTaskIds.length === 0) {
      outcome = 'invalid';
    } else {
      outcome = await queueCloseResumeInput(a.key, a.id, buildCloseResumeNudge(a.openTaskIds), CLOSE_RESUME_MAX);
      if (outcome === 'exhausted') {
        // Auto-rescue wave (2026-11-13): the nudge is spent — try the bounded
        // automatic rescue before the adapter's operator ask. A queued rescue is
        // the new 'auto-rescued' outcome; ANY other result (a draining steer
        // skipped it, the rescue cap is spent, missing/invalid) surfaces as
        // 'exhausted' so the operator ask still fires — a skipped rescue never
        // vanishes silently.
        const rescue = await queueAutoRescueInput(a.key, a.id, AUTO_RESCUE_NOTE, AUTO_RESCUE_MAX);
        outcome = rescue === 'queued' ? 'auto-rescued' : 'exhausted';
      }
      if ((outcome === 'queued' || outcome === 'exhausted' || outcome === 'auto-rescued') && a.servedWorker !== undefined) {
        const hop = observedHop(a.key, a.id, a.servedWorker);
        if (hop !== undefined) await addExcludedHop(a.key, a.id, hop).catch(() => {});
      }
      if (outcome === 'queued' || outcome === 'auto-rescued') {
        for (const taskId of a.openTaskIds) {
          try {
            await a.postProgress(taskId, CLOSE_RESUME_PROGRESS_NOTE);
          } catch {
            /* best-effort: the progress note never blocks the resume */
          }
        }
      }
    }
  } catch (err) {
    logger.warn('lane-close-resume', `arm failed: ${(err as Error).message}`, { key: a.key, id: a.id });
    return outcome;
  }
  logger.info('lane-close-resume', `outcome ${outcome}`, { key: a.key, id: a.id, tasks: a.openTaskIds.length });
  return outcome;
}
