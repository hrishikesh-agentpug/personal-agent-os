/**
 * self-improver-review — the nightly review conversation's consumer job
 * (2026-09-28 approval wave, WP-3; registered by WP-3R).
 *
 * The opener (`lib/self-improver-review.ts`) opens ONE app conversation per
 * night carrying the decidable items as a single `form` ask. This job applies
 * the operator's answers item by item, writing a store receipt BEFORE the next
 * item's effect (a crash mid-apply resumes safely: the receipt is the record),
 * then completes the decision task with a plain outcome card.
 *
 * Invariants:
 *  - The consumer only completes a task that is still `running` with NULL
 *    `routed_to` and NULL `worker_dispatch_id` — an operator reroute closes the
 *    review without effects (C-6), never completes a moved task.
 *  - A request that is `cancelled`/`expired` closes the review with the
 *    withdrawn text and NO effects; the items come back tomorrow.
 *  - The lease is released in a `finally` once the review reaches a terminal
 *    status; a crash leaves it to expire after 10 min (acquireReviewLease
 *    grants when the lease is older than 10 min).
 *
 * The job is `destructive: true` (it mutates the reviews store) with one
 * row-level RetentionTarget on the store file, `shedWhenDegraded: false` (the
 * review IS the product — it is never shed under DEGRADED) and no runWhen
 * gate (the review answer is time-sensitive).
 */
import { join, sep } from 'path';
import { readFile } from 'fs/promises';
import {
  readReviewsStore,
  mutateReviewsStore,
  pruneReviewsStore,
  appendReviewDecision,
  setReviewFields,
  acquireReviewLease,
  releaseReviewLease,
} from '../../self-improver-reviews.js';
import type { ReviewRecord, ReviewDecision, ReviewCloseNote, ReviewStatus } from '../../self-improver-reviews.js';
import {
  choiceForLabel,
  buildOutcomeSummary,
  laterText,
  REVIEW_WITHDRAWN_SUMMARY,
  REVIEW_WITHDRAWN_SHORT,
  REVIEW_UNREADABLE_SUMMARY,
  REVIEW_UNSAFE_SUMMARY,
} from '../../self-improver-review-text.js';
import { loadVoiceInboxModules } from '../../auth/ledger-bridge.js';
import type { VoiceInboxLedgerModules } from '../../auth/ledger-bridge.js';
import { repoRootFromModule } from '../../git-root.js';
import { paHome } from '../../../paths.js';
import type { DecideInput, DecideResult } from '../../self-improver-decisions.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

/** The decision module's function signature (the value is dynamic-imported). */
type DecideItemFn = (input: DecideInput) => Promise<DecideResult>;

const DAY_MS = 24 * 60 * 60 * 1000;

export const selfImproverReviewJob: MaintenanceJob = {
  name: 'self-improver-review',
  host: 'pa',
  everyMs: 60_000,
  description:
    'Apply the nightly review conversation\'s answered forms item by item (receipt before the next item), then complete the decision task with a plain outcome card. Closes cancelled/expired reviews without effects.',
  destructive: true,
  shedWhenDegraded: false,
  targets: [
    {
      resolve: () => join(paHome(), 'self-improver-reviews.json'),
      match: /self-improver-reviews\.json$/,
      maxAgeMs: 30 * DAY_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence: 'reviews store retention backstop, self-improver approval wave 2026-09-28 (AI-100); the consumer prunes reviews/grants at 30 days itself — this target only reaps an orphaned store file when no consumer runs',
    },
  ],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runReviewConsumer(ctx);
  },
};

// ---------------------------------------------------------------------------
// Injectable dependencies (tests inject fakes; production uses the defaults)
// ---------------------------------------------------------------------------

export interface ReviewConsumerDeps {
  readReviewsStoreFn?: typeof readReviewsStore;
  mutateReviewsStoreFn?: typeof mutateReviewsStore;
  pruneReviewsStoreFn?: typeof pruneReviewsStore;
  appendReviewDecisionFn?: typeof appendReviewDecision;
  setReviewFieldsFn?: typeof setReviewFields;
  acquireReviewLeaseFn?: typeof acquireReviewLease;
  releaseReviewLeaseFn?: typeof releaseReviewLease;
  loadVoiceInboxModulesFn?: typeof loadVoiceInboxModules;
  repoRootFn?: () => Promise<string>;
  decideItemFn?: DecideItemFn;
  completeTaskFn?: (taskId: string, summary: string, short: string) => Promise<boolean>;
  readFileFn?: typeof readFile;
  nowFn?: () => number;
  pidFn?: () => number;
  paHomeFn?: () => string;
  /** Test seam: throw after this many receipts (crash injection for the
   *  resume test). Undefined in production. */
  crashAfterReceipts?: number;
}

