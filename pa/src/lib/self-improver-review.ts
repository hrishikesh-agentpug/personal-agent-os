/**
 * self-improver-review — the nightly review conversation opener (2026-09-28
 * approval wave, WP-3).
 *
 * Each night with ≥1 decidable item, `openNightlyReview` opens ONE app
 * conversation: a born-done `source='skill'` summary card (via the pwa card
 * transport) plus one worker-less decision task carrying a single `form` ask
 * (≤8 steps, every step preselected "Later"). The decision task is created
 * `received → running → awaiting_input` with `routed_to` NULL and
 * `worker_dispatch_id` NULL, so an answer never becomes a route-queue steer
 * and no fallback arm ever sees it.
 *
 * The opener is INERT until WP-3R registers the `self-improver-review`
 * maintenance job: it opens nothing unless `findJob('self-improver-review')`
 * exists AND `config.maintenance['self-improver-review'].enabled !== false`
 * (the job's existing override doubles as the feature kill switch — no new
 * knob). With `channels.pwa.enabled: false` the opener is disabled and the
 * Telegram report is byte-identical to pre-review behaviour.
 *
 * Item collection follows the fixed priority order (applied-change → draft →
 * subsystem → family → cluster), caps the form at 8 steps, carries the rest,
 * and runs every candidate through the decision module's `assessItem`
 * (checks 1-5, no effects) — a candidate that is no longer decidable lands in
 * the card's "Also noted — nothing for you to decide" list instead of the
 * form.
 *
 * Every product string comes from self-improver-review-text.ts (the single
 * source); this module owns only the flow, the ledger rows and the
 * subprocess env rules.
 */
import { join } from 'path';
import { spawn } from 'child_process';
import {
  REVIEW_KINDS,
  REVIEW_CHOICES,
  REVIEW_REQUEST_TEXT,
  REVIEW_FORM_PROMPT,
  reviewTitle,
  reviewShort,
  decideLine,
  itemLabel,
  buildReviewCardBody,
  reportLineOpened,
  reportLineExistsToday,
  reportLineSkipped,
  sanitizeReasonExcerpt,
  type ReviewItemKind,
} from './self-improver-review-text.js';
import type { ReviewCardInput, ReviewNoStepItem } from './self-improver-review-text.js';
import {
  readReviewsStore,
  quarantineCorruptReviewsStore,
  recordReview,
  setReviewFields,
  activeGrants,
} from './self-improver-reviews.js';
import type { ReviewRecord, ReviewsStore } from './self-improver-reviews.js';
import { readAuditRecords, normalizeCommitKey } from './improvement-audit.js';
import type { AuditRecord } from './improvement-audit.js';
import { listDrafts } from '../drafts.js';
import { checkForRollbacks } from '../failure-analyzer.js';
import type { RollbackFlag } from '../failure-analyzer.js';
import { readFixLedger } from './fix-ledger.js';
import type { FixRecord } from './fix-ledger.js';
import { readSystemicState } from './systemic-state.js';
import { isReportOnlyPath } from './report-only-paths.js';
import { findJob } from './maintenance/registry.js';
import { loadVoiceInboxModules } from './auth/ledger-bridge.js';
import type { VoiceInboxLedgerModules } from './auth/ledger-bridge.js';
import { resolveOperatorTenant } from './decision-card.js';
import { defaultPwaCardTransport } from './operator-output.js';
import type { CardTransport } from './operator-output.js';
import { repoRootFromModule } from './git-root.js';
import { paHome } from '../paths.js';
import { toIST } from '../ist.js';
import { assessItem } from './self-improver-decisions.js';
import type { PaConfig } from '../types.js';
import type { AlertCensus } from './alert-census.js';
import type { PreparedSystemic } from './systemic-findings.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The PWA inbox lane — the review conversation's delivery home. */
export const REVIEW_HOME_TOPIC = '0_0';
/** The form's step cap; the rest are carried to the next nightly review. */
export const REVIEW_STEP_CAP = 8;
/** Only risk-flagged changes inside this window are reviewable. */
const ROLLBACK_LOOKBACK_DAYS = 7;
/** Pending drafts older than this are reaped, not reviewed. */
const STALE_DRAFT_DAYS = 14;
/** A "Not now" decline suppresses the family for two weeks. */
const DECLINED_SUBSYSTEM_DAYS = 14;
/** A "Keep alerting" decision suppresses the family for a week. */
const KEPT_FAMILY_DAYS = 7;
/** The high-risk flags that make an applied change reviewable. */
const HIGH_RISK_FLAGS = new Set(['critical-skill', 'declares-secrets']);
const DAY_MS = 24 * 60 * 60 * 1000;
/** Cap for the sanitized no-step reason excerpt on the card. */
const NO_STEP_REASON_MAX = 120;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type OpenNightlyReviewOutcome = 'opened' | 'exists-today' | 'nothing-to-decide' | 'disabled' | 'skipped';

