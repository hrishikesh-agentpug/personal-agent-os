/**
 * rollback-exec — the extracted per-kind rollback effect executor (2026-09-28
 * approval wave, WP-2).
 *
 * `gitRevertPreservingChurn` + `GitRevertResult` moved here verbatim from
 * self-improver.ts (which re-exports both). `executeRollbackFlag` is the ONE
 * place that turns a RollbackFlag into its filesystem/git effect — the
 * per-kind bodies that used to live inside self-improver.ts's rollback() —
 * so the operator decision module (self-improver-decisions.ts) and the
 * autonomous rollback() share the exact same effect code instead of the
 * decision module re-implementing it.
 *
 * No module in the decision chain imports self-improver.ts at runtime
 * (type-only imports allowed) — this module is the decision chain's only
 * runtime dependency on the rollback effect.
 *
 * Push discipline (2026-10-28 one-pusher directive; cadence wording 2026-11-18):
 * the ONLY scheduled pusher is the daily cadence's push arm (the end-of-day-commit
 * job's push step, which dispatches `pa run push`); the push skill is the only push
 * mechanism. A git-revert rollback reached
 * from INSIDE a run therefore reverts + commits LOCALLY and stops — the
 * nightly push cadence carries its commit. The operator-decision path
 * (self-improver-decisions.ts) can fire at any hour with no run coming, so it
 * opts into `pushMode: 'spawn-push-skill'` and this module spawns the real
 * push skill detached — never a raw `git push`.
 */

import { copyFile, rm } from 'fs/promises';
import { join } from 'path';
import { spawn } from 'child_process';
import { notifyUser } from './notify.js';
import { frameworkRoot } from './roots.js';
import { markDraftMeta } from '../drafts.js';
import { skillsDir, draftsDir } from '../paths.js';
import { readAuditRecords } from './improvement-audit.js';
import type { RollbackFlag } from '../failure-analyzer.js';
import { isChurnPath, CHURN_PATHSPEC_ARGS, stashChurn, popChurn } from '../code-fixer.js';
import { parsePorcelainPaths, parsePorcelainEntries } from './git-status.js';
import { log } from './log.js';
import { existsSync } from 'fs';
import { resolve } from 'path';
import type { GitGuardResult } from './git-guard.js';
import { loadConfig } from '../config.js';
import { resolveTrunkRefs, isDegenerate } from './git-cadence.js';

/** The exec function shape every rollback effect runs its git commands through. */
export type RollbackExec = (command: string, options?: { cwd?: string }) => Promise<{ stdout: string; stderr: string }>;

/**
 * Which caller `executeRollbackFlag` is serving — the seam that lets the shared
 * effect code split the two push behaviours (2026-10-28 one-pusher directive).
 * An injected option, never a global:
 *   - 'defer-to-run-push' (default): the nightly in-run path — revert + commit
 *     locally, no git push here; the nightly push cadence carries the commit.
 *   - 'spawn-push-skill': the operator-decision path — no run is coming, so
 *     after the local revert this module spawns `pa run push` detached.
 * The default is the no-push mode deliberately: the in-run caller
 * (self-improver.ts rollback()) passes no pushMode and needs no edit.
 */
export type RollbackPushMode = 'defer-to-run-push' | 'spawn-push-skill';

export interface RollbackExecDeps {
  execFn: RollbackExec;
  gitGuardFn: () => Promise<GitGuardResult>;
  /** Which caller is serving; default 'defer-to-run-push' (the in-run nightly path). */
  pushMode?: RollbackPushMode;
  /** Injectable IO for the operator path's detached push-skill spawn (house pattern:
   *  every field defaults to the production surface). */
  spawnFn?: typeof spawn;
  repoRootFn?: () => Promise<string>;
  notifyFn?: typeof notifyUser;
  /** The trunk ref map (O2, branch-merge-flow): a degenerate map keeps today's `pa run push`
   *  ride; a non-degenerate map rides the framework BACKUP flow instead (the revert goes to the
   *  private remote and the nightly release carries it to the public branches). Defaults to the
   *  configured map; an unreadable config is degenerate. */
  refsFn?: () => Promise<{ degenerate: boolean; privateRemote: string }>;
}

async function defaultRefs(): Promise<{ degenerate: boolean; privateRemote: string }> {
  try {
    const refs = resolveTrunkRefs((await loadConfig()).git_workflow);
    return { degenerate: isDegenerate(refs), privateRemote: refs.private_remote };
  } catch {
    const refs = resolveTrunkRefs(undefined);
    return { degenerate: true, privateRemote: refs.private_remote };
  }
}

