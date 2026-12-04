/**
 * self-improver-decisions — the ONE module that turns a review decision
 * (kind, key, choice, via) into effects + an audit record (2026-09-28 approval
 * wave, WP-2).
 *
 * The nightly review opens ONE app conversation carrying decidable items (an
 * applied risk-flagged change, a pending draft, a report-only subsystem
 * proposal, an alert family, an open complaint cluster). The operator answers
 * on the PWA form, on Telegram, or from the CLI — and every surface funnels
 * through decideItem() here. There is deliberately NO second implementation of
 * the decision logic in the bot or the consumer.
 *
 * Check order (§3.4): (1) input validation, (2) authorization, (3) context
 * resolution, (4) already-decided, (5) staleness, (6) effect, (7) audit
 * append, (8) applied outcome. decideItem NEVER throws — an unexpected error
 * becomes a `failed` outcome (the item comes back in the next nightly review).
 *
 * No module in the decision chain imports self-improver.ts at runtime
 * (type-only imports allowed) — rollback-exec.ts is the only runtime
 * dependency on the rollback effect, so there is no CommonJS import cycle.
 */

import { randomUUID } from 'crypto';
import { exec as execCb } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import { join } from 'path';
import {
  REVIEW_KINDS,
  REVIEW_CHOICES,
  choiceLabel,
  itemLabel,
  outcomeText,
  alreadyDecidedText,
  notApplicableText,
  refusedText,
  failedText,
  NOT_APPLICABLE_REASONS,
  FAILED_REASONS,
} from './self-improver-review-text.js';
import type { ReviewItemKind, DecisionVia, DecisionStatus } from './self-improver-review-text.js';
import { readAuditRecords, appendAuditRecord, skillRunStats, toAuditBaseline, normalizeCommitKey } from './improvement-audit.js';
import type { AuditRecord } from './improvement-audit.js';
import { loadDraft, approveDraft, rejectDraft, markDraftMeta } from '../drafts.js';
import { applyFix } from '../validator.js';
import { appendFixRecord } from './fix-ledger.js';
import { readReviewsStore, addSubsystemGrant, activeGrants } from './self-improver-reviews.js';
import type { SubsystemGrant } from './self-improver-reviews.js';
import { readSystemicState } from './systemic-state.js';
import { loadConfig } from '../config.js';
import { readFixLedger } from './fix-ledger.js';
import { executeRollbackFlag } from './rollback-exec.js';
import type { RollbackExec, RollbackExecResult } from './rollback-exec.js';
import type { RollbackFlag } from '../failure-analyzer.js';
import { GIT_WORKFLOW_RESOURCE, GIT_LOCK_WAIT_MS } from '../code-fixer.js';
import type { BlackboardLockClient } from '../code-fixer.js';
import { exclusiveLockKey } from '../commands/run.js';
import { blackboard } from '../blackboard.js';
import { checkGitWorkflowAllowed } from './git-guard.js';
import type { GitGuardResult } from './git-guard.js';
import { frameworkRoot } from './roots.js';
import { skillsDir, draftsDir, paHome } from '../paths.js';
import { toIST } from '../ist.js';
import type { Skill, DraftMeta } from '../types.js';

// The git-workflow lock agent for the operator Undo path (distinct from the
// autonomous rollback's 'self-improver-rollback' so the two never contend on
// the same lock row).
const DECISION_LOCK_AGENT = 'self-improver-decision';

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DecideInput {
  kind: ReviewItemKind;
  key: string;
  choice: string;
  via: DecisionVia;
  ref?: string;
  asOf?: string;
  label?: string;
  codeTarget?: string;
}

export interface DecideResult {
  status: DecisionStatus;
  text: string;
  kind: ReviewItemKind;
  key: string;
  choice: string;
  auditTs?: string;
}

export interface AssessResult {
  status: 'decidable' | 'already-decided' | 'not-applicable' | 'refused';
  reason?: string;
  prevChoiceLabel?: string;
  at?: string;
}

/** Injectable dependencies — every one defaults to the real implementation so
 *  production calls need no deps, while tests inject fakes. */
export interface DecisionDeps {
  readAuditRecordsFn?: typeof readAuditRecords;
  loadDraftFn?: typeof loadDraft;
  approveDraftFn?: typeof approveDraft;
  applyFixFn?: typeof applyFix;
  markDraftMetaFn?: typeof markDraftMeta;
  rejectDraftFn?: typeof rejectDraft;
  appendFixRecordFn?: typeof appendFixRecord;
  readReviewsStoreFn?: typeof readReviewsStore;
  addSubsystemGrantFn?: typeof addSubsystemGrant;
  readSystemicStateFn?: typeof readSystemicState;
  loadConfigFn?: typeof loadConfig;
  readFixLedgerFn?: typeof readFixLedger;
  execFn?: RollbackExec;
  blackboardFn?: BlackboardLockClient;
  gitGuardFn?: () => Promise<GitGuardResult>;
  /** Passthrough IO for the undo path's detached `pa run push` spawn (rollback-exec's
   *  spawnPushSkill) — injectable so tests never spawn the real push skill. */
  pushSpawnFn?: typeof import('child_process').spawn;
  pushRepoRootFn?: () => Promise<string>;
  pushNotifyFn?: typeof import('./notify.js').notifyUser;
}

