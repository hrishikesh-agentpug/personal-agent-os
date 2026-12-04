/**
 * policy/text — every operator-facing string of the routing-policy funnel, and
 * the policy-file helpers (WP-RP14).
 *
 * Two subjects, both pure and both load-bearing:
 *
 *  1. §2.8's pinned strings. This is the ONLY place the operator reads from the
 *     wave — a card body is the whole product surface. They are plain language,
 *     carry no ids, no YAML and never the word Telegram, and every one of them
 *     is a TEMPLATE whose slots the caller fills: a constant that hard-codes one
 *     instance silently lies on the next card.
 *  2. §2.3's policy-file helpers — normalize (front-matter, HTML comments, CRLF,
 *     trailing whitespace), hash, read, append and replace. `append`/`replace`
 *     stamp `updated:` ONLY when the file already carries front-matter, so a
 *     hand-written policy never grows a key the schema does not define.
 *
 * The choice labels live here too: they are strings, and §2.8 says the label is
 * the only thing that acts. `decide.ts` and the cycle job both read them from
 * here, so there is one list per kind and one label→key map.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'fs/promises';
import { dirname } from 'path';
import { todayIST, tzOffsetMinutes } from '../../../ist.js';
import { writeFileAtomic } from '../../atomic-write.js';
import type { PaConfig } from '../../../types.js';
import type { DeltaOp } from './artifact.js';

// ---------------------------------------------------------------------------
// §2.8 — the pinned strings
// ---------------------------------------------------------------------------

export const T1 = 'Routing policy applied';
export const T2 = 'Routing policy: nothing to change';
export const T3 = 'Routing policy needs a tap';
export const T4 = 'Routing policy could not be applied';
export const T5 = 'Routing policy check found a problem';
export const T6 = 'Routing policy undo needs a tap';
export const T7 = 'Routing policy change rolled back';
export const T8 = 'Routing policy could not be read';

/** §2.8's `TS` row: the `short` of every card IS its title. Exported as the
 *  eight titles so a caller can never invent a short that is not a title. */
export const TS: readonly string[] = [T1, T2, T3, T4, T5, T6, T7, T8];

export const TB1 = 'How I understood your policy:';
export const TB2 = 'What changed:';
export const TB3 = 'Waiting for your tap:';
export const TB4 = 'I checked <A> rules against <C> situations and all of them held.';
export const TB5 =
  '<F> of <A> rules did not hold, so nothing was changed. The first one: "<assertion text>".';
export const TB6 =
  'These parts are not something routing settings can express yet, so I noted them for later:';
export const TB7 =
  "I can't see how much allowance is left for <w1, w2, …>. Add their plan limits to your settings if you want them weighed.";
export const TB8 =
  'Your routing settings changed after this was applied, so undoing it now would also undo those later changes: <path sentences>.';
export const TB9 = '- <assertion text> — <N> time(s) since <HH:MM>';
export const TB10 = '- <worker> ran out of allowance after being chosen with little left.';
export const TB11 = 'I could not turn your policy into settings (<plain reason>). Nothing was changed.';
/** §12 amendment (2026-10-05): the tap-drift notice — the settings moved after the
 *  compile, so a tap could not land; nothing failed to compile, so TB11 would lie.
 *  No slot: apply's `drifted` refusal for a tap carries no paths, so there is
 *  nothing to fill. */
export const TB12 =
  'Your routing settings moved after this was compiled, so your tap could not be applied. Nothing was changed; a fresh look at your policy is queued, and everything is still running on the current settings.';
export const T_NA = 'This change was already replaced, undone or expired, so there is nothing to do.';
export const T_CLI =
  'To decide from a terminal: pa routing-policy <keep|undo|apply|discard|recompile> <id>';
/** §2.8's `AP` — the choice ask's prompt. */
export const ASK_PROMPT = 'What would you like to do?';

/** §2.18 — the `violation` card's Mute 7 days window. */
export const MUTE_MS = 604_800_000;

// ─── §2.8 decision kinds, keys and choices ──────────────────────────────────

