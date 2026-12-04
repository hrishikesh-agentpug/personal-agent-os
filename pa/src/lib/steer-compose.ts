/**
 * Steer/queue prompt composition (unified routing brain phase B, PLAN §4) —
 * the ONE batch header every batching path renders: the Telegram bot's
 * AI-209 batch uptake (batch-uptake.ts), the route-queue drain's serial
 * batch release, and the thread store's batch-recovery goal. Pure; no imports — the
 * module is import-free by construction, so no cycle can form (WP-B2FIX:
 * importing voice-inbox-entries closed the cycle steer-compose →
 * voice-inbox-entries → route-queue-drain → steer-compose; the task-id
 * regex is inlined below and pinned against the shared extractor by
 * tests/one-turn-contract.test.ts).
 */

/** Task ids named by an injection text — the verbatim twin of
 *  `voice-inbox-entries.ts`'s `VOICE_INBOX_TASK_RE` (same regex, same
 *  first-seen de-duplication, same order). */
const VOICE_TASK_ID_RE = /\[Voice(?: inbox)? task (vi-[0-9a-f]{12})(?=[\]\s])/g;

/** De-duplicated task ids named by an injection text, in first-seen order —
 *  the local twin of `voice-inbox-entries.ts`'s `extractVoiceInboxTaskIds`. */
function voiceTaskIdsIn(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.matchAll(VOICE_TASK_ID_RE)) {
    const id = m[1];
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** T1: `[Batched: <n> messages, in the order they were sent]`. */
export function batchHeader(n: number): string {
  return `[Batched: ${n} messages, in the order they were sent]`;
}

/** N route-entry texts (send order) → ONE injection text; one text → itself. */
export function composeVoiceBatch(texts: readonly string[]): string {
  if (texts.length === 1) return texts[0];
  const body = `${batchHeader(texts.length)}\n\n${texts.join('\n\n')}`;
  const ids = voiceTaskIdsIn(body);
  return ids.length >= 2 ? `${body}\n\n${oneTurnContract(ids)}` : body;
}

/** The ONE-turn worker contract (annotation-comments D7): a multi-id prompt
 *  paired with a turn marker writer asks for ONE answer that addresses EVERY
 *  member and ONE `task_complete.py` call (D8). Coverage is declared in that
 *  same call (batch-coverage 2026-11-09): `--covers <id>` for each message the
 *  answer addresses, `--uncovered <id>` for one it does not (left open for its
 *  own answer). The close is refused, with nothing written, while a live member
 *  is neither - a member is never failed after the fact. */
export function oneTurnContract(ids: readonly string[]): string {
  const [first, ...rest] = ids;
  const covers = rest.map((id) => `--covers ${id}`).join(' ');
  return `These ${ids.length} messages are ONE turn: your answer must address EVERY one of them, in the order they were sent. ` +
    `Post progress against each task id as you work. ` +
    `When the answer is final, close the turn ONCE with ` +
    `\`task_complete.py --task ${first} --summary <the one answer> --short <its verdict> ${covers}\` — ` +
    `pass --covers for every message your answer addresses (or --covers-all), and --uncovered <id> for any it does not address, which then stays open for its own answer; ` +
    `the close is refused, with nothing written, while a message is neither. ` +
    `That single call also closes ${rest.join(', ')}; ` +
    `do not run task_complete.py for them separately.`;
}

/** A redirect's ONE prompt: the running work's text, every drained queued
 *  sibling (send order), then the framed correction (B-D10). */
export function composeInterruptPrompt(input: {
  runningText: string;
  drained: readonly string[];
  steerText: string;
  interruptPrefix: string;
}): string {
  return [input.runningText, ...input.drained, `${input.interruptPrefix}${input.steerText}`].join('\n\n');
}
