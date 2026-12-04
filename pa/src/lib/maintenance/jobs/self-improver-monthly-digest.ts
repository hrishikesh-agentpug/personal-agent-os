/**
 * self-improver-monthly-digest — AI-430 (2026-10-10).
 *
 * The operator killed the nightly "Decisions" asks (2026-10-08); this job is
 * the replacement reporting surface: a MONTHLY one-card digest of what the
 * self-improver changed, delivered into the self-improvement-loop thread via
 * `deliverOperatorOutput` (the single operator-output door), replacing the
 * per-night ask spam with one plain-language summary per calendar month.
 *
 * Contract (pinned by plans/routing-policy-briefs/AI-430-build.md):
 *  - Daily tick (6 h cadence); fires ONCE per calendar month. The state file
 *    `~/.pa/self-improver-monthly-digest.json` ({version, lastFiredMonth})
 *    gates it: state's month === current configured-local month ⇒ skip.
 *  - Reads `~/.pa/self-improver-audit.jsonl` for the TRAILING month window
 *    (previous local calendar month) and composes a plain-language card: applied
 *    fixes (family → commit), code fixes, rollbacks, validation-failed counts,
 *    risk flags carried. No ids, no jargon — the answer register.
 *  - State is written ONLY after successful delivery (`result.delivered`); a
 *    failed delivery writes nothing and retries next tick.
 *  - A corrupt state file skips the month and pages (notifyUser, one dedup
 *    family) — it never overwrites the state it cannot read.
 *
 * Destructive with one row-level target on its own state file: the monthly
 * rewrite keeps it fresh; the target only reaps an orphaned file if the job
 * stops running forever. shedWhenDegraded (default true): a shed day is the
 * same calendar month, so the digest still fires on a later tick.
 */
import { join } from 'path';
import { mkdir, readFile, rename, writeFile } from 'fs/promises';
import { paHome } from '../../../paths.js';
import { toIST, tzOffsetMinutes } from '../../../ist.js';
import { deliverOperatorOutput } from '../../operator-output.js';
import { notifyUser } from '../../notify.js';
import { normalizeCommitKey } from '../../improvement-audit.js';
import type { AuditRecord } from '../../improvement-audit.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