export type DecisionKind = 'applied' | 'tap' | 'undo-drift' | 'violation';
export type DecisionChoice =
  | 'keep'
  | 'undo'
  | 'later'
  | 'apply'
  | 'discard'
  | 'undo-anyway'
  | 'recompile'
  | 'mute';

/** The option list a card of each kind offers, in the pinned order. */
export const KIND_CHOICES: Record<DecisionKind, readonly string[]> = {
  applied: ['Keep', 'Undo', 'Later'],
  tap: ['Apply', 'Discard', 'Later'],
  'undo-drift': ['Undo anyway', 'Keep', 'Later'],
  violation: ['Recompile', 'Mute 7 days', 'Later'],
};

const LABEL_TO_CHOICE: Readonly<Record<string, DecisionChoice>> = {
  Keep: 'keep',
  Undo: 'undo',
  Later: 'later',
  Apply: 'apply',
  Discard: 'discard',
  'Undo anyway': 'undo-anyway',
  Recompile: 'recompile',
  'Mute 7 days': 'mute',
};

/**
 * The label the ledger reported, mapped to the choice key. §2.8: the labels are
 * the ONLY strings that act, and anything else is `later` — including a key
 * (`'apply'`) typed where a label belongs. This is the single door; neither the
 * cycle job nor the CLI maps labels itself.
 */
