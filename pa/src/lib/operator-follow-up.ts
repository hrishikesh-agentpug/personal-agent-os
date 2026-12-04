/**
 * operator-follow-up — start a follow-up for the operator: an app card in a
 * lane plus (in `run` mode) a turn that executes the follow-up prompt.
 *
 * Why it exists: the topic-task store (`~/.pa/topic-tasks/`) has had no
 * drainer since the telegram bot was excised, so a task written there is
 * stranded forever. Callers that used to queue a task (`pa topic-task add`,
 * the daily recon, skills) deliver through this seam instead.
 *
 * Two modes:
 *   - `run`  — the follow-up PROMPT must execute. With `originTask` the prompt
 *     is injected as a new turn of that conversation. Without it, a card is
 *     delivered into the lane (the card mints a conversation) and the prompt
 *     is then injected as a new turn of that card's conversation.
 *   - `card` — informational only: the card body is the prompt; nothing runs.
 *
 * One pathway per concern: delivery reuses `deliverOperatorOutput` (the card
 * door, successor remap, dedup) and the turn injection reuses the reminder
 * resume seam (`resumeVoiceInboxConversation`). No new store, no new queue.
 */

import { createHash } from 'crypto';
import { deliverOperatorOutput, type DeliveryResult, type DeliverOpts } from './operator-output.js';
import { validateTaskPrompt, validateTaskTitle, TOPIC_TASK_ORIGIN_TASK_RE } from './topic-tasks.js';
import { resumeVoiceInboxConversation } from './maintenance/jobs/reminder-resume-drain.js';

export type FollowUpMode = 'run' | 'card';

export interface FollowUpInput {
  key: string;
  title: string;
  prompt: string;
  createdBy: string;
  originTask?: string;
  mode: FollowUpMode;
  quiet?: boolean;
}

export type FollowUpResult =
  | { status: 'started'; conversationId: string; deliverKey?: string }
  | { status: 'card'; delivery: DeliveryResult }
  | { status: 'deduped'; delivery: DeliveryResult }
  | { status: 'not-delivered'; delivery: DeliveryResult }
  | { status: 'turn-failed'; conversationId: string }
  | { status: 'invalid'; error: string };

export interface FollowUpDeps {
  deliverFn?: (input: DeliverOpts) => Promise<DeliveryResult>;
  resumeFn?: (conversationId: string, prompt: string, deps?: undefined, triggerSummary?: string) => Promise<boolean>;
}

/** Stable per-content dedup key: the same follow-up for the same lane inside
 *  the card door's window is delivered once. */
export function followUpDedupKey(key: string, title: string, prompt: string): string {
  return 'follow-up:' + key + ':' + createHash('sha1').update(title + '\n' + prompt).digest('hex').slice(0, 12);
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** `skill:<n>` creators attribute the card to that skill; anything else falls
 *  back to the generic follow-up name. */
export function followUpSkillName(createdBy: string): string {
  if (createdBy.startsWith('skill:')) {
    const n = createdBy.slice('skill:'.length);
    if (SKILL_NAME_RE.test(n)) return n;
  }
  return 'pa-follow-up';
}

function isDedup(delivery: DeliveryResult): boolean {
  return delivery.reason === 'card-dedup-suppressed' || delivery.reason === 'duplicate-deliverable';
}

export async function deliverFollowUp(input: FollowUpInput, deps?: FollowUpDeps): Promise<FollowUpResult> {
  try {
    const titleCheck = validateTaskTitle(input.title);
    if (!titleCheck.ok) return { status: 'invalid', error: titleCheck.error };
    const promptCheck = validateTaskPrompt(input.prompt);
    if (!promptCheck.ok) return { status: 'invalid', error: promptCheck.error };
    if (!input.createdBy.trim() || /[\r\n]/.test(input.createdBy)) {
      return { status: 'invalid', error: 'task.created_by must be a non-empty single line' };
    }
    if (input.originTask !== undefined && !TOPIC_TASK_ORIGIN_TASK_RE.test(input.originTask)) {
      return { status: 'invalid', error: 'task.origin_task_id must match ^vi-[0-9a-f]{12}$' };
    }

    const deliverFn = deps?.deliverFn ?? deliverOperatorOutput;
    const resumeFn = deps?.resumeFn ?? resumeVoiceInboxConversation;
    const skillName = followUpSkillName(input.createdBy);
    const quiet = input.quiet ?? true;
    const dedupKey = followUpDedupKey(input.key, input.title, input.prompt);

    if (input.mode === 'run' && input.originTask !== undefined) {
      const ok = await resumeFn(input.originTask, input.prompt, undefined, input.title);
      return ok
        ? { status: 'started', conversationId: input.originTask }
        : { status: 'turn-failed', conversationId: input.originTask };
    }

    if (input.mode === 'run') {
      const delivery = await deliverFn({
        subject: input.title,
        // The card door's 24h duplicate guard keys on (skill, title, body)
        // and is lane- and prompt-blind. A title-only body would let a second
        // follow-up with the same title but a different prompt be reported as
        // a benign duplicate and never run, so the body carries the content
        // hash that already identifies this exact follow-up.
        body: `${input.title}\n\nFollow-up ref: ${dedupKey.slice(dedupKey.lastIndexOf(':') + 1)}`,
        destination: { conversation: input.key },
        opts: { skillName, quiet, dedupKey },
      });
      if (isDedup(delivery)) return { status: 'deduped', delivery };
      if (!delivery.delivered) return { status: 'not-delivered', delivery };
      if (!delivery.taskId) return { status: 'turn-failed', conversationId: '' };
      const ok = await resumeFn(delivery.taskId, input.prompt, undefined, input.title);
      return ok
        ? { status: 'started', conversationId: delivery.taskId, ...(delivery.key !== undefined ? { deliverKey: delivery.key } : {}) }
        : { status: 'turn-failed', conversationId: delivery.taskId };
    }

    const delivery = await deliverFn({
      subject: input.title,
      body: input.prompt,
      destination: { conversation: input.key },
      opts: { skillName, quiet, dedupKey },
    });
    if (isDedup(delivery)) return { status: 'deduped', delivery };
    if (delivery.delivered) return { status: 'card', delivery };
    return { status: 'not-delivered', delivery };
  } catch (err) {
    return { status: 'invalid', error: String(err) };
  }
}
