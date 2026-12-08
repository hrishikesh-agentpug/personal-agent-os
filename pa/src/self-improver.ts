#!/usr/bin/env node
/**
 * Nightly self-improvement loop orchestrator. Fully autonomous since 2026-07-11 — see
 * the full-autonomy plan (internal, 2026-07-11).
 *
 * 1. Roll back any autonomous change from a prior night that's now causing elevated failures.
 * 2. Sweep stale pending drafts (proposed_at >14 days ago) — reject them so the same idea can
 *    be re-proposed fresh rather than accumulating forever (Phase D thrash control).
 * 3. Analyze the last N days of conversations, skill failures, and explicit user feedback for
 *    improvement proposals. Before persisting each as a pending draft: skip (don't even save)
 *    a fix proposal whose target already has a pending draft, or was changed within the last
 *    3 days — one change at a time per skill keeps rollback attribution and evals clean.
 * 4. Gate each surviving proposal: the ONLY hard block is the self-improver protecting itself
 *    (isProtected). Everything else is dry-run validated and, if it passes, autonomously
 *    approved/applied — critical-skill / declares-secrets are risk *flags* recorded on the
 *    change, not gates. A cmd-based fix target is auto-rejected (prompt fixes are no-ops for
 *    it). Anything that fails validation stays pending, not deployed.
 * 5. Send a clean Markdown report directly via notifyUser() to the self-improvement-loop
 *    topic. NOT via the skill's `operator_output` + raw-stdout auto-delivery: that
 *    path forwards the ENTIRE captured stdout of this process, including every internal
 *    `console.log`/`log()` line from imported modules (workers.ts's own "[INFO] [workers]
 *    try: ..." progress logging, rate-limit messages, heartbeats) — confirmed in production
 *    on the first real run, where the delivered message was a wall of that noise with the
 *    actual report buried at the end. self-improver's skill.md deliberately has no
 *    `operator_output` for this reason — the review delivers through its own notifyUser()
 *    path; only this explicit notifyUser() call sends anything.
 * 6. This run never pushes: commits ride the nightly `end-of-day-commit` job's push arm
 *    (operator directive 2026-11-12; `pushcad` wave 2026-11-18). The code-fixer commits
 *    locally, and the daily cadence's wrapper carries commits to origin once a day.
 */
import { randomUUID } from 'crypto';
import { bindSqliteDriver } from './lib/sqlite-driver.js';
import { analyzeConversationPatterns } from './analyzer.js';
import { runWithFailover } from './workers.js';
import { readTaskLaneActivity, enrichTaskLaneActivity, formatTaskLanePromptSection, formatTaskLaneReportLine } from './lib/task-lane-activity.js';
import type { TaskLaneActivity } from './lib/task-lane-activity.js';
import { lookupTraceByTaskRef } from './lib/ref-lookup.js';
import { analyzeFailurePatterns, checkForRollbacks, readRecentFailures, censusProposals } from './failure-analyzer.js';
import type { FailureRecord } from './failure-analyzer.js';
import { attemptCodeFix, GIT_WORKFLOW_RESOURCE, GIT_LOCK_WAIT_MS } from './code-fixer.js';
import { executeRollbackFlag } from './lib/rollback-exec.js';
import type { BlackboardLockClient } from './code-fixer.js';
import { checkGitWorkflowAllowed } from './lib/git-guard.js';
import type { GitGuardResult } from './lib/git-guard.js';
import { analyzeFeedbackPatterns } from './feedback-analyzer.js';
import { exec as execCb } from 'child_process';
import { promisify } from 'util';
import { saveDraft, markDraftMeta, approveDraft, loadDraft, listDrafts, cleanRejected, updateDraftPrompt } from './drafts.js';
import { skillsDir, draftsDir } from './paths.js';
import { isProtected, isCriticalChange, hasRealSideEffects, isCmdBasedTarget, validateNewSkill, validateSkillFix, applyFix, regenerateProposal } from './validator.js';
import { loadSkill, listSkills } from './skills.js';
import { log } from './lib/log.js';
import { isInstalledIntegrationSkill } from './lib/integrations/store.js';
import { blackboard } from './blackboard.js';
import { exclusiveLockKey } from './commands/run.js';
import { appendAuditRecord, readAuditRecords, skillRunStats, toAuditBaseline, unifiedDiff } from './lib/improvement-audit.js';
import type { AuditValidation } from './lib/improvement-audit.js';
import { runEvalGate, formatEvalDetail } from './lib/eval-gate.js';
import { notifyUser, resolveNotifyTopic } from './lib/notify.js';
import { createPostmortemStub } from './lib/postmortem.js';
import type { PostmortemInput, PostmortemMetadata } from './lib/postmortem.js';
import { buildAlertCensus } from './lib/alert-census.js';
import type { AlertCensus, CensusFamily } from './lib/alert-census.js';
import { jobsForHost } from './lib/maintenance/registry.js';
import { profileRoot } from './lib/roots.js';
import { existsSync } from 'fs';
import { join } from 'path';
import type { DraftProposal, DraftMeta } from './types.js';
import { loadConfig } from './config.js';
import { paHome } from './paths.js';
import { computeDetectorWindow, readSystemicState } from './lib/systemic-state.js';
import { resolveSystemicConfig } from './lib/systemic-types.js';
import type { SystemicProposalInput, SystemicReportSection } from './lib/systemic-types.js';
import { prepareSystemicStage, completeSystemicStage, commitSystemicWindow, systemicStageFailureSection } from './lib/systemic-findings.js';
import { appendFixRecord } from './lib/fix-ledger.js';
import type { FixRecord } from './lib/fix-ledger.js';
import { openNightlyReview, composeNightlyReport, shouldSendTelegramKeyboards } from './lib/self-improver-review.js';
import type { OpenNightlyReviewResult } from './lib/self-improver-review.js';

/** Profile root (P) for the nightly census and systemic stage; single mode = the framework checkout. */
export function selfImproverRepoRoot(): Promise<string> {
  return profileRoot(__filename);
}

// git-workflow lock (2026-08-05) — rollback()'s git-revert path shells out to git directly
// (git status/revert/reset --hard/push), entirely outside the skill-frontmatter
// exclusive_resource mechanism. Same lock as code-fixer.ts's attemptCodeFix, acquired here
// independently (not held across the whole nightly main()) — see the nightly lock-isolation plan (internal).
const ROLLBACK_LOCK_AGENT = 'self-improver-rollback';

const SELF_NAME = 'self-improver';
// Env-driven so the framework is portable (matches lib/notify.ts's own
// PA_ALERTS_CHAT_ID pattern) — falls back to the general alerts topic when
// no dedicated self-improvement-loop topic is configured. Resolved lazily
// (at use, not module-load) because CLI invocations may load secrets after
// this module is first imported.
//
// DO NOT REGRESS to `process.env.PA_SELF_IMPROVER_THREAD_ID || ...`: this skill
// runs as a `cmd:` skill with NO `secrets:` frontmatter, so commands/run.ts
// hands its child process none of ~/.pa/secrets.env — and that is the only
// place PA_SELF_IMPROVER_THREAD_ID exists. The env-only read resolved thread 0,
// and because notify.ts's route repair only covers an empty CHAT id, the
// nightly report landed in pa-alerts instead of the self-improvement-loop
// topic. resolveNotifyTopic() applies process.env → secrets.env → pa-alerts
// default to BOTH ids.
export async function getReportTopic(): Promise<{ chat_id: string; thread_id: number }> {
  return resolveNotifyTopic({
    chatKey: 'PA_SELF_IMPROVER_CHAT_ID',
    threadKey: 'PA_SELF_IMPROVER_THREAD_ID',
  });
}

/**
 * Generates a URL-safe slug from a rollback/rollback-failed event.
 * Converts to kebab-case and limits length to avoid filesystem issues.
 */
