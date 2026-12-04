/**
 * Answer-and-resume core (AI-220 auth broker Phase A, C2/C6 of the build
 * spec): the ONE place that records an answer to an input request AND
 * resumes the worker waiting on it. Before this module, `answerHandler`
 * (routes.ts) wrote the answer straight through `answerInputRequest` with no
 * resume signal — the AI-221 bug. Every caller that resolves an input
 * request (the JSON answer handler, `pollOauthResolutions`, the auth
 * callback, and `pa auth answer`) must call `answerAndResume` instead of
 * `answerInputRequest` directly, or the bug reappears on that path.
 *
 * The resume signal is a `kind:"steer"` route-queue entry (no new key, no
 * new verb — C8): it fires only when the task has somewhere to steer (D4) —
 * a parseable `routed_to` topic. WP-2 (2026-09-22): `worker_resource` is NOT
 * part of the gate — `steerIntoWork` needs only `routed_to` +
 * `steer_conversation` (it re-resolves the lane from the ledger and injects
 * queue-mode immediately), so the old `worker_resource`-empty skip was a
 * total answer loss whenever the resource had been cleared. A standing
 * auth task (no routed_to) still queues nothing; `pa auth wait` is its
 * consumer instead.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { answerInputRequest, type InputRequestRow, type TaskRow } from './ledger.js';
import { appendRouteEntry, buildAnswerPointerText } from './bridge-writer.js';
import { splitTopicKey } from './config.js';

/** The value either arrived inline (a JSON/text answer) or already lives at
 * a pointer path (a file upload, or a non-secret oauth completion marker). */
export type AnswerInput = { kind: 'value'; value: string } | { kind: 'pointer'; pointer: string };

/** Try-again wave (2026-11-08): the labels of pa-core's CLOSE_RESUME_EXHAUSTED_OPTIONS and the two instruction
 *  notes that ride the steer text for them. VERBATIM twins of pa/src/lib/lane-engine/close-resume.ts (this module
 *  stays pa-free at import time; pin: answer-resume-exhausted.test.ts compares them to the pa constants). The
 *  Try-again note is also the executor's signal to re-dispatch on a different hop. */
export const EXHAUSTED_TRY_AGAIN_LABEL = 'Try again';
export const EXHAUSTED_ANSWER_NOW_LABEL = 'Answer with what you have';
export const TRY_AGAIN_NOTE =
  'The operator chose "Try again": that is an instruction to retry the work, not the answer to the task. Do the work again and finish with task_complete.py. Never report "Try again" as the result. A different helper may be picking this up, so rely on the task text and the work log.';
export const ANSWER_NOW_NOTE =
  'The operator chose "Answer with what you have": that is an instruction, not the answer to the task. Write the best answer you can from what has been found so far, say plainly what is missing, and close with task_complete.py. Never report "Answer with what you have" as the result.';

/** The instruction note for an answered exhausted-ask (a choice ask offering both labels), else ''. */
export function exhaustedAnswerNote(request: InputRequestRow, answer: AnswerInput): string {
  if (request.kind !== 'choice' || answer.kind !== 'value') return '';
  try {
    const options = (JSON.parse(request.params_json) as { options?: unknown }).options;
    if (!Array.isArray(options)) return '';
    if (!options.includes(EXHAUSTED_TRY_AGAIN_LABEL) || !options.includes(EXHAUSTED_ANSWER_NOW_LABEL)) return '';
  } catch {
    return '';
  }
  const v = answer.value.trim();
  if (v === EXHAUSTED_TRY_AGAIN_LABEL) return TRY_AGAIN_NOTE;
  if (v === EXHAUSTED_ANSWER_NOW_LABEL) return ANSWER_NOW_NOTE;
  return '';
}

/** Audit-fix wave AF-06 (race 11): the wait before answerAndResume's ONE
 *  retry of a steer append that lost the route-queue lock to another process
 *  (route_task.py holding it on a starved disk). */
export const ANSWER_RESUME_RETRY_DELAY_MS = 2_000;

/** proper-lockfile's refusal after its own retry budget: the lock was never
 *  taken, so nothing was appended and a retry cannot duplicate the resume. */
