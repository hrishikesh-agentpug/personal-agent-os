/**
 * Follow-up classification (follow-ups v2, 2026-11-15) — the routing brain's
 * ONE question about a message the operator sent while work is running:
 * After this (queue) / Redirect / Ask, plus Answer while the worker waits on
 * a question the message can answer.
 *
 * Forced choice: the question offers only the real kinds (no "unsure"), no
 * confidence threshold is applied except the 0.75 ask gate on the earlier criteria (dropped with widened: an Ask that needs work comes back as needs_work) (confidence is recorded for measurement
 * only), and the single tie-break lives INSIDE the instructions — "torn
 * between Redirect and After this ⇒ After this". Only when no model can be
 * reached within the budget does the caller get the outage fallback, After
 * this (the safest kind), marked `by: 'fallback'`. Never throws.
 */

import type { TypeSafeChoiceAnswer, TypeSafeRequest } from '../typesafe-client.js';
import { DEFAULT_CHOICE_BUDGET_MS, quickChoice, type QuickBy, type QuickDeps } from './quick-ask.js';

export type FollowupKind = 'queue' | 'redirect' | 'ask' | 'answer';

export interface FollowupEvidence {
  /** The new message (capped here). */
  message: string;
  /** The work the message arrived during, when known. */
  running?: {
    request: string;
    elapsedMinutes?: number;
    steps?: readonly string[];
    /** A digest of the running CLI session's recent history. */
    history?: string;
  };
  /** Messages already waiting (send order). */
  queued?: readonly string[];
  /** The question the worker is waiting on, when any. `answerable` = a free
   *  text question the message could answer (typed cards are not). */
  waitingQuestion?: { prompt: string; answerable: boolean };
  /** Turn parts slice C (2026-11-30): the engine hands an Ask that needs new
   *  work to After this (the reading agent's needs_work) and shows worker
   *  parts, so the widened criteria apply — ask covers any question the
   *  existing material answers (no confidence gate), redirect also covers
   *  additions to the running work's result. Absent/false = the earlier
   *  request, byte for byte, with the 0.75 ask gate. */
  widened?: boolean;
}

export interface FollowupDecision {
  kind: FollowupKind;
  by: 'brain' | 'fallback';
  /** Which quick-ask rung answered (absent on the fallback). */
  rung?: QuickBy;
  confidence?: number;
  /** ≤ 4 plain words, shown on an automatic decision's status line. */
  reason: string;
}

export const FOLLOWUP_REASON: Record<FollowupKind, string> = {
  queue: 'sounds like new work',
  redirect: 'sounds like a change',
  ask: 'sounds like a question',
  answer: 'answers its question',
};
export const FOLLOWUP_FALLBACK_REASON = 'assistant unavailable';

/** Alignment with Glance: an interceptive ask verdict engages only at confidence ≥ 0.75;
 *  below that — any doubt — normal queuing so a real worker answers it. */
export const FOLLOWUP_ASK_MIN_CONFIDENCE = 0.75;

const MAX_MESSAGE = 1500;
const MAX_REQUEST = 600;
const MAX_HISTORY = 1500;