function generatePostmortemSlug(action: string, skillName: string, commitHash?: string): string {
  const base = `${action}-${skillName}`;
  const suffix = commitHash ? `-${commitHash.slice(0, 8)}` : '';
  // Limit to reasonable length and ensure filesystem-safe
  return `${base}${suffix}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 60);
}

/**
 * Creates action items from the audit record's skill+reason.
 * Each action item is a concise checklist item for follow-up.
 */
function generateActionItems(skillName: string, reason: string, commitHash?: string): string[] {
  const items: string[] = [
    `Investigate root cause of ${skillName} rollback`,
  ];
  if (commitHash) {
    items.push(`Review code changes in commit ${commitHash}`);
  }
  items.push(`Update this postmortem with root cause analysis`);
  items.push(`Close resolved action items (uncheck when complete)`);
  return items;
}

/**
 * Extracts timeline refs from the audit record and context.
 * For rollbacks, includes the original fix commit and the revert commit.
 */
function extractTimelineRefs(commitHash?: string, revertCommitHash?: string): string[] {
  const refs: string[] = [];
  // Future: could look up ref-IDs from the audit trail or recent logs
  if (revertCommitHash) {
    refs.push(`Revert commit: ${revertCommitHash}`);
  }
  return refs;
}

/**
 * Creates a postmortem stub and updates INDEX.md after a rollback or rollback-failed.
 * Called immediately after appendAuditRecord in the rollback path.
 *
 * This is deterministic and does not use an LLM — it's pure string templating.
 */
async function maybeCreatePostmortem(
  action: 'rolled-back' | 'rollback-failed',
  skillName: string,
  reason: string,
  commitHash?: string,
  revertCommitHash?: string
): Promise<void> {
  try {
    const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
    const slug = generatePostmortemSlug(action, skillName, commitHash);
    const title = `${action === 'rolled-back' ? 'Rollback' : 'Failed Rollback'}: ${skillName}`;

    const timelineRefs = extractTimelineRefs(commitHash, revertCommitHash);
    const actionItems = generateActionItems(skillName, reason, commitHash);

    const input: PostmortemInput = {
      date: today,
      slug,
      title,
      timelineRefs,
      actionItems,
    };

    const meta: PostmortemMetadata = {
      created: new Date().toISOString(),
      sourceAction: action,
      sourceSkill: skillName,
      sourceCommit: commitHash,
    };

    const filepath = await createPostmortemStub(input, meta);

    // Log to console so it appears in the self-improver run log
    console.log(`[self-improver] Postmortem stub created: ${filepath}`);
  } catch (err) {
    // Postmortem creation failure must not break the rollback flow
    console.error(`[self-improver] Failed to create postmortem stub: ${err}`);
  }
}
// Not 1 day: analyzeConversationPatterns/analyzeFailurePatterns require a pattern to repeat
// across *different* days (2-3+ occurrences) to qualify — a 1-day window would make that
// structurally impossible. "Nightly" describes run *cadence*, not the analysis window; the
// analyzers' own dedup (isDuplicate/fingerprint) already prevents re-proposing something
// already handled on a prior night. Matches the existing `pa learn` command's own default.
const ANALYSIS_DAYS = 14;

// Thrash control (Phase D, 2026-07-11): a fix proposal for a target that already has a
// pending draft, or that was changed within the cooldown window, is skipped entirely rather
// than piling up a second competing draft — one change at a time per skill keeps rollback
// attribution and evals clean. A pending draft older than the staleness window is reaped so
// the same idea can be re-proposed fresh instead of accumulating forever.
const COOLDOWN_DAYS = 3;
const STALE_DRAFT_DAYS = 14;

/** True if any PENDING draft already targets `targetSkill` — used to skip saving a
 * competing fix proposal for the same target rather than letting duplicates pile up. */
export async function hasPendingDraftForTarget(targetSkill: string): Promise<boolean> {
  const pending = await listDrafts('pending');
  return pending.some((d) => d.meta.target_skill === targetSkill);
}

/** True if the audit trail shows an 'applied-fix' for `targetSkill` within the last
 * `cooldownDays` days — used to skip proposing another fix for the same skill so soon. */
export async function wasRecentlyChanged(targetSkill: string, cooldownDays: number = COOLDOWN_DAYS): Promise<boolean> {
  const records = await readAuditRecords();
  const cutoff = Date.now() - cooldownDays * 24 * 60 * 60 * 1000;
  // An operator-approved fix draft applies in place (applyFix overwrites the target's
  // skill.md), so it changes the target just as much as an autonomous applied-fix —
  // the cooldown must count it too (2026-09-28 approval wave, WP-2).
  return records.some((r) => r.target_skill === targetSkill && (r.action === 'applied-fix' || r.action === 'operator-approved-draft') && new Date(r.ts).getTime() >= cutoff);
}

/** Marks every PENDING draft older than `staleDays` as 'rejected_stale' (audit-logged) so it
 * stops accumulating forever — the underlying pattern, if still real, gets re-proposed fresh
 * by the next analysis run. Returns the count reaped. */
export async function sweepStaleDrafts(staleDays: number = STALE_DRAFT_DAYS): Promise<number> {
  const pending = await listDrafts('pending');
  const cutoff = Date.now() - staleDays * 24 * 60 * 60 * 1000;
  let count = 0;

  for (const { skill, meta } of pending) {
    if (new Date(meta.proposed_at).getTime() >= cutoff) continue;

    await markDraftMeta(skill.name, { status: 'rejected_stale' });
    await appendAuditRecord({
      ts: new Date().toISOString(),
      draft: skill.name,
      source_type: meta.source_type,
      target_skill: meta.target_skill,
      action: 'rejected_stale',
      risk_flags: meta.risk_flags ?? [],
      reason: meta.reason,
    });
    count++;
  }

  return count;
}

// Full-autonomy regime (2026-07-11): critical/secrets used to be BLOCKING gates
// ('manual-review-critical' / 'manual-review-side-effects') that routed a proposal to a
// human instead of applying it. They're now risk *flags* recorded alongside an applied
// change (see ReportEntry.riskFlags) — the only outcome that still means "nothing happened"
// for gating reasons is 'blocked-protected' (the self-improver self-guard, see
// validator.ts's isProtected()). 'manual-review-validation-failed' is renamed to
// 'validation-failed-pending' since there's no human review step to route to anymore — a
// failed validation just leaves the draft pending, where the staleness sweep (Phase D)
// eventually reaps it if nothing changes. 'auto-rejected-cmd-target', 'skipped-cooldown',
// and 'skipped-duplicate-pending' are new outcomes wired up by later phases of the
// 2026-07-11 full-autonomy plan (validation redesign + thrash control).
export interface ReportEntry {
  name: string;
  sourceType: 'conversation' | 'failure' | 'feedback';
  outcome: 'applied-fix' | 'approved-new-skill' | 'validation-failed-pending' | 'auto-rejected-cmd-target' | 'skipped-cooldown' | 'skipped-duplicate-pending' | 'blocked-protected'
    | 'applied-code-fix' | 'code-fix-reverted' | `code-fix-skipped-${string}`;
  reason: string;        // the proposal's own stated reason — what pattern triggered it, in plain language
  targetSkill?: string;  // for fix/reinforce proposals: which existing skill this touches or would touch
  /** Set for target_kind:'subsystem' proposals — the census family key this fix/attempt
   *  targets (2026-09-28, the systemic-failure spec §5.8 item 3). */
  family?: string;
  detail?: string;
  /** The applied code-fix's commit hash — set only for outcome 'applied-code-fix', straight
   *  from CodeFixResult.commitHash (2026-09-28, WP-F deep-recheck). Read directly by
   *  dispositionFor's "applied <first 7>" text (§3.12 row 1) instead of regex-parsing
   *  `detail`/`reason`, which couples report accuracy to code-fixer.ts's exact wording. */
  commitHash?: string;
  riskFlags?: string[];  // 'critical-skill' | 'declares-secrets' — informational only, never blocks
  /** The `ts` of the audit record THIS entry produced (pa/src/lib/improvement-audit.js
   *  AuditRecord.ts) — set only for outcomes that wrote one with a matching, known ts
   *  (WP-P1, 2026-08-24). Absent, never guessed: any downstream operator action must
   *  key on the record that actually exists, or it just answers "Audit record not
   *  found". */
  ts?: string;
}

// Injectable for tests — the git-revert kind shells out to real git otherwise.
export interface RollbackDeps {
  checkForRollbacksFn?: typeof checkForRollbacks;
  execFn?: (command: string, options?: { cwd?: string }) => Promise<{ stdout: string; stderr: string }>;
  blackboardFn?: BlackboardLockClient;
  notifyUserFn?: typeof notifyUser;
  /** Test-only: overrides the git-optional gate for the git-revert branch (2026-08-31 WP-B). */
  gitGuardFn?: () => Promise<GitGuardResult>;
  /** Threaded into checkForRollbacksFn (2026-09-28, the systemic-failure spec §3.9) — feeds
   *  the subsystem rollback arm (`fam.regressedAfterFix`/`fam.fixCommit`). Absent = no census
   *  built this run; the subsystem arm simply finds nothing to flag. */
  census?: AlertCensus;
}

type RollbackExec = NonNullable<RollbackDeps['execFn']>;

const execAsync = promisify(execCb);
const defaultRollbackExec: RollbackExec = (command, options) => execAsync(command, { cwd: options?.cwd });

// gitRevertPreservingChurn + GitRevertResult moved to lib/rollback-exec.ts (2026-09-28
// approval wave, WP-2) — re-exported here for backward compatibility. The per-kind
// rollback effect bodies now live in executeRollbackFlag (rollback-exec.ts), which both
// rollback() and the operator decision module call.
export { gitRevertPreservingChurn } from './lib/rollback-exec.js';
export type { GitRevertResult } from './lib/rollback-exec.js';

export async function rollback(deps: RollbackDeps = {}): Promise<string[]> {
  const { checkForRollbacksFn = checkForRollbacks, execFn = defaultRollbackExec, blackboardFn, notifyUserFn = notifyUser, gitGuardFn = checkGitWorkflowAllowed, census } = deps;
  const flags = await checkForRollbacksFn(census);
  // The overwhelming common case — checkForRollbacksFn() reads run metadata only, no git —
  // so this must never pay for or contend on a lock it doesn't need.
  if (flags.length === 0) return [];

  const bb = blackboardFn ?? blackboard;
  const lockKey = exclusiveLockKey(GIT_WORKFLOW_RESOURCE);
  // C11 (2026-08-23): contextId + pid threaded through, matching the other
  // three git-workflow-lock sites (D3/D4). No heartbeat/onLost migration
  // here — this hold is short by construction (checkForRollbacksFn() returns
  // early in the common case) and has no timer to migrate onto startLockRenewal.
  const contextId = randomUUID();
  const lockAcquired = await bb.acquireLock(lockKey, ROLLBACK_LOCK_AGENT, process.pid, GIT_LOCK_WAIT_MS, contextId);
  if (!lockAcquired) {
    // Deliberately NO appendAuditRecord here: a 'rollback-failed' record trips `pa
    // improvements`' FAILED ROLLBACKS banner, which only clears via a human `pa improvements
    // accept` — not warranted for a transient, self-healing lock wait that the next run retries.
    return [`- Rollbacks DEFERRED (${flags.length} flagged) — another skill/process is holding the git-workflow lock; will retry next run.`];
  }

  try {
    return await runRollbacks();
  } finally {
    await bb.releaseLock(lockKey, ROLLBACK_LOCK_AGENT, contextId, { pid: process.pid }).catch(() => {});
  }

  async function runRollbacks(): Promise<string[]> {
  const lines: string[] = [];

  for (const flag of flags) {
    try {
      // Load the draft's own meta BEFORE markDraftMeta below overwrites its status — gives
      // the audit record the original source_type/risk_flags for eval context. Best-effort:
      // a missing/corrupt draft meta just means the audit record omits those fields.
      let meta: DraftMeta | null = null;
      try {
        ({ meta } = await loadDraft(flag.draftName));
      } catch { /* best-effort */ }

      // The per-kind effect (restore copy / git-revert guard+revert+push / delete rm) lives
      // in executeRollbackFlag (lib/rollback-exec.ts) — shared with the operator decision
      // module so both paths run the exact same effect code. The report lines, audit
      // records and postmortems below stay byte-identical to the pre-extraction rollback().
      const result = await executeRollbackFlag(flag, { execFn, gitGuardFn });

      if (result.kind === 'git-revert') {
        const { revertCommitHash, churnRestoreError, needsRebuild } = result;
        lines.push(`- **Reverted** code fix \`${flag.commitHash}\` targeting \`${flag.skillName}\` (revert commit \`${revertCommitHash}\`) — elevated failure rate since the fix was applied.${needsRebuild ? ' ⚠️ The reverted fix touched framework/bot source — a rebuild and bot restart may be required for the revert to take effect.' : ''}${churnRestoreError ? ` ⚠️ ${churnRestoreError}` : ''}`);

        await appendAuditRecord({
          ts: new Date().toISOString(),
          draft: flag.draftName,
          source_type: meta?.source_type ?? 'failure',
          target_skill: flag.skillName,
          ...(flag.targetKind === 'subsystem' ? { target_kind: 'subsystem' as const } : {}),
          action: 'rolled-back',
          risk_flags: meta?.risk_flags ?? [],
          reason: 'Elevated failure rate since the code fix was applied — git-reverted.',
          commit_hash: flag.commitHash,
          revert_commit_hash: revertCommitHash,
          baseline: toAuditBaseline(await skillRunStats(flag.skillName, ANALYSIS_DAYS)),
        });
        // WPD6: Create postmortem stub after rollback
        await maybeCreatePostmortem('rolled-back', flag.skillName, 'Elevated failure rate since the code fix was applied — git-reverted.', flag.commitHash, revertCommitHash);
        continue; // audit written above with the revert-specific fields — skip the shared one
      }

      if (result.kind === 'restore') {
        lines.push(`- **Restored** \`${flag.skillName}\` to its pre-fix version (fix draft: \`${flag.draftName}\`) — elevated failure rate since the fix was applied.`);
      } else {
        lines.push(`- **Deleted** autonomously-created skill \`${flag.skillName}\` — elevated failure rate since it was approved.`);
      }

      await appendAuditRecord({
        ts: new Date().toISOString(),
        draft: flag.draftName,
        source_type: meta?.source_type ?? 'failure',
        target_skill: flag.skillName,
        action: 'rolled-back',
        risk_flags: meta?.risk_flags ?? [],
        reason: `Elevated failure rate since ${flag.kind === 'restore' ? 'the fix was applied' : 'it was approved'} — auto-rolled-back.`,
        baseline: toAuditBaseline(await skillRunStats(flag.skillName, ANALYSIS_DAYS)),
      });
      // WPD6: Create postmortem stub after rollback
      await maybeCreatePostmortem('rolled-back', flag.skillName, `Elevated failure rate since ${flag.kind === 'restore' ? 'the fix was applied' : 'it was approved'} — auto-rolled-back.`, undefined, undefined);
    } catch (err: any) {
      lines.push(`- Rollback FAILED for \`${flag.skillName}\` (${flag.kind}): ${err.message}`);
      if (flag.kind === 'git-revert') {
        // A failed git revert (e.g. conflict) leaves the bad fix LIVE — make that queryable,
        // not just a report line. Best-effort: audit-append must never mask the original error.
        await appendAuditRecord({
          ts: new Date().toISOString(),
          draft: flag.draftName,
          source_type: 'failure',
          target_skill: flag.skillName,
          ...(flag.targetKind === 'subsystem' ? { target_kind: 'subsystem' as const } : {}),
          action: 'rollback-failed',
          risk_flags: [],
          reason: `git revert ${flag.commitHash} failed: ${err.message}`.slice(0, 500),
          commit_hash: flag.commitHash,
        }).catch(() => {});

        // WPD6: Create postmortem stub after rollback-failed
        await maybeCreatePostmortem('rollback-failed', flag.skillName, `git revert ${flag.commitHash} failed: ${err.message}`.slice(0, 500), flag.commitHash, undefined).catch(() => {});

        // Send pa-alerts notification (P2-19) — a bad fix is live pending manual revert
        const refId = Math.random().toString(16).slice(2, 14);
        await notifyUserFn(
          `Rollback Failed — Bad Fix Live`,
          `Skill: ${flag.skillName}\nCommit: ${flag.commitHash}\nDraft: ${flag.draftName}\n\nA failed rollback leaves the bad fix LIVE. Manual revert required.\n\n_Ref: ${refId}_`,
          { dedupKey: 'rollback-failed', severity: 'error' },
        ).catch((e) => {
          console.error(`[self-improver] Failed to send rollback-failed notification: ${e?.message}`);
        });
      }
    }
  }

  return lines;
  }
}

