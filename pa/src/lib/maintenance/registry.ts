import type { MaintenanceHost, MaintenanceJob } from './types.js';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from '../../paths.js';
import { dictationDir, dictationRoot, readDictationRecord } from '../dictation-records.js';
import { orphanWorkerReapJob } from './jobs/orphan-worker-reap.js';
import { modelSlotReapJob } from './jobs/model-slot-reap.js';
import { blackboardPurgeJob } from './jobs/blackboard-purge.js';
import { stalenessCheckJob } from './jobs/staleness-check.js';
import { skillLogRotateJob } from './jobs/skill-log-rotate.js';
import { archivePruneJob } from './jobs/archive-prune.js';
import { alertStateGcJob } from './jobs/alert-state-gc.js';
import { weeklyLearnJob } from './jobs/weekly-learn.js';
import { sessionGcJob } from './jobs/session-gc.js';
import { voiceAttachmentGcJob } from './jobs/voice-attachment-gc.js';
import { workerTeeGcJob } from './jobs/worker-tee-gc.js';
import { sessionCopiesGcJob } from './jobs/session-copies-gc.js';
import { reservationGcJob } from './jobs/reservation-gc.js';
import { observationsPruneJob } from './jobs/observations-prune.js';
import { restoreDrillJob } from './jobs/restore-drill.js';
import { alertCensusJob } from './jobs/alert-census.js';
import { clobberSentinelJob } from './jobs/clobber-sentinel.js';
import { redteamRecurringJob } from './jobs/redteam-recurring.js';
import { dictationAppProfileReviewJob } from './jobs/dictation-app-profile-review.js';
import { reviewConflictButtonsJob } from './jobs/review-conflict-buttons.js';
import { recallIndexJob } from './jobs/recall-index.js';
import { skillEngagementAuditJob } from './jobs/skill-engagement-audit.js';
import { sharedTmpSweepJob } from './jobs/shared-tmp-sweep.js';
import { watchJobsRunnerJob } from './jobs/watch-jobs-runner.js';
import { workerEditAuditSweepJob } from './jobs/worker-edit-audit-sweep.js';
import { dailyReconJob } from './jobs/daily-recon.js';
import { orphanLedgerPruneJob } from './jobs/orphan-ledger-prune.js';
import { cDiskFloorWatchdogJob } from './jobs/c-disk-floor-watchdog.js';
import { orphanEditWatchJob } from './jobs/orphan-edit-watch.js';
import { voiceInboxFallbackJob } from './jobs/voice-inbox-fallback.js';
import { authAnswerReapJob } from './jobs/auth-answer-reap.js';
import { nonpagedPoolWatchJob } from './jobs/nonpaged-pool-watch.js';
import { backlogFragmentsDrainJob } from './jobs/backlog-fragments-drain.js';
import { busDrainJob } from './jobs/bus-drain.js';
import { busDeliverJob } from './jobs/bus-deliver.js';
import { busPruneJob } from './jobs/bus-prune.js';
import { busIngestJob } from './jobs/bus-ingest.js';
import { modelRouterCooldownNormalizeJob } from './jobs/model-router-cooldown-normalize.js';
import { rateLimitInterpreterJob } from './jobs/rate-limit-interpreter.js';
import { cooldownRecoveryProbeJob } from './jobs/cooldown-recovery-probe.js';
import { integrationsHealthJob } from './jobs/integrations-health.js';
import { endOfDayCommitJob } from './jobs/end-of-day-commit.js';
import { selfImproverReviewJob } from './jobs/self-improver-review.js';
import { quotaPollJob } from './jobs/quota-poll.js';
import { quotaSourceDriftJob } from './jobs/quota-source-drift.js';
import { routingPolicyCycleJob } from './jobs/routing-policy-cycle.js';
import { routingPolicyAuditJob } from './jobs/routing-policy-audit.js';
import { modelProfileRecalibrateJob } from './jobs/model-profile-recalibrate.js';
import { modelProfileResearchJob } from './jobs/model-profile-research.js';
import { modelArrivalAutopilotJob } from './jobs/model-arrival-autopilot.js';
import { cliModelCatalogJob } from './jobs/cli-model-catalog.js';
import { selfImproverMonthlyDigestJob } from './jobs/self-improver-monthly-digest.js';
import { laneProgressWatchJob } from './jobs/lane-progress-watch.js';
import { reminderResumeDrainJob } from './jobs/reminder-resume-drain.js';
import { conditionResumeWatchJob } from './jobs/condition-resume-watch.js';
import { laneSilenceWatchdogJob } from './jobs/lane-silence-watchdog.js';
import { remindersLivenessJob } from './jobs/reminders-liveness.js';
import { threadBrainTurnsJob } from './jobs/thread-brain-turns.js';
import { asyncEscalationRouterJob } from './jobs/async-escalation-router.js';
import { orchestrationTurnCloseJob } from './jobs/orchestration-turn-close.js';
import { deliveryDlqRetentionJob } from './jobs/delivery-dlq-retention.js';
import { asyncWorkReconcilerJob } from './jobs/async-work-reconciler.js';
import { pushFlowResumeJob } from './jobs/push-flow-resume.js';
import { nameCorpusRefreshJob } from './jobs/name-corpus-refresh.js';
import { knowledgePublishJob } from './jobs/knowledge-publish.js';
import { inboxIdleRestartJob } from './jobs/inbox-idle-restart.js';
import { releaseNightlyJob } from './jobs/release-nightly.js';
import { flowWatchJob } from './jobs/flow-watch.js';
import { flowPullbackJob } from './jobs/flow-pullback.js';
import { flowExchangeJob } from './jobs/flow-exchange.js';