// ---------------------------------------------------------------------------
// Dep getters
// ---------------------------------------------------------------------------

const getReadReviewsStoreFn = (deps: ReviewConsumerDeps) => deps.readReviewsStoreFn ?? readReviewsStore;
const getMutateReviewsStoreFn = (deps: ReviewConsumerDeps) => deps.mutateReviewsStoreFn ?? mutateReviewsStore;
const getPruneReviewsStoreFn = (deps: ReviewConsumerDeps) => deps.pruneReviewsStoreFn ?? pruneReviewsStore;
const getAppendReviewDecisionFn = (deps: ReviewConsumerDeps) => deps.appendReviewDecisionFn ?? appendReviewDecision;
const getSetReviewFieldsFn = (deps: ReviewConsumerDeps) => deps.setReviewFieldsFn ?? setReviewFields;
const getAcquireReviewLeaseFn = (deps: ReviewConsumerDeps) => deps.acquireReviewLeaseFn ?? acquireReviewLease;
const getReleaseReviewLeaseFn = (deps: ReviewConsumerDeps) => deps.releaseReviewLeaseFn ?? releaseReviewLease;
const getLoadModulesFn = (deps: ReviewConsumerDeps) => deps.loadVoiceInboxModulesFn ?? loadVoiceInboxModules;
const getRepoRootFn = (deps: ReviewConsumerDeps) => deps.repoRootFn ?? (() => repoRootFromModule(__filename));
const getCompleteTaskFn = (deps: ReviewConsumerDeps) => deps.completeTaskFn ?? defaultCompleteTask;
const getReadFileFn = (deps: ReviewConsumerDeps) => deps.readFileFn ?? readFile;
const getNowFn = (deps: ReviewConsumerDeps) => deps.nowFn ?? (() => Date.now());
const getPidFn = (deps: ReviewConsumerDeps) => deps.pidFn ?? (() => process.pid);
const getPaHomeFn = (deps: ReviewConsumerDeps) => deps.paHomeFn ?? paHome;