interface GeneratedProposals {
  toGate: Array<{ proposal: DraftProposal; sourceType: 'conversation' | 'failure' | 'feedback'; evidence?: FailureRecord[] }>;
  skipped: ReportEntry[]; // thrash-control skips (Phase D) — never even saved as a draft
}

/**
 * `census`, when provided, feeds `censusProposals` (deterministic, no LLM) into the same
 * tagged/toGate pipeline as the three LLM-driven analyzers below — thrash control
 * (hasPendingDraftForTarget / wasRecentlyChanged / saveDraft) applies to census proposals
 * unchanged (decision (g), the 2026-08-23 alerts-wave spec §3). Census proposals are
 * tagged sourceType 'failure' (decision (h) — they ARE failure evidence; a new sourceType
 * union member would ripple into types.ts/drafts.ts/improvement-audit.ts for no gain).
 */
async function generateProposals(census?: AlertCensus, taskLane?: TaskLaneActivity, systemicInput?: SystemicProposalInput): Promise<GeneratedProposals> {
  const [conversationProposals, failureProposals, feedbackProposals] = await Promise.all([
    analyzeConversationPatterns(ANALYSIS_DAYS, runWithFailover, formatTaskLanePromptSection(taskLane)),
    analyzeFailurePatterns(),
    analyzeFeedbackPatterns(ANALYSIS_DAYS),
  ]);

  // Belt-and-suspenders: never let a proposal targeting the self-improver itself reach the
  // validator, even though isCriticalChange's hardcoded PROTECTED_SKILLS check would also
  // catch it. conversation-based proposals never carry target_skill, so only failure/feedback
  // proposals need this filter.
  const excludesSelf = (p: DraftProposal) => p.name !== SELF_NAME && p.target_skill !== SELF_NAME;

  const tagged: GeneratedProposals['toGate'] = [
    ...conversationProposals.map((proposal) => ({ proposal, sourceType: 'conversation' as const })),
    ...failureProposals.filter(excludesSelf).map((proposal) => ({ proposal, sourceType: 'failure' as const })),
    ...feedbackProposals.filter(excludesSelf).map((proposal) => ({ proposal, sourceType: 'feedback' as const })),
  ];

  if (census) {
    // repoRootFromModule(__filename), NOT import.meta.url: pa/ compiles to CommonJS
    // (tsconfig module Node16, no "type":"module") — a literal `import.meta` in emitted
    // output makes Node auto-detect the file as ESM and the whole CLI dies at startup
    // ("exports is not defined", live incident 2026-08-23, pa/src/lib/git-root.ts:56-61).
    // Every other repoRootFromModule call site in this tree (scheduler.ts, the three
    // maintenance job files) already uses __filename for the same reason.
    const repoRoot = await selfImproverRepoRoot();
    const censusPairs = censusProposals(census, {
      skills: await listSkills(),
      maintenanceJobNames: jobsForHost('pa').map((j) => j.name),
      jobFileExists: (p) => existsSync(join(repoRoot, p)),
      repoRoot,
      ...(systemicInput ? { systemic: systemicInput } : {}),
    });
    for (const { proposal, evidence } of censusPairs) {
      if (!excludesSelf(proposal)) continue;
      tagged.push({ proposal, sourceType: 'failure' as const, evidence });
    }
  }

  const toGate: GeneratedProposals['toGate'] = [];
  const skipped: ReportEntry[] = [];

  for (const { proposal, sourceType, evidence } of tagged) {
    const base = { name: proposal.name, sourceType, reason: proposal.reason, targetSkill: proposal.target_skill };

    // Thrash control (Phase D) only applies to fix/reinforce proposals — a brand-new skill
    // proposal (no target_skill) has nothing to collide or cool down against.
    if (proposal.target_skill) {
      if (await hasPendingDraftForTarget(proposal.target_skill)) {
        skipped.push({ ...base, outcome: 'skipped-duplicate-pending' });
        continue; // never saved — a second competing draft for the same target helps no one
      }
      if (await wasRecentlyChanged(proposal.target_skill)) {
        skipped.push({ ...base, outcome: 'skipped-cooldown' });
        continue;
      }
    }

    await saveDraft(proposal, sourceType);
    toGate.push({ proposal, sourceType, evidence });
  }

  return { toGate, skipped };
}

// Per-run bounds for autonomous code fixes (2026-08-23 F5 rework — the global
// one-fix-per-night cap is gone, see the code-fix multi-per-night spec).
// PA_SELF_IMPROVER_CODE_FIX_BUDGET_MS: wall-clock budget for code-fix attempts in one run
// (default 40 min, comfortably inside the 60-min skill timeout given observed 12-20 min/fix).
export function readCodeFixBudgetMs(): number {
  return Number(process.env.PA_SELF_IMPROVER_CODE_FIX_BUDGET_MS) || 40 * 60_000;
}

// PA_SELF_IMPROVER_MAX_CODE_FIXES: optional hard cap on code-fix attempts per run.
// Unset/0/non-finite = unlimited (the per-target + disjoint-files + budget bounds carry the
// safety property now, so there's no default count ceiling).
export function readMaxCodeFixes(): number {
  const n = Number(process.env.PA_SELF_IMPROVER_MAX_CODE_FIXES);
  return Number.isFinite(n) && n > 0 ? n : Infinity;
}