function isRouteQueueLockBusy(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ELOCKED';
}

export interface AnswerResumeDeps {
  routeQueuePath: string;
  answersDir: string;
  /** Optional structural dep (AI-246 v2 WP-J): when it reports the operator
   *  has driven the live page, the steer text warns the resuming worker to
   *  re-check real page state before acting on the blocker it asked about. */
  inputStore?: { lastInputAt(taskId: string): number | null };
}

export interface AnswerResumeResult {
  request: InputRequestRow;
  task: TaskRow;
  steer_queued: boolean;
  steer_skipped_reason?: 'no-routed-to' | 'append-failed';
}

/**
 * Answer an input request and, when the task has a live worker to resume,
 * queue exactly one steer route-queue entry carrying the answer pointer
 * (§3.6 of the build spec). Never throws on the steer append — a failure
 * there degrades to `steer_skipped_reason: 'append-failed'` because the
 * answer itself must still land even if the resume signal cannot.
 * A lock-busy append is retried once after ANSWER_RESUME_RETRY_DELAY_MS; a
 * failure that remains logs one error line (audit-fix wave AF-06).
 */
export async function answerAndResume(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  requestId: string,
  answer: AnswerInput,
  deps: AnswerResumeDeps
): Promise<AnswerResumeResult> {
  let answerPointer: string;
  if (answer.kind === 'value') {
    const dir = join(deps.answersDir, taskId);
    mkdirSync(dir, { recursive: true });
    answerPointer = join(dir, `${requestId}.txt`);
    // The value lives ONLY here; the ledger stores the pointer (§4).
    writeFileSync(answerPointer, answer.value, { encoding: 'utf8', mode: 0o600 });
  } else {
    answerPointer = answer.pointer;
  }

  const { request, task } = answerInputRequest(db, tenantId, taskId, requestId, { answerPointer });

  const exhaustedNote = exhaustedAnswerNote(request, answer);
  let steer_queued = false;
  let steer_skipped_reason: AnswerResumeResult['steer_skipped_reason'];

  const topic = task.routed_to ? splitTopicKey(task.routed_to) : undefined;
  if (!topic) {
    steer_skipped_reason = 'no-routed-to';
  } else {
    try {
      const operatorInputAt = deps.inputStore?.lastInputAt(taskId);
      const takeoverNote =
        operatorInputAt !== null && operatorInputAt !== undefined
          ? ` The operator took over the live page at ${new Date(operatorInputAt).toISOString()} — re-check the actual page state before continuing; they may have already acted on the blocker.`
          : '';
      const entry = {
        taskId: task.task_id,
        tenantId: task.tenant_id,
        chatId: topic.chatId,
        threadId: topic.threadId,
        text:
          `[Voice inbox task ${task.task_id}] ` +
          `${buildAnswerPointerText({ requestId, answerPointer })} ` +
          (exhaustedNote !== '' ? `${exhaustedNote} ` : '') +
          `Continue the task from where it paused, then finish with task_complete.py.` +
          takeoverNote,
        kind: 'steer' as const,
        // Phase B (B-D13): an answer is its own mode — the drain never folds,
        // redirects or records an outcome for it. Both steer realizers still
        // deliver every non-'interrupt' mode exactly as 'queue'.
        steerMode: 'answer' as const,
        steerConversation: task.conversation_id,
      };
      try {
        await appendRouteEntry(deps.routeQueuePath, entry);
      } catch (err) {
        if (!isRouteQueueLockBusy(err)) throw err;
        await new Promise((resolve) => setTimeout(resolve, ANSWER_RESUME_RETRY_DELAY_MS));
        await appendRouteEntry(deps.routeQueuePath, entry);
      }
      steer_queued = true;
    } catch (err) {
      steer_skipped_reason = 'append-failed';
      // The answer is recorded, but nothing resumes the worker until the
      // fallback replays the task (20 to 25 minutes): say so at error level.
      const cause =
        typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : err instanceof Error ? err.message : String(err);
      console.error(
        `[answer-resume] answer recorded but the resume was not queued: task ${task.task_id} request ${requestId} (${cause})`
      );
    }
  }

  return { request, task, steer_queued, steer_skipped_reason };
}