interface DecisionContext {
  appliedRecord?: AuditRecord;
  rollbackFlag?: RollbackFlag;
  draft?: { skill: Skill; meta: DraftMeta };
}

interface CheckResult {
  status: 'refused' | 'already-decided' | 'not-applicable' | 'decidable';
  text?: string;
  reason?: string;
  prevChoiceLabel?: string;
  at?: string;
  ctx?: DecisionContext;
}

// ---------------------------------------------------------------------------
// Dep getters (default to the real implementations)
// ---------------------------------------------------------------------------

const getReadAuditRecordsFn = (deps: DecisionDeps) => deps.readAuditRecordsFn ?? readAuditRecords;
const getLoadDraftFn = (deps: DecisionDeps) => deps.loadDraftFn ?? loadDraft;
const getApproveDraftFn = (deps: DecisionDeps) => deps.approveDraftFn ?? approveDraft;
const getApplyFixFn = (deps: DecisionDeps) => deps.applyFixFn ?? applyFix;
const getMarkDraftMetaFn = (deps: DecisionDeps) => deps.markDraftMetaFn ?? markDraftMeta;
const getRejectDraftFn = (deps: DecisionDeps) => deps.rejectDraftFn ?? rejectDraft;
const getAppendFixRecordFn = (deps: DecisionDeps) => deps.appendFixRecordFn ?? appendFixRecord;
const getReadReviewsStoreFn = (deps: DecisionDeps) => deps.readReviewsStoreFn ?? readReviewsStore;
const getAddSubsystemGrantFn = (deps: DecisionDeps) => deps.addSubsystemGrantFn ?? addSubsystemGrant;
const getReadSystemicStateFn = (deps: DecisionDeps) => deps.readSystemicStateFn ?? readSystemicState;
const getLoadConfigFn = (deps: DecisionDeps) => deps.loadConfigFn ?? loadConfig;
const getReadFixLedgerFn = (deps: DecisionDeps) => deps.readFixLedgerFn ?? readFixLedger;
const getBlackboardFn = (deps: DecisionDeps) => deps.blackboardFn ?? blackboard;
const getGitGuardFn = (deps: DecisionDeps) => deps.gitGuardFn ?? (() => checkGitWorkflowAllowed({ repo: 'framework' }));