// Injectable so gateAndApprove is unit-testable without spawning real LLM workers (the
// default validate*/apply/approve implementations all do real I/O or real worker dispatch)
// — matches the runner-injection pattern already used throughout validator.ts/analyzer.ts.
export interface GateDeps {
  validateNewSkillFn?: typeof validateNewSkill;
  validateSkillFixFn?: typeof validateSkillFix;
  applyFixFn?: typeof applyFix;
  approveDraftFn?: typeof approveDraft;
  attemptCodeFixFn?: typeof attemptCodeFix;
  readRecentFailuresFn?: typeof readRecentFailures;
  // Deliberately NO default here (unlike every Fn above) — the bounded validation retry below
  // only runs when a caller opts in by passing this. main() wires the real regenerateProposal;
  // every existing test that exercises "validation fails -> validation-failed-pending" without
  // passing this keeps behaving exactly as it did before retry existed, since the retry loop's
  // `regenerateProposalFn &&` check short-circuits on undefined.
  regenerateProposalFn?: typeof regenerateProposal;
  updateDraftPromptFn?: typeof updateDraftPrompt;
  /** Test-only clock injection for the per-run code-fix wall-clock budget below. */
  nowFn?: () => number;
  /** Per-run wall-clock budget for autonomous code fixes; default readCodeFixBudgetMs(). */
  codeFixBudgetMs?: number;
  /** Hard cap on code-fix attempts per run; default readMaxCodeFixes() (unlimited unless set). */
  maxCodeFixes?: number;
  /** Threaded into attemptCodeFixFn (2026-09-28, the systemic-failure spec §3.8) — the
   *  operator's `self_improver.systemic.report_only_paths` config knob. */
  reportOnlyPaths?: string[];
  /** Test-only: overrides the fix-ledger writer used on a subsystem `applied-code-fix`. */
  appendFixRecordFn?: typeof appendFixRecord;
}

// 1 initial validation attempt + 1 retry-with-judge-feedback before parking as
// validation-failed-pending (2026-07-29 autonomy pass). Bounded deliberately: each retry is
// still the same fails-closed LLM-judged check, so this doesn't change the trust model, only
// gives a plausibly-close proposal one more autonomous shot instead of dead-ending immediately.
const MAX_VALIDATION_ATTEMPTS = 2;