export interface GitRevertResult {
  revertCommitHash: string;
  /** Set when the churn stash could not be popped — the data is still IN the stash, not lost. */
  churnRestoreError?: string;
}

/**
 * `git revert`s a prior applied-code-fix commit without tripping over — or destroying — the
 * nightly pa/data/profile* churn that learn_agent/oracle writes.
 *
 * The bare `git revert --no-edit HASH` this replaced aborted every time that churn was
 * present ("Your local changes to the following files would be overwritten by merge:
 * pa/data/profile-history-archive.jsonl, pa/data/profile.json"), leaving the CONDEMNED fix
 * live: ~/.pa/self-improver-audit.jsonl records action 'rollback-failed' for commit 7b82c88
 * on both 2026-07-13 and 2026-07-16, and 7b82c88 is still an ancestor of HEAD. The other
 * half of the fix lives in code-fixer.ts (fix commits no longer CONTAIN those data files).
 *
 * Shape of the safe sequence — never `git checkout`/`git clean` the profile files, never
 * discard them:
 *   1. compute the condemned commit's touched files; refuse only if non-churn WIP overlaps
 *      those files (fallback to refusing on ANY non-churn WIP if diff-tree fails — fail
 *      closed);
 *   2. stash ONLY the churn paths;
 *   3. `git revert -n` (staged, uncommitted) so the churn paths can be dropped from the
 *      revert before it becomes a commit — a revert commit carrying pa/data/profile* would
 *      itself be un-revertable, reproducing the original bug one generation down;
 *   4. commit, then pop the churn stash back on top.
 * A crash anywhere between 2 and 4 leaves profile.json at its last COMMITTED content — valid
 * JSON, never truncated — with the newer content recoverable from `git stash list`.
 *
 * On failure (e.g. merge conflict), cleanup runs `git revert --quit` + targeted
 * `git checkout HEAD -- <condemned paths>` only — NOT a tree-wide `git reset --hard HEAD`,
 * since the tree may legitimately carry unrelated WIP now that refusal is scoped.
 */
export async function gitRevertPreservingChurn(
  commitHash: string,
  execFn: RollbackExec
): Promise<GitRevertResult> {
  // Step 1: compute condemned commit's files to scope the refusal check.
  let condemnedPaths: string[] = [];
  let diffTreeFailed = false;
  try {
    const { stdout: diffTreeOut } = await execFn(`git diff-tree --no-commit-id --name-only -r ${commitHash}`);
    condemnedPaths = diffTreeOut.trim().split('\n')
      .filter(Boolean)
      .map((p) => p.replace(/^"|"$/g, '')) // Strip surrounding quotes if present.
      .map((p) => p.replace(/\\/g, '/')); // Normalize Windows backslashes.
  } catch {
    diffTreeFailed = true;
  }

  // One source of truth for the refusal rule (AI-357): called before the stash AND again
  // immediately before `git revert -n`, so the window between check and revert is narrowed to
  // the milliseconds after the second call. The stash only touches churn paths, so the
  // non-churn view this check computes is unchanged by it.
  const refuseOnOverlappingWip = async (): Promise<void> => {
    const { stdout: statusOut } = await execFn('git status --porcelain');
    const humanWip = parsePorcelainPaths(statusOut).filter((p) => !isChurnPath(p));
    if (condemnedPaths.length === 0) {
      // Conservative fallback: if diff-tree failed or returned nothing, refuse on ANY non-churn WIP.
      // This is fail-closed — the gate only gets narrower when we actually know the condemned set.
      if (humanWip.length > 0) {
        throw new Error(
          `working tree has ${humanWip.length} uncommitted change(s) (${humanWip.slice(0, 5).join(', ')}) — refusing to revert ${commitHash}; the condemned fix is still live.`
        );
      }
    } else {
      // Narrow refusal: only refuse if non-churn WIP overlaps the condemned commit's files.
      const overlapping = humanWip.filter((p) => condemnedPaths.includes(p));
      if (overlapping.length > 0) {
        throw new Error(
          `working tree has uncommitted change(s) overlapping the condemned commit (${overlapping.slice(0, 5).join(', ')}) — refusing to revert ${commitHash}; the condemned fix is still live.`
        );
      }
    }
  };

  await refuseOnOverlappingWip();

  const stashed = await stashChurn(execFn, `pa-self-improver-revert-${commitHash}`);

  // TOCTOU re-check (AI-357): WIP may have landed between the first check and the stash. The
  // churn stash is already taken, so a refusal here pops it first — never eats churn files.
  try {
    await refuseOnOverlappingWip();
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    const restoreErr = stashed ? await popChurn(execFn) : undefined;
    if (restoreErr) e.message = `${e.message} | ${restoreErr}`;
    throw e;
  }

  let revertErr: unknown;
  try {
    await execFn(`git revert -n ${commitHash}`);
    // Drop the churn paths from the staged revert. A pathspec that matches nothing (a repo
    // without these files) is not a reason to abort an otherwise-good revert.
    await execFn(`git checkout HEAD -- ${CHURN_PATHSPEC_ARGS}`).catch(() => {});
    // `-c core.editor=true`: `git revert -n` leaves the revert message in .git/MERGE_MSG for
    // --no-edit to pick up, but a missing MERGE_MSG would otherwise launch $EDITOR and hang
    // this unattended nightly process forever. Failing fast beats hanging.
    await execFn('git -c core.editor=true commit --no-edit');
    // Clear any lingering sequencer state so the next `git status` doesn't report
    // "revert in progress". An error here just means there was none.
    await execFn('git revert --quit').catch(() => {});
  } catch (err) {
    revertErr = err;
    // Scoped failure cleanup: only revert the condemned paths we know we touched, not the
    // whole tree. Safe for the churn files: they are in the stash and get restored below.
    await execFn('git revert --quit').catch(() => {});
    if (condemnedPaths.length > 0 && !diffTreeFailed) {
      await execFn(`git checkout HEAD -- ${condemnedPaths.join(' ')}`).catch(() => {});
    }
  }

  const churnRestoreError = stashed ? await popChurn(execFn) : undefined;

  if (revertErr) {
    const e = revertErr instanceof Error ? revertErr : new Error(String(revertErr));
    if (churnRestoreError) e.message = `${e.message} | ${churnRestoreError}`;
    throw e;
  }

  const { stdout } = await execFn('git rev-parse HEAD');
  return { revertCommitHash: stdout.trim(), churnRestoreError };
}