export interface OpenNightlyReviewInput {
  config: PaConfig | undefined;
  census: AlertCensus | undefined;
  prepared: PreparedSystemic | undefined;
  nowMs: number;
}

export interface OpenNightlyReviewResult {
  outcome: OpenNightlyReviewOutcome;
  /** True while a review conversation is open for tonight — the per-item and
   *  per-family Telegram keyboards are suppressed. */
  suppressKeyboards: boolean;
  /** The pointer line riding the Telegram report (absent for disabled /
   *  nothing-to-decide — the report is then byte-identical to pre-review). */
  reportLine?: string;
  /** The created review record (outcome 'opened' only). */
  review?: ReviewRecord;
}

/** Injectable dependencies — every one defaults to the real implementation so
 *  production calls need no deps, while tests inject fakes. */
export interface ReviewDeps {
  findJobFn?: typeof findJob;
  readReviewsStoreFn?: typeof readReviewsStore;
  quarantineCorruptReviewsStoreFn?: typeof quarantineCorruptReviewsStore;
  recordReviewFn?: typeof recordReview;
  setReviewFieldsFn?: typeof setReviewFields;
  readAuditRecordsFn?: typeof readAuditRecords;
  listDraftsFn?: typeof listDrafts;
  checkForRollbacksFn?: typeof checkForRollbacks;
  readFixLedgerFn?: typeof readFixLedger;
  readSystemicStateFn?: typeof readSystemicState;
  loadVoiceInboxModulesFn?: typeof loadVoiceInboxModules;
  repoRootFn?: () => Promise<string>;
  cardTransportFn?: CardTransport;
  /** task_input.py cancel — returns the number of cancelled requests. */
  cancelInputRequestFn?: (taskId: string, reason: string) => Promise<number>;
  /** task_complete.py --task — returns whether the completion landed. */
  completeTaskFn?: (taskId: string, summary: string) => Promise<boolean>;
  assessItemFn?: typeof assessItem;
  nowFn?: () => number;
  paHomeFn?: () => string;
}

// ---------------------------------------------------------------------------
// Dep getters (default to the real implementations)
// ---------------------------------------------------------------------------