export function choiceForLabel(label: string): DecisionChoice {
  return LABEL_TO_CHOICE[label] ?? 'later';
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const WEEKDAYS = '1,2,3,4,5';
const WEEKEND = '0,6';

/** §2.8: all seven → `every day`, Mon-Fri → `on weekdays`, Sat+Sun →
 *  `at weekends`, otherwise the day names. Order and duplicates never change
 *  the rendering, so a compiler that reorders the list produces the same card. */
export function renderDays(days: readonly number[] | undefined): string {
  const set = [...new Set((days ?? []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  if (set.length === 0) return 'at any time';
  if (set.length === 7) return 'every day';
  const key = set.join(',');
  if (key === WEEKDAYS) return 'on weekdays';
  if (key === WEEKEND) return 'at weekends';
  return `on ${set.map((d) => DAY_NAMES[d]).join(', ')}`;
}

/** UTC hours → the configured timezone (UTC by default; PA_TZ_OFFSET_MINUTES
 *  shifts it). `end_hour` is EXCLUSIVE and may be 24, so this never produces a
 *  bare hour number. */
function istHhmm(hour: number): string {
  const total = ((hour * 60 + tzOffsetMinutes()) % 1440 + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** `HH:MM–HH:MM` in the operator's timezone (an en dash, never a hyphen). */
export function renderIstWindow(
  window: { start_hour?: number; end_hour?: number } | undefined,
): string {
  if (!window || !Number.isFinite(window.start_hour) || !Number.isFinite(window.end_hour)) return '';
  return `${istHhmm(Number(window.start_hour))}–${istHhmm(Number(window.end_hour))}`;
}

/** The subject a `remove` sentence is about. `min_headroom` is the pinned one
 *  (§2.8's example); the rest are named the same way the `set` sentence is. */
const REMOVE_SUBJECTS: Record<string, string> = {
  'model_router.table': 'The order I try assistants in',
  'model_router.zai_workers': 'The list of peak-hour billed assistants',
  'model_router.scoring.weights': 'The way I weigh your rules',
  'model_router.scoring.min_headroom': 'The reserve of allowance',
  'model_router.scoring.prefer': 'The way I lean towards some assistants',
  'cost_tier.peak_window_utc': 'Peak hours',
  'cost_tier.rules': 'The rules for peak and quiet hours',
};

function removeSubject(path: string): string {
  const exact = REMOVE_SUBJECTS[path];
  if (exact !== undefined) return exact;
  const effort = /^model_router\.effort_projection\.([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (effort) return `The effort setting for ${effort[1]}`;
  const manual = /^workers\.([A-Za-z0-9_-]{1,64})\.manual_only$/.exec(path);
  if (manual) return `${manual[1]}'s ask-only setting`;
  const priority = /^workers\.([A-Za-z0-9_-]{1,64})\.priority$/.exec(path);
  if (priority) return `${priority[1]}'s fallback position`;
  return 'That setting';
}

export type NameOf = (worker: string) => string | undefined;

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function workerList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((w): w is string => typeof w === 'string' && w.length > 0) : [];
}

function pct(v: unknown): string | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v * 100)}%` : undefined;
}

function num(v: unknown): string {
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : 'nothing';
}

/**
 * One plain sentence per §2.8 path row. `set` renders the NEW value; `remove`
 * renders the path's subject going back to the default. An unreadable value (the
 * compiler is an LLM, so this is reachable) never throws and never renders an
 * empty bullet — `validateCompileOutput`/`prepareProposal` are the real gates,
 * this is the last line before the operator reads it.
 */
export function describeOp(op: DeltaOp, current: PaConfig, nameOf?: NameOf): string {
  const path = op.path;
  const worker = path.split('.')[1];
  if (op.op === 'remove') return `${removeSubject(path)} went back to the default.`;
  const value = op.value;

  switch (path) {
    case 'model_router.table': {
      const rows = Array.isArray(value) ? value.slice(0, 8) : [];
      if (rows.length === 0) return 'The order I try assistants in is now empty.';
      const rendered = rows.map((r) => {
        const row = asRecord(r);
        const w = typeof row?.worker === 'string' ? row.worker : '';
        const model = nameOf?.(w) ?? (typeof row?.model === 'string' ? row.model : undefined);
        return model ? `${w} (${model})` : w;
      });
      return `The order I try assistants in is now: ${rendered.join(', ')}.`;
    }
    case 'model_router.zai_workers': {
      const list = workerList(value);
      if (list.length === 0) return 'No assistants count as peak-hour billed any more.';
      return `These assistants now count as peak-hour billed: ${list.join(', ')}.`;
    }
    case 'model_router.scoring.weights': {
      const w = asRecord(value);
      if (!w) return 'The way I weigh your rules went back to the default.';
      return `I now weigh fit ${num(w.fit)}, likelihood ${num(w.p)}, remaining allowance ${num(w.headroom)} and your order ${num(w.rank)}.`;
    }
    case 'model_router.scoring.min_headroom': {
      const m = asRecord(value);
      if (!m) return 'The reserve of allowance went back to the default.';
      const parts = Object.entries(m)
        .map(([k, v]) => {
          const p = pct(v);
          return p === undefined ? null : `${k === 'default' ? 'everyone else' : k} ${p}`;
        })
        .filter((p): p is string => p !== null);
      if (parts.length === 0) return 'I now keep no reserve of allowance.';
      return `I now keep a reserve of allowance: ${parts.join(', ')}.`;
    }
    case 'model_router.scoring.prefer': {
      const entries = Array.isArray(value) ? value : [];
      const parts = entries
        .map((e) => {
          const row = asRecord(e);
          if (typeof row?.worker !== 'string') return null;
          const tiers = Array.isArray(row.tiers) ? row.tiers.filter((t): t is string => typeof t === 'string') : [];
          return tiers.length > 0 ? `${row.worker} for ${tiers.join(' and ')}` : row.worker;
        })
        .filter((p): p is string => p !== null);
      if (parts.length === 0) return 'I now lean towards nobody in particular.';
      return `I now lean towards: ${parts.join(', ')}.`;
    }
    case 'cost_tier.peak_window_utc': {
      const w = asRecord(value);
      const days = renderDays(Array.isArray(w?.days) ? (w?.days as number[]) : undefined);
      const hours = renderIstWindow(w ?? undefined);
      if (days === '' || hours === '') return 'Peak hours went back to the default.';
      return `Peak hours are now ${days} ${hours}.`;
    }
    case 'cost_tier.rules': {
      const rules = Array.isArray(value) ? value : [];
      const sentences = rules
        .map((r) => {
          const rule = asRecord(r);
          if (!rule) return null;
          const workers = workerList(rule.workers);
          if (workers.length === 0) return null;
          const window = asRecord(rule.window);
          const days = renderDays(Array.isArray(window?.days) ? (window?.days as number[]) : undefined);
          const hours = renderIstWindow(window ?? undefined);
          const when = days === '' || hours === '' ? '' : ` ${days} ${hours}`;
          if (rule.action === 'ban') return `${workers.join(', ')} are never used${when}.`;
          if (rule.action === 'demote') return `${workers.join(', ')} are tried last${when}.`;
          return null;
        })
        .filter((s): s is string => s !== null);
      if (sentences.length === 0) return 'There are no rules for peak and quiet hours any more.';
      return sentences.join(' ');
    }
    default:
      break;
  }

  const effort = /^model_router\.effort_projection\.([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (effort) {
    const levels = asRecord(value);
    const parts = Object.entries(levels ?? {})
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : String(v)}`);
    return parts.length === 0
      ? `${effort[1]} now has no effort setting.`
      : `${effort[1]} now uses these effort levels: ${parts.join(', ')}.`;
  }

  const manual = /^workers\.([A-Za-z0-9_-]{1,64})\.manual_only$/.exec(path);
  if (manual) {
    return value === true
      ? `${manual[1]} is only used when you ask for it by name.`
      : `${manual[1]} can be chosen automatically again.`;
  }

  const priority = /^workers\.([A-Za-z0-9_-]{1,64})\.priority$/.exec(path);
  if (priority) return `${priority[1]}'s fallback position is now ${num(value)}.`;

  // An unknown-but-whitelisted path still gets a sentence: silence in a card
  // body reads as "nothing changed", which is a lie.
  return `${removeSubject(path)} is now ${JSON.stringify(value) ?? 'unset'}.`;
}

// ---------------------------------------------------------------------------
// §2.8 — the card body
// ---------------------------------------------------------------------------

export interface CardChecks {
  /** How many of the operator's own rules were checked. */
  total: number;
  /** How many situations the grid ran. */
  situations: number;
  failed: number;
  firstFailedText?: string;
}

export interface CardBodyInput {
  understanding?: readonly string[];
  /** Already-rendered `describeOp` sentences for the ops that landed. */
  applied?: readonly string[];
  /** Already-rendered `describeOp` sentences for the ops waiting for a tap. */
  tap?: readonly string[];
  checks?: CardChecks;
  unexpressible?: readonly string[];
  /** §12 R4-D5 — the workers whose plan limits are unknown. */
  planAsk?: { workers: readonly string[] };
}

function bullets(lines: readonly string[]): string[] {
  return lines.filter((l) => l.trim() !== '').map((l) => `- ${l}`);
}

/**
 * Assemble a card body. Sections appear in a fixed order — understanding, what
 * changed, what is waiting, the checks, what could not be expressed, the plan
 * ask — and an absent section contributes NOTHING (no lone heading, which would
 * read as a section with nothing in it).
 */
export function buildCardBody(input: CardBodyInput): string {
  const sections: string[] = [];
  const push = (heading: string, lines: string[]): void => {
    if (lines.length === 0) return;
    sections.push([heading, ...lines].join('\n'));
  };

  push(TB1, bullets(input.understanding ?? []));
  push(TB2, bullets(input.applied ?? []));
  push(TB3, bullets(input.tap ?? []));

  const checks = input.checks;
  if (checks !== undefined && checks.total > 0) {
    if (checks.failed > 0) {
      sections.push(
        TB5
          .replace('<F>', String(checks.failed))
          .replace('<A>', String(checks.total))
          .replace('<assertion text>', checks.firstFailedText ?? 'a rule of yours'),
      );
    } else {
      sections.push(TB4.replace('<A>', String(checks.total)).replace('<C>', String(checks.situations)));
    }
  }

  push(TB6, bullets(input.unexpressible ?? []));

  if (input.planAsk !== undefined && input.planAsk.workers.length > 0) {
    sections.push(TB7.replace('<w1, w2, …>', input.planAsk.workers.join(', ')));
  }

  return sections.join('\n\n');
}

// ---------------------------------------------------------------------------
// §2.3 — the policy file
// ---------------------------------------------------------------------------

const FRONT_MATTER_RE = /^---[ \t]*\r?\n/;

function stripFrontMatter(body: string): string {
  if (!FRONT_MATTER_RE.test(body)) return body;
  const lines = body.split('\n');
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].replace(/\r$/, '').trimEnd() === '---') return lines.slice(i + 1).join('\n');
  }
  return body;
}