export async function gateAndApprove(
  tagged: Array<{ proposal: DraftProposal; sourceType: 'conversation' | 'failure' | 'feedback'; evidence?: FailureRecord[] }>,
  deps: GateDeps = {}
): Promise<ReportEntry[]> {
  const {
    validateNewSkillFn = validateNewSkill,
    validateSkillFixFn = validateSkillFix,
    applyFixFn = applyFix,
    approveDraftFn = approveDraft,
    attemptCodeFixFn = attemptCodeFix,
    readRecentFailuresFn = readRecentFailures,
    regenerateProposalFn,
    updateDraftPromptFn = updateDraftPrompt,
    nowFn = Date.now,
    codeFixBudgetMs = readCodeFixBudgetMs(),
    maxCodeFixes = readMaxCodeFixes(),
    reportOnlyPaths,
    appendFixRecordFn = appendFixRecord,
  } = deps;

  const entries: ReportEntry[] = [];
  // F5 rework (2026-08-23, the code-fix multi-per-night spec): the global
  // one-fix-per-night cap is gone. Blast radius + rollback attribution are now bounded by,
  // per run: one attempt per target skill (attemptedTargets), disjoint files across every
  // applied fix so each stays independently git-revertable (sameRunAppliedFiles, enforced by
  // code-fixer's same-run-overlap guard), and a wall-clock budget (runStartedAt/codeFixBudgetMs)
  // so a fix is never started that the skill timeout could kill mid-verification. An optional
  // hard count cap (maxCodeFixes, default unlimited) is kept as a belt-and-suspenders knob.
  const runStartedAt = nowFn();
  const attemptedTargets = new Set<string>();
  const sameRunAppliedFiles: string[] = [];
  let codeFixAttempts = 0;

  // Shared body for BOTH cmd-based-skill targets and maintenance-job targets (2026-08-23,
  // §WP-J2b step 3c) — the two branches below differ only in how they decided to get here
  // (isCmdBasedTarget vs. proposal.target_kind === 'maintenance-job'); once here, routing to
  // the autonomous code-fixer is identical, evidence included: `presetEvidence` carries the
  // census's own synthesized FailureRecord when this proposal came from censusProposals
  // (decision (i) — gateAndApprove's readRecentFailuresFn lookup returns [] for a maintenance
  // job, since it is keyed on a skill log directory a declared job doesn't have), and falls
  // back to the pre-existing readRecentFailuresFn lookup otherwise.
  const runCodeFixRoute = async (
    proposal: DraftProposal,
    sourceType: 'conversation' | 'failure' | 'feedback',
    riskFlags: string[],
    presetEvidence: FailureRecord[] | undefined,
  ): Promise<void> => {
    const base = { name: proposal.name, sourceType, reason: proposal.reason, targetSkill: proposal.target_skill, family: proposal.family };
    const targetSkill = proposal.target_skill!;

    // A cmd-based skill's real behavior lives in its script, not its prompt (and a
    // maintenance-job target has no skill.md at all) — so instead of parking a no-op prompt
    // fix, route the failure evidence to the autonomous code-fixer. The prompt-fix DRAFT
    // itself is never deployed either way: it's marked rejected_auto and serves as the
    // trigger record; the actual fix (if any) lands as a git commit. attemptCodeFix appends
    // its own audit records for every outcome (applied, reverted, every skip reason) — the
    // rejected_auto record below covers only the draft's fate.
    await markDraftMeta(proposal.name, { status: 'rejected_auto' });
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: proposal.name, source_type: sourceType,
      target_skill: proposal.target_skill, action: 'rejected_auto', risk_flags: riskFlags,
      reason: proposal.reason,
    });

    if (attemptedTargets.has(targetSkill)) {
      entries.push({ ...base, outcome: 'code-fix-skipped-target-already-attempted', riskFlags });
      return;
    }
    if (codeFixAttempts >= maxCodeFixes) {
      entries.push({ ...base, outcome: 'code-fix-skipped-limit-reached', riskFlags, detail: `max ${maxCodeFixes} per run (PA_SELF_IMPROVER_MAX_CODE_FIXES)` });
      return;
    }
    if (nowFn() - runStartedAt > codeFixBudgetMs) {
      entries.push({ ...base, outcome: 'code-fix-skipped-budget-exhausted', riskFlags, detail: `elapsed ${Math.round((nowFn() - runStartedAt) / 60000)}m ≥ budget ${Math.round(codeFixBudgetMs / 60000)}m (PA_SELF_IMPROVER_CODE_FIX_BUDGET_MS)` });
      return;
    }

    attemptedTargets.add(targetSkill);
    codeFixAttempts++;

    const evidence = presetEvidence ?? (await readRecentFailuresFn(ANALYSIS_DAYS))
      .filter((f) => f.skillName === targetSkill);
    const result = await attemptCodeFixFn(proposal, evidence, { sameRunAppliedFiles: [...sameRunAppliedFiles], reportOnlyPaths });
    if (result.outcome === 'applied-code-fix' && result.filesChanged) {
      sameRunAppliedFiles.push(...result.filesChanged);
    }
    // Subsystem fix record (2026-09-28, the systemic-failure spec §3.9) — lets the census's
    // fix-record overlay suppress this family and the rollback arm correlate a later
    // regression back to this exact commit. Best-effort: a lost record just means the family
    // resurfaces next night (accepted, §3.9).
    if (result.outcome === 'applied-code-fix' && result.commitHash && proposal.target_kind === 'subsystem' && proposal.family) {
      await appendFixRecordFn(paHome(), {
        family: proposal.family, fixedAt: new Date(nowFn()).toISOString(),
        note: `self-improver subsystem fix ${result.commitHash}: ${proposal.reason.slice(0, 200)}`,
        source: 'self-improver', commit: result.commitHash,
      } satisfies FixRecord).catch((err: any) => console.error(`[self-improver] fix-ledger append failed: ${err?.message ?? err}`));
    }
    // WP-P1 (2026-08-24): attemptCodeFixFn's own audit record's `ts` is generated inside
    // code-fixer.ts and is not returned on CodeFixResult, so the exact ts of the record THIS
    // entry produced is looked up back out of the audit trail by commit_hash — the same
    // pattern rollback()'s git-revert branch already uses above. Left undefined (not
    // invented) when there is no commit hash to key on, so a HITL send for this entry is
    // skipped rather than risking a `pm:` id that can't be found later.
    let auditTs: string | undefined;
    if (result.outcome === 'applied-code-fix' && result.commitHash) {
      const record = (await readAuditRecords()).find(
        (r) => r.action === 'applied-code-fix' && r.commit_hash === result.commitHash);
      auditTs = record?.ts;
    }
    // commitHash is carried as its own structured field (2026-09-28, WP-F deep-recheck) —
    // NOT re-derived by regex-parsing `result.reason` downstream. `result.commitHash` comes
    // straight from code-fixer.ts's CodeFixResult; dispositionFor's "applied <first 7>" text
    // (§3.12 row 1) must not depend on the exact wording of that free-text reason string.
    entries.push({ ...base, outcome: result.outcome, riskFlags, detail: result.reason, ts: auditTs, commitHash: result.commitHash });
  };

  for (const { proposal, sourceType, evidence: presetEvidence } of tagged) {
    const base = { name: proposal.name, sourceType, reason: proposal.reason, targetSkill: proposal.target_skill };

    // The ONLY remaining hard block — self-guard against the loop ever touching itself,
    // plus the OQ3 integration pin guard (phase-5a): a proposal targeting an INSTALLED
    // integration skill is blocked exactly like a protected skill — the self-improver never
    // edits a pinned copy; fixes go upstream to the package repository, then
    // `pa integration update <name>` recomposes the installed skill.
    const isInstalledIntegration =
      await isInstalledIntegrationSkill(proposal.target_skill ?? proposal.name);
    if (isProtected(proposal) || isInstalledIntegration) {
      if (!isProtected(proposal)) {
        log('info', 'self-improver', `skill '${proposal.target_skill ?? proposal.name}' is an installed integration skill — fixes go upstream to the package repository, then pa integration update <integration>`);
      }
      entries.push({ ...base, outcome: 'blocked-protected' });
      continue;
    }

    // critical-skill / declares-secrets are now risk FLAGS, not gates — computed and
    // recorded alongside whatever gateAndApprove decides to do with the proposal below.
    const riskFlags: string[] = [];
    if (await isCriticalChange(proposal)) riskFlags.push('critical-skill');
    if (await hasRealSideEffects(proposal)) riskFlags.push('declares-secrets');

    if (!proposal.target_skill) {
      let current = proposal;
      let detail: AuditValidation = {};
      let outcome = await validateNewSkillFn(current, undefined, (d) => { detail = d; });
      let attempts = 1;
      // One bounded retry — and only for a REJECTION: regenerating the prompt cannot make
      // an unavailable judge runnable, so 'unavailable' never burns a retry (2026-10-28).
      while (outcome === 'rejected' && regenerateProposalFn && attempts < MAX_VALIDATION_ATTEMPTS) {
        const revised = await regenerateProposalFn(current, detail.judge_excerpt ?? 'Validation failed (dry run did not succeed).');
        if (!revised) break;
        current = revised;
        outcome = await validateNewSkillFn(current, undefined, (d) => { detail = d; });
        attempts++;
      }

      if (outcome === 'validated') {
        if (attempts > 1) await updateDraftPromptFn(current.name, current.frontmatter, current.prompt);
        await approveDraftFn(current.name, { approved_autonomously: true, risk_flags: riskFlags });
        // WP-P1 (2026-08-24): captured once and reused on both the report entry and the
        // audit record so a later `pm:<ts>:approve` press keys on the SAME record this
        // entry produced (§WP-P1 step 1 — "auditTs is the ts of the audit record this
        // entry produced").
        const auditTs = new Date().toISOString();
        entries.push({ ...base, outcome: 'approved-new-skill', riskFlags, ts: auditTs, ...(attempts > 1 ? { detail: `validated on retry ${attempts}` } : {}) });
        await appendAuditRecord({
          ts: auditTs, draft: proposal.name, source_type: sourceType,
          action: 'approved-new-skill', risk_flags: riskFlags, reason: proposal.reason,
          validation: detail, diff: current.prompt.slice(0, 4000),
        });
      } else if (outcome === 'unavailable') {
        // Judge could not run (worker outage) — NOT a rejection: the draft stays pending,
        // and the audit records the infrastructure cause distinctly so no outage ever
        // inflates the validation-failed count (operator directive 2026-10-28).
        entries.push({ ...base, outcome: 'validation-failed-pending', riskFlags, detail: 'validation judge unavailable (worker infrastructure) — left pending, not rejected' });
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: proposal.name, source_type: sourceType,
          action: 'validation-unavailable', risk_flags: riskFlags, reason: proposal.reason,
          validation: detail, diff: current.prompt.slice(0, 4000),
        });
      } else {
        entries.push({ ...base, outcome: 'validation-failed-pending', riskFlags });
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: proposal.name, source_type: sourceType,
          action: 'validation-failed', risk_flags: riskFlags, reason: proposal.reason,
          validation: detail, diff: current.prompt.slice(0, 4000),
        });
      }
    } else if (proposal.target_kind === 'maintenance-job' || proposal.target_kind === 'subsystem') {
      // A census proposal naming a declared maintenance job (2026-08-23), or a systemic-
      // detector subsystem finding (2026-09-28, the systemic-failure spec §3.9) — neither has
      // a skill.md to prompt-fix, so this never calls isCmdBasedTarget or loadSkill; it routes
      // straight to the same code-fix closure the cmd-based-skill branch below uses.
      await runCodeFixRoute(proposal, sourceType, riskFlags, presetEvidence);
    } else if (await isCmdBasedTarget(proposal.target_skill)) {
      await runCodeFixRoute(proposal, sourceType, riskFlags, presetEvidence);
    } else {
      // Capture the OLD prompt BEFORE applyFixFn overwrites target_skill's skill.md, so the
      // audit diff shows what actually changed — after applyFixFn, loadSkill would return
      // the NEW prompt instead.
      let oldPrompt = '';
      try { oldPrompt = (await loadSkill(proposal.target_skill)).prompt; } catch { /* best-effort */ }

      let current = proposal;
      let detail: AuditValidation = {};
      let outcome = await validateSkillFixFn(current, undefined, undefined, (d) => { detail = d; });
      let attempts = 1;
      // One bounded retry — and only for a REJECTION: regenerating the prompt cannot make
      // an unavailable judge runnable, so 'unavailable' never burns a retry (2026-10-28).
      while (outcome === 'rejected' && regenerateProposalFn && attempts < MAX_VALIDATION_ATTEMPTS) {
        const revised = await regenerateProposalFn(current, detail.judge_excerpt ?? 'Validation failed (dry run did not succeed or judge rejected it).');
        if (!revised) break;
        current = revised;
        outcome = await validateSkillFixFn(current, undefined, undefined, (d) => { detail = d; });
        attempts++;
      }

      if (outcome === 'validated') {
        // Wave H WPH1: Run the golden-task eval gate (SOFT in v1 — informs, doesn't gate)
        const evalResult = await runEvalGate({
          skillName: proposal.target_skill!,
          changedPrompt: current.prompt,
          fullEval: false // v1: deterministic-only subset
        });

        // If eval fails, park as validation-failed-pending with eval detail (NOT auto-reject)
        if (evalResult.fail > 0) {
          entries.push({
            ...base,
            outcome: 'validation-failed-pending',
            riskFlags,
            detail: `Eval gate failed (${formatEvalDetail(evalResult)}) — parked for human review via \`pa improvements\``
          });
          await appendAuditRecord({
            ts: new Date().toISOString(), draft: proposal.name, source_type: sourceType,
            target_skill: proposal.target_skill, action: 'validation-failed', risk_flags: riskFlags,
            reason: proposal.reason, validation: detail, diff: unifiedDiff(oldPrompt, current.prompt),
            eval: {
              pass: evalResult.pass,
              fail: evalResult.fail,
              skipped: evalResult.skipped,
              detail: formatEvalDetail(evalResult)
            }
          });
          continue; // Skip the apply path
        }

        await applyFixFn(current, riskFlags);
        // WP-P1 (2026-08-24): captured once and reused on both the report entry and the
        // audit record — see the identical note on the approved-new-skill path above.
        const auditTs = new Date().toISOString();
        entries.push({
          ...base,
          outcome: 'applied-fix',
          riskFlags,
          ts: auditTs,
          detail: `overwrote \`${proposal.target_skill}\` (backup: \`${proposal.name}/target-backup.skill.md\`)${attempts > 1 ? ` — validated on retry ${attempts}` : ''}`,
        });
        await appendAuditRecord({
          ts: auditTs, draft: proposal.name, source_type: sourceType,
          target_skill: proposal.target_skill, action: 'applied-fix', risk_flags: riskFlags,
          reason: proposal.reason, validation: detail, diff: unifiedDiff(oldPrompt, current.prompt),
          backup_path: join(draftsDir(), proposal.name, 'target-backup.skill.md'),
          baseline: toAuditBaseline(await skillRunStats(proposal.target_skill, ANALYSIS_DAYS)),
          eval: {
            pass: evalResult.pass,
            fail: evalResult.fail,
            skipped: evalResult.skipped,
            detail: formatEvalDetail(evalResult)
          }
        });
      } else if (outcome === 'unavailable') {
        // Judge could not run (worker outage) — NOT a rejection: the draft stays pending,
        // and the audit records the infrastructure cause distinctly so no outage ever
        // inflates the validation-failed count (operator directive 2026-10-28).
        entries.push({ ...base, outcome: 'validation-failed-pending', riskFlags, detail: 'validation judge unavailable (worker infrastructure) — left pending, not rejected' });
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: proposal.name, source_type: sourceType,
          target_skill: proposal.target_skill, action: 'validation-unavailable', risk_flags: riskFlags,
          reason: proposal.reason, validation: detail, diff: unifiedDiff(oldPrompt, current.prompt),
        });
      } else {
        entries.push({ ...base, outcome: 'validation-failed-pending', riskFlags });
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: proposal.name, source_type: sourceType,
          target_skill: proposal.target_skill, action: 'validation-failed', risk_flags: riskFlags,
          reason: proposal.reason, validation: detail, diff: unifiedDiff(oldPrompt, current.prompt),
        });
      }
    }
  }

  return entries;
}

function riskFlagSuffix(e: ReportEntry): string {
  return e.riskFlags && e.riskFlags.length > 0 ? ` [risk: ${e.riskFlags.join(', ')}]` : '';
}

