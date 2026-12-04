import { appendFileSync } from 'fs';
import { violationsFilePath } from './feedback-rules.js';
import { redactSecrets } from './redact.js';
import { logger } from './log.js';

/** Promise detector (backlog P2, 2026-10-16; moved here from the bot's
 *  rules-critic.ts 2026-10-16 so the voice-inbox PWA lane shares the ONE
 *  phrase list + ONE critic — the bot module re-exports these verbatim):
 *  pinned lowercase phrases, matched case-insensitively as substrings against
 *  the reply text. A phrase here is a PROMISE-SHAPED future commitment
 *  ("I'll check…", "will report…") — the class of reply that dies with the
 *  one-shot worker session unless a mechanism was armed the same turn
 *  (verified chases vi-1ccb51939032 / vi-3bdd359ada17, 2026-10-13/14). */
export const PROMISE_PHRASES: readonly string[] = [
  "i'll check",
  'i will check',
  "i'll report",
  'will report',
  "i'll inform",
  'will inform',
  "i'll update you",
  'will update you',
  'get back to you',
  'next time you message',
  "i'll let you know",
  'will let you know',
  "i'll follow up",
  'will follow up',
  'keep you posted',
  "i'll monitor",
  'check back',
  // Deferral-promise close guard (2026-11-02, incident vi-2dea22e57a95): the
  // resume/come-back family a worker uses when its ANSWER is a promise ("I'll
  // resume automatically when the deep-planner finishes") — the phrasing class
  // the original list missed. The python twin in
  // projects/voice-inbox/scripts/task_complete.py must stay list-equal (pinned
  // by its tests/test_task_complete_promise_guard.py); edit both together.
  "i'll resume",
  'will resume',
  "i'll get back",
  "i'll come back",
  'will come back',
  'circle back',
  "i'll reach out",
  'will reach out',
  "i'll ping you",
  'will ping you',
  "i'll pick this up",
  'will pick this up',
];

/** Deterministic promise critic: fires when the reply matches a PROMISE_PHRASES
 *  shape AND the same turn dispatched an async job (`asyncJobDispatched`) AND no
 *  follow-up mechanism was armed (`followUpArmed` — pending ask, registered
 *  watch_job, reminder/condition-resume). Logs one row to rules-violations.jsonl
 *  in the AI-165 record shape; log-only, never throws, never blocks or mutates
 *  the reply. Same-turn dispatch/arming signals are the caller's to compute —
 *  bot: the reply-send.ts call site; vi: runPwaMetaActions (the dispatch itself
 *  is the async job, so that caller passes true). `refId` is nullable — the PWA
 *  lane mints no ref-id on its turn output. */
export function runPromiseCritic(args: {
  text: string;
  chatId: number;
  threadId: number;
  refId: string | null;
  asyncJobDispatched: boolean;
  followUpArmed: boolean;
}): void {
  try {
    if (!args.asyncJobDispatched || args.followUpArmed) return;
    const lower = String(args.text ?? '').toLowerCase();
    const matched = PROMISE_PHRASES.find((phrase) => lower.includes(phrase));
    if (!matched) return;
    const record = {
      ts: new Date().toISOString(),
      rule_id: 'promise-detector',
      rule_key: 'unarmed-promise',
      check_kind: 'unarmed_promise',
      chat_id: args.chatId,
      thread_id: args.threadId,
      reply_ref_id: args.refId,
      matched_phrase: matched,
      excerpt: redactSecrets(String(args.text ?? '').slice(0, 200)) as string,
    };
    appendFileSync(violationsFilePath(), JSON.stringify(record) + '\n', 'utf8');
    logger.warn('rules-critic', 'unarmed promise detected', { phrase: matched, refId: args.refId });
  } catch {
    /* the critic must never break a send */
  }
}