/**
 * §2.3: strip the front-matter block, remove every HTML comment (non-greedy and
 * multi-line, so a scaffold's guidance never reaches the compiler), convert CRLF
 * to LF, strip trailing whitespace from every line, and trim leading/trailing
 * blank lines. A body that is only a comment normalizes to `''` — the shape
 * that means "no policy yet".
 */
export function normalizePolicyText(raw: string): string {
  const lf = raw.replace(/\r\n/g, '\n');
  const noComments = stripFrontMatter(lf).replace(/<!--[\s\S]*?-->/g, '');
  const trimmed = noComments
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n');
  return trimmed.replace(/^\n+/, '').replace(/\n+$/, '');
}

/** sha256 of the NORMALIZED text, 64 lowercase hex. */
export function policyHash(normalized: string): string {
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export interface PolicyFile {
  raw: string;
  normalized: string;
  hash: string;
  hasFrontMatter: boolean;
}

/** Read PT1. A missing file reads as an empty policy, never a throw. */
export async function readPolicyFile(path: string): Promise<PolicyFile> {
  let raw = '';
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    raw = '';
  }
  const normalized = normalizePolicyText(raw);
  return { raw, normalized, hash: policyHash(normalized), hasFrontMatter: FRONT_MATTER_RE.test(raw) };
}