function cap(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

export const FOLLOWUP_QUESTION_ID = 'followup_kind';

export const FOLLOWUP_INSTRUCTIONS_WIDENED =
  'The operator sent STATE.new_message into a conversation while its work (STATE.running_work) is running. ' +
  'Decide what the new message is. You must choose exactly one option. ' +
  'A question that this conversation or the work so far can answer is "ask", even when it is substantive; a question that needs new work is "queue". ' +
  'Work that belongs in the result the running work is producing is "redirect"; separate work is "queue". ' +
  'If you are torn between redirect and queue, choose queue.';

/** A fresh widened criteria object per call (the caller adds `answer`). */
export function followupCriteriaWidened(): Record<string, { what: string; not_for?: string; examples?: string[] }> {
  return {
    queue: {
      what: 'New work, or a question that needs new work or research to answer, that is separate from the result the running work is producing — handle it AFTER the current work finishes. Same or different topic.',
      not_for: 'A change or an addition to the result the running work is producing right now; a question this conversation or the work so far already answers.',
      examples: ["what's the weather tomorrow?", 'after that, send me a summary', "also update the README when you're done", 'once this is done, start on the Q3 report'],
    },
    redirect: {
      what: 'Changes, corrects, narrows, re-prioritises or stops what the running work is doing RIGHT NOW, or adds something that belongs in the result it is producing (an extra item, section, file or check for this same deliverable) — carrying on without it would give a wrong or incomplete result.',
      not_for: 'Separate work that can wait until the current work is done; anything the message itself says to do afterwards; questions.',
      examples: ['actually use Postgres, not MySQL', "stop, don't touch the production database", 'only do the first two files', 'also add a pricing table to this email', 'include the March numbers in the report too'],
    },
    ask: {
      what: 'A question answerable from what already exists: this conversation, the running work so far (its progress, steps, commands, results and the files it changed or produced), earlier answers and notes. Includes status and ETA checks and a plain acknowledgement (ok, thanks). Answering never starts or changes work.',
      not_for: 'An instruction to do or change something; a question that needs new work to answer (running commands, changing files, looking something up elsewhere).',
      examples: ['how far along is it?', 'btw did you already change the schema?', 'which files did the migration touch?', 'what did the last test run say?', 'is it stuck?', 'thanks'],
    },
  };
}

/** The one TypeSafe request (exported for tests and the eval set). */
export function buildFollowupRequest(ev: FollowupEvidence): TypeSafeRequest {
  const answerOffered = ev.waitingQuestion?.answerable === true;
  const criteria: Record<string, { what: string; not_for?: string; examples?: string[] }> = ev.widened === true ? followupCriteriaWidened() : {
    queue: {
      what: 'New or additional work, instructions, or substantive questions to handle AFTER the current work finishes. Includes new research questions, factual queries, and tasks on the same or different topics that require worker investigation.',
      not_for: 'A correction or change to the work in progress; a question about how the running work is going.',
      examples: ["is this process one stage or two?", "what does the guide say about X?", "also update the README when you're done", 'after that, send me a summary', 'and bump the version to 2.4', "what's the weather tomorrow?"],
    },
    redirect: {
      what: 'Changes, corrects, narrows, re-prioritises or stops what the running work is doing RIGHT NOW — carrying on unchanged would waste effort or produce the wrong result.',
      not_for: 'Extra work that can wait until the current work is done; questions about progress.',
      examples: ['actually use Postgres, not MySQL', "stop, don't touch the production database", 'only do the first two files', 'wait, use the staging account instead'],
    },
    ask: {
      what: 'A quick question ABOUT the execution or progress of the running work — its state, ETA, whether it changed a specific file yet, or a plain acknowledgement (ok, thanks). Must be answerable immediately from the progress log or CLI transcript alone without doing new work or research.',
      not_for: 'A new factual question, research question, domain question, or instruction — anything that asks to investigate, verify, find information, or do work, even on the same topic as the running work.',
      examples: ['how far along is it?', 'btw did you already change the schema?', 'is it stuck?', 'thanks'],
    },
  };
  if (answerOffered) {
    criteria.answer = {
      what: 'Answers the question the worker is waiting on (STATE.waiting_question).',
      not_for: 'A new instruction, a change to the work, or a question of its own.',
      examples: ['use the staging account', 'yes, go ahead', 'the second one'],
    };
  }
  return {
    state: {
      new_message: cap(ev.message, MAX_MESSAGE),
      running_work: ev.running
        ? {
            request: cap(ev.running.request, MAX_REQUEST),
            ...(ev.running.elapsedMinutes !== undefined ? { minutes_running: ev.running.elapsedMinutes } : {}),
            recent_steps: (ev.running.steps ?? []).slice(-5),
            ...(ev.running.history ? { session_history: cap(ev.running.history, MAX_HISTORY) } : {}),
          }
        : null,
      queued_messages: (ev.queued ?? []).slice(0, 10).map((q) => cap(q, 200)),
      waiting_question: ev.waitingQuestion ? cap(ev.waitingQuestion.prompt, 400) : null,
    },
    questions: {
      [FOLLOWUP_QUESTION_ID]: {
        type: 'choice',
        instructions: ev.widened === true ? FOLLOWUP_INSTRUCTIONS_WIDENED :
          'The operator sent STATE.new_message into a conversation while its work (STATE.running_work) is running. ' +
          'Decide what the new message is. You must choose exactly one option. ' +
          'Crucial distinction: "ask" is STRICTLY for quick progress/ETA checks on the in-flight run itself. Any substantive question, factual question, or research question (even about the same topic) belongs in queue, not ask. ' +
          'If you are torn between redirect and queue, choose queue. ' +
          'If you are torn between ask and queue, choose queue.',
        criteria,
      },
    },
  };
}

/** The decision for one follow-up. `budgetMs` bounds the whole ladder
 *  (default 30 s — generous on purpose: the message waits as "Reading…"
 *  meanwhile, and a late decision beats the After-this fallback). */
export async function classifyFollowup(
  ev: FollowupEvidence,
  opts: { budgetMs?: number } = {},
  deps: QuickDeps = {},
): Promise<FollowupDecision> {
  const req = buildFollowupRequest(ev);
  const allowed = Object.keys((req.questions[FOLLOWUP_QUESTION_ID] as { criteria: Record<string, unknown> }).criteria);
  const res = await quickChoice(req, { purpose: 'followup-classify', budgetMs: opts.budgetMs ?? DEFAULT_CHOICE_BUDGET_MS }, deps);
  if (res.ok) {
    const a = res.answers[FOLLOWUP_QUESTION_ID] as TypeSafeChoiceAnswer | undefined;
    if (a !== undefined && a.type === 'choice' && allowed.includes(a.choice)) {
      let kind = a.choice as FollowupKind;
      // An ask verdict intercepts and swallows the turn into a quick glance line without worker dispatch.
      // If confidence in 'ask' is low (< FOLLOWUP_ASK_MIN_CONFIDENCE), fall back to 'queue' so a real assistant answers it.
      if (kind === 'ask' && ev.widened !== true && (a.confidence ?? 0) < FOLLOWUP_ASK_MIN_CONFIDENCE) {
        kind = 'queue';
      }
      return { kind, by: 'brain', rung: res.by, confidence: a.confidence, reason: FOLLOWUP_REASON[kind] };
    }
  }
  return { kind: 'queue', by: 'fallback', reason: FOLLOWUP_FALLBACK_REASON };
}