export function buildReport(
  rollbackLines: string[],
  entries: ReportEntry[],
  staleCount: number = 0,
  purgedCount: number = 0,
  census?: AlertCensus,
  censusError?: string,
  taskLaneLine?: string | null,
  systemic?: SystemicReportSection,
): string {
  const applied = entries.filter((e) => e.outcome === 'approved-new-skill' || e.outcome === 'applied-fix' || e.outcome === 'applied-code-fix');
  const pending = entries.filter((e) => e.outcome === 'validation-failed-pending');
  const autoRejected = entries.filter((e) => e.outcome === 'auto-rejected-cmd-target');
  const skipped = entries.filter((e) => e.outcome === 'skipped-duplicate-pending' || e.outcome === 'skipped-cooldown');
  const blocked = entries.filter((e) => e.outcome === 'blocked-protected');
  const codeFixReverted = entries.filter((e) => e.outcome === 'code-fix-reverted');
  const codeFixSkipped = entries.filter((e) => e.outcome.startsWith('code-fix-skipped-'));

  const lines: string[] = [];
  lines.push(`Analyzed the last ${ANALYSIS_DAYS} days. ${entries.length} proposal(s) generated.`);
  // ALWAYS printed, even with zero proposals — "0 proposals — nothing to report" while ~110
  // alerts/day fired is exactly the failure this line exists to make impossible (2026-08-23,
  // the 2026-08-23 alerts-week review §4).
  const systemicH = systemic ? Math.round((Date.parse(systemic.windowUntil) - Date.parse(systemic.windowSince)) / 3_600_000) : 0;
  const systemicHeadlineSuffix = systemic && systemic.items.length > 0 ? `, ${systemic.items.length} systemic (${systemicH}h)` : '';
  lines.push(census ? `${census.topLine}${systemicHeadlineSuffix}` : `Alert census unavailable: ${censusError ?? 'not built'}`);
  // AI-197: one task-lane activity line, only when there WAS activity (a
  // task-lane-zero night is the normal state and stays silent).
  if (taskLaneLine) lines.push(taskLaneLine);
  lines.push('');

  if (rollbackLines.length > 0) {
    lines.push(`*Rollbacks (${rollbackLines.length})*`);
    lines.push(...rollbackLines);
    lines.push('');
  }

  if (census) {
    const humanGated = census.families.filter((f) => f.classification === 'human-gated' && !f.suppressedBy);
    const repeatUnchanged = census.families.filter((f) => f.classification === 'repeat-unchanged' && !f.suppressedBy);
    // Reference point for "age since firstSeen" is the census's own generatedAt (not
    // Date.now()) so buildReport stays a pure function of its inputs, unit-testable without a
    // clock dependency.
    const nowMs = Date.parse(census.generatedAt);

    if (humanGated.length > 0) {
      lines.push(`*Operator action needed (${humanGated.length})*`);
      for (const f of humanGated) {
        const ageDays = Math.max(0, Math.round((nowMs - Date.parse(f.firstSeen)) / 86_400_000));
        const err = (f.ownerStatus?.lastError ?? f.bodySample ?? '').slice(0, 200);
        lines.push(`- \`${f.family}\` (owner: ${f.owner ?? 'unknown'}) — ${ageDays}d old, last error: ${err}${f.regressedAfterFix ? ` ⚠ recurred after fix ${f.fixedAt}` : ''}`);
      }
      lines.push('');
    }

    if (systemic && systemic.items.length > 0) {
      const shown = systemic.items.slice(0, 10);
      lines.push(`*Systemic failures (${systemic.items.length})* — ${systemicH}h window ending ${systemic.windowUntil.slice(0, 16)}Z`);
      for (const it of shown) {
        const regressedSuffix = it.regressedAfterFix ? ` ⚠ recurred after fix ${it.fixedAt}` : '';
        lines.push(`- \`${it.family}\` ×${it.count} — owner ${it.owner}, first ${it.firstSeen.slice(0, 16)}Z, last ${it.lastSeen.slice(0, 16)}Z — ${it.disposition}${regressedSuffix}`);
        if (it.diagnosis) {
          lines.push(`  ↳ ${it.diagnosis} [${it.fixClass ?? 'unknown'}]`);
        } else if (it.rcaNote) {
          lines.push(`  ↳ ${it.rcaNote}`);
        }
        if (it.evidenceRefs.length > 0) {
          lines.push(`  ↳ evidence: ${it.evidenceRefs.join(', ')}`);
        }
      }
      if (systemic.items.length > 10) {
        lines.push(`- … and ${systemic.items.length - 10} more (see alert-census.json)`);
      }
      lines.push('');
    }

    // Orchestrator overrule (2026-09-28, WP-F deep-recheck): these four lines must each
    // render whenever they are non-empty, independently of whether any systemic ITEM
    // exists — a broken detector or a filing on an otherwise-quiet night must never be
    // hidden just because `systemic.items` happens to be empty. Only the "Systemic
    // failures" item list itself (above) depends on `items.length`.
    if (systemic && systemic.minor.length > 0) {
      const sortedMinor = [...systemic.minor].sort((a, b) => (b.count - a.count) || a.signal.localeCompare(b.signal));
      const shownMinor = sortedMinor.slice(0, 12);
      const more = sortedMinor.length > 12 ? `, … +${sortedMinor.length - 12} more` : '';
      lines.push(`Minor signals (${systemicH}h): ${shownMinor.map((m) => `${m.signal} ${m.count}`).join(', ')}${more}`);
      lines.push('');
    }

    if (systemic && systemic.unsent.length > 0) {
      const shownUnsent = systemic.unsent.slice(0, 5);
      const parts = shownUnsent.map((u) => {
        const reasons = Object.entries(u.reasons).map(([r, n]) => `${r} ×${n}`).join(', ');
        return `\`${u.family}\` ${u.other}× (${reasons})`;
      });
      lines.push(`Unsent alerts (${systemicH}h): ${parts.join('; ')}`);
      lines.push('');
    }

    if (systemic && systemic.detectorIssues.length > 0) {
      lines.push(`Detector issues: ${systemic.detectorIssues.join('; ')}`);
      lines.push('');
    }

    if (systemic && systemic.filed.length > 0) {
      const filedParts = systemic.filed.map((f) => `${f.stem} — ${f.title.slice(0, 60)}`);
      lines.push(`Backlog filed (${systemic.filed.length}): ${filedParts.join('; ')}`);
      lines.push('');
    }

    if (repeatUnchanged.length > 0) {
      lines.push(`*Alert hygiene (${repeatUnchanged.length})*`);
      for (const f of repeatUnchanged) {
        lines.push(`- \`${f.family}\` — sent ${f.sent}, ${f.distinctBodies} distinct bod${f.distinctBodies === 1 ? 'y' : 'ies'} — mute with \`pa fix\`${f.regressedAfterFix ? ` ⚠ recurred after fix ${f.fixedAt}` : ''}`);
      }
      lines.push('');
    }

    // One trace line so suppressed families are visibly accounted for, not
    // silently gone (2026-08-29). Regressions are NOT suppressed and resurface
    // with a ⚠ marker on their own line.
    const suppressedFamilies = census.families.filter((f) => f.suppressedBy);
    if (suppressedFamilies.length > 0) {
      const byFixRecord = suppressedFamilies.filter((f) => f.suppressedBy === 'fix-record').length;
      const byEnvCi = suppressedFamilies.filter((f) => f.suppressedBy === 'env-ci').length;
      const byGreen = suppressedFamilies.length - byFixRecord - byEnvCi;
      lines.push(`Suppressed: ${suppressedFamilies.length} (${byFixRecord} fix-record, ${byEnvCi} env-ci, ${byGreen} green-signal; recurrences resurface)`);
      lines.push('');
    }

    if (census.maskedFailures.length > 0) {
      lines.push(`*Masked failures (${census.maskedFailures.length})*`);
      for (const m of census.maskedFailures) {
        lines.push(`- \`${m.skill}\` (last run ${m.lastRunAt}): ${m.marker}`);
      }
      lines.push('');
    }
  }

  if (staleCount > 0) {
    lines.push(`*Stale drafts reaped (${staleCount})* — pending >${STALE_DRAFT_DAYS} days; re-propose if still real.`);
    lines.push('');
  }

  if (purgedCount > 0) {
    lines.push(`*Rejected drafts purged (${purgedCount})* — terminal rejections removed from disk; fingerprints no longer block re-proposals.`);
    lines.push('');
  }

  if (applied.length > 0) {
    lines.push(`*Autonomously applied (${applied.length})*`);
    for (const e of applied) {
      const what = e.outcome === 'approved-new-skill' ? 'new skill'
        : e.outcome === 'applied-code-fix' ? `code fix to \`${e.targetSkill}\``
        : `fix to \`${e.targetSkill}\``;
      lines.push(`- \`${e.name}\` (${e.sourceType}) — ${what}${riskFlagSuffix(e)}${e.detail ? `: ${e.detail}` : ''}`);
      lines.push(`  ↳ ${e.reason}`);
      lines.push('  ↳ audit: self-improver-audit.jsonl');
    }
    lines.push('');
  }

  if (codeFixReverted.length > 0) {
    lines.push(`*Code fixes reverted (${codeFixReverted.length})* — attempted, failed verification, restored`);
    for (const e of codeFixReverted) {
      lines.push(`- \`${e.name}\` — targeted \`${e.targetSkill}\`${riskFlagSuffix(e)}${e.detail ? `: ${e.detail}` : ''}`);
      lines.push(`  ↳ ${e.reason}`);
      lines.push('  ↳ audit: self-improver-audit.jsonl');
    }
    lines.push('');
  }

  if (codeFixSkipped.length > 0) {
    lines.push(`*Code fixes skipped (${codeFixSkipped.length})*`);
    for (const e of codeFixSkipped) {
      // outcome suffix like 'dirty-worktree' / 'limit-reached' → human words
      const why = e.outcome.slice('code-fix-skipped-'.length).replace(/-/g, ' ');
      lines.push(`- \`${e.name}\` — ${why}${e.detail ? `: ${e.detail}` : ''}`);
    }
    lines.push('');
  }

  if (pending.length > 0) {
    lines.push(`*Pending — failed autonomous validation (${pending.length})* — run \`pa drafts\` to inspect`);
    for (const e of pending) {
      const what = e.targetSkill ? `proposed fix for \`${e.targetSkill}\`` : 'proposed new skill';
      lines.push(`- \`${e.name}\` (${e.sourceType}) — ${what}${riskFlagSuffix(e)}`);
      lines.push(`  ↳ ${e.reason}`);
    }
    lines.push('');
  }

  if (autoRejected.length > 0) {
    lines.push(`*Auto-rejected — cmd-based target (${autoRejected.length})*`);
    for (const e of autoRejected) {
      lines.push(`- \`${e.name}\` (${e.sourceType}) — targets \`${e.targetSkill}\`, a cmd-based skill (prompt fixes are no-ops for it)`);
      lines.push(`  ↳ ${e.reason}`);
    }
    lines.push('');
  }

  if (skipped.length > 0) {
    lines.push(`*Skipped (${skipped.length})*`);
    for (const e of skipped) {
      const why = e.outcome === 'skipped-duplicate-pending'
        ? `duplicate pending draft already exists for \`${e.targetSkill}\``
        : `\`${e.targetSkill}\` was changed within the last 3 days, observing`;
      lines.push(`- \`${e.name}\` — ${why}`);
    }
    lines.push('');
  }

  if (blocked.length > 0) {
    lines.push(`*Blocked — protected skill (${blocked.length})*`);
    for (const e of blocked) {
      lines.push(`- \`${e.name}\` (${e.sourceType}) — targets the protected \`${e.targetSkill ?? e.name}\``);
      lines.push(`  ↳ ${e.reason}`);
    }
    lines.push('');
  }

  // Widened alongside the orchestrator overrule above (2026-09-28): a detector error, an
  // unsent-alert line or a backlog filing is real content — "Nothing to report" must never
  // render in the same report as one of those lines (self-contradictory otherwise).
  const hasSystemicContent = !!systemic && (
    systemic.items.length > 0 || systemic.minor.length > 0 || systemic.unsent.length > 0
    || systemic.detectorIssues.length > 0 || systemic.filed.length > 0
  );
  if (entries.length === 0 && rollbackLines.length === 0 && !hasSystemicContent) {
    lines.push('Nothing to report — no qualifying patterns, no rollbacks.');
  }

  return lines.join('\n');
}