/**
 * Clears a leftover revert (sequencer state + UU/AA rows) from an earlier process that died
 * mid-revert. No-op (one `git rev-parse --git-path sequencer` probe) when no sequencer exists.
 */
async function sweepLeftoverRevert(execFn: RollbackExec): Promise<void> {
  let seqPath = '';
  try {
    seqPath = (await execFn('git rev-parse --git-path sequencer')).stdout.trim();
  } catch {
    return;
  }
  if (!seqPath || !existsSync(resolve(seqPath))) return;
  const { stdout: statusOut } = await execFn('git status --porcelain');
  const unmerged = parsePorcelainEntries(statusOut)
    .filter((e) => (e.x === 'U' && e.y === 'U') || (e.x === 'A' && e.y === 'A'))
    .map((e) => e.path);
  if (unmerged.length === 0) return;
  await execFn('git revert --quit').catch(() => {});
  await execFn(`git checkout -f HEAD -- ${unmerged.join(' ')}`);
  log('warn', 'rollback-exec', 'cleared leftover revert sequencer; restored unmerged paths from HEAD', { paths: unmerged });
}

/**
 * Spawn the real push skill detached — the operator-path rollback's ride to
 * origin (2026-10-28 one-pusher directive; the operator-decision revert is the
 * one sanctioned out-of-run trigger, R3), the same detached/unref'd spawn shape
 * the cadence wrapper uses (NOT a second invention). The child can only take the `git-workflow` exclusive lock
 * once the caller's process has let go — which is why the spawn is detached
 * and unref'd.
 *
 * Never throws and never blocks. A failure to spawn (or a post-spawn death
 * caught by the `error`/`exit` listeners) is logged plus one deduped operator
 * notice — never silently swallowed. RESIDUAL, stated honestly: with the child
 * detached, a death after the parent is gone is invisible here — that class is
 * covered only by the push skill's own reporting (it notifies on gate failure).
 */