/** The front-matter block INCLUDING its closing `---`, or null when absent. */
function frontMatterBlock(raw: string): string | null {
  if (!FRONT_MATTER_RE.test(raw)) return null;
  const lines = raw.split('\n');
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].replace(/\r$/, '').trimEnd() === '---') return `${lines.slice(0, i + 1).join('\n')}\n`;
  }
  return null;
}

/** Replace (or insert) `updated:` inside an existing front-matter block. A file
 *  with no front-matter gets no `updated:` key — §2.3. */
function stampUpdated(raw: string, today: string): string {
  if (!FRONT_MATTER_RE.test(raw)) return raw;
  const lines = raw.split('\n');
  const close = lines.findIndex((l, i) => i > 0 && l.replace(/\r$/, '').trimEnd() === '---');
  if (close < 0) return raw;
  for (let i = 1; i < close; i++) {
    if (/^updated\s*:/.test(lines[i])) {
      lines[i] = `updated: ${today}`;
      return lines.join('\n');
    }
  }
  lines.splice(1, 0, `updated: ${today}`);
  return lines.join('\n');
}

async function writePolicy(path: string, body: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, body);
}

/**
 * §2.3's append: `"\n\n" + text.trim() + "\n"` at the end of the file, creating
 * it when absent. An absent (or empty) file starts at the text itself — a file
 * that opened with two blank lines is a file whose first paragraph is nothing.
 * `updated:` is stamped ONLY when the file already had front-matter.
 */
export async function appendPolicyText(path: string, text: string, today: string = todayIST()): Promise<void> {
  const existing = await readPolicyFile(path);
  const stamped = stampUpdated(existing.raw, today);
  const addition = text.trim();
  if (stamped.trim() === '') {
    await writePolicy(path, `${addition}\n`);
    return;
  }
  await writePolicy(path, `${stamped.replace(/\n+$/, '')}\n\n${addition}\n`);
}

/**
 * §2.3's replace: `text.trim() + "\n"` after any existing front-matter block
 * (which is preserved, and stamped when it exists).
 */
export async function replacePolicyText(path: string, text: string, today: string = todayIST()): Promise<void> {
  const existing = await readPolicyFile(path);
  const head = frontMatterBlock(stampUpdated(existing.raw, today));
  const body = text.trim();
  if (head === null) {
    await writePolicy(path, `${body}\n`);
    return;
  }
  await writePolicy(path, `${head}\n${body}\n`);
}

export type { PaConfig };