// --- HITL card sends (WP-P1, 2026-08-24, the buttons-program spec §WP-P1; keyboards
// dropped kbtn WP-4, 2026-11-18 — the notify cards themselves stay) ---
//
// Two ADDITIONAL per-item sends appended after the one nightly report notifyUser above (spec
// correction 14) — the report itself never changes. Both loops in the spec are combined here
// into one pure selector (`selectHitlMessages`) plus one send loop in main(), sharing a single
// 10-message-per-run budget ("Cap at 10 messages per run" — spec §WP-P1 step 3 states the cap
// under the shared "both loops" bullet, not per loop).
const HIGH_RISK_FLAGS = new Set(['critical-skill', 'declares-secrets']);

/** entries eligible for the risk-flagged-applied-change card: APPLIED outcomes carrying a
 *  high-risk flag AND a known audit-record ts (spec correction 14 step 1 — an entry with no ts
 *  is skipped, never sent with an invented id). */
function isRiskFlaggedApplied(e: ReportEntry): boolean {
  return (
    (e.outcome === 'applied-fix' || e.outcome === 'approved-new-skill' || e.outcome === 'applied-code-fix') &&
    !!e.ts &&
    !!e.riskFlags?.some((f) => HIGH_RISK_FLAGS.has(f))
  );
}

// SPEC CORRECTION (not in the FIXED spec's corrections list — found while implementing WP-P1):
// §WP-P1 step 2 says `outcome === 'validation-failed'`, but ReportEntry's real outcome union
// (this file, above) has no such value — the actual value written by gateAndApprove for a
// draft parked by failed validation is 'validation-failed-pending' (used consistently at every
// call site, e.g. the `pending` filter in buildReport just above). 'validation-failed' would
// fail to typecheck (TS2367, no overlap) and noEmitOnError would fail the build. Implemented
// against the real value; flagged here for the spec to be corrected upstream.
// kbtn WP-4: the dr: keyboard is gone, but the name-validity gate stays — a pending
// draft must still carry a callback-safe name before it pages the operator (same
// charset the deleted keyboard's builder enforced: /^[A-Za-z0-9_-]{1,40}$/).
const PENDING_DRAFT_NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
function isPendingDraft(e: ReportEntry): boolean {
  return e.outcome === 'validation-failed-pending' && PENDING_DRAFT_NAME_RE.test(e.name);
}

export interface HitlMessage {
  kind: 'risk-flagged' | 'pending-draft';
  entry: ReportEntry;
}

export interface HitlSelection {
  messages: HitlMessage[];
  /** How many qualified before the cap was applied — used to log an honest "N more eligible"
   *  line rather than silently dropping them. */
  totalEligible: number;
}

export const HITL_MESSAGE_CAP = 10;

/** Pure. Risk-flagged applied changes are selected before pending drafts (matching the spec's
 *  step 1-then-step-2 ordering), then both are capped together at HITL_MESSAGE_CAP. */
export function selectHitlMessages(entries: ReportEntry[]): HitlSelection {
  const riskFlagged = entries.filter(isRiskFlaggedApplied);
  const pendingDrafts = entries.filter(isPendingDraft);
  const all: HitlMessage[] = [
    ...riskFlagged.map((entry) => ({ kind: 'risk-flagged' as const, entry })),
    ...pendingDrafts.map((entry) => ({ kind: 'pending-draft' as const, entry })),
  ];
  return { messages: all.slice(0, HITL_MESSAGE_CAP), totalEligible: all.length };
}

/** Sends the per-item HITL card messages selected by selectHitlMessages. Each send is
 *  independently wrapped so one failure logs and continues — this must never abort or throw,
 *  since it runs after the nightly report has already been sent (spec step 3). */
async function sendHitlMessages(entries: ReportEntry[]): Promise<void> {
  const selection = selectHitlMessages(entries);
  if (selection.totalEligible > selection.messages.length) {
    console.log(`[self-improver] HITL send cap reached: ${selection.totalEligible} eligible, sending ${selection.messages.length} (cap ${HITL_MESSAGE_CAP})`);
  }

  for (const msg of selection.messages) {
    const e = msg.entry;
    try {
      if (msg.kind === 'risk-flagged') {
        const body = `Target: ${e.targetSkill ?? e.name}\nRisk flags: ${(e.riskFlags ?? []).join(', ')}\nReason: ${e.reason}`;
        await notifyUser(`Risk-flagged change applied: ${e.name}`, body, {
          topic: await getReportTopic(),
          severity: 'warn',
          dedupKey: `hitl-applied-${e.ts}`,
          dedupWindowMs: 24 * 3_600_000,
          escalate: false,
        });
      } else {
        const body = `Reason: ${e.reason}\n\nTyped fallback: \`pa approve ${e.name}\` / \`pa reject ${e.name}\``;
        await notifyUser(`Draft pending review: ${e.name}`, body, {
          topic: await getReportTopic(),
          dedupKey: `hitl-draft-${e.name}`,
          dedupWindowMs: 7 * 86_400_000,
          escalate: false,
        });
      }
    } catch (err: any) {
      console.error(`[self-improver] HITL send failed for ${msg.kind} '${e.name}': ${err?.stack || err}`);
    }
  }
}

// --- WP-D2 B.4/B.5 (2026-09-02, the topic-handover WAVE2 spec §3.4):
// per-family Operator-action / Alert-hygiene notify cards, additional to the nightly
// report — these cards are themselves the card-door decision surface. Muting is the
// typed `pa fix <family> --note "..."` CLI (writes the fix-record). Same
// pure-selector + send-loop split as selectHitlMessages above: never abort the nightly run.

const FAMILY_MESSAGE_CAP = 3;

export type FamilyMessageSection = 'operator-action' | 'alert-hygiene';

export interface FamilyMessage {
  section: FamilyMessageSection;
  family: CensusFamily;
  ageDays: number;
  /** Set for a systemic family whose RCA diagnosed fix_class 'operator' — an actionable
   *  root cause a human needs to act on (2026-09-28, the systemic-failure spec §5.8 item 6). */
  diagnosis?: string;
}

/** Pure. Operator-action families first (newest first), then alert-hygiene (newest first);
 *  each section capped at FAMILY_MESSAGE_CAP; suppressed families never selected (they are
 *  absent from the report's own census sections too). `operatorFamilies` (2026-09-28, the
 *  systemic-failure spec §5.8 item 6) adds unsuppressed systemic families whose RCA diagnosed
 *  fix_class 'operator' to the operator-action group, keyed by family -> diagnosis. */
export function selectFamilyMessages(census: AlertCensus | undefined, operatorFamilies?: Map<string, string>): FamilyMessage[] {
  if (!census) return [];
  const nowMs = Date.parse(census.generatedAt);
  const ageDaysOf = (f: CensusFamily): number =>
    Math.max(0, Math.round((nowMs - Date.parse(f.firstSeen)) / 86_400_000));
  const newestFirst = (a: CensusFamily, b: CensusFamily): number =>
    Date.parse(b.firstSeen) - Date.parse(a.firstSeen);
  const toMessage = (section: FamilyMessageSection) => (f: CensusFamily): FamilyMessage => ({
    section,
    family: f,
    ageDays: ageDaysOf(f),
    diagnosis: operatorFamilies?.get(f.family),
  });
  const humanGated = census.families.filter((f) => f.classification === 'human-gated' && !f.suppressedBy);
  const systemicOperator = operatorFamilies
    ? census.families.filter((f) => f.classification === 'systemic' && !f.suppressedBy && operatorFamilies.has(f.family))
    : [];
  const operatorAction = [...humanGated, ...systemicOperator]
    .sort(newestFirst)
    .slice(0, FAMILY_MESSAGE_CAP)
    .map(toMessage('operator-action'));
  const hygiene = census.families
    .filter((f) => f.classification === 'repeat-unchanged' && !f.suppressedBy)
    .sort(newestFirst)
    .slice(0, FAMILY_MESSAGE_CAP)
    .map(toMessage('alert-hygiene'));
  return [...operatorAction, ...hygiene];
}

/** Pure. The per-family message body — age, owner, and the reason (last error, else a
 *  body sample), mirroring the report's census lines, plus the typed fallback. */
export function buildFamilyMessageBody(msg: FamilyMessage): string {
  const f = msg.family;
  const err = f.ownerStatus?.lastError ?? f.bodySample ?? '';
  const lines = [
    `Family: \`${f.family}\` — ${msg.ageDays}d old (first seen ${f.firstSeen.slice(0, 10)})`,
    `Owner: ${f.owner ?? 'unknown'} (${f.ownerKind}${f.ownerStatus?.status ? `, ${f.ownerStatus.status}` : ''})`,
  ];
  if (msg.diagnosis) lines.push(`Diagnosis: ${msg.diagnosis.slice(0, 200)}`);
  if (err) lines.push(`Last error: ${err.slice(0, 200)}`);
  if (f.regressedAfterFix) lines.push(`⚠ Recurred after fix ${f.fixedAt ?? ''}`.trimEnd());
  lines.push('', `Mute with \`pa fix ${f.family} --note "..."\` (writes a fix-record).`);
  return lines.join('\n');
}

