// Classification text for ledger rows (unified-routing-brain phase A, WP-A2).
//
// Moved from the bot's `routing.ts` so the PWA lane executor reads ledger
// requests through the SAME rule the Telegram classifier used. The id
// EXTRACTION is the only difference: the bot scrapes `vi-<12 hex>` ids out of
// the turn text, while a lane already knows its own row ids. Everything after
// that — the read, the per-row usable-request check, the whole-turn fallback and
// its `fallbackReason` — is byte-equivalent, so a lane and a turn naming the
// same task classify the same words.

import { classifiableRequestText, voiceInboxTaskRequests } from '../voice-inbox-ledger.js';
import type { VoiceInboxTaskRequest } from '../voice-inbox-ledger.js';

/** Which text the classifier saw this turn. */
export type ClassificationTextSource = 'ledger-request' | 'turn-text';

export interface ClassificationText {
  text: string;
  source: ClassificationTextSource;
  /** Voice-inbox task ids named by the turn text (or owned by the lane), first-seen order. */
  taskIds: string[];
  /** Why a turn naming task ids fell back to its turn text. Never carries request text. */
  fallbackReason?: string;
}

/**
 * Choose the text to classify. No ids -> the caller's text. Ids -> every
 * task's ledger request joined in first-seen order; any read failure, missing
 * row or not-yet-usable request -> the WHOLE fallback text (fail open to
 * today's behaviour, with the reason). Never throws: a routing classification
 * must never fail because the ledger did.
 */
export function resolveLedgerClassificationText(
  fallbackText: string,
  taskIds: readonly string[],
  readRequests: (ids: readonly string[]) => Map<string, VoiceInboxTaskRequest> = voiceInboxTaskRequests,
): ClassificationText {
  const ids = [...taskIds];
  if (ids.length === 0) return { text: fallbackText, source: 'turn-text', taskIds: ids };
  const fallback = (fallbackReason: string): ClassificationText =>
    ({ text: fallbackText, source: 'turn-text', taskIds: ids, fallbackReason });
  let rows: Map<string, VoiceInboxTaskRequest>;
  try {
    rows = readRequests(ids);
  } catch (err) {
    return fallback(`ledger read threw: ${err instanceof Error ? err.message : String(err)}`);
  }
  const texts: string[] = [];
  for (const id of ids) {
    const row = rows.get(id);
    if (!row) return fallback(`no ledger row for ${id}`);
    const text = classifiableRequestText(row);
    if (text === undefined) return fallback(`no usable request yet for ${id}`);
    texts.push(text);
  }
  return { text: texts.join('\n\n'), source: 'ledger-request', taskIds: ids };
}

/** Skill-run classification caps (unified-routing-brain WP-A7, S27). */
export const SKILL_PURPOSE_MAX_CHARS = 300;
export const SKILL_PROCEDURE_MAX_CHARS = 1500;
export const SKILL_ARGS_MAX_CHARS = 600;

function collapseTo(text: string | undefined, max: number): string {
  return (text ?? '').replace(/\s+/g, ' ').trim().slice(0, max).trimEnd();
}

/**
 * The text a skill run is classified on (WP-A7). A skill has no ledger
 * request and its body is long, so the classifier sees a bounded digest: the
 * skill's name, what it is for, the head of its procedure (a one-line
 * description under-states a multi-step procedure) and this run's
 * arguments. Deterministic, so the effort ratchet (keyed `skill:<name>`)
 * sees a steady input. Pure and never throws; the CALLER redacts before any
 * egress.
 */
export function resolveSkillClassificationText(input: {
  name: string;
  description?: string;
  triggerDescription?: string;
  body: string;
  runArgs?: string;
}): ClassificationText {
  const purpose =
    collapseTo(input.description, SKILL_PURPOSE_MAX_CHARS) ||
    collapseTo(input.triggerDescription, SKILL_PURPOSE_MAX_CHARS);
  const procedure = collapseTo(input.body, SKILL_PROCEDURE_MAX_CHARS);
  const args = collapseTo(input.runArgs, SKILL_ARGS_MAX_CHARS);
  const lines = [`Skill: ${input.name}`];
  if (purpose) lines.push(`Purpose: ${purpose}`);
  if (procedure) lines.push(`Procedure: ${procedure}`);
  if (args) lines.push(`Run arguments: ${args}`);
  return { text: lines.join('\n'), source: 'turn-text', taskIds: [] };
}