/** Dictation retention window (dictation-bubble WP-2, 2026-11-02). */
export const DICTATION_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Delete `<PA_HOME>/voice-inbox/dictation/<id>/` dirs whose record.json is
 *  TERMINAL (`done`/`failed`) and older than the retention window. Age comes
 *  from the record's own `updated_at` (the terminal transition) against FRESH
 *  wall clock — never a directory mtime and never a fixture-pinned absolute.
 *  A record that cannot be read, parsed, or that is still pending/transcribing
 *  is KEPT: the prune never guesses about a record it does not understand. */
export async function pruneCompletedDictations(
  now: number,
  retentionMs: number = DICTATION_RETENTION_MS
): Promise<number> {
  const root = dictationRoot();
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return 0; // no dictations ever recorded on this install
  }
  const cutoff = now - retentionMs;
  let deleted = 0;
  for (const id of entries) {
    const dir = dictationDir(root, id);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue; // vanished between readdir and stat
    }
    const rec = readDictationRecord(root, id);
    if (rec === undefined) continue; // unreadable / wrong shape — fail closed
    if (rec.state !== 'done' && rec.state !== 'failed') continue; // still live
    const terminalAt = Date.parse(rec.updated_at);
    if (Number.isNaN(terminalAt) || terminalAt >= cutoff) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      deleted += 1;
    } catch {
      /* locked or already gone — the next pass retries */
    }
  }
  return deleted;
}

/** Dictation is not a task (SPEC §2 D1): the record dir is the whole object,
 *  so deleting the dir IS the full cleanup — there is no second store, no
 *  ledger row and no queue entry to keep in step. */