/** Sends the per-family messages selected by selectFamilyMessages. Same never-abort
 *  discipline as sendHitlMessages — each send is individually try/caught, and this runs
 *  after the nightly report has already been delivered. */
async function sendFamilyActionMessages(census: AlertCensus | undefined, operatorFamilies?: Map<string, string>): Promise<void> {
  for (const msg of selectFamilyMessages(census, operatorFamilies)) {
    const f = msg.family;
    try {
      const title = msg.section === 'alert-hygiene' ? `Alert hygiene: ${f.family}` : `Operator action: ${f.family}`;
      await notifyUser(title, buildFamilyMessageBody(msg), {
        topic: await getReportTopic(),
        severity: msg.section === 'alert-hygiene' ? 'info' : 'warn',
        dedupKey: `hitl-family-${msg.section}-${f.family}`,
        dedupWindowMs: 24 * 3_600_000,
        escalate: false,
      });
    } catch (err: any) {
      console.error(`[self-improver] family send failed for ${msg.section} '${f.family}': ${err?.stack || err}`);
    }
  }
}

/** Injectable deps for one nightly run: the run body, defaulted to the production
 *  implementation. */
export interface SelfImproverRunDeps {
  runBodyFn?: () => Promise<void>;
}

/**
 * One nightly run: the body (everything this file's header lists as steps 1–5). It can
 * neither throw extra errors nor change the run's exit status beyond the body's own.
 *
 * Since the pushcad wave (2026-11-18) the run performs NO push of its own — local
 * commits ride the nightly `end-of-day-commit` job's push arm, which is the only
 * scheduled pusher (operator directive 2026-11-12).
 */
export async function runSelfImprover(deps: SelfImproverRunDeps = {}): Promise<void> {
  const runBodyFn = deps.runBodyFn ?? nightlyRun;
  try {
    await runBodyFn();
  } finally {
    // No end-of-run action: the push retired with the pushcad wave (2026-11-18).
  }
}

async function nightlyRun() {
  // 2026-09-28 (the systemic-failure spec §5.8 item 1): the detector window is gap-free
  // since the last SUCCESSFULLY SENT nightly report (§2.2), clamped [windowHours,
  // maxCatchupHours] — read BEFORE the census build so buildAlertCensus can clamp the
  // detector window inside its own 7-day notify window. A config-load failure degrades to
  // the default systemic config (detectors still run, just without operator overrides).
  const loadedConfig = await loadConfig().catch(() => undefined);
  const systemicCfg = resolveSystemicConfig(loadedConfig?.self_improver?.systemic);
  const { state: systemicStateBefore } = await readSystemicState(paHome());
  const detectorWindow = computeDetectorWindow(Date.now(), systemicStateBefore.lastWindowUntil, systemicCfg);

  // In-process build (2026-08-23) — keeps this loop independent of the alert-census
  // maintenance job's own schedule; that job's ~/.pa/alert-census.json is for the weekly
  // digest, not for this. Never let a census build failure abort the whole nightly run.
  let censusError: string | undefined;
  // 7 days, NOT ANALYSIS_DAYS: the alert-census maintenance job and weekly_digest.py's
  // "Alerts (7d)" section use a 7-day window; a 14-day copy here would let the same family
  // classify differently in the nightly report vs the digest (wave verifier, 2026-08-23).
  const shadowPath = loadedConfig?.model_router?.shadow_path;
  const census = await buildAlertCensus({
    days: 7,
    detectorWindow,
    systemic: systemicCfg,
    ...(shadowPath ? { shadowPath } : {}),
  }).catch((err) => {
    censusError = String(err?.message ?? err);
    return undefined;
  });

  const rollbackLines = await rollback({ census });
  const staleCount = await sweepStaleDrafts();
  const purgedCount = await cleanRejected();

  // AI-197: task-lane activity (the topic-event log) as the fifth analyzer input —
  // same never-abort discipline as the census above: a read or trace-join failure
  // degrades to an unrendered prompt section / no report line, never a failed run.
  const taskLane = await readTaskLaneActivity({ days: ANALYSIS_DAYS }).then((a) => enrichTaskLaneActivity(a, lookupTraceByTaskRef)).catch(() => undefined);

  // Systemic-failure stage, PRE-gate half (2026-09-28, the systemic-failure spec §5.8): RCA
  // over unsuppressed systemic families feeds censusProposals' subsystem code-fix branch.
  // Never allowed to abort the run — a failure here just means no systemic proposals this
  // run, but (coordinator follow-up, 2026-09-28) it must NOT go invisible: a thrown
  // prepareSystemicStage/completeSystemicStage degrades to a `systemicStageFailureSection`
  // instead of `undefined`, so the nightly report still carries a "Detector issues:" line
  // naming the failed stage — the same silent-failure class this wave exists to kill.
  const repoRoot = await selfImproverRepoRoot();
  let systemicSection: SystemicReportSection | undefined;
  const prepared = census
    ? await prepareSystemicStage(census, { paHome: paHome(), repoRoot, nowMs: Date.now(), config: systemicCfg }).catch((err) => {
        console.error(`[self-improver] prepareSystemicStage failed: ${err?.stack || err}`);
        systemicSection = systemicStageFailureSection('prepareSystemicStage', err, census, Date.now());
        return undefined;
      })
    : undefined;

  const { toGate, skipped } = await generateProposals(census, taskLane, prepared?.proposalInput);
  const gateEntries = await gateAndApprove(toGate, {
    regenerateProposalFn: regenerateProposal,
    reportOnlyPaths: systemicCfg.reportOnlyPaths,
  });
  const entries = [...skipped, ...gateEntries];

  // Systemic-failure stage, POST-gate half: filing + the report section, now that
  // gateEntries records which systemic families got a code fix this run. Only runs when
  // prepareSystemicStage succeeded (`prepared` set) — a prepare-stage failure already left
  // `systemicSection` holding its own failure section above, which this step must not clobber.
  if (prepared && census) {
    systemicSection = await completeSystemicStage(census, prepared, entries, { paHome: paHome(), repoRoot, nowMs: Date.now(), config: systemicCfg }).catch((err) => {
      console.error(`[self-improver] completeSystemicStage failed: ${err?.stack || err}`);
      return systemicStageFailureSection('completeSystemicStage', err, census, Date.now());
    });
  }

  const report = buildReport(rollbackLines, entries, staleCount, purgedCount, census, censusError, formatTaskLaneReportLine(taskLane), systemicSection);

  // Approval wave (2026-09-28, WP-3): open the nightly review conversation BEFORE the report
  // is delivered, so the report can carry the review pointer line (C-9) and the per-item /
  // per-family HITL card sends are suppressed while a review is open. The opener never throws and
  // is inert until WP-3R registers the job — a failure here degrades to a skip line, never an
  // aborted run.
  let review: OpenNightlyReviewResult | undefined;
  try {
    review = await openNightlyReview({ config: loadedConfig, census, prepared, nowMs: Date.now() });
  } catch (err) {
    console.error(`[self-improver] openNightlyReview failed: ${err instanceof Error ? err.stack : String(err)}`);
  }
  const finalReport = composeNightlyReport(report, review);

  // Local visibility only (captured in this run's own .log file) — NOT what gets delivered
  // to the operator. See the file header for why: the skill has no operator_output — the
  // review delivers through its own notifyUser path, precisely so this and every other
  // console.log/log() call in this process's dependency tree never gets
  // auto-forwarded as the "report."
  console.log(finalReport);

  const result = await notifyUser('Self-Improvement Loop — Nightly Report', finalReport, {
    topic: await getReportTopic(),
    severity: 'info',
  });
  if (!result.sent) {
    console.error(`[self-improver] Report notification was not sent (suppressed=${result.suppressed}) — see local log above for the report content.`);
  }

  // Advance the detector window's watermark ONLY after a successfully sent report (§2.2) —
  // a failed send re-covers this window on the next run. Best-effort: a failure here just
  // means the next run's window is wider (clamped to maxCatchupHours), never lost.
  if (result.sent && census?.detectorWindow) {
    await commitSystemicWindow(paHome(), census.detectorWindow.until).catch((err) => {
      console.error(`[self-improver] commitSystemicWindow failed: ${err?.stack || err}`);
    });
  }

  // WP-P1 (2026-08-24): per-item HITL card sends, additional to the report above (spec
  // correction 14) — never allowed to abort the nightly run (each send is individually
  // try/caught inside sendHitlMessages). Approval wave (WP-3): suppressed while a review
  // conversation is open for tonight — the review card is the one interactive surface.
  // kbtn WP-4 (2026-11-18): the per-item and per-family keyboards are gone — these sends
  // carry notify cards only; muting is the typed `pa fix` CLI. operatorFamilies (2026-09-28)
  // adds systemic families whose RCA diagnosed fix_class 'operator' to the operator-action group.
  if (shouldSendTelegramKeyboards(review)) {
    await sendHitlMessages(entries);
    await sendFamilyActionMessages(census, prepared?.operatorFamilies);
  }
}

// Guard so importing this module (e.g. from a test file, to unit-test buildReport/ReportEntry)
// doesn't actually run the whole nightly loop as a side effect of the import — only run when
// this file is executed directly, as `node dist/src/self-improver.js` (what the skill's cmd does).
if (require.main === module) {
  // This entry is its own process host, and the nightly review loads the voice-inbox ledger beside
  // pa's: bind one SQLite driver, as the pa CLI does, so both share it (see lib/sqlite-driver.ts).
  try {
    bindSqliteDriver();
  } catch (err) {
    process.stderr.write(`[self-improver] sqlite driver not bound, continuing with pa's own copy: ${err instanceof Error ? err.message : String(err)}\n`);
  }
  runSelfImprover().catch((err) => {
    console.error(`[self-improver] Fatal error: ${err?.stack || err}`);
    process.exitCode = 1;
  });
}
