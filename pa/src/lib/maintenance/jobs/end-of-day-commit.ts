import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { loadConfig } from '../../../config.js';
import { checkGitWorkflowAllowed } from '../../git-guard.js';
import {
  gitRemoteUrl,
  isDegenerate,
  resolveGitWorkflowEnabled,
  resolveGitWorkflowCadence,
  resolveTrunkRefs,
} from '../../git-cadence.js';
import { runBrainSweep } from '../../brain-sweep.js';
import { notifyUser } from '../../notify.js';
import { paHome } from '../../../paths.js';
import { blackboard } from '../../../blackboard.js';
import { repoLockKey, resolveRepos, type RepoEntry, type RepoId } from '../../git-repo-set.js';
import type { GitWorkflowConfig } from '../../../types.js';
import type {
  MaintenanceJob,
  MaintenanceJobContext,
  MaintenanceJobResult,
} from '../types.js';

/** Injectable IO for tests (house pattern: IntegrationsHealthDeps). Every
 *  field defaults to the production surface. */
export interface EndOfDayCommitDeps {
  loadConfigFn?: typeof loadConfig;
  gitRemoteUrlFn?: typeof gitRemoteUrl;
  guardFn?: typeof checkGitWorkflowAllowed;
  acquireLockFn?: typeof blackboard.acquireLock;
  releaseLockFn?: typeof blackboard.releaseLock;
  sweepFn?: typeof runBrainSweep;
  notifyFn?: typeof notifyUser;
  /** The DETACHED dispatch seam for step 8's push arm (pushcad 2026-11-18): when
   *  git_workflow.push is on, this job spawns the cadence wrapper
   *  (pa/scripts/push-cadence.mjs), which runs `pa run push` only when
   *  origin/main differs from local HEAD. Tests inject a recording fake;
   *  production defaults to child_process.spawn. */
  spawnFn?: typeof spawn;
  repoRootFn?: () => Promise<string>;
  /** WP-13: replaces the whole repo set (two-root tests). Wins over `repoRootFn`. */
  repoSetFn?: () => Promise<RepoEntry[]>;
}

const LOCK_RESOURCE = 'git-workflow';
const LOCK_AGENT = 'end-of-day-commit';

/** A fresh inFlight flag younger than this is still a live push run (the wrapper's
 *  own hard cap is 4 h); older than this it is stale and tonight proceeds — the
 *  wrapper does the accounting and pages for the prior run. */
const STALE_INFLIGHT_MS = 21_600_000;

/** The pair key the wrapper derives its state/log paths from (push-cadence.mjs
 *  `pairPaths`, spec 2.8): `<repo>.<flow>`. */
function pairOf(id: RepoId, flowName: string): string {
  return `${id}.${flowName}`;
}

/** Tolerant read of the wrapper's per-pair state file
 *  (<PA_HOME>/push-cadence-state.<repo>.<flow>.json; single writer is the
 *  wrapper, this job only reads). Missing/corrupt/malformed fields ⇒ the
 *  version-1 default — fail open, never crash. */
function readPushCadenceState(pair: string): { lastDispatchDay: string; lastDispatchAtMs: number; inFlight: boolean } {
  try {
    const raw = readFileSync(join(paHome(), `push-cadence-state.${pair}.json`), 'utf8');
    const p = JSON.parse(raw) as Record<string, unknown>;
    return {
      lastDispatchDay: typeof p.lastDispatchDay === 'string' ? p.lastDispatchDay : '',
      lastDispatchAtMs:
        typeof p.lastDispatchAtMs === 'number' && Number.isFinite(p.lastDispatchAtMs)
          ? p.lastDispatchAtMs
          : 0,
      inFlight: p.inFlight === true,
    };
  } catch {
    return { lastDispatchDay: '', lastDispatchAtMs: 0, inFlight: false };
  }
}

/** LOCAL date YYYY-MM-DD — the same day string the wrapper stamps as
 *  lastDispatchDay (state schema: pushcad spec §1). */