async function spawnPushSkill(
  deps: Pick<RollbackExecDeps, 'spawnFn' | 'repoRootFn' | 'notifyFn'>,
  backup = false,
): Promise<void> {
  const spawnDep = deps.spawnFn ?? spawn;
  // WP-13: a git-revert flag reverts a framework code-fix commit, so the push that
  // carries it runs in the FRAMEWORK repo in every mode (the profile repo has no
  // such commit). The repo set is therefore not iterated here by design.
  const repoRootFn = deps.repoRootFn ?? (() => frameworkRoot(__filename));
  const notifyFn = deps.notifyFn ?? notifyUser;

  const recordFailure = async (message: string): Promise<void> => {
    log('warn', 'rollback-exec', `operator-rollback push failed to start: ${message}`);
    try {
      await notifyFn(
        'Operator rollback push failed',
        `The post-rollback push did not start: ${message}\n\nThe revert itself landed as a local commit — it will ride the next nightly push cadence, or can be pushed manually.`,
        { severity: 'warn', dedupKey: 'rollback-operator-push-failed', dedupWindowMs: 86_400_000 },
      );
    } catch { /* best-effort notice */ }
  };

  try {
    const repoRoot = await repoRootFn();
    const child = spawnDep(
      process.execPath,
      // Non-degenerate map (O2): never `pa run push` (it would push the merge branch); the
      // framework BACKUP flow ships the revert to the private remote, forced past its day-check.
      // Degenerate: __dirname is pa/dist/src/lib here; TWO `..` reach pa/dist/bin/pa.js — the real
      // entry point `pa/dist/bin/pa.js` (package.json's `bin`). Do not shorten the
      // depth: this module sits one level deeper than callers in pa/dist/src.
      backup
        ? [join(repoRoot, 'pa', 'scripts', 'push-cadence.mjs'), '--repo', 'framework', '--flow', 'backup', '--force']
        : [join(__dirname, '..', '..', 'bin', 'pa.js'), 'run', 'push'],
      { detached: true, windowsHide: true, stdio: 'ignore', cwd: repoRoot },
    );
    // Best-effort post-spawn recording (the same shape the cadence wrapper uses): `error` fires when the child
    // cannot be launched at all; `exit` fires with a non-zero code when it launches and
    // dies — the class stdio:'ignore' would otherwise swallow. Listener-only: neither
    // holds the event loop open.
    try {
      child.on?.('error', (err: Error) => {
        void recordFailure(`could not start: ${err?.message ?? String(err)}`);
      });
      child.on?.('exit', (code: number | null, signal: string | null) => {
        if (code !== 0) void recordFailure(`exited with code ${code}${signal ? ` (signal ${signal})` : ''}`);
      });
    } catch { /* a minimal test double may not expose .on */ }
    child.unref();
  } catch (err: unknown) {
    await recordFailure(`could not spawn: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** What `executeRollbackFlag` hands back to its caller — everything rollback() and the
 *  decision module need to build their report line / audit record / outcome text. */
export interface RollbackExecResult {
  kind: RollbackFlag['kind'];
  revertCommitHash?: string;
  churnRestoreError?: string;
  needsRebuild?: boolean;
}

/**
 * Execute ONE rollback flag's effect — the per-kind bodies that used to live inside
 * self-improver.ts's rollback() (restore copy + markDraftMeta; git-revert guard + local
 * revert + caller-dependent origin delivery + markDraftMeta.catch + files_changed lookup
 * ⇒ needsRebuild; delete rm + markDraftMeta). The report lines, audit records and
 * postmortems stay in the caller (rollback() or the decision module) so both paths
 * render them byte-identically.
 *
 * Throws on any effect failure (the caller maps the message to a report line / failed
 * outcome); a throw here means NOTHING was audited.
 */
export async function executeRollbackFlag(
  flag: RollbackFlag,
  deps: RollbackExecDeps,
): Promise<RollbackExecResult> {
  const { execFn, gitGuardFn } = deps;
  const pushMode: RollbackPushMode = deps.pushMode ?? 'defer-to-run-push';

  if (flag.kind === 'restore') {
    const backupPath = join(draftsDir(), flag.draftName, 'target-backup.skill.md');
    const targetPath = join(skillsDir(), flag.skillName, 'skill.md');
    await copyFile(backupPath, targetPath);
    await markDraftMeta(flag.draftName, { status: 'rejected_post_rollback' });
    return { kind: 'restore' };
  } else if (flag.kind === 'git-revert') {
    // A prior autonomous CODE fix (applied-code-fix commit) whose target skill is now
    // failing at an elevated rate: revert the commit LOCALLY, then get the revert to
    // origin according to the caller (2026-10-28 one-pusher directive) — the in-run
    // path stops here (the nightly push cadence carries the commit); the operator
    // path spawns `pa run push`. Also warn when the reverted fix touched code that
    // needs a rebuild/restart to take effect — the fix's own audit record carries
    // files_changed, so no extra git call is needed for that.
    // The revert goes through gitRevertPreservingChurn (2026-07-21) so the nightly
    // pa/data/profile* churn can neither abort it nor be destroyed by it.
    if (!flag.commitHash) {
      throw new Error('git-revert rollback flag carries no commit hash — nothing to revert.');
    }
    // Git-optional gate (2026-08-31 WP-B): a deployment that disabled git after a fix
    // was applied cannot autonomously revert it. Throwing lands in the caller's catch,
    // which writes a 'rollback-failed' audit record (autonomous path) or a failed
    // outcome (decision path) — a bad fix left LIVE must be visible, never silently kept.
    // Runs BEFORE the entry sweep: the sweep probes git (`git rev-parse --git-path
    // sequencer`) through execFn, so the guard must gate ALL autonomous git work.
    const rollbackGuard = await gitGuardFn();
    if (!rollbackGuard.allowed) {
      throw new Error(`git workflow not allowed (${rollbackGuard.reason}) — manual revert of ${flag.commitHash} required`);
    }
    // Entry sweep (AI-357): a process that died mid-`git revert` leaves .git/sequencer plus
    // unmerged index rows, and a try/finally cannot survive that death. Armed ONLY by sequencer
    // presence AND unmerged (UU/AA) rows, so a foreign conflict is never touched; scoped to
    // exactly the unmerged paths, never tree-wide.
    await sweepLeftoverRevert(execFn);
    // AI-295 (WB-212) origin pre-flight — OPERATOR PATH ONLY (2026-10-28). The revert's
    // ride to origin is the detached `pa run push` spawn below, which runs asynchronously
    // under the push skill's own build+test/drift gates, so this probe can no longer
    // prove the push will SUCCEED — only that it is structurally possible. That much is
    // still worth fail-close on THIS path: an origin-less repo would strand the revert
    // local-only with no push-skill spawn coming (the operator path is not inside a run).
    // On the nightly in-run path there is no push here at all, so the probe no longer
    // runs there — an origin-less deployment can now revert locally and let the
    // nightly push cadence (whose own failure mode is a tolerated deduped notice) own
    // pushability. NOT a silent guard deletion — the path split above is the reason.
    // The probe runs through execFn so tests inject it like every other git call; a
    // rejection (git exits non-zero when the remote is absent) throws here, before
    // gitRevertPreservingChurn touches the tree. An empty stdout on a successful probe
    // is accepted — real git always prints the URL.
    const refs = pushMode === 'spawn-push-skill'
      ? await (deps.refsFn ?? defaultRefs)()
      : { degenerate: true, privateRemote: 'origin' };
    if (pushMode === 'spawn-push-skill') {
      try {
        await execFn(`git remote get-url ${refs.privateRemote}`);
      } catch (err: any) {
        throw new Error(`${refs.privateRemote} remote is missing or unreadable — the revert of ${flag.commitHash} would be stranded local-only (the operator-path push needs a real origin); manual revert required (${err?.message ?? err})`);
      }
    }
    const { revertCommitHash, churnRestoreError } = await gitRevertPreservingChurn(flag.commitHash, execFn);
    if (pushMode === 'spawn-push-skill') {
      // The ONE sanctioned push outside a run — through the push skill, never raw git.
      // The branch choice is the push skill's own (it tracks whatever HEAD pushes to);
      // the old raw `git push origin <branch>` did that by hand and bypassed every gate.
      await spawnPushSkill(deps, !refs.degenerate);
    }
    // pushMode 'defer-to-run-push' (nightly in-run): the revert commit stays local —
    // the nightly push cadence (the end-of-day-commit job's push arm) carries it, exactly as
    // it carries the code-fixer's commits. No git push issues from this path.
    await markDraftMeta(flag.draftName, { status: 'rejected_post_rollback' }).catch(() => {});

    const originalFix = (await readAuditRecords()).find(
      (r) => r.action === 'applied-code-fix' && r.commit_hash === flag.commitHash);
    const touched = originalFix?.files_changed ?? [];
    const needsRebuild = touched.some((f: string) =>
      // (the projects/telegram-bot/src prefix is dead since WP-12; kept for
      // byte-stability until the landing pass clears it with its test pins)
      f.startsWith('pa/src') || f.startsWith('projects/telegram-bot/src'));

    return { kind: 'git-revert', revertCommitHash, churnRestoreError, needsRebuild };
  } else {
    await rm(join(skillsDir(), flag.skillName), { recursive: true, force: true });
    await markDraftMeta(flag.draftName, { status: 'rejected_post_rollback' });
    return { kind: 'delete' };
  }
}