const dictationPruneJob: MaintenanceJob = {
  name: 'dictation-prune',
  host: 'pa',
  everyMs: 86_400_000,
  description:
    'Daily: delete dictation state dirs (~/.pa/voice-inbox/dictation/<id>/) whose record.json is ' +
    'terminal (done/failed) and older than 24 h. Pending and transcribing records are never touched.',
  destructive: true,
  shedWhenDegraded: true,
  targets: [
    {
      resolve: () => join(paHome(), 'voice-inbox'),
      match: /^dictation\/[0-9a-f-]+$/,
      maxAgeMs: DICTATION_RETENTION_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence:
        "PA's own dictation state dirs (~/.pa/voice-inbox/files/dictation/<id>/record.json + audio<ext>), " +
        'written by the voice-inbox server and completed by the pa transcription drain. A finished ' +
        'dictation is a debug-only object once the phone has read its text, and nothing else prunes ' +
        'them, so without this job every utterance leaks a dir and its clip forever. Dated evidence: ' +
        'dictation-bubble wave SPEC §2 D1 (2026-11-02), AI-100 destructive-job rule.',
      note:
        'Selection is per-DIRECTORY and ages on the record\'s own terminal updated_at against fresh ' +
        'wall clock, never a directory mtime. The match pattern is deliberately fail-closed against ' +
        'the PA_HOME-relative shape (dictation/<id>) so no sibling of the dictation root can ever be ' +
        'selected; the dry-run previewer readdirs one level, so it reports 0 candidates here — the ' +
        "job's own run() walk is the authority. Non-terminal, unreadable and wrong-shape records are " +
        'KEPT, even when aged.',
    },
  ],
  async run(ctx) {
    return { touched: await pruneCompletedDictations(ctx.now) };
  },
};

/** THE single declared table. Every declared maintenance job across pa and bot hosts
 *  lives under this array — that is the point of the construct. */
export const MAINTENANCE_JOBS: readonly MaintenanceJob[] = [
  // pa-host jobs
  orphanWorkerReapJob,
  modelSlotReapJob,
  blackboardPurgeJob,
  stalenessCheckJob,
  skillLogRotateJob,
  archivePruneJob,
  alertStateGcJob,
  weeklyLearnJob,
  sessionGcJob,
  voiceAttachmentGcJob,
  workerTeeGcJob,
  sessionCopiesGcJob,
  reservationGcJob,
  observationsPruneJob,
  restoreDrillJob,
  alertCensusJob,
  clobberSentinelJob,
  redteamRecurringJob,
  reviewConflictButtonsJob,
  recallIndexJob,
  skillEngagementAuditJob,
  sharedTmpSweepJob,
  watchJobsRunnerJob,
  workerEditAuditSweepJob,
  dailyReconJob,
  orphanLedgerPruneJob,
  cDiskFloorWatchdogJob,
  orphanEditWatchJob,
  voiceInboxFallbackJob,
  reminderResumeDrainJob,
  conditionResumeWatchJob,
  authAnswerReapJob,
  nonpagedPoolWatchJob,
  backlogFragmentsDrainJob,
  busDrainJob,
  busDeliverJob,
  busPruneJob,
  busIngestJob,
  modelRouterCooldownNormalizeJob,
  rateLimitInterpreterJob,
  cooldownRecoveryProbeJob,
  integrationsHealthJob,
  endOfDayCommitJob,
  selfImproverReviewJob,
  quotaPollJob,
  quotaSourceDriftJob,
  routingPolicyCycleJob,
  routingPolicyAuditJob,
  modelProfileRecalibrateJob,
  modelProfileResearchJob,
  modelArrivalAutopilotJob,
  cliModelCatalogJob,
  selfImproverMonthlyDigestJob,
   laneProgressWatchJob,
    laneSilenceWatchdogJob,
    remindersLivenessJob,
    threadBrainTurnsJob,
    asyncEscalationRouterJob,
    orchestrationTurnCloseJob,
    deliveryDlqRetentionJob,
    asyncWorkReconcilerJob,
    pushFlowResumeJob,
    dictationAppProfileReviewJob,
    dictationPruneJob,
    nameCorpusRefreshJob,
    knowledgePublishJob,
    inboxIdleRestartJob,
    releaseNightlyJob,
    flowWatchJob,
    flowPullbackJob,
    flowExchangeJob,
];

export function jobsForHost(host: MaintenanceHost): MaintenanceJob[] {
  return MAINTENANCE_JOBS.filter((j) => j.host === host);
}

export function findJob(name: string): MaintenanceJob | undefined {
  return MAINTENANCE_JOBS.find((j) => j.name === name);
}