const getFindJobFn = (deps: ReviewDeps) => deps.findJobFn ?? findJob;
const getReadReviewsStoreFn = (deps: ReviewDeps) => deps.readReviewsStoreFn ?? readReviewsStore;
const getQuarantineFn = (deps: ReviewDeps) => deps.quarantineCorruptReviewsStoreFn ?? quarantineCorruptReviewsStore;
const getRecordReviewFn = (deps: ReviewDeps) => deps.recordReviewFn ?? recordReview;
const getSetReviewFieldsFn = (deps: ReviewDeps) => deps.setReviewFieldsFn ?? setReviewFields;
const getReadAuditRecordsFn = (deps: ReviewDeps) => deps.readAuditRecordsFn ?? readAuditRecords;
const getListDraftsFn = (deps: ReviewDeps) => deps.listDraftsFn ?? listDrafts;
const getCheckForRollbacksFn = (deps: ReviewDeps) => deps.checkForRollbacksFn ?? checkForRollbacks;
const getReadFixLedgerFn = (deps: ReviewDeps) => deps.readFixLedgerFn ?? readFixLedger;
const getReadSystemicStateFn = (deps: ReviewDeps) => deps.readSystemicStateFn ?? readSystemicState;
const getLoadModulesFn = (deps: ReviewDeps) => deps.loadVoiceInboxModulesFn ?? loadVoiceInboxModules;
const getRepoRootFn = (deps: ReviewDeps) => deps.repoRootFn ?? (() => repoRootFromModule(__filename));
const getCardTransportFn = (deps: ReviewDeps) => deps.cardTransportFn ?? defaultPwaCardTransport;
const getAssessItemFn = (deps: ReviewDeps) => deps.assessItemFn ?? assessItem;
const getNowFn = (deps: ReviewDeps) => deps.nowFn ?? (() => Date.now());
const getPaHomeFn = (deps: ReviewDeps) => deps.paHomeFn ?? paHome;

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function istDateOf(nowMs: number): string {
  const ist = toIST(new Date(nowMs));
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`;
}

function prefixMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for the main() wiring)
// ---------------------------------------------------------------------------

/**
 * Ride the review pointer line onto the Telegram report. A disabled opener or
 * a quiet night (nothing to decide) returns the report BYTE-IDENTICAL — the
 * review feature must be invisible when it is not active.
 */
export function composeNightlyReport(report: string, review: OpenNightlyReviewResult | undefined): string {
  if (!review?.reportLine) return report;
  return `${report}\n\n${review.reportLine}`;
}

/**
 * False while a review conversation is open for tonight — the per-item HITL
 * and per-family keyboards would compete with the review form, so they are
 * suppressed (the review card is the one interactive surface).
 */
export function shouldSendTelegramKeyboards(review: OpenNightlyReviewResult | undefined): boolean {
  if (!review) return true;
  return review.outcome !== 'opened' && review.outcome !== 'exists-today';
}

// ---------------------------------------------------------------------------
// Item collection
// ---------------------------------------------------------------------------

interface CandidateItem {
  kind: ReviewItemKind;
  key: string;
  label: string;
  decide: string;
  codeTarget?: string | null;
}

/** A decidable candidate selected for the form (carries the review-record
 *  fields the card-only ReviewStepItem doesn't need). */
interface SelectedItem {
  kind: ReviewItemKind;
  key: string;
  label: string;
  decide: string;
  codeTarget?: string | null;
}

interface CollectedItems {
  /** Decidable items in priority order (the form steps). */
  steps: SelectedItem[];
  /** Candidates beyond the cap — they come back in the next nightly review. */
  carried: number;
  /** Candidates that passed the source filters but are no longer decidable. */
  noStepList: ReviewNoStepItem[];
  /** Per-kind step counts for the card body. */
  stepCounts: Partial<Record<ReviewItemKind, number>>;
}

/** A later `rollback-accepted`/`rolled-back` record for the same target means
 *  the change is already decided (or being reverted) — the opener must not
 *  re-ask. Commit prefix-tolerant when both records carry a hash. */
function appliedChangeAlreadyDecided(records: AuditRecord[], record: AuditRecord): boolean {
  const targetTs = Date.parse(record.ts);
  if (!Number.isFinite(targetTs)) return false;
  const targetCommit = normalizeCommitKey(record.commit_hash);
  return records.some((r) => {
    if (r.action !== 'rollback-accepted' && r.action !== 'rolled-back') return false;
    const rTs = Date.parse(r.ts);
    if (!Number.isFinite(rTs) || rTs <= targetTs) return false;
    if (targetCommit) return prefixMatch(normalizeCommitKey(r.commit_hash), targetCommit);
    return r.target_skill !== undefined && r.target_skill === record.target_skill;
  });
}

/** True when tonight's rollback flags already carry this change — the revert
 *  is running; asking the operator to Undo it would race the revert. */
function appliedChangeInRollbackFlags(flags: RollbackFlag[], record: AuditRecord, key: string): boolean {
  return flags.some((f) => {
    if (f.skillName && f.skillName === record.target_skill) return true;
    if (f.commitHash && /^[0-9a-f]{7,40}$/.test(key)) {
      return prefixMatch(normalizeCommitKey(f.commitHash), normalizeCommitKey(key));
    }
    return false;
  });
}

async function collectAppliedChangeCandidates(nowMs: number, deps: ReviewDeps): Promise<CandidateItem[]> {
  const records = await getReadAuditRecordsFn(deps)();
  const flags = await getCheckForRollbacksFn(deps)().catch(() => [] as RollbackFlag[]);
  const cutoff = nowMs - ROLLBACK_LOOKBACK_DAYS * DAY_MS;
  const candidates: CandidateItem[] = [];
  for (const record of records) {
    if (record.action !== 'applied-fix' && record.action !== 'approved-new-skill' && record.action !== 'applied-code-fix') continue;
    if (!(record.risk_flags ?? []).some((f) => HIGH_RISK_FLAGS.has(f))) continue;
    const ts = Date.parse(record.ts);
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    // The review key: an applied-fix record is keyed by its ISO ts; a code fix
    // by its commit hash (the decision module's applied-change key shapes).
    const key = record.action === 'applied-code-fix' && record.commit_hash ? record.commit_hash : record.ts;
    if (appliedChangeAlreadyDecided(records, record)) continue;
    if (appliedChangeInRollbackFlags(flags, record, key)) continue;
    candidates.push({
      kind: 'applied-change',
      key,
      label: itemLabel('applied-change', { target: record.target_skill ?? record.draft }),
      decide: decideLine('applied-change', { riskFlags: record.risk_flags }),
    });
  }
  return candidates;
}

async function collectDraftCandidates(nowMs: number, deps: ReviewDeps): Promise<CandidateItem[]> {
  const records = await getReadAuditRecordsFn(deps)();
  const cutoff = nowMs - STALE_DRAFT_DAYS * DAY_MS;
  const candidates: CandidateItem[] = [];
  for (const { skill, meta } of await getListDraftsFn(deps)('pending')) {
    const proposedAt = Date.parse(meta.proposed_at);
    if (!Number.isFinite(proposedAt) || proposedAt < cutoff) continue;
    const decided = records.some((r) =>
      (r.action === 'operator-approved-draft' || r.action === 'operator-rejected-draft')
      && r.item_key === skill.name
      && Number.isFinite(Date.parse(r.ts))
      && Date.parse(r.ts) > proposedAt);
    if (decided) continue;
    candidates.push({
      kind: 'draft',
      key: skill.name,
      label: itemLabel('draft', { name: skill.name, target: meta.target_skill }),
      decide: decideLine('draft'),
    });
  }
  return candidates;
}

async function collectSubsystemCandidates(input: OpenNightlyReviewInput, deps: ReviewDeps): Promise<CandidateItem[]> {
  const prepared = input.prepared;
  if (!prepared) return [];
  const records = await getReadAuditRecordsFn(deps)();
  const { store } = await getReadReviewsStoreFn(deps)(getPaHomeFn(deps)());
  const nowActive = activeGrants(store, input.nowMs);
  const autoApply = prepared.proposalInput.autoApplyFamilies;
  const reportOnlyExtra = prepared.proposalInput.reportOnlyExtra;
  const recentTargets = prepared.proposalInput.recentSubsystemTargets;
  const declinedCutoff = input.nowMs - DECLINED_SUBSYSTEM_DAYS * DAY_MS;
  const candidates: CandidateItem[] = [];
  for (const f of prepared.families) {
    if (f.classification !== 'systemic') continue;
    if (f.ownerKind !== 'subsystem') continue;
    const row = prepared.rca.rows.get(f.family);
    if (!row || row.fix_class !== 'code' || row.code_target === null) continue;
    if (isReportOnlyPath(row.code_target, reportOnlyExtra) !== null) continue;
    if (f.owner && recentTargets.has(f.owner)) continue; // cooldown
    if (autoApply.includes(f.family)) continue; // already fixed automatically
    if (nowActive.some((g) => g.family === f.family)) continue; // already granted
    const declined = records.some((r) =>
      r.action === 'operator-declined-subsystem'
      && r.item_key === f.family
      && Number.isFinite(Date.parse(r.ts))
      && Date.parse(r.ts) >= declinedCutoff);
    if (declined) continue; // already declined
    candidates.push({
      kind: 'subsystem',
      key: f.family,
      label: itemLabel('subsystem', { family: f.family }),
      decide: decideLine('subsystem'),
      codeTarget: row.code_target,
    });
  }
  return candidates;
}

async function collectFamilyCandidates(input: OpenNightlyReviewInput, deps: ReviewDeps): Promise<CandidateItem[]> {
  // selectFamilyMessages lives in self-improver.ts (the nightly orchestrator);
  // the dynamic import keeps the module-init order acyclic — by call time both
  // modules are fully loaded.
  const { selectFamilyMessages } = await import('../self-improver.js');
  const messages = selectFamilyMessages(input.census, input.prepared?.operatorFamilies);
  if (messages.length === 0) return [];
  const records = await getReadAuditRecordsFn(deps)();
  const fixRecords = await getReadFixLedgerFn(deps)(getPaHomeFn(deps)());
  const keptCutoff = input.nowMs - KEPT_FAMILY_DAYS * DAY_MS;
  const candidates: CandidateItem[] = [];
  for (const msg of messages) {
    const f = msg.family;
    if (fixRecords.some((r) => r.family === f.family)) continue; // already muted
    const kept = records.some((r) =>
      r.action === 'operator-kept-family'
      && r.item_key === f.family
      && Number.isFinite(Date.parse(r.ts))
      && Date.parse(r.ts) >= keptCutoff);
    if (kept) continue; // already kept
    candidates.push({
      kind: 'family',
      key: f.family,
      label: itemLabel('family', { family: f.family }),
      decide: decideLine('family'),
    });
  }
  return candidates;
}

async function collectClusterCandidates(input: OpenNightlyReviewInput, deps: ReviewDeps): Promise<CandidateItem[]> {
  const ph = getPaHomeFn(deps)();
  const { state } = await getReadSystemicStateFn(deps)(ph);
  const fixRecords = await getReadFixLedgerFn(deps)(ph);
  // The oldest complaint text for the label comes from the census's D10
  // clusters (the systemic state carries only filing metadata).
  const complaintFamily = input.census?.families.find((f) => f.family === 'sys-complaint-open');
  const textByKey = new Map<string, string>();
  for (const c of complaintFamily?.complaintClusters ?? []) {
    const oldest = c.complaints[c.complaints.length - 1]?.text ?? c.complaints[0]?.text;
    if (oldest) textByKey.set(c.key, oldest);
  }
  const candidates: CandidateItem[] = [];
  for (const [key, cluster] of Object.entries(state.clusters)) {
    if (cluster.filedAt !== undefined) continue; // already filed
    if (fixRecords.some((r) => r.note.includes(key))) continue; // already handled
    candidates.push({
      kind: 'cluster',
      key,
      label: itemLabel('cluster', { complaintText: textByKey.get(key) }),
      decide: decideLine('cluster'),
    });
  }
  return candidates;
}

/** Collect every candidate in priority order, assess each without effects,
 *  and split into form steps (capped), carried and no-step items. */
async function collectItems(input: OpenNightlyReviewInput, deps: ReviewDeps): Promise<CollectedItems> {
  const perKind: Record<ReviewItemKind, CandidateItem[]> = {
    'applied-change': await collectAppliedChangeCandidates(input.nowMs, deps),
    draft: await collectDraftCandidates(input.nowMs, deps),
    subsystem: await collectSubsystemCandidates(input, deps),
    family: await collectFamilyCandidates(input, deps),
    cluster: await collectClusterCandidates(input, deps),
  };
  const assess = getAssessItemFn(deps);
  const steps: SelectedItem[] = [];
  const noStepList: ReviewNoStepItem[] = [];
  const stepCounts: Partial<Record<ReviewItemKind, number>> = {};
  let carried = 0;
  for (const kind of REVIEW_KINDS) {
    for (const candidate of perKind[kind]) {
      const assessment = await assess(kind, candidate.key, {
        via: 'cli',
        label: candidate.label,
        ...(typeof candidate.codeTarget === 'string' ? { codeTarget: candidate.codeTarget } : {}),
      });
      if (assessment.status !== 'decidable') {
        noStepList.push({ label: candidate.label, reason: sanitizeReasonExcerpt(assessment.reason ?? 'it is no longer applicable', NO_STEP_REASON_MAX) });
        continue;
      }
      if (steps.length >= REVIEW_STEP_CAP) {
        carried++;
        continue;
      }
      steps.push(candidate);
      stepCounts[kind] = (stepCounts[kind] ?? 0) + 1;
    }
  }
  return { steps, carried, noStepList, stepCounts };
}

// ---------------------------------------------------------------------------
// Subprocess helpers (§3.7 env rules)
// ---------------------------------------------------------------------------

/** Every pa-spawned subprocess gets the review env: no attention ping (the
 *  ledger row IS the card), no worker-dispatch identity, the resolved tenant
 *  (so resolve_tenant does not fall to secrets.env) and PA_HOME. */
function reviewSubprocessEnv(ph: string, tenantId: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.PA_NOTIFY_DISABLED = '1';
  delete env.PA_WORKER_DISPATCH_ID;
  env.PA_VOICE_INBOX_TENANT = tenantId;
  env.PA_HOME = ph;
  return env;
}

function pythonCommand(): string {
  return process.env.PA_PYTHON ?? 'python';
}

/** task_input.py cancel — returns the number of cancelled requests (C-10). */
async function cancelInputRequest(taskId: string, reason: string, ph: string, tenantId: string, deps: ReviewDeps): Promise<number> {
  if (deps.cancelInputRequestFn) return deps.cancelInputRequestFn(taskId, reason);
  const taskInputPath = join(await getRepoRootFn(deps)(), 'projects', 'voice-inbox', 'scripts', 'task_input.py');
  const { spawn: spawnFn } = await import('child_process');
  return new Promise<number>((resolve) => {
    let out = '';
    const child = spawnFn(pythonCommand(), [taskInputPath, 'cancel', '--task', taskId, '--reason', reason], {
      windowsHide: true,
      env: reviewSubprocessEnv(ph, tenantId),
    });
    child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
    child.on('error', () => resolve(0));
    child.on('close', () => {
      try {
        const parsed = JSON.parse(out.trim()) as { cancelled?: number };
        resolve(typeof parsed.cancelled === 'number' ? parsed.cancelled : 0);
      } catch {
        resolve(0);
      }
    });
  });
}

/** task_complete.py --task — returns whether the completion landed. */
async function completeTask(taskId: string, summary: string, ph: string, tenantId: string, deps: ReviewDeps): Promise<boolean> {
  if (deps.completeTaskFn) return deps.completeTaskFn(taskId, summary);
  const taskCompletePath = join(await getRepoRootFn(deps)(), 'projects', 'voice-inbox', 'scripts', 'task_complete.py');
  const { spawn: spawnFn } = await import('child_process');
  return new Promise<boolean>((resolve) => {
    const child = spawnFn(pythonCommand(), [taskCompletePath, '--task', taskId, '--summary', summary], {
      windowsHide: true,
      env: reviewSubprocessEnv(ph, tenantId),
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

// ---------------------------------------------------------------------------
// Withdrawal sweep
// ---------------------------------------------------------------------------

/** Withdraw every still-pending prior review ask so tonight's review is the
 *  one live question in the app. Ledger-driven: a prior review with a pending
 *  input request gets `task_input.py cancel`; the withdrawn task is completed
 *  ONLY when the cancel reports `cancelled ≥ 1` (C-10) — N = 0 with an answered
 *  request means the consumer still owes that review, so it is left alone. */
async function sweepPriorReviews(
  store: ReviewsStore,
  ph: string,
  db: any,
  tenantId: string,
  deps: ReviewDeps,
): Promise<void> {
  const today = istDateOf(getNowFn(deps)());
  for (const review of Object.values(store.reviews)) {
    if (review.date === today) continue;
    if (review.status !== 'pending') continue;
    const rows = db
      .prepare('SELECT ir.request_id, ir.status, ir.kind, ir.task_id FROM input_requests ir WHERE ir.task_id = ? AND ir.status = ?')
      .all(review.task_id, 'pending') as Array<{ id: string; status: string; kind: string; task_id: string }>;
    if (rows.length === 0) continue;
    const cancelled = await cancelInputRequest(review.task_id, "Superseded by tonight's review", ph, tenantId, deps);
    if (cancelled >= 1) {
      await completeTask(review.task_id, "Superseded by tonight's review.", ph, tenantId, deps);
      await getSetReviewFieldsFn(deps)(ph, review.date, {
        status: 'withdrawn',
        close_note: 'withdrawn',
        closed_at: new Date(getNowFn(deps)()).toISOString(),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// The opener
// ---------------------------------------------------------------------------

/**
 * Open tonight's review conversation. NEVER throws — every failure mode is a
 * `skipped` outcome carrying its report line, so the nightly run always
 * completes. Inert until WP-3R registers the `self-improver-review` job (the
 * opener safety gate).
 */
export async function openNightlyReview(input: OpenNightlyReviewInput, deps: ReviewDeps = {}): Promise<OpenNightlyReviewResult> {
  try {
    // 1. The opener safety gate — disabled when the pwa channel is off, the
    //    job's override is off, or the job is not registered yet (WP-3R).
    if (input.config?.channels?.pwa?.enabled === false) {
      return { outcome: 'disabled', suppressKeyboards: true };
    }
    if (input.config?.maintenance?.['self-improver-review']?.enabled === false) {
      return { outcome: 'disabled', suppressKeyboards: true };
    }
    if (!getFindJobFn(deps)('self-improver-review')) {
      return { outcome: 'disabled', suppressKeyboards: true };
    }

    const ph = getPaHomeFn(deps)();
    const nowMs = input.nowMs;
    const today = istDateOf(nowMs);

    // 2. Store read — a corrupt file is quarantined (bytes preserved), never
    //    overwritten, and the opener skips the night.
    const { store, corrupt } = await getReadReviewsStoreFn(deps)(ph);
    if (corrupt) {
      await getQuarantineFn(deps)(ph, nowMs).catch(() => {});
      return { outcome: 'skipped', suppressKeyboards: false, reportLine: reportLineSkipped('the review store is unreadable') };
    }

    // 3. A review for tonight already exists — the store index is the guard.
    const existing = store.reviews[today];
    if (existing) {
      return { outcome: 'exists-today', suppressKeyboards: true, reportLine: reportLineExistsToday(existing.title) };
    }

    // 4. Load the ledger (fail ⇒ skip line).
    let db: any;
    let modules: VoiceInboxLedgerModules;
    try {
      modules = await getLoadModulesFn(deps)(await getRepoRootFn(deps)());
      db = modules.ledger.openLedger(modules.config.ledgerPath());
    } catch (err) {
      return { outcome: 'skipped', suppressKeyboards: false, reportLine: reportLineSkipped(`the app ledger is unavailable (${errMsg(err)})`) };
    }

    try {
      // 5. Resolve the operator tenant (task_complete.py rule; fail ⇒ skip).
      const tenantId = await resolveOperatorTenant(db, ph);
      if (!tenantId) {
        return { outcome: 'skipped', suppressKeyboards: false, reportLine: reportLineSkipped('the app tenant could not be resolved') };
      }

      // 6. Collect the decidable items.
      const collected = await collectItems(input, deps);
      if (collected.steps.length === 0) {
        return { outcome: 'nothing-to-decide', suppressKeyboards: false };
      }

      // 7. The root card — a born-done summary of the night's decisions.
      const title = reviewTitle(today);
      const short = reviewShort(collected.steps.length);
      const body = buildReviewCardBody({
        title,
        stepCounts: collected.stepCounts,
        steps: collected.steps,
        carried: collected.carried,
        noStepList: collected.noStepList,
      } satisfies ReviewCardInput);
      const card = await getCardTransportFn(deps)(
        { skill: 'self-improver', title, body, short, homeTopic: REVIEW_HOME_TOPIC, quiet: true },
        { repoRoot: await getRepoRootFn(deps)(), paHomeDir: ph },
      );
      if (!card.ok || !card.taskId) {
        return { outcome: 'skipped', suppressKeyboards: false, reportLine: reportLineSkipped(`the review card could not be created (${card.reason ?? 'unknown'})`) };
      }
      const rootTaskId = card.taskId;

      // 8. Verify the root task is visible under the tenant.
      const rootTask = modules.ledger.getTask(db, tenantId, rootTaskId);
      if (!rootTask) {
        return { outcome: 'skipped', suppressKeyboards: false, reportLine: reportLineSkipped('the review card is not visible in the app') };
      }

      // 9. The decision task + form ask in ONE ledger transaction. routed_to
      //    and worker_dispatch_id stay NULL — an answer never becomes a
      //    route-queue steer and no fallback arm ever sees it.
      const formParams = {
        steps: collected.steps.map((step, i) => ({
          id: `s${i + 1}`,
          title: step.label,
          decide: step.decide,
          options: REVIEW_CHOICES[step.kind].map((c) => ({ label: c.label, note: c.note })),
          preselected: 'Later',
        })),
      };
      const openedAt = new Date(nowMs).toISOString();
      const tx = db.transaction(() => {
        const task = modules.ledger.createTask(db, tenantId, {
          source: 'text',
          requestText: REVIEW_REQUEST_TEXT,
          conversationId: rootTaskId,
        });
        modules.ledger.transitionTask(db, tenantId, task.task_id, 'running', {
          eventKind: 'task.progress',
          eventPayload: { step: 'review' },
        });
        const created = modules.ledger.createInputRequest(db, tenantId, task.task_id, {
          kind: 'form',
          prompt: REVIEW_FORM_PROMPT,
          params: formParams,
        });
        return { task, request: created.request };
      });
      const { task, request } = tx();

      // 10. Record the review in the store (false ⇒ a concurrent opener won
      //     the date key; the ledger writes are orphaned and swept later).
      const review: ReviewRecord = {
        date: today,
        tenant_id: tenantId,
        conversation_id: rootTaskId,
        task_id: task.task_id,
        request_id: request.request_id,
        title,
        opened_at: openedAt,
        status: 'pending',
        items: collected.steps.map((step, i) => ({
          step: i + 1,
          kind: step.kind,
          key: step.key,
          label: step.label,
          ...(step.codeTarget !== undefined ? { code_target: step.codeTarget } : {}),
        })),
        carried: collected.carried,
        decisions: [],
        lease: null,
      };
      const recorded = await getRecordReviewFn(deps)(ph, review);
      if (!recorded) {
        return { outcome: 'exists-today', suppressKeyboards: true, reportLine: reportLineExistsToday(title) };
      }

      // 11. Withdraw prior review asks so tonight's is the one live question.
      await sweepPriorReviews(store, ph, db, tenantId, deps);

      return {
        outcome: 'opened',
        suppressKeyboards: true,
        reportLine: reportLineOpened(collected.steps.length, title),
        review,
      };
    } finally {
      db.close();
    }
  } catch (err) {
    return { outcome: 'skipped', suppressKeyboards: false, reportLine: reportLineSkipped(`the review could not be opened (${errMsg(err)})`) };
  }
}