// ---------------------------------------------------------------------------
// Calendar-month helpers in the CONFIGURED local timezone (ist.ts: UTC by
// default, PA_TZ_OFFSET_MINUTES shifts it; every other self-improver cadence —
// the 5.5 h deadline, the nightly review — reads the same offset).
// ---------------------------------------------------------------------------

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;
const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 'YYYY-MM' of `ms` in the configured local timezone. */
export function istMonthKey(ms: number): string {
  const shifted = toIST(new Date(ms));
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function previousMonthKey(key: string): string {
  const [y, m] = key.split('-').map(Number);
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  return `${prevY}-${String(prevM).padStart(2, '0')}`;
}

/** [start, end) of the configured-local month in UTC ms — the window the audit read filters on. */
export function monthWindowUtcMs(key: string): { startMs: number; endMs: number } {
  const [y, m] = key.split('-').map(Number);
  const offsetMs = tzOffsetMinutes() * 60 * 1000;
  const startMs = Date.UTC(y, m - 1, 1) - offsetMs;
  const endMs = Date.UTC(y, m, 1) - offsetMs;
  return { startMs, endMs };
}

export function monthLabel(key: string): string {
  const [y, m] = key.split('-').map(Number);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

// ---------------------------------------------------------------------------
// Digest composition (pure — unit-testable without disk)
// ---------------------------------------------------------------------------

export interface DigestSummary {
  appliedFixes: number;
  codeFixes: number;
  rollbacks: number;
  validationFailed: number;
  riskFlags: string[];
  topFamilies: Array<{ name: string; count: number }>;
  /** Short (7-char) display hashes, deduped, insertion order. */
  commits: string[];
}

const APPLIED_ACTIONS = new Set<string>(['applied-fix', 'applied-code-fix']);
const TOP_FAMILY_LIMIT = 5;
const COMMIT_DISPLAY_LIMIT = 5;

export function summarizeRecords(records: AuditRecord[]): DigestSummary {
  const familyCounts = new Map<string, number>();
  const riskFlags = new Set<string>();
  const commits = new Set<string>();
  let appliedFixes = 0;
  let codeFixes = 0;
  let rollbacks = 0;
  let validationFailed = 0;
  for (const r of records) {
    for (const f of r.risk_flags ?? []) riskFlags.add(f);
    switch (r.action) {
      case 'applied-fix': appliedFixes++; break;
      case 'applied-code-fix': codeFixes++; break;
      case 'rolled-back': rollbacks++; break;
      case 'validation-failed': validationFailed++; break;
      default: break; // skips, operator decisions and other terminal branches don't render
    }
    if (APPLIED_ACTIONS.has(r.action)) {
      const family = r.target_skill ?? r.draft ?? 'unknown';
      familyCounts.set(family, (familyCounts.get(family) ?? 0) + 1);
      const hash = normalizeCommitKey(r.commit_hash);
      if (hash) commits.add(hash.slice(0, 7));
    }
  }
  const topFamilies = [...familyCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, TOP_FAMILY_LIMIT);
  return {
    appliedFixes,
    codeFixes,
    rollbacks,
    validationFailed,
    riskFlags: [...riskFlags].sort(),
    topFamilies,
    commits: [...commits],
  };
}

/**
 * The card text — the answer register: plain language, no ids, no jsonl action
 * vocabulary. The one sentence the pinned design dictates, plus the top
 * families and the honest empty-month line.
 */
export function composeDigest(s: DigestSummary, label: string): { subject: string; body: string } {
  const subject = `Monthly self-improvement summary — ${label}`;
  if (s.appliedFixes + s.codeFixes + s.rollbacks + s.validationFailed === 0) {
    return {
      subject,
      body: `Nothing changed last month (${label}): your assistant made no self-changes — nothing was applied, rejected by validation, or rolled back. Nothing needs you.`,
    };
  }
  const total = s.appliedFixes + s.codeFixes;
  const lines: string[] = [];
  lines.push(`Your assistant applied ${total} self-fix${total === 1 ? '' : 'es'} in ${label}.`);
  if (s.codeFixes > 0) {
    const shown = s.commits.slice(0, COMMIT_DISPLAY_LIMIT).join(', ');
    const more = s.commits.length > COMMIT_DISPLAY_LIMIT ? ', and more' : '';
    const commitNote = shown ? ` (commits ${shown}${more})` : '';
    lines.push(
      `${s.codeFixes} of them ${s.codeFixes === 1 ? 'was a' : 'were'} code change${s.codeFixes === 1 ? '' : 's'}${commitNote}; ` +
      `${s.appliedFixes} ${s.appliedFixes === 1 ? 'was a' : 'were'} skill prompt and behavior update${s.appliedFixes === 1 ? '' : 's'}.`,
    );
  } else {
    lines.push('All of them were skill prompt and behavior updates — no code was touched.');
  }
  if (s.validationFailed > 0) {
    lines.push(
      `${s.validationFailed} more ${s.validationFailed === 1 ? 'was' : 'were'} tried and rejected by their validation checks, so nothing was changed.`,
    );
  }
  if (s.rollbacks > 0) {
    lines.push(`${s.rollbacks} ${s.rollbacks === 1 ? 'fix was' : 'fixes were'} rolled back after causing trouble.`);
  }
  if (s.riskFlags.length > 0) {
    lines.push(`Flags carried: ${s.riskFlags.join(', ')}.`);
  }
  if (s.topFamilies.length > 0) {
    lines.push(`Most-touched areas: ${s.topFamilies.map((f) => `${f.name} (${f.count})`).join(', ')}.`);
  }
  lines.push('Nothing needs you unless a regression shows.');
  return { subject, body: lines.join('\n') };
}

// ---------------------------------------------------------------------------
// State file + audit window read
// ---------------------------------------------------------------------------

export interface DigestState {
  version: 1;
  /** The local month whose tick last delivered ('2026-11' — the CURRENT month
   *  at fire time, not the digest window). */
  lastFiredMonth: string;
  /** The month the delivered card summarized ('2026-10'). Diagnostic only. */
  lastDigestMonth?: string;
  lastDeliveredAt?: string;
}

export function digestStatePath(ph: string): string {
  return join(ph, 'self-improver-monthly-digest.json');
}

/** Tolerant read: missing ⇒ {null, false} (first run fires); present but
 *  unparseable / wrong version / bad month key ⇒ {null, true} (skip + page). */
export async function readDigestState(
  ph: string,
  readFileFn: typeof readFile = readFile,
): Promise<{ state: DigestState | null; corrupt: boolean }> {
  let raw: string;
  try {
    raw = await readFileFn(digestStatePath(ph), 'utf8');
  } catch {
    return { state: null, corrupt: false };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { state: null, corrupt: true };
    const s = parsed as DigestState;
    if (s.version !== 1 || typeof s.lastFiredMonth !== 'string' || !MONTH_KEY_RE.test(s.lastFiredMonth)) {
      return { state: null, corrupt: true };
    }
    return { state: s, corrupt: false };
  } catch {
    return { state: null, corrupt: true };
  }
}

/** Atomic write (tmp + rename), matching the reviews-store convention. */
export async function writeDigestState(
  ph: string,
  state: DigestState,
  writeFileFn: typeof writeFile = writeFile,
): Promise<void> {
  await mkdir(ph, { recursive: true });
  const path = digestStatePath(ph);
  const tmp = `${path}.tmp`;
  await writeFileFn(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await rename(tmp, path);
}

/** Parses the audit trail, keeping only records whose ts falls in [startMs,
 *  endMs). Malformed lines and unparseable timestamps are skipped — the same
 *  tolerant-read convention as readAuditRecords (improvement-audit.ts). */
export async function readAuditWindow(
  ph: string,
  startMs: number,
  endMs: number,
  readFileFn: typeof readFile = readFile,
): Promise<AuditRecord[]> {
  let raw: string;
  try {
    raw = await readFileFn(join(ph, 'self-improver-audit.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const out: AuditRecord[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec: AuditRecord;
    try {
      rec = JSON.parse(line) as AuditRecord;
    } catch {
      continue;
    }
    const ts = Date.parse(rec?.ts ?? '');
    if (!Number.isFinite(ts) || ts < startMs || ts >= endMs) continue;
    out.push(rec);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The tick (deps injectable — production defaults at the bottom)
// ---------------------------------------------------------------------------

export interface MonthlyDigestDeps {
  readFileFn?: typeof readFile;
  writeFileFn?: typeof writeFile;
  deliverFn?: typeof deliverOperatorOutput;
  notifyFn?: typeof notifyUser;
  paHomeFn?: () => string;
}

export async function runMonthlyDigestTick(
  ctx: MaintenanceJobContext,
  deps: MonthlyDigestDeps = {},
): Promise<MaintenanceJobResult> {
  const readFileFn = deps.readFileFn ?? readFile;
  const deliverFn = deps.deliverFn ?? deliverOperatorOutput;
  const notifyFn = deps.notifyFn ?? notifyUser;
  const ph = (deps.paHomeFn ?? paHome)();
  const nowKey = istMonthKey(ctx.now);

  // 1. State gate — corrupt ⇒ skip month + page (never overwrite what we
  //    cannot read); already fired this month ⇒ skip.
  const { state, corrupt } = await readDigestState(ph, readFileFn);
  if (corrupt) {
    try {
      await notifyFn(
        'Self-improver monthly digest skipped',
        'The monthly self-improvement digest could not read its state file '
        + '(self-improver-monthly-digest.json is corrupt), so this month was skipped. '
        + 'Delete the file to let the next tick re-send the digest.',
        { dedupKey: 'self-improver-monthly-digest', severity: 'warn' },
      );
    } catch {
      // the page itself must never crash the tick
    }
    return { touched: 0, detail: { corrupt: true, month: nowKey } };
  }
  if (state && state.lastFiredMonth === nowKey) {
    return { touched: 0, detail: { alreadyFired: nowKey } };
  }

  // 2. Compose from the trailing month's audit window.
  const digestKey = previousMonthKey(nowKey);
  const { startMs, endMs } = monthWindowUtcMs(digestKey);
  const records = await readAuditWindow(ph, startMs, endMs, readFileFn);
  const { subject, body } = composeDigest(summarizeRecords(records), monthLabel(digestKey));

  // 3. Deliver through the single door, into the self-improvement-loop thread
  //    (same PA_SELF_IMPROVER_* keys the nightly report used). Card is quiet
  //    by default (operator-output's default quiet: true).
  const result = await deliverFn({
    subject,
    body,
    destination: {
      topicKeys: { chatKey: 'PA_SELF_IMPROVER_CHAT_ID', threadKey: 'PA_SELF_IMPROVER_THREAD_ID' },
    },
    opts: { skillName: 'self-improver-digest' },
  });

  // 4. State AFTER successful delivery only — a failed delivery retries next tick.
  if (!result.delivered) {
    return { touched: 0, detail: { reason: result.reason, digestMonth: digestKey } };
  }
  await writeDigestState(
    ph,
    { version: 1, lastFiredMonth: nowKey, lastDigestMonth: digestKey, lastDeliveredAt: new Date(ctx.now).toISOString() },
    deps.writeFileFn ?? writeFile,
  );
  return { touched: 1, detail: { digestMonth: digestKey, channel: result.channel, key: result.key } };
}

// ---------------------------------------------------------------------------
// The declared job
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

export const selfImproverMonthlyDigestJob: MaintenanceJob = {
  name: 'self-improver-monthly-digest',
  host: 'pa',
  everyMs: 6 * 60 * 60 * 1000,
  description:
    'Monthly one-card digest of what the self-improver changed (AI-430): reads self-improver-audit.jsonl '
    + 'for the trailing local month, delivers a plain-language card into the self-improvement-loop thread '
    + 'via deliverOperatorOutput; fires once per calendar month, state written only after delivery, a '
    + 'failed delivery retries next tick, a corrupt state file skips the month and pages.',
  destructive: true,
  shedWhenDegraded: true,
  targets: [
    {
      resolve: () => join(paHome(), 'self-improver-monthly-digest.json'),
      match: /self-improver-monthly-digest\.json$/,
      maxAgeMs: 400 * DAY_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence:
        'digest state file orphan-reap backstop, AI-430 2026-10-10; the job rewrites the file monthly — '
        + 'this target only reaps an orphaned file when no digest has run for over a year',
    },
  ],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runMonthlyDigestTick(ctx);
  },
};
