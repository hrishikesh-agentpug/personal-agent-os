/**
 * self-improver-review-text — the single source of every product string in the
 * nightly self-improver review conversation (2026-09-28 approval wave).
 *
 * The review opens ONE app conversation per night carrying the decidable items
 * (an applied risk-flagged change, a pending draft, a report-only subsystem
 * proposal, an alert family, an open complaint cluster). The operator answers
 * on the PWA form, on Telegram, or from the CLI; the decision module turns the
 * answer into effects + an audit record. Every human-visible string that
 * conversation produces — the card, the form steps, the decide lines, the
 * outcome texts, the report pointer lines, the withdrawn/closed summaries — is
 * defined HERE and nowhere else, so the vocabulary stays consistent across the
 * three surfaces and the golden tests can pin it exactly.
 *
 * Pure module: no IO, no imports from the decision/store layer. The only
 * dependencies are the systemic family keys (for the fixed family labels) and
 * the shared configured-timezone helper (ist.ts).
 */

import { SYSTEMIC_FAMILY } from './systemic-types.js';
import { toIST } from '../ist.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The five review item kinds. This order IS the priority order — the opener
 *  collects and the form lists items in exactly this sequence. */
export const REVIEW_KINDS = ['applied-change', 'draft', 'subsystem', 'family', 'cluster'] as const;
export type ReviewItemKind = (typeof REVIEW_KINDS)[number];

/** The surface the operator's decision arrived from. */
export type DecisionVia = 'pwa' | 'telegram' | 'cli';

/** The terminal status of a decision (the consumer's receipt for one item). */
export type DecisionStatus = 'applied' | 'already-decided' | 'not-applicable' | 'refused' | 'failed';

// ---------------------------------------------------------------------------
// Choices (key → label → note; Later always last; labels are the ONLY strings
// that act — choiceForLabel matches a free-text answer against them exactly)
// ---------------------------------------------------------------------------

export interface ReviewChoice {
  key: string;
  label: string;
  note: string;
}

export const REVIEW_CHOICES: Record<ReviewItemKind, readonly ReviewChoice[]> = {
  'applied-change': [
    { key: 'keep', label: 'Keep', note: 'Keep the change as it is.' },
    { key: 'undo', label: 'Undo', note: 'Put things back the way they were before this change.' },
    { key: 'later', label: 'Later', note: 'Decide another day. The change stays for now.' },
  ],
  draft: [
    { key: 'install', label: 'Install', note: 'Use it now, even though the automatic checks did not pass.' },
    { key: 'discard', label: 'Discard', note: 'Throw it away. The same idea will not be suggested again.' },
    { key: 'later', label: 'Later', note: 'Keep it waiting. It is dropped after two weeks if nobody decides.' },
  ],
  subsystem: [
    { key: 'fix-tonight', label: 'Fix tonight', note: 'Try an automatic fix tonight. It is undone if it makes things worse.' },
    { key: 'not-now', label: 'Not now', note: 'Leave it. You will not be asked again for two weeks.' },
    { key: 'later', label: 'Later', note: 'Ask again in the next nightly review.' },
  ],
  family: [
    { key: 'mute', label: 'Mute', note: 'Stop these alerts. They come back if the problem happens again.' },
    { key: 'keep-alerting', label: 'Keep alerting', note: 'Keep the alerts coming. You will not be asked again for a week.' },
    { key: 'later', label: 'Later', note: 'Ask again in the next nightly review.' },
  ],
  cluster: [
    { key: 'mark-handled', label: 'Mark handled', note: 'Treat it as dealt with. It will not be raised again.' },
    { key: 'keep-tracking', label: 'Keep tracking', note: 'Keep watching it. You will not be asked again for a week.' },
    { key: 'later', label: 'Later', note: 'Ask again in the next nightly review.' },
  ],
};

/** The label for a choice key (e.g. 'keep' → 'Keep'), or undefined when the
 *  key is not one of the kind's choices. */
export function choiceLabel(kind: ReviewItemKind, key: string): string | undefined {
  return REVIEW_CHOICES[kind].find((c) => c.key === key)?.label;
}

/**
 * Map a free-text answer to a choice key: exact string equality against the
 * kind's labels wins; anything else (free text, empty, a key instead of a
 * label) falls back to 'later' — the safe preselected default.
 */