function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Step 8 — the push arm (pushcad 2026-11-18). Independent of the commit cadence:
 * an operator may run `commit: manual` + `push: true`. When armed, dispatches the
 * cadence wrapper DETACHED (windowsHide, stdio ignored, unref) so the maintenance
 * lane never blocks on the 1–3 h push+CI run; the wrapper holds no lock of its own
 * (`pa run push` acquires skill-exclusive:git-workflow through `pa run`, waiting
 * behind a session's commit). Returns the `detail.push` value — the caller folds
 * it into the result detail WITHOUT disturbing existing keys. Every guard return
 * is a skip record, never a throw: the arm never fails the job.
 */
async function dispatchPushArm(
  cfg: GitWorkflowConfig | undefined,
  repoRoot: string,
  spawnDep: typeof spawn,
  notifyDep: typeof notifyUser,
  /** Spec 2.9 argv contract: which repo/flow this dispatch is for, how the
   *  wrapper script is located (the runner is a framework asset, F-relative)
   *  and whether this config's ref map is degenerate. */
  plan: { id: RepoId; scriptRoot: string; flowName: string; degenerate: boolean },
  getState: (pair: string) => ReturnType<typeof readPushCadenceState> = (pair) => readPushCadenceState(pair),
): Promise<Record<string, unknown>> {
  const push = resolveGitWorkflowCadence(cfg).push;
  if (!push) return { skipped: 'push-disabled' };

  // Idempotence + in-flight guards against the wrapper's own per-pair state file.
  const state = getState(pairOf(plan.id, plan.flowName));
  if (state.lastDispatchDay === todayLocal()) return { skipped: 'already-dispatched' };
  if (state.inFlight && Date.now() - state.lastDispatchAtMs < STALE_INFLIGHT_MS) {
    return { skipped: 'push-still-in-flight' };
  }

  /** Log + one deduped notice, best-effort (the same listener shape the push
   *  skill's other spawn sites use). Covers the cannot-launch class only; a
   *  death after this process exits is the wrapper's own state/page contract. */
  const recordDispatchFailure = async (message: string): Promise<void> => {
    console.error(`[end-of-day-commit] push cadence dispatch failed: ${message}`);
    try {
      await notifyDep(
        'Push cadence dispatch failed',
        `The nightly push could not be started: ${message}. Local commits stay unpushed; it retries tomorrow night.`,
        {
          severity: 'warn',
          dedupKey: plan.id === 'profile' ? 'push-cadence-dispatch-failed:profile' : 'push-cadence-dispatch-failed',
          dedupWindowMs: 86_400_000,
        },
      );
    } catch { /* best-effort notice */ }
  };

  try {
    // Spec 2.9: `--repo <r> --flow <f>` name the pair (a degenerate framework
    // map omits `--repo`, the wrapper's default), `--repo-root` names the work
    // tree. The wrapper is always a framework asset (scriptRoot-relative);
    // cwd is the repo it works on.
    const argv = [join(plan.scriptRoot, 'pa', 'scripts', 'push-cadence.mjs')];
    if (!(plan.id === 'framework' && plan.degenerate)) argv.push('--repo', plan.id);
    argv.push('--flow', plan.flowName, '--repo-root', repoRoot);
    const child = spawnDep(process.execPath, argv, {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      cwd: repoRoot,
    });
    // Best-effort post-spawn recording: `error` fires when the child cannot be
    // launched at all; `exit` fires non-zero when it launches and dies — the
    // class stdio:'ignore' would otherwise swallow. Listener-only: neither holds
    // the event loop open, so the job still returns immediately.
    try {
      child.on?.('error', (err: Error) => {
        void recordDispatchFailure(`could not start: ${err?.message ?? String(err)}`);
      });
      child.on?.('exit', (code: number | null, signal: string | null) => {
        if (code !== 0) void recordDispatchFailure(`exited with code ${code}${signal ? ` (signal ${signal})` : ''}`);
      });
    } catch { /* a minimal test double may not expose .on */ }
    child.unref();
    return { dispatched: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    await recordDispatchFailure(`could not spawn: ${message}`);
    return { dispatchFailed: message };
  }
}

/**
 * end-of-day-commit (phase 3, C1/C7/C11) — the declared second committer.
 * Steps, EXACT order (§4.4); every expected skip returns
 * {touched: 0, detail: {skipped: ...}} and never throws — only an unexpected
 * internal error throws (the runner records it as a failed run and pages).
 */
export async function runEndOfDayCommit(
  ctx: MaintenanceJobContext,
  deps?: EndOfDayCommitDeps,
): Promise<MaintenanceJobResult> {
  void ctx;
  const loadConfigDep = deps?.loadConfigFn ?? loadConfig;
  const gitRemoteUrlDep = deps?.gitRemoteUrlFn ?? gitRemoteUrl;
  const guardDep = deps?.guardFn ?? checkGitWorkflowAllowed;
  const acquireLockDep = deps?.acquireLockFn ?? blackboard.acquireLock.bind(blackboard);
  const releaseLockDep = deps?.releaseLockFn ?? blackboard.releaseLock.bind(blackboard);
  const sweepDep = deps?.sweepFn ?? runBrainSweep;
  const notifyDep = deps?.notifyFn ?? notifyUser;
  const spawnDep = deps?.spawnFn ?? spawn;

  // 1. Config — a load failure skips quietly; the next night retries.
  let cfg;
  try {
    cfg = (await loadConfigDep()).git_workflow;
  } catch {
    return { touched: 0, detail: { skipped: 'config-unreadable' } };
  }

  // WP-13: one pass per repo of the set (framework first, profile second in
  // two-root mode). Each repo gets its own guard, lock key, sweep (so its own
  // commits, none crossing) and push dispatch. Single mode = one pass with
  // today's exact calls and result shape.
  const repos = await resolveRepos(__filename, { repoSetFn: deps?.repoSetFn, repoRootFn: deps?.repoRootFn });
  const multi = repos.length > 1;
  const scriptRoot = repos[0].root;
  // One degeneracy verdict per pass (the ref map is config-level, not per repo).
  const degenerate = isDegenerate(resolveTrunkRefs(cfg));
  // Memoised PER PAIR: each repo pass reads its own wrapper state file once.
  const pushState = new Map<string, ReturnType<typeof readPushCadenceState>>();
  const getPushState = (pair: string): ReturnType<typeof readPushCadenceState> => {
    const hit = pushState.get(pair);
    if (hit) return hit;
    const fresh = readPushCadenceState(pair);
    pushState.set(pair, fresh);
    return fresh;
  };

  const runRepo = async (repo: RepoEntry): Promise<MaintenanceJobResult> => {
    const repoRoot = repo.root;
    const lockKey = repoLockKey(LOCK_RESOURCE, repo.id);

    // 2. Enabled — the auto-resolution (URL-normalized origin compare). This is
    //    the C1 guard call's enablement half; the canonical clone reads its
    //    one-line skip here every night.
    const enabled = resolveGitWorkflowEnabled(cfg, await gitRemoteUrlDep(repoRoot, 'origin'));
    if (!enabled.enabled) {
      return { touched: 0, detail: { skipped: 'disabled', reason: enabled.reason } };
    }

    // 3. The job's own git-guard gate (C1) — enabled + work tree, NO claimsCheck
    //    (the sweep's per-path reasons already cover claims).
    const guard = await guardDep({ cwd: repoRoot });
    if (!guard.allowed) {
      return { touched: 0, detail: { skipped: 'git-guard', reason: guard.reason } };
    }

    // 4. Commit cadence gate — steps 5–7 (lock + sweep + report) run only for
    //    end_of_day. The push arm (step 8) is INDEPENDENT of the commit cadence:
    //    an operator may run commit: manual + push: true.
    const cadence = resolveGitWorkflowCadence(cfg);
    let result: MaintenanceJobResult;
    if (cadence.commit !== 'end_of_day') {
      result = { touched: 0, detail: { skipped: cadence.commit } };
    } else {
      // 5. The git-workflow exclusive lock (per repo: `…:git-workflow` for F,
      //    `…:git-workflow@profile` for P; taken F then P because the passes are
      //    sequential). The hold is UNHEARTBEATED (a ~450 s
      //    reap window) — a nightly grouped commit runs far shorter; if a future
      //    sweep could exceed it the job must renew like run.ts's in-flight
      //    heartbeat (named assumption; L5 watches the first real run).
      const got = await acquireLockDep(lockKey, LOCK_AGENT, process.pid, 120_000, undefined);
      if (!got) {
        // Early-skip path: returns the EXACT legacy detail shape, no push fold —
        // the push child needs the same lock, so dispatching into known
        // contention would only queue behind it; the next night retries.
        return { touched: 0, detail: { skipped: 'lock-held' } };
      }

      // 6. Sweep under the lock; release ALWAYS (C7: skillHeldLock — the job holds
      //    the lock itself, so an unmodified call would self-defer everything as
      //    lock-held). A throw releases, then propagates — a git failure pages.
      let sweepResult;
      try {
        sweepResult = await sweepDep({
          skillHeldLock: true,
          selfSession: 'end-of-day-commit',
          scope: 'tracked',
          liveOwnerWindowMs: 86_400_000,
          unattributedCommitAfter: 3,
          alert: cadence.report !== 'quiet',
          commitMessageFn: ({ istDate, label }) =>
            `chore(auto): end-of-day commit ${istDate} — ${label}`,
          // Two-root only: the sweep must act on THIS repo, never its default (F).
          ...(multi ? { repoRootFn: async () => repoRoot } : {}),
        });
      } finally {
        await releaseLockDep(lockKey, LOCK_AGENT).catch(() => {});
      }

      // 7. Report (default quiet posts nothing; failures of the send are swallowed,
      //    best-effort like the sweep's own alert). chat_id '' routes to the
      //    resolved alerts surface; no thread override (report_thread retired
      //    2026-11-18, strays wave — the thread id was a telegram-era artifact).
      if (cadence.report === 'summary' || cadence.report === 'full') {
        const subject = `End-of-day commit${multi ? ` (${repo.id})` : ''}: ${sweepResult.committed.length} group(s), ${sweepResult.deferred.length} deferred`;
        const body =
          sweepResult.committed.length === 0 && sweepResult.deferred.length === 0
            ? 'Nothing to commit.'
            : [
                ...sweepResult.committed.map((g) => `• ${g.label}: ${g.paths.length} file(s)`),
                ...sweepResult.deferred.map((d) => `• deferred: ${d.path} — ${d.reason}`),
                `_Ref: ${sweepResult.refId}_`,
              ].join('\n');
        try {
          await notifyDep(subject, body, {
            severity: 'info',
            dedupKey: multi && repo.id === 'profile' ? 'end-of-day-commit-report:profile' : 'end-of-day-commit-report',
            dedupWindowMs: 86_400_000,
            // No `topic` — the retired report_thread override is gone (2026-11-18,
            // strays wave); the default resolution routes the report.
          });
        } catch {
          /* best-effort report */
        }
      }

      result = {
        touched: sweepResult.committed.reduce((n, g) => n + g.paths.length, 0),
        detail: {
          committed: sweepResult.committed,
          deferred: sweepResult.deferred,
          refId: sweepResult.refId,
        },
      };
    }

    // 8. Push arm (pushcad 2026-11-18): when git_workflow.push is on, dispatch the
    //    detached cadence wrapper regardless of the commit cadence. The push skill
    //    is the only push mechanism; this job never pushes itself and never forks
    //    the gate. The arm's detail folds into the result WITHOUT disturbing the
    //    commit keys above; early skips (config-unreadable / disabled / git-guard /
    //    lock-held) returned before this line and keep their exact legacy shape.
    //    Two-root: `push-cadence.mjs --repo <id>` (spec 4.9; the runner is WP-21's).
    // Spec 2.9: profile always pushes on `backup`; framework pushes `backup` on a
    // full ref map and `release` when every ref collapses (degenerate map).
    const flowName = repo.id === 'profile' ? 'backup' : degenerate ? 'release' : 'backup';
    const pushDetail = await dispatchPushArm(
      cfg,
      repoRoot,
      spawnDep,
      notifyDep,
      { id: repo.id, scriptRoot, flowName, degenerate },
      getPushState,
    );
    return {
      touched: result.touched,
      detail: { ...result.detail, push: pushDetail },
    };
  };

  if (!multi) return runRepo(repos[0]);

  // Two-root: a failure in one repo must not hide the other repo's pass, but is
  // never swallowed — rethrown after both ran (the runner records it and pages).
  const perRepo: Record<string, Record<string, unknown>> = {};
  let touched = 0;
  let firstError: unknown;
  for (const repo of repos) {
    try {
      const r = await runRepo(repo);
      touched += r.touched;
      perRepo[repo.id] = r.detail ?? {};
    } catch (err) {
      firstError ??= err;
      perRepo[repo.id] = { failed: err instanceof Error ? err.message : String(err) };
    }
  }
  if (firstError !== undefined) throw firstError;
  return { touched, detail: { repos: perRepo } };
}

export const endOfDayCommitJob: MaintenanceJob = {
  name: 'end-of-day-commit',
  host: 'pa',
  everyMs: 86_400_000, // NOMINAL cadence: paging/backoff math only; the anchor is dueAtClock (C5)
  description:
    'Commits dirty tracked paths whose owners have ended (no live owner, no active claim, not recently edited, no lock holder); unattributed paths commit after 3 consecutive nightly deferrals. Gated on git_workflow.commit === end_of_day. Push arm (pushcad 2026-11-18): when git_workflow.push is true — independent of the commit cadence — dispatches the detached pa/scripts/push-cadence.mjs wrapper, which runs `pa run push` only when origin/main differs from local HEAD and pages push-cadence-failed on a failed nightly push.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [], // commits land in the user's repo, not a retention target
  runWhen: 'idle',
  dueAtClock: '22:30',
  deadlineClock: '06:00',
  holds: ['the repository working tree (paths with no live owner)'],
  run: runEndOfDayCommit,
};