// Git exec is bound to the framework root (module-relative) — NEVER process.cwd()
// (Task Scheduler launches pa with cwd C:\Windows\System32; a cwd-relative
// git exec would target the wrong tree). Resolved lazily + memoised.
const execAsync = promisify(execCb);
let repoRootPromise: Promise<string> | null = null;
function getRepoRoot(): Promise<string> {
  // WP-13: operator Undo reverts a prior autonomous CODE fix, which lives in the
  // framework repo in every mode, so the exec and the lock stay framework-bound
  // (not iterated over repoSet by design; the profile repo carries no code fixes).
  if (!repoRootPromise) repoRootPromise = frameworkRoot(__filename);
  return repoRootPromise;
}
const defaultExec: RollbackExec = async (command, options) => {
  const cwd = options?.cwd ?? (await getRepoRoot());
  return execAsync(command, { cwd });
};
const getExecFn = (deps: DecisionDeps) => deps.execFn ?? defaultExec;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function istDateOf(nowMs: number): string {
  const ist = toIST(new Date(nowMs));
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`;
}

const KEY_PATTERNS: Record<ReviewItemKind, RegExp> = {
  'applied-change': /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$|^[0-9a-f]{7,40}$/,
  draft: /^[A-Za-z0-9_-]{1,64}$/,
  subsystem: /^[A-Za-z0-9._:-]{1,120}$/,
  family: /^[A-Za-z0-9._:-]{1,120}$/,
  cluster: /^vi-[0-9a-f]{12}$/,
};

function keyMatchesKind(kind: ReviewItemKind, key: string): boolean {
  return KEY_PATTERNS[kind].test(key);
}

function prefixMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** itemLabel throws for an unknown kind (its switch has no default) — decideItem
 *  must never throw, so the label is computed defensively with a fallback. */
function safeLabel(input: DecideInput): string {
  if (input.label) return input.label;
  try {
    return itemLabel(input.kind, {});
  } catch {
    return String(input.kind);
  }
}

// ---------------------------------------------------------------------------
// Check 1 — input validation
// ---------------------------------------------------------------------------

function validateKindAndKey(kind: ReviewItemKind, key: string): boolean {
  if (!REVIEW_KINDS.includes(kind)) return false;
  return keyMatchesKind(kind, key);
}

function validateChoice(kind: ReviewItemKind, choice: string): boolean {
  if (choice === 'later') return false;
  return REVIEW_CHOICES[kind].some((c) => c.key === choice);
}

// ---------------------------------------------------------------------------
// Check 2 — authorization
// ---------------------------------------------------------------------------

async function authorize(input: DecideInput, deps: DecisionDeps, label: string): Promise<CheckResult | null> {
  const via = input.via ?? 'cli';
  if (via === 'pwa') {
    if (!input.ref) return { status: 'refused', text: refusedText(label) };
    const { store, corrupt } = await getReadReviewsStoreFn(deps)(paHome());
    if (corrupt) return { status: 'refused', text: refusedText(label) };
    const review = Object.values(store.reviews).find(
      (r) => r.request_id === input.ref && (r.status === 'pending' || r.status === 'applying'),
    );
    if (!review) return { status: 'refused', text: refusedText(label) };
    const item = review.items.find((it) => it.kind === input.kind && it.key === input.key);
    if (!item) return { status: 'refused', text: refusedText(label) };
    return null;
  }
  if (via === 'telegram') {
    if (!input.ref || !/^cb-[0-9a-f]{12}$/.test(input.ref)) {
      return { status: 'refused', text: refusedText(label) };
    }
    return null;
  }
  // cli: no authorization
  return null;
}

// ---------------------------------------------------------------------------
// Check 3 — context resolution
// ---------------------------------------------------------------------------

function findAppliedChangeRecord(records: AuditRecord[], key: string): AuditRecord | undefined {
  const isCommit = /^[0-9a-f]{7,40}$/.test(key);
  const keyNorm = normalizeCommitKey(key);
  return records.find((r) => {
    if (r.action !== 'applied-fix' && r.action !== 'approved-new-skill' && r.action !== 'applied-code-fix') return false;
    if (isCommit) {
      return prefixMatch(normalizeCommitKey(r.commit_hash), keyNorm);
    }
    return r.ts === key;
  });
}

function buildRollbackFlag(record: AuditRecord): RollbackFlag {
  if (record.action === 'applied-code-fix') {
    return {
      kind: 'git-revert',
      skillName: record.target_skill ?? record.draft,
      draftName: record.draft,
      commitHash: record.commit_hash,
      ...(record.target_kind === 'subsystem' ? { targetKind: 'subsystem' as const } : {}),
    };
  }
  if (record.action === 'approved-new-skill') {
    return { kind: 'delete', skillName: record.draft, draftName: record.draft };
  }
  // applied-fix (in-place)
  return { kind: 'restore', skillName: record.target_skill ?? record.draft, draftName: record.draft };
}

async function resolveContext(input: DecideInput, deps: DecisionDeps): Promise<DecisionContext> {
  const ctx: DecisionContext = {};
  if (input.kind === 'applied-change') {
    const records = await getReadAuditRecordsFn(deps)();
    const record = findAppliedChangeRecord(records, input.key);
    if (record) {
      ctx.appliedRecord = record;
      ctx.rollbackFlag = buildRollbackFlag(record);
    }
  } else if (input.kind === 'draft') {
    try {
      ctx.draft = await getLoadDraftFn(deps)(input.key);
    } catch {
      ctx.draft = undefined;
    }
  }
  return ctx;
}

// ---------------------------------------------------------------------------
// Check 4 — already-decided
// ---------------------------------------------------------------------------

function checkAppliedChangeDecided(records: AuditRecord[], ctx: DecisionContext, label: string): CheckResult | null {
  const record = ctx.appliedRecord;
  if (!record) return null; // staleness handles the missing record
  const targetTs = new Date(record.ts).getTime();
  const targetCommit = normalizeCommitKey(record.commit_hash);
  const candidates = records
    .filter((r) => r.action === 'rollback-accepted' || r.action === 'rolled-back')
    .filter((r) => new Date(r.ts).getTime() > targetTs)
    .filter((r) => {
      if (targetCommit) return prefixMatch(normalizeCommitKey(r.commit_hash), targetCommit);
      return r.draft === record.draft;
    })
    .sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
  const latest = candidates[0];
  if (!latest) return null;
  if (latest.action === 'rollback-accepted') {
    const via = latest.decided_via ?? (latest.accepted_by === 'operator' ? 'telegram' : 'cli');
    const prev = choiceLabel('applied-change', 'keep')!;
    return { status: 'already-decided', text: alreadyDecidedText(label, via, latest.ts, prev), prevChoiceLabel: prev, at: latest.ts };
  }
  // rolled-back
  if (latest.decided_via) {
    const prev = choiceLabel('applied-change', 'undo')!;
    return { status: 'already-decided', text: alreadyDecidedText(label, latest.decided_via, latest.ts, prev), prevChoiceLabel: prev, at: latest.ts };
  }
  // rolled-back without decided_via ⇒ auto-undone
  return { status: 'not-applicable', text: notApplicableText(label, NOT_APPLICABLE_REASONS.alreadyUndone), reason: NOT_APPLICABLE_REASONS.alreadyUndone };
}

function checkDraftDecided(records: AuditRecord[], ctx: DecisionContext, key: string, label: string): CheckResult | null {
  const draft = ctx.draft;
  if (!draft) return null;
  const proposedAt = new Date(draft.meta.proposed_at).getTime();
  const latest = records
    .filter((r) => r.action === 'operator-approved-draft' || r.action === 'operator-rejected-draft')
    .filter((r) => r.item_key === key)
    .filter((r) => new Date(r.ts).getTime() > proposedAt)
    .sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime())[0];
  if (!latest) return null;
  const prevChoice = latest.action === 'operator-approved-draft' ? 'install' : 'discard';
  const prev = choiceLabel('draft', prevChoice)!;
  return { status: 'already-decided', text: alreadyDecidedText(label, latest.decided_via ?? 'cli', latest.ts, prev), prevChoiceLabel: prev, at: latest.ts };
}

async function checkSubsystemDecided(records: AuditRecord[], deps: DecisionDeps, key: string, label: string): Promise<CheckResult | null> {
  const { store } = await getReadReviewsStoreFn(deps)(paHome());
  const active = activeGrants(store, Date.now());
  const grant = active.find((g) => g.family === key);
  if (grant) {
    const prev = choiceLabel('subsystem', 'fix-tonight')!;
    return { status: 'already-decided', text: alreadyDecidedText(label, grant.decided_via, grant.granted_at, prev), prevChoiceLabel: prev, at: grant.granted_at };
  }
  const twoWeeksAgo = Date.now() - 14 * DAY_MS;
  const declined = records
    .filter((r) => r.action === 'operator-declined-subsystem' && r.item_key === key)
    .filter((r) => new Date(r.ts).getTime() > twoWeeksAgo)
    .sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime())[0];
  if (declined) {
    const prev = choiceLabel('subsystem', 'not-now')!;
    return { status: 'already-decided', text: alreadyDecidedText(label, declined.decided_via ?? 'cli', declined.ts, prev), prevChoiceLabel: prev, at: declined.ts };
  }
  return null;
}

function checkFamilyClusterDecided(records: AuditRecord[], kind: 'family' | 'cluster', key: string, asOf: string | undefined, label: string): CheckResult | null {
  const actionToChoice: Record<string, string> = kind === 'family'
    ? { 'operator-muted-family': 'mute', 'operator-kept-family': 'keep-alerting' }
    : { 'operator-handled-cluster': 'mark-handled', 'operator-kept-cluster': 'keep-tracking' };
  const actions = Object.keys(actionToChoice);
  let candidates = records.filter((r) => actions.includes(r.action) && r.item_key === key);
  // asOf absent ⇒ skip, except cluster mark-handled which is permanent (C-7)
  if (!asOf) {
    if (kind === 'cluster') {
      candidates = candidates.filter((r) => r.action === 'operator-handled-cluster');
    } else {
      return null;
    }
  } else {
    const asOfMs = new Date(asOf).getTime();
    candidates = candidates.filter((r) => new Date(r.ts).getTime() > asOfMs);
  }
  const latest = candidates.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime())[0];
  if (!latest) return null;
  const prev = choiceLabel(kind, actionToChoice[latest.action])!;
  return { status: 'already-decided', text: alreadyDecidedText(label, latest.decided_via ?? 'cli', latest.ts, prev), prevChoiceLabel: prev, at: latest.ts };
}

async function checkAlreadyDecided(input: DecideInput, ctx: DecisionContext, deps: DecisionDeps, label: string): Promise<CheckResult | null> {
  const records = await getReadAuditRecordsFn(deps)();
  switch (input.kind) {
    case 'applied-change': return checkAppliedChangeDecided(records, ctx, label);
    case 'draft': return checkDraftDecided(records, ctx, input.key, label);
    case 'subsystem': return checkSubsystemDecided(records, deps, input.key, label);
    case 'family': return checkFamilyClusterDecided(records, 'family', input.key, input.asOf, label);
    case 'cluster': return checkFamilyClusterDecided(records, 'cluster', input.key, input.asOf, label);
  }
}

// ---------------------------------------------------------------------------
// Check 5 — staleness
// ---------------------------------------------------------------------------

async function checkCodeFixInPlace(commitHash: string, execFn: RollbackExec): Promise<boolean | null> {
  // Verify the commit exists — a bad revision is "other git error" (skip the check).
  // No `^{commit}` suffix: cmd.exe (child_process.exec on Windows) treats `^` as an
  // escape character and mangles it.
  try {
    await execFn(`git rev-parse --verify ${commitHash}`);
  } catch {
    return null; // skip
  }
  // Is the commit still an ancestor of HEAD?
  try {
    await execFn(`git merge-base --is-ancestor ${commitHash} HEAD`);
  } catch {
    return false; // not an ancestor — not in place
  }
  // Was it reverted by someone else?
  try {
    const { stdout } = await execFn(`git log --format=%H --fixed-strings --grep="This reverts commit ${commitHash}" ${commitHash}..HEAD`);
    if (stdout.trim()) return false; // a revert exists — not in place
  } catch {
    // git log failed — skip this half of the check
  }
  return true; // in place
}

async function checkAppliedChangeStaleness(input: DecideInput, ctx: DecisionContext, deps: DecisionDeps, label: string): Promise<CheckResult | null> {
  const record = ctx.appliedRecord;
  if (!record) {
    return { status: 'not-applicable', text: notApplicableText(label, NOT_APPLICABLE_REASONS.changeNotFound), reason: NOT_APPLICABLE_REASONS.changeNotFound };
  }
  if (record.action === 'applied-code-fix' && record.commit_hash) {
    const inPlace = await checkCodeFixInPlace(record.commit_hash, getExecFn(deps));
    if (inPlace === false) {
      return { status: 'not-applicable', text: notApplicableText(label, NOT_APPLICABLE_REASONS.changeNotInPlace), reason: NOT_APPLICABLE_REASONS.changeNotInPlace };
    }
    return null; // in place (or the check was skipped)
  }
  if (record.action === 'applied-fix') {
    // prompt fix: draft meta must be approved + applied_in_place, and the backup must exist
    let draft: DecisionContext['draft'];
    try {
      draft = await getLoadDraftFn(deps)(record.draft);
    } catch {
      draft = undefined;
    }
    const metaOk = draft !== undefined && draft.meta.status === 'approved' && draft.meta.applied_in_place === true;
    const backupOk = existsSync(join(draftsDir(), record.draft, 'target-backup.skill.md'));
    if (!metaOk || !backupOk) {
      return { status: 'not-applicable', text: notApplicableText(label, NOT_APPLICABLE_REASONS.changeNotInPlace), reason: NOT_APPLICABLE_REASONS.changeNotInPlace };
    }
    return null;
  }
  if (record.action === 'approved-new-skill') {
    if (!existsSync(join(skillsDir(), record.draft, 'skill.md'))) {
      return { status: 'not-applicable', text: notApplicableText(label, NOT_APPLICABLE_REASONS.skillNotInstalled), reason: NOT_APPLICABLE_REASONS.skillNotInstalled };
    }
    return null;
  }
  return null;
}

function checkDraftStaleness(input: DecideInput, ctx: DecisionContext, label: string): CheckResult | null {
  const draft = ctx.draft;
  if (!draft || draft.meta.status !== 'pending') {
    return { status: 'not-applicable', text: notApplicableText(label, NOT_APPLICABLE_REASONS.alreadyHandled), reason: NOT_APPLICABLE_REASONS.alreadyHandled };
  }
  if (input.choice === 'install') {
    if (!draft.meta.target_skill) {
      // new-skill draft
      if (existsSync(join(skillsDir(), input.key, 'skill.md'))) {
        return { status: 'not-applicable', text: notApplicableText(label, NOT_APPLICABLE_REASONS.skillExists), reason: NOT_APPLICABLE_REASONS.skillExists };
      }
    } else {
      // fix draft
      if (!existsSync(join(skillsDir(), draft.meta.target_skill, 'skill.md'))) {
        return { status: 'not-applicable', text: notApplicableText(label, NOT_APPLICABLE_REASONS.targetMissing), reason: NOT_APPLICABLE_REASONS.targetMissing };
      }
    }
  }
  return null;
}

async function checkSubsystemStaleness(input: DecideInput, deps: DecisionDeps, label: string): Promise<CheckResult | null> {
  // A missing/unreadable config.yaml must not fail the decision — treat it as
  // "no autoApplyFamilies" and fall through to the systemic-state check.
  let autoApply: string[] | undefined;
  try {
    const config = await getLoadConfigFn(deps)();
    autoApply = config.self_improver?.systemic?.autoApplyFamilies;
  } catch {
    autoApply = undefined;
  }
  if (autoApply && autoApply.includes(input.key)) {
    return { status: 'not-applicable', text: notApplicableText(label, NOT_APPLICABLE_REASONS.alreadyFixed), reason: NOT_APPLICABLE_REASONS.alreadyFixed };
  }
  const { state, corrupt } = await getReadSystemicStateFn(deps)(paHome());
  if (corrupt || !state) return null; // missing/corrupt state skips the check
  const fam = state.families[input.key];
  if (!fam) return null;
  const today = istDateOf(Date.now());
  const yesterday = istDateOf(Date.now() - DAY_MS);
  if (!fam.nights.includes(today) && !fam.nights.includes(yesterday)) {
    return { status: 'not-applicable', text: notApplicableText(label, NOT_APPLICABLE_REASONS.problemStopped), reason: NOT_APPLICABLE_REASONS.problemStopped };
  }
  return null;
}

async function checkClusterStaleness(input: DecideInput, deps: DecisionDeps, label: string): Promise<CheckResult | null> {
  const records = await getReadAuditRecordsFn(deps)();
  const fixRecords = await getReadFixLedgerFn(deps)(paHome());
  const handled = fixRecords.some((r) => r.note.includes(input.key) && !records.some((ar) => ar.item_key === input.key));
  if (handled) {
    return { status: 'not-applicable', text: notApplicableText(label, NOT_APPLICABLE_REASONS.alreadyDealtWith), reason: NOT_APPLICABLE_REASONS.alreadyDealtWith };
  }
  return null;
}

async function checkStaleness(input: DecideInput, ctx: DecisionContext, deps: DecisionDeps, label: string): Promise<CheckResult | null> {
  switch (input.kind) {
    case 'applied-change': return checkAppliedChangeStaleness(input, ctx, deps, label);
    case 'draft': return checkDraftStaleness(input, ctx, label);
    case 'subsystem': return checkSubsystemStaleness(input, deps, label);
    case 'cluster': return checkClusterStaleness(input, deps, label);
    case 'family': return null; // no staleness beyond already-decided
  }
}

// ---------------------------------------------------------------------------
// Shared check pipeline (checks 1-5)
// ---------------------------------------------------------------------------

async function runChecks(input: DecideInput, deps: DecisionDeps, includeChoice: boolean, label: string): Promise<CheckResult> {
  // 1. Input validation
  if (!validateKindAndKey(input.kind, input.key)) {
    return { status: 'refused', text: refusedText(label) };
  }
  if (includeChoice && !validateChoice(input.kind, input.choice)) {
    return { status: 'refused', text: refusedText(label) };
  }
  // 2. Authorization
  const auth = await authorize(input, deps, label);
  if (auth) return auth;
  // 3. Context resolution
  const ctx = await resolveContext(input, deps);
  // 4. Already-decided
  const decided = await checkAlreadyDecided(input, ctx, deps, label);
  if (decided) return decided;
  // 5. Staleness
  const stale = await checkStaleness(input, ctx, deps, label);
  if (stale) return stale;
  return { status: 'decidable', ctx };
}

// ---------------------------------------------------------------------------
// Check 6-8 — effect + audit + applied outcome (per kind)
// ---------------------------------------------------------------------------

function auditBase(input: DecideInput, action: AuditRecord['action'], extra: Partial<AuditRecord> = {}): AuditRecord {
  return {
    ts: new Date().toISOString(),
    draft: input.key,
    source_type: 'failure',
    action,
    risk_flags: [],
    reason: '',
    item_kind: input.kind,
    item_key: input.key,
    decided_via: input.via,
    ...(input.ref ? { decision_ref: input.ref } : {}),
    ...extra,
  };
}

async function applyAppliedChange(input: DecideInput, ctx: DecisionContext, deps: DecisionDeps, label: string): Promise<DecideResult> {
  const { key, choice, via } = input;
  const record = ctx.appliedRecord!;
  const now = new Date().toISOString();

  if (choice === 'keep') {
    // 6. Effect: none
    // 7. Audit
    await appendAuditRecord(auditBase(input, 'rollback-accepted', {
      source_type: record.source_type,
      target_skill: record.target_skill,
      risk_flags: record.risk_flags ?? [],
      reason: `Kept by the operator (${via}).`,
      ...(record.commit_hash ? { commit_hash: record.commit_hash } : {}),
      accepted_at: now,
      accepted_by: 'operator',
    }));
    // 8. Outcome
    const text = outcomeText('applied-change', 'keep', { target: record.target_skill ?? record.draft });
    return { status: 'applied', text, kind: 'applied-change', key, choice, auditTs: now };
  }

  // choice === 'undo'
  // 6. Effect: executeRollbackFlag under the git-workflow lock with a staged-index refusal
  const flag = ctx.rollbackFlag!;
  const undo = await executeUndo(flag, deps, label);
  if (undo.status !== 'applied') return { status: 'failed', text: undo.text, kind: 'applied-change', key, choice };
  const result = undo.result;

  // 7. Audit (a failed undo writes NO record — executeUndo only returns 'applied' on success)
  await appendAuditRecord(auditBase(input, 'rolled-back', {
    source_type: record.source_type,
    target_skill: record.target_skill,
    ...(record.target_kind === 'subsystem' ? { target_kind: 'subsystem' as const } : {}),
    risk_flags: record.risk_flags ?? [],
    reason: `Undone by the operator (${via}).`,
    ...(result.kind === 'git-revert' ? { commit_hash: flag.commitHash, revert_commit_hash: result.revertCommitHash } : {}),
    baseline: toAuditBaseline(await skillRunStats(record.target_skill ?? record.draft, 14)),
  }));

  // 8. Outcome
  const text = outcomeText('applied-change', 'undo', { target: record.target_skill ?? record.draft }, { needsRestart: result.needsRebuild });
  return { status: 'applied', text, kind: 'applied-change', key, choice, auditTs: now };
}

async function executeUndo(
  flag: RollbackFlag,
  deps: DecisionDeps,
  label: string,
): Promise<{ status: 'applied'; result: RollbackExecResult } | { status: 'failed'; text: string }> {
  const bb = getBlackboardFn(deps);
  const lockKey = exclusiveLockKey(GIT_WORKFLOW_RESOURCE);
  const contextId = randomUUID();
  const lockAcquired = await bb.acquireLock(lockKey, DECISION_LOCK_AGENT, process.pid, GIT_LOCK_WAIT_MS, contextId);
  if (!lockAcquired) {
    return { status: 'failed', text: failedText(label, FAILED_REASONS.changeInProgress) };
  }
  try {
    const { stdout: staged } = await getExecFn(deps)('git diff --cached --name-only');
    if (staged.trim()) {
      return { status: 'failed', text: failedText(label, FAILED_REASONS.changesWaiting) };
    }
    const result = await executeRollbackFlag(flag, {
      execFn: getExecFn(deps),
      gitGuardFn: getGitGuardFn(deps),
      // An operator-triggered undo can fire at ANY hour, entirely outside a nightly
      // run — the revert must still reach origin, so this path opts into the push
      // skill spawn (the one sanctioned push outside the run; the nightly in-run
      // path defers to the nightly push cadence's arm instead).
      pushMode: 'spawn-push-skill',
      spawnFn: deps.pushSpawnFn,
      repoRootFn: deps.pushRepoRootFn,
      notifyFn: deps.pushNotifyFn,
    });
    return { status: 'applied', result };
  } catch (err) {
    const msg = errMsg(err);
    if (msg.includes('git workflow not allowed')) {
      return { status: 'failed', text: failedText(label, FAILED_REASONS.codeTurnedOff) };
    }
    if (msg.includes('refusing to revert')) {
      return { status: 'failed', text: failedText(label, FAILED_REASONS.sameFilesInProgress) };
    }
    return { status: 'failed', text: failedText(label, FAILED_REASONS.somethingWrong) };
  } finally {
    await bb.releaseLock(lockKey, DECISION_LOCK_AGENT, contextId, { pid: process.pid }).catch(() => {});
  }
}

async function applyDraft(input: DecideInput, ctx: DecisionContext, deps: DecisionDeps, label: string): Promise<DecideResult> {
  const { key, choice, via } = input;
  const draft = ctx.draft!;
  const now = new Date().toISOString();

  // 6. Effect
  if (choice === 'install') {
    if (draft.meta.target_skill) {
      // fix draft: applyFix in place (OD-S1), then mark the operator approval
      await getApplyFixFn(deps)({
        name: key,
        reason: draft.meta.reason,
        source_message_ids: [],
        frontmatter: {},
        prompt: draft.skill.prompt,
        target_skill: draft.meta.target_skill,
      }, draft.meta.risk_flags ?? []);
      await getMarkDraftMetaFn(deps)(key, { approved_autonomously: false });
    } else {
      // new-skill draft: approveDraft (exact parity with the old pa approve)
      await getApproveDraftFn(deps)(key, { approved_autonomously: false });
    }
  } else if (choice === 'discard') {
    await getRejectDraftFn(deps)(key);
  }

  // 7. Audit
  if (choice === 'install') {
    await appendAuditRecord(auditBase(input, 'operator-approved-draft', {
      source_type: draft.meta.source_type,
      ...(draft.meta.target_skill ? { target_skill: draft.meta.target_skill } : {}),
      risk_flags: draft.meta.risk_flags ?? [],
      reason: `Installed by the operator (${via}).`,
      ...(draft.meta.target_skill ? { backup_path: join(draftsDir(), key, 'target-backup.skill.md') } : {}),
    }));
  } else if (choice === 'discard') {
    await appendAuditRecord(auditBase(input, 'operator-rejected-draft', {
      source_type: draft.meta.source_type,
      risk_flags: draft.meta.risk_flags ?? [],
      reason: `Discarded by the operator (${via}).`,
      fingerprint: draft.meta.fingerprint,
    }));
  }

  // 8. Outcome
  const text = outcomeText('draft', choice, { draft: key, target: draft.meta.target_skill });
  return { status: 'applied', text, kind: 'draft', key, choice, auditTs: now };
}

async function applySubsystem(input: DecideInput, _ctx: DecisionContext, deps: DecisionDeps, label: string): Promise<DecideResult> {
  const { key, choice, via } = input;
  const codeTarget = input.codeTarget ?? null;
  const now = new Date().toISOString();

  // 6. Effect
  if (choice === 'fix-tonight') {
    const grant: SubsystemGrant = {
      family: key,
      code_target_at_grant: codeTarget,
      granted_at: now,
      granted_date: istDateOf(Date.now()),
      expires_after_nights: 3,
      decided_via: via,
      decision_ref: input.ref ?? null,
    };
    // addSubsystemGrant is the spec's effect (3.4) and owns the atomic
    // check-then-push. A decision that raced the already-decided check (the
    // review consumer mid-apply plus a Telegram press on the same family) gets
    // 'already-active' instead of a second grant, and is then answered exactly
    // like a check-4 already-decided hit: a no-op that writes no audit record.
    // A throw here (lock failure, corrupt store) still surfaces as decideItem's
    // `failed` outcome through its catch — decideItem never throws.
    if (await getAddSubsystemGrantFn(deps)(paHome(), grant) === 'already-active') {
      const { store } = await getReadReviewsStoreFn(deps)(paHome());
      const active = activeGrants(store, Date.now()).find((g) => g.family === key);
      // No active grant on re-read (the winner's grant was consumed or expired in
      // between) ⇒ fall through to the applied outcome rather than invent an `at`.
      if (active) {
        const prev = choiceLabel('subsystem', 'fix-tonight')!;
        return {
          status: 'already-decided',
          text: alreadyDecidedText(label, active.decided_via, active.granted_at, prev),
          kind: 'subsystem', key, choice, auditTs: active.granted_at,
        };
      }
    }
  }
  // not-now: no effect

  // 7. Audit
  if (choice === 'fix-tonight') {
    await appendAuditRecord(auditBase(input, 'operator-granted-subsystem', {
      reason: `Fix tonight approved by the operator (${via}).`,
      ...(codeTarget ? { code_target: codeTarget } : {}),
    }));
  } else if (choice === 'not-now') {
    await appendAuditRecord(auditBase(input, 'operator-declined-subsystem', {
      reason: `Declined by the operator (${via}).`,
      ...(codeTarget ? { code_target: codeTarget } : {}),
    }));
  }

  // 8. Outcome
  const text = outcomeText('subsystem', choice, { family: key });
  return { status: 'applied', text, kind: 'subsystem', key, choice, auditTs: now };
}

async function applyFamily(input: DecideInput, _ctx: DecisionContext, deps: DecisionDeps, label: string): Promise<DecideResult> {
  const { key, choice, via } = input;
  const now = new Date().toISOString();

  // 6. Effect
  if (choice === 'mute') {
    await getAppendFixRecordFn(deps)(paHome(), {
      family: key,
      fixedAt: now,
      note: ({ telegram: 'muted from nightly report button', pwa: 'muted from the nightly review', cli: 'muted from the command line' } as const)[via],
      source: 'operator-decision',
    });
  }
  // keep-alerting: no effect

  // 7. Audit
  if (choice === 'mute') {
    await appendAuditRecord(auditBase(input, 'operator-muted-family', {
      reason: `Muted by the operator (${via}).`,
    }));
  } else if (choice === 'keep-alerting') {
    await appendAuditRecord(auditBase(input, 'operator-kept-family', {
      reason: `Kept alerting by the operator (${via}).`,
    }));
  }

  // 8. Outcome
  const text = outcomeText('family', choice, { family: key });
  return { status: 'applied', text, kind: 'family', key, choice, auditTs: now };
}

async function applyCluster(input: DecideInput, _ctx: DecisionContext, deps: DecisionDeps, label: string): Promise<DecideResult> {
  const { key, choice, via } = input;
  const now = new Date().toISOString();

  // 6. Effect
  if (choice === 'mark-handled') {
    await getAppendFixRecordFn(deps)(paHome(), {
      family: 'complaint-cluster:' + key,
      fixedAt: now,
      note: `complaint cluster ${key} marked handled by the operator (${via})`,
      source: 'operator-decision',
    });
  }
  // keep-tracking: no effect

  // 7. Audit
  if (choice === 'mark-handled') {
    await appendAuditRecord(auditBase(input, 'operator-handled-cluster', {
      reason: `Marked handled by the operator (${via}).`,
    }));
  } else if (choice === 'keep-tracking') {
    await appendAuditRecord(auditBase(input, 'operator-kept-cluster', {
      reason: `Kept tracking by the operator (${via}).`,
    }));
  }

  // 8. Outcome
  const text = outcomeText('cluster', choice, {});
  return { status: 'applied', text, kind: 'cluster', key, choice, auditTs: now };
}

async function applyDecision(input: DecideInput, ctx: DecisionContext, deps: DecisionDeps, label: string): Promise<DecideResult> {
  switch (input.kind) {
    case 'applied-change': return applyAppliedChange(input, ctx, deps, label);
    case 'draft': return applyDraft(input, ctx, deps, label);
    case 'subsystem': return applySubsystem(input, ctx, deps, label);
    case 'family': return applyFamily(input, ctx, deps, label);
    case 'cluster': return applyCluster(input, ctx, deps, label);
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Turn one review decision into its effect + audit record. NEVER throws — an
 * unexpected error becomes a `failed` outcome (the item comes back in the next
 * nightly review). Returns the outcome text + status for the caller to render.
 */
export async function decideItem(input: DecideInput, deps: DecisionDeps = {}): Promise<DecideResult> {
  const label = safeLabel(input);
  try {
    const checks = await runChecks(input, deps, true, label);
    if (checks.status !== 'decidable') {
      return { status: checks.status, text: checks.text!, kind: input.kind, key: input.key, choice: input.choice };
    }
    return await applyDecision(input, checks.ctx!, deps, label);
  } catch (err) {
    console.error(`[self-improver-decisions] decideItem unexpected error: ${errMsg(err)}`);
    return { status: 'failed', text: failedText(label, FAILED_REASONS.somethingWrong), kind: input.kind, key: input.key, choice: input.choice };
  }
}

/**
 * Run checks 1-5 (input validation, authorization, context resolution,
 * already-decided, staleness) WITHOUT effects — the opener uses this to decide
 * whether an item is decidable before presenting it. Never throws.
 */
export async function assessItem(
  kind: ReviewItemKind,
  key: string,
  opts: { via?: DecisionVia; ref?: string; asOf?: string; label?: string; codeTarget?: string; deps?: DecisionDeps } = {},
): Promise<AssessResult> {
  const deps = opts.deps ?? {};
  const input: DecideInput = {
    kind,
    key,
    choice: '',
    via: opts.via ?? 'cli',
    ref: opts.ref,
    asOf: opts.asOf,
    label: opts.label,
    codeTarget: opts.codeTarget,
  };
  const label = safeLabel(input);
  try {
    const checks = await runChecks(input, deps, false, label);
    if (checks.status === 'decidable') return { status: 'decidable' };
    return { status: checks.status, reason: checks.reason, prevChoiceLabel: checks.prevChoiceLabel, at: checks.at };
  } catch {
    return { status: 'refused' };
  }
}