export function choiceForLabel(kind: ReviewItemKind, answer: string): string {
  const choice = REVIEW_CHOICES[kind].find((c) => c.label === answer);
  return choice ? choice.key : 'later';
}

// ---------------------------------------------------------------------------
// Decide lines (the form step's `decide` text, ≤200 chars)
// ---------------------------------------------------------------------------

export interface DecideLineContext {
  /** Risk flags on the applied-change audit record (applied-change only). */
  riskFlags?: string[];
}

export function decideLine(kind: ReviewItemKind, ctx: DecideLineContext = {}): string {
  switch (kind) {
    case 'applied-change': {
      const flags = new Set(ctx.riskFlags ?? []);
      const critical = flags.has('critical-skill');
      const secrets = flags.has('declares-secrets');
      // The opener only collects changes carrying at least one high-risk flag,
      // so the neither-flag branch is unreachable in production; it falls back
      // to the generic phrase rather than inventing a new one.
      let riskPhrase: string;
      if (critical && secrets) riskPhrase = 'an important skill that uses your passwords or keys';
      else if (critical) riskPhrase = 'an important skill';
      else if (secrets) riskPhrase = 'a skill that uses your passwords or keys';
      else riskPhrase = 'an important skill';
      return `This change was made automatically to ${riskPhrase}. Keep it, or put things back the way they were.`;
    }
    case 'draft':
      return 'This was suggested overnight but did not pass the automatic checks. Install it anyway, or throw it away.';
    case 'subsystem':
      return 'This problem keeps coming back. An automatic fix can be tried tonight, with the usual safety checks.';
    case 'family':
      return 'You keep getting these alerts. Stop them for now, or keep them coming.';
    case 'cluster':
      return 'You flagged a problem with an answer, and it still looks unresolved.';
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NAME_MAX = 50;

/**
 * Turn a raw machine name into a short human label: drop any `:suffix`, replace
 * runs of - _ . with a space, collapse whitespace, trim, upper-case the first
 * letter, clamp to 50 chars with a trailing ellipsis. Empty ⇒ 'Unnamed item'.
 */
export function humanizeName(raw: string): string {
  const base = (raw ?? '').split(':')[0] ?? '';
  const collapsed = base.replace(/[-_.]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!collapsed) return 'Unnamed item';
  const uppered = collapsed.charAt(0).toUpperCase() + collapsed.slice(1);
  return uppered.length > NAME_MAX ? `${uppered.slice(0, NAME_MAX - 1).trimEnd()}…` : uppered;
}

/** Fixed plain-language labels for every systemic family key (so the review
 *  never renders a raw `sys-…` id). Unknown keys fall back to humanizeName. */
const FAMILY_LABELS: Record<string, string> = {
  [SYSTEMIC_FAMILY.routeUnpicked]: 'Requests waiting with nobody picking them up',
  [SYSTEMIC_FAMILY.rerouteParked]: 'Requests parked after too many retries',
  [SYSTEMIC_FAMILY.routerFailOpen]: 'The request router falling back to defaults',
  [SYSTEMIC_FAMILY.typedRouteFailed]: 'Requests the quick router could not place',
  [SYSTEMIC_FAMILY.dlqChurn]: 'Replies failing to deliver and retrying',
  [SYSTEMIC_FAMILY.dlqQuarantined]: 'Replies that could not be delivered',
  [SYSTEMIC_FAMILY.receiptClosed]: 'Answers replaced by routing notes',
  [SYSTEMIC_FAMILY.transcribeFailed]: 'Voice notes that failed to transcribe',
  [SYSTEMIC_FAMILY.laneStalled]: 'Conversations that stopped moving',
  [SYSTEMIC_FAMILY.spawnAuth]: 'Assistants that could not sign in',
  [SYSTEMIC_FAMILY.complaintOpen]: 'Complaints that are still open',
};

export function familyLabel(key: string): string {
  return FAMILY_LABELS[key] ?? humanizeName(key);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Local calendar date as '28 Sep' from an ISO timestamp. */
export function plainDate(iso: string): string {
  const ist = toIST(new Date(iso));
  return `${ist.getUTCDate()} ${MONTHS[ist.getUTCMonth()]}`;
}

/** Local calendar date as '28 Sep' from a 'YYYY-MM-DD' local date. */
export function plainDateFromIstDate(istDate: string): string {
  const [y, m, d] = istDate.split('-').map(Number);
  if (!y || !m || !d) return humanizeName(istDate);
  return `${d} ${MONTHS[m - 1]}`;
}

/** Clamp to `max` chars with a trailing ellipsis; unchanged when it fits. */
export function clampText(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/**
 * Sanitize a reason excerpt for operator-visible text: strip markdown
 * punctuation, drop ref ids (`vi-`/`ir-`/`tt-`/`cb-`/`s-` + 12 hex) and bare
 * hex hashes, replace 'telegram' with a plain phrase, collapse whitespace,
 * clamp. Empty ⇒ 'no details recorded'.
 */
export function sanitizeReasonExcerpt(text: string, max: number): string {
  let s = text ?? '';
  s = s.replace(/[`*_#>|]/g, '');
  s = s.replace(/\b(vi|ir|tt|cb|s)-[0-9a-f]{12}\b/g, '');
  s = s.replace(/\b[0-9a-f]{7,40}\b/g, '');
  s = s.replace(/\btelegram\b/gi, 'the messaging channel');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return 'no details recorded';
  return clampText(s, max);
}

/** The surface phrase used in the already-decided text. */
export const SURFACE_TEXT: Record<DecisionVia, string> = {
  pwa: 'in the app',
  telegram: 'in chat',
  cli: 'from the command line',
};

// ---------------------------------------------------------------------------
// Item labels (the form step title, clamped to 60)
// ---------------------------------------------------------------------------

export interface ItemLabelContext {
  /** Draft name (new-skill drafts; the applied-change fallback name). */
  name?: string;
  /** Target skill name (fix drafts, applied-change). */
  target?: string;
  /** Family key (subsystem, family). */
  family?: string;
  /** Oldest complaint text (cluster). */
  complaintText?: string;
}

export function itemLabel(kind: ReviewItemKind, ctx: ItemLabelContext = {}): string {
  let raw: string;
  switch (kind) {
    case 'applied-change':
      raw = `Change to ${humanizeName(ctx.target ?? ctx.name ?? '')}`;
      break;
    case 'draft':
      raw = ctx.target
        ? `Fix for ${humanizeName(ctx.target)}`
        : `New skill: ${humanizeName(ctx.name ?? '')}`;
      break;
    case 'subsystem':
      raw = `Recurring problem: ${familyLabel(ctx.family ?? '')}`;
      break;
    case 'family':
      raw = `Alerts: ${familyLabel(ctx.family ?? '')}`;
      break;
    case 'cluster': {
      const text = (ctx.complaintText ?? '').trim();
      if (!text) {
        raw = 'Your complaint';
      } else {
        const excerpt = clampText(sanitizeReasonExcerpt(text, 36), 36);
        raw = `Your complaint: "${excerpt}"`;
      }
      break;
    }
  }
  return clampText(raw, 60);
}

// ---------------------------------------------------------------------------
// Outcome texts (the `text` field — used verbatim by the app outcome card AND
// the Telegram reply). N/T/F = humanized draft/target/family name.
// ---------------------------------------------------------------------------

export interface OutcomeNames {
  /** Raw draft name (new-skill drafts) → N. */
  draft?: string;
  /** Raw target skill name (fix drafts, applied-change) → T. */
  target?: string;
  /** Raw family key (subsystem, family) → F. */
  family?: string;
}

export function outcomeText(
  kind: ReviewItemKind,
  choice: string,
  names: OutcomeNames = {},
  opts: { needsRestart?: boolean } = {},
): string {
  const name = (raw?: string) => humanizeName(raw ?? '');
  switch (`${kind}:${choice}`) {
    case 'draft:install':
      return names.target
        ? `Applied the suggested fix to ${name(names.target)}.`
        : `Installed the new skill ${name(names.draft)}.`;
    case 'draft:discard':
      return names.target
        ? `Threw away the suggested fix for ${name(names.target)}. It will not be suggested again.`
        : `Threw away the new skill ${name(names.draft)}. It will not be suggested again.`;
    case 'applied-change:keep':
      return `Kept the change to ${name(names.target ?? names.draft)}.`;
    case 'applied-change:undo': {
      const base = `Undid the change to ${name(names.target ?? names.draft)}.`;
      return opts.needsRestart ? `${base} It takes full effect after the next restart.` : base;
    }
    case 'subsystem:fix-tonight':
      return `Approved a fix for "${familyLabel(names.family ?? '')}". It will be tried tonight.`;
    case 'subsystem:not-now':
      return `Left "${familyLabel(names.family ?? '')}" alone. You will not be asked again for two weeks.`;
    case 'family:mute':
      return `Stopped alerts about "${familyLabel(names.family ?? '')}". They come back if it happens again.`;
    case 'family:keep-alerting':
      return `Alerts about "${familyLabel(names.family ?? '')}" will keep coming. You will not be asked again for a week.`;
    case 'cluster:mark-handled':
      return 'Marked your complaint as handled.';
    case 'cluster:keep-tracking':
      return 'Still watching your complaint. You will not be asked again for a week.';
    default:
      return '';
  }
}

// ---------------------------------------------------------------------------
// Other outcomes (already-decided / not-applicable / refused / failed / later)
// ---------------------------------------------------------------------------

export function alreadyDecidedText(label: string, via: DecisionVia, at: string, prevChoiceLabel: string): string {
  return `${label}: already decided ${SURFACE_TEXT[via]} on ${plainDate(at)} (${prevChoiceLabel}).`;
}

export function notApplicableText(label: string, reason: string): string {
  return `${label}: no longer applicable — ${reason}.`;
}

export function refusedText(label: string): string {
  return `${label}: this decision could not be verified, so nothing was changed.`;
}

export function failedText(label: string, reason: string): string {
  return `${label}: could not be done right now — ${reason}. It comes back in the next nightly review.`;
}

/** The consumer's receipt for a step left on Later (or answered with free text). */
export function laterText(label: string, freeText?: string): string {
  return freeText
    ? `${label}: left for later — only the listed choices change anything.`
    : `${label}: left for later.`;
}

// ---------------------------------------------------------------------------
// Fixed reasons (not-applicable / failed)
// ---------------------------------------------------------------------------

export const NOT_APPLICABLE_REASONS = {
  alreadyHandled: 'it was already handled',
  skillExists: 'a skill with that name already exists',
  targetMissing: 'the skill it fixes no longer exists',
  changeNotFound: 'the change could not be found',
  alreadyUndone: 'it was already undone automatically',
  changeNotInPlace: 'the change is no longer in place',
  skillNotInstalled: 'the skill is no longer installed',
  problemStopped: 'the problem has stopped',
  alreadyFixed: 'it is already fixed automatically',
  alreadyDealtWith: 'it was already dealt with',
} as const;
export type NotApplicableReason = (typeof NOT_APPLICABLE_REASONS)[keyof typeof NOT_APPLICABLE_REASONS];

export const FAILED_REASONS = {
  changeInProgress: 'another change is in progress',
  changesWaiting: 'other changes are waiting to be saved',
  sameFilesInProgress: 'other changes to the same files are in progress',
  codeTurnedOff: 'changes to the code are turned off here',
  approvalNotSaved: 'the approval could not be saved',
  somethingWrong: 'something went wrong',
} as const;
export type FailedReason = (typeof FAILED_REASONS)[keyof typeof FAILED_REASONS];

// ---------------------------------------------------------------------------
// Card / form / report strings (frozen exact literals)
// ---------------------------------------------------------------------------

export const REVIEW_REQUEST_TEXT = 'Decisions on the nightly suggestions';
export const REVIEW_FORM_PROMPT = 'Choose what to do with each suggestion. Anything left on Later comes back in the next nightly review.';

export function reviewTitle(date: string): string {
  return `Nightly review · ${plainDateFromIstDate(date)}`;
}

export function reviewShort(n: number): string {
  return n === 1 ? '1 suggestion needs your decision.' : `${n} suggestions need your decision.`;
}

// --- Card body (the root card's `--long-file` content) ---

export interface ReviewStepItem {
  label: string;
  decide: string;
}

export interface ReviewNoStepItem {
  label: string;
  reason: string;
}

export interface ReviewCardInput {
  title: string;
  /** Per-kind step counts — count lines print only for kinds with count > 0. */
  stepCounts: Partial<Record<ReviewItemKind, number>>;
  /** The step items in priority order (label + decide line each). */
  steps: ReviewStepItem[];
  /** Items that didn't fit the cap — the carried sentence. */
  carried: number;
  /** No-step items (label + sanitized reason excerpt). */
  noStepList: ReviewNoStepItem[];
}

const KIND_COUNT_LINES: Record<ReviewItemKind, (n: number) => string> = {
  // English subject-verb agreement: a singular noun takes the plural verb form
  // ("1 change needs") and a plural noun takes the singular verb form ("2 changes need").
  'applied-change': (n) => `${n} automatic change${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} your decision`,
  draft: (n) => `${n} suggestion${n === 1 ? '' : 's'} wait${n === 1 ? 's' : ''} for you`,
  subsystem: (n) => `${n} recurring problem${n === 1 ? '' : 's'} could be fixed tonight`,
  family: (n) => `${n} alert group${n === 1 ? '' : 's'} could be muted`,
  cluster: (n) => `${n} complaint${n === 1 ? '' : 's'} could be marked handled`,
};

export function buildReviewCardBody(review: ReviewCardInput): string {
  const lines: string[] = [];
  lines.push(`# ${review.title}`);
  lines.push('');
  lines.push('## What happened overnight');
  for (const kind of REVIEW_KINDS) {
    const n = review.stepCounts[kind] ?? 0;
    if (n > 0) lines.push(`- ${KIND_COUNT_LINES[kind](n)}`);
  }
  lines.push('');
  lines.push('## Needs your decision');
  review.steps.forEach((step, i) => {
    lines.push(`${i + 1}. **${step.label}** — ${step.decide}`);
  });
  lines.push('');
  if (review.carried > 0) {
    lines.push(`${review.carried} more suggestion${review.carried === 1 ? '' : 's'} not listed — they come back in the next nightly review.`);
    lines.push('');
  }
  if (review.noStepList.length > 0) {
    lines.push('## Also noted — nothing for you to decide');
    for (const item of review.noStepList) {
      lines.push(`- ${item.label} — ${item.reason}`);
    }
    lines.push('');
  }
  lines.push('Decide in the app — anything left on Later comes back tomorrow.');
  return lines.join('\n');
}

// --- Outcome summary (the consumer's closing card `--summary`) ---

export interface OutcomeDecidedItem {
  label: string;
  text: string;
}

export interface OutcomeLaterItem {
  label: string;
}

export function buildOutcomeSummary(decided: OutcomeDecidedItem[], later: OutcomeLaterItem[] = []): string {
  const lines: string[] = ['**Your decisions**'];
  for (const item of decided) {
    lines.push(`- ${item.text}`);
  }
  for (const item of later) {
    lines.push(`- ${item.label}: left for later.`);
  }
  return lines.join('\n');
}

// --- Report lines (ride the Telegram report via composeNightlyReport) ---

export function reportLineOpened(n: number, title: string): string {
  return `Nightly review: ${n} suggestion${n === 1 ? '' : 's'} waiting in the app ("${title}").`;
}

export function reportLineExistsToday(title: string): string {
  return `Nightly review: already open in the app ("${title}").`;
}

export function reportLineSkipped(reason: string): string {
  return `Nightly review not opened in the app: ${reason}.`;
}

// ---------------------------------------------------------------------------
// Withdrawn / closed / unapplied / unreadable texts (consumer completion
// `--summary`; the closed case is the outcome summary above)
// ---------------------------------------------------------------------------

export const REVIEW_WITHDRAWN_SUMMARY = 'Review withdrawn; the open items return tomorrow.';
export const REVIEW_WITHDRAWN_SHORT = 'Review withdrawn.';
export const REVIEW_SUPERSEDED_SUMMARY = "Superseded by tonight's review.";
export const REVIEW_UNREADABLE_SUMMARY = 'The answers could not be read; the items come back tomorrow.';
export const REVIEW_REQUEST_MISSING_SUMMARY = 'The review question is gone; the items come back tomorrow.';
export const REVIEW_UNSAFE_SUMMARY = 'The review could not be completed safely; the items come back tomorrow.';