/** task_complete.py --task — the real subprocess path (§3.7 env rules). */
async function defaultCompleteTask(taskId: string, summary: string, short: string, ph: string, tenantId: string): Promise<boolean> {
  const { spawn: spawnFn } = await import('child_process');
  const taskCompletePath = join(await repoRootFromModule(__filename), 'projects', 'voice-inbox', 'scripts', 'task_complete.py');
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.PA_NOTIFY_DISABLED = '1';
  delete env.PA_WORKER_DISPATCH_ID;
  env.PA_VOICE_INBOX_TENANT = tenantId;
  env.PA_HOME = ph;
  return new Promise<boolean>((resolve) => {
    const child = spawnFn(process.env.PA_PYTHON ?? 'python', [taskCompletePath, '--task', taskId, '--summary', summary, '--short', short], {
      windowsHide: true,
      env,
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

interface RequestRow {
  request_id: string;
  task_id: string;
  tenant_id: string;
  status: string;
  kind: string;
  answer_pointer: string | null;
}

interface ConsumerIo {
  modules: VoiceInboxLedgerModules;
  db: any;
  decideItem: DecideItemFn;
  ph: string;
  nowMs: number;
  pid: number;
  deps: ReviewConsumerDeps;
}

function labelForStep(review: ReviewRecord, step: number): string {
  return review.items.find((it) => it.step === step)?.label ?? `Item ${step}`;
}

/** Close the review with a terminal status + close note, attempting the
 *  completion with the given summary (task_complete.py's own guards do the
 *  refusing when the task moved or the tenant does not match). */
async function closeReview(
  review: ReviewRecord,
  status: ReviewStatus,
  closeNote: ReviewCloseNote,
  summary: string,
  short: string,
  io: ConsumerIo,
): Promise<void> {
  await getCompleteTaskFn(io.deps)(review.task_id, summary, short, io.ph, review.tenant_id);
  await getSetReviewFieldsFn(io.deps)(io.ph, review.date, {
    status,
    close_note: closeNote,
    closed_at: new Date(io.nowMs).toISOString(),
  });
}

/** Apply one review's answered form. Returns true when the review reached a
 *  terminal status (the caller then releases the lease). */
async function processReview(review: ReviewRecord, io: ConsumerIo): Promise<boolean> {
  const { db, modules, ph, nowMs, deps } = io;

  // Index the request by id (the tenant check below is the gate — the lookup
  // itself is un-scoped, same as the opener's withdrawal-sweep read).
  const request = db
    .prepare('SELECT request_id, task_id, tenant_id, status, kind, answer_pointer FROM input_requests WHERE request_id = ?')
    .get(review.request_id) as RequestRow | undefined;
  if (!request) return false; // unindexed — ignored, never force-closed

  // Tenant equality — the review's tenant must match the request's task.
  if (request.tenant_id !== review.tenant_id) {
    await closeReview(review, 'cancelled', 'tenant-mismatch', REVIEW_UNSAFE_SUMMARY, REVIEW_WITHDRAWN_SHORT, io);
    return true;
  }

  if (request.status === 'pending') return false; // not answered yet

  if (request.status === 'cancelled' || request.status === 'expired') {
    // Complete only a still-running task with the closed-unchanged text; the
    // items come back tomorrow. No effects.
    const task = modules.ledger.getTask(db, review.tenant_id, review.task_id);
    if (task && task.state === 'running') {
      await getCompleteTaskFn(deps)(review.task_id, REVIEW_WITHDRAWN_SUMMARY, REVIEW_WITHDRAWN_SHORT, ph, review.tenant_id);
    }
    await getSetReviewFieldsFn(deps)(ph, review.date, {
      status: 'cancelled',
      close_note: request.status === 'cancelled' ? 'request-cancelled' : 'request-expired',
      closed_at: new Date(nowMs).toISOString(),
    });
    return true;
  }

  // status === 'answered' — authorization: the answer path must be under the
  // task's answers dir and named after the request id.
  const answersDir = join(ph, 'voice-inbox', 'answers', review.task_id);
  const pointer = request.answer_pointer ?? '';
  const underAnswersDir = pointer.startsWith(answersDir + sep) || pointer === answersDir;
  const fileNameOk = pointer.endsWith(`${review.request_id}.txt`);
  if (!underAnswersDir || !fileNameOk) {
    await closeReview(review, 'cancelled', 'unreadable-answer', REVIEW_UNREADABLE_SUMMARY, REVIEW_WITHDRAWN_SHORT, io);
    return true;
  }

  // Parse the canonical JSON answer. The producer is voice-inbox's
  // validateInputAnswer (contracts.ts): a form answer persists as
  // `{ steps: {<stepId>: <label>}, files: {...} }` — the step-id → answer
  // map lives under `steps`. (The flat top-level s-keyed map this used to
  // read was never the shipped shape — it predates the forms wave that
  // canonicalized `steps`; every step silently fell back to 'later' and no
  // effect ever fired. Found by the never-green review E2E, 2026-10-31.)
  let answers: Record<string, string>;
  try {
    const raw = await getReadFileFn(deps)(pointer, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('answer is not an object');
    const steps = (parsed as Record<string, unknown>)['steps'];
    if (!steps || typeof steps !== 'object' || Array.isArray(steps)) throw new Error('answer carries no steps map');
    answers = steps as Record<string, string>;
  } catch {
    await closeReview(review, 'cancelled', 'unreadable-answer', REVIEW_UNREADABLE_SUMMARY, REVIEW_WITHDRAWN_SHORT, io);
    return true;
  }

  // Per step in order: a receipt exists ⇒ skip; choiceForLabel; later ⇒ a
  // later receipt; else decideItem → appendReviewDecision BEFORE the next
  // item's effect (the crash-resume seam).
  const decisions: ReviewDecision[] = [...review.decisions];
  const pushDecision = async (decision: ReviewDecision): Promise<void> => {
    decisions.push(decision);
    await getAppendReviewDecisionFn(deps)(ph, review.date, decision);
  };
  for (const item of review.items) {
    if (decisions.some((d) => d.step === item.step)) continue; // receipt exists
    const answer = answers[`s${item.step}`];
    const choice = choiceForLabel(item.kind, answer ?? '');
    const at = new Date(nowMs).toISOString();
    if (choice === 'later') {
      await pushDecision({ step: item.step, choice: 'later', outcome: 'later', text: laterText(item.label, answer), at });
    } else {
      const result = await io.decideItem({
        kind: item.kind,
        key: item.key,
        choice,
        via: 'pwa',
        ref: review.request_id,
        asOf: review.opened_at,
        label: item.label,
        ...(item.code_target ? { codeTarget: item.code_target } : {}),
      });
      await pushDecision({ step: item.step, choice, outcome: result.status, text: result.text, at });
    }
    // Crash-injection seam (tests): the receipt above is already durable, so a
    // throw here simulates a process death mid-apply; the resume run skips
    // the receipted step.
    if (deps.crashAfterReceipts !== undefined && decisions.length >= deps.crashAfterReceipts) {
      throw new Error(`injected crash after ${decisions.length} receipt(s)`);
    }
  }

  // Complete the task only when it is still running with NULL routed_to and
  // NULL worker_dispatch_id — a moved task is never completed (C-6).
  const task = modules.ledger.getTask(db, review.tenant_id, review.task_id);
  const decided = decisions.filter((d) => d.outcome !== 'later');
  const later = decisions.filter((d) => d.outcome === 'later');
  const summary = buildOutcomeSummary(
    decided.map((d) => ({ label: labelForStep(review, d.step), text: d.text })),
    later.map((d) => ({ label: labelForStep(review, d.step) })),
  );
  const short = decisions[0]?.text ?? '';
  const completable = task && task.state === 'running' && task.routed_to === null && task.worker_dispatch_id === null;
  if (completable) {
    await getCompleteTaskFn(deps)(review.task_id, summary, short, ph, review.tenant_id);
    await getSetReviewFieldsFn(deps)(ph, review.date, {
      status: 'closed',
      close_note: 'applied',
      closed_at: new Date(nowMs).toISOString(),
    });
  } else {
    // The decisions stand (receipts + effects), but the task moved under us —
    // the review is terminal in the store; the task is left for the operator.
    await getSetReviewFieldsFn(deps)(ph, review.date, {
      status: 'closed',
      close_note: 'task-moved',
      closed_at: new Date(nowMs).toISOString(),
    });
  }
  return true;
}

/**
 * One consumer pass. Exported separately from the job so tests can inject the
 * deps; the job's run() is a thin wrapper.
 */
export async function runReviewConsumer(ctx: MaintenanceJobContext, deps: ReviewConsumerDeps = {}): Promise<MaintenanceJobResult> {
  const ph = getPaHomeFn(deps)();
  const nowMs = ctx.now;
  const pid = getPidFn(deps)();

  // 1. Read the store — corrupt ⇒ nothing (never overwritten, never closed).
  const { store, corrupt } = await getReadReviewsStoreFn(deps)(ph);
  if (corrupt) return { touched: 0 };

  // 2. Prune (write back only when something was dropped).
  const pruned = getPruneReviewsStoreFn(deps)(store, nowMs);
  const droppedReviews = Object.keys(store.reviews).length - Object.keys(pruned.reviews).length;
  const droppedGrants = store.grants.length - pruned.grants.length;
  const dropped = droppedReviews + droppedGrants;
  if (dropped > 0) {
    await getMutateReviewsStoreFn(deps)(ph, (s) => {
      s.reviews = pruned.reviews;
      s.grants = pruned.grants;
    });
  }

  // 3. Open reviews — none ⇒ return WITHOUT loading the ledger.
  const open = Object.values(pruned.reviews).filter((r) => r.status === 'pending' || r.status === 'applying');
  if (open.length === 0) return { touched: dropped };

  // 4. Load the ledger bridge + the decision module (dynamic import — only
  //    when there is work; keeps the maintenance runner's module-init light).
  let db: any;
  let modules: VoiceInboxLedgerModules;
  try {
    modules = await getLoadModulesFn(deps)(await getRepoRootFn(deps)());
    db = modules.ledger.openLedger(modules.config.ledgerPath());
  } catch {
    return { touched: dropped };
  }
  // The decision module is dynamic-imported (keeps the maintenance runner's
  // module-init light); tests inject decideItemFn instead.
  const decideItem = deps.decideItemFn ?? (await import('../../self-improver-decisions.js')).decideItem;
  const io: ConsumerIo = { modules, db, decideItem, ph, nowMs, pid, deps };

  let touched = dropped;
  try {
    for (const review of open) {
      // Lease — a foreign FRESH lease skips; a stale one (>10 min) is reclaimed.
      const leased = await getAcquireReviewLeaseFn(deps)(ph, review.date, pid, nowMs);
      if (!leased) continue;
      let terminal = false;
      try {
        terminal = await processReview(review, io);
      } finally {
        // Release once the review reaches a terminal status; a crash leaves
        // the lease to expire after 10 min.
        if (terminal) await getReleaseReviewLeaseFn(deps)(ph, review.date, pid).catch(() => {});
      }
      if (terminal) touched++;
    }
  } finally {
    db.close();
  }
  return { touched };
}

