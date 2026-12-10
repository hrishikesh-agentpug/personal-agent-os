import { randomUUID, randomBytes } from 'crypto';
import { execFile, spawnSync } from 'child_process';
import { resolve as resolvePath, relative as relativePath, isAbsolute as isAbsolutePath } from 'path';
import { stat } from 'fs/promises';
import { loadSkill, listSkills } from '../skills.js';
import { loadSecrets } from '../secrets.js';
import { assertNotMemberRole } from '../lib/member-gate.js';
import { runWithFailover, executeWorker } from '../workers.js';
import { loadConfig } from '../config.js';
import { constraintSetsAt, resolveConstraintRules } from '../lib/constraint-rules.js';
import { writeLog } from '../logger.js';
import { addWorkerPid, removeWorkerPid } from '../worker-pids.js';
import { killProcessTree } from '../process-tree.js';
import { log } from '../lib/log.js';
import { notifyUser } from '../lib/notify.js';
import {
  deliverOperatorOutput,
  type DeliveryCallOpts,
  type DeliveryResult,
} from '../lib/operator-output.js';
import { blackboard, startLockRenewal } from '../blackboard.js';
import { openWindow, closeWindow } from '../lib/worker-edit-audit.js';
import { resolveWorkerTreeRoot } from '../lib/git-root.js';
import { profileRoot } from '../lib/roots.js';
import { detectDrift } from '../lib/tree-drift.js';
import type { DriftFinding } from '../lib/tree-drift.js';
import { checkGitWorkflowAllowed } from '../lib/git-guard.js';
import type { GitGuardResult } from '../lib/git-guard.js';
import { budgetedDocFiles, docBudgetFailures, normalizeDocPath } from '../lib/docs-lint.js';
import type { DocBudgetFailure } from '../lib/docs-lint.js';
import { sendBusMessage, validateAddress } from '../lib/bus-queue.js';
import { readActive } from '../lib/reservations.js';
import type { Reservation } from '../lib/reservations.js';
import { buildBrowserSessionEnv } from '../lib/browser-launcher.js';
import { renderSkillRoster } from '../lib/skill-roster.js';
import { checkSkillRequires, listIndexEntries } from '../lib/integrations/store.js';
import { decideSkillDispatch } from '../lib/model-router/skill-dispatch.js';
import { buildHopExtraArgs } from '../lib/model-router/dispatch-hops.js';
import type { DispatchHop } from '../lib/model-router/dispatch-hops.js';
import { resolveTrunkRefs, isDegenerate } from '../lib/git-cadence.js';
import { parseApprovalName, outcomeName, parseOutcome, tagBodyOf } from '../lib/flow/records.js';
import type { TrunkRefs } from '../types.js';
import { buildRoutingProvenanceEnv, operatorSelectEnv } from '../lib/routing-provenance.js';
import { parseManualSelect } from '../lib/model-router/manual-select.js';
import { setKnownCliDefaultModelsProvider, resolveWorkerPinnedLlm, resolveWorkerPinnedEffort } from '../lib/tunables.js';
import { readDefaultModels } from '../lib/model-catalog.js';
import { repoLockKey, repoLockKeys, resolveRepos, groupPathsByRepo, qualifyPath, type RepoEntry, type RepoId, type RepoSetSeams } from '../lib/git-repo-set.js';
import type { RunMeta, CommandResult, RunOptions, Skill, WorkerConfig } from '../types.js';

// Model-SOT wave WP-3 (2026-10-26): the static known-defaults map in
// tunables is gone — default models come from the catalog
// (~/.pa/model-catalog.json). Fresh read per call; absent/corrupt catalog ⇒ {}
// ⇒ no fallback claim (the honesty contract below keeps its zero-guess shape).
setKnownCliDefaultModelsProvider(() => readDefaultModels());

/**
 * Lock key for a skill's `exclusive_resource`. Shared by acquire/heartbeat/release
 * so the three call sites can't drift into using different key shapes.
 */
export function exclusiveLockKey(resource: string, repoId: RepoId = 'framework'): string {
  return repoLockKey(resource, repoId);
}

type LockBb = {
  acquireLock(key: string, skill: string, pid: number, waitMs: number, ctx?: string): Promise<boolean>;
  releaseLock(key: string, skill: string, ctx?: string, opts?: { pid?: number }): Promise<unknown>;
};

/** Extra lock keys (beyond the framework key) for a resource: `@profile` in two-root mode, none in single mode. */
export function extraExclusiveLockKeys(repos: RepoEntry[], resource: string): string[] {
  return repoLockKeys(repos, resource).slice(1).map((k) => k.key);
}

/** Acquire the framework key then each extra key in order; on any failure release everything held (reverse order). */
export async function acquireExclusiveLockSet(
  bb: LockBb, key: string, extraKeys: string[], skill: string, pid: number, waitMs: number, ctx: string,
): Promise<{ held: boolean; extraHeld: string[] }> {
  if (!(await bb.acquireLock(key, skill, pid, waitMs, ctx))) return { held: false, extraHeld: [] };
  const extraHeld: string[] = [];
  for (const k of extraKeys) {
    if (await bb.acquireLock(k, skill, pid, waitMs, ctx)) { extraHeld.push(k); continue; }
    await releaseExclusiveLockSet(bb, key, extraHeld, skill, ctx, pid);
    return { held: false, extraHeld: [] };
  }
  return { held: true, extraHeld };
}

/** Release extras in reverse order, then the framework key. */
export async function releaseExclusiveLockSet(
  bb: LockBb, key: string, extraHeld: string[], skill: string, ctx: string | undefined, pid: number,
): Promise<void> {
  for (const k of [...extraHeld].reverse()) await bb.releaseLock(k, skill, ctx, { pid }).catch(() => {});
  await bb.releaseLock(key, skill, ctx, { pid }).catch(() => {});
}

function lockWaitFloorMs(): number {
  const raw = process.env.PA_LOCK_WAIT_FLOOR_MS;
  if (raw) {
    const n = parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 540_000;
}

/**
 * How long to wait for an `exclusive_resource` lock before giving up: half of the
 * skill's own timeout budget. This scales automatically — the wait can never eat
 * the whole budget, so the remaining half is always available for the actual work
 * regardless of how long the wait took, without hardcoding a number per skill.
 *
 * Floor policy (2026-09-26): every waiter must out-wait the blackboard reap
 * window (stale 300s + grace 150s, reapWindowMs()) PLUS the worst-case
 * heartbeat age when a stopped-renewal holder stops (~82s = 60s renew
 * interval + ~21s AI-179 ladder), plus poll slack — so a FINISHED-but-leaked
 * holder is reapable inside every waiter's budget. 540s covers 450s + 82s +
 * ~8s. Override: PA_LOCK_WAIT_FLOOR_MS (fresh-read per call; tests shrink it).
 */
export function lockWaitBudgetMs(skillTimeoutSec: number | undefined): number {
  const skillTimeoutMs = (skillTimeoutSec ?? 300) * 1000;
  return Math.max(lockWaitFloorMs(), Math.floor(skillTimeoutMs * 0.5));
}

/** Renewal maxMs backstop for the exclusive-resource lock (tt-28a51b9020b0,
 *  2026-09-26): bounds the zombie-holder ceiling to ~2x the skill timeout
 *  (floor 30 min) instead of startLockRenewal's 6h default. With
 *  shouldContinue checked BEFORE the maxMs cap (blackboard tick), a settled
 *  workFlag never surfaces 'expired' — the cap only fires when markSettled
 *  never fired AND the run grossly outlived 2x its timeout, exactly the
 *  leaked-lock class behind the 2026-09-25 git-workflow lock deaths. Note:
 *  this explicit opts value makes PA_LOCK_RENEW_MAX_MS inert for `pa run`
 *  (it stays live for catchup/code-fixer/maintenance callers). */
export function lockRenewalMaxMs(skillTimeoutSec: number | undefined): number {
  return Math.max(1_800_000, (skillTimeoutSec ?? 300) * 2_000);
}

/** Work-liveness flag for the exclusive-resource lock renewal
 *  (2026-09-26): shouldContinue stays true from lock acquisition until the
 *  run's work-producing child has exited (shell path: child 'close'/
 *  'error'; LLM paths: the dispatch promise settles). A hung post-work
 *  frontend therefore stops refreshing its lock's heartbeat and the row
 *  ages toward the normal stale+grace reap instead of being renewed for up
 *  to maxMs (6h) — the leaked-lock class behind the 2026-09-25
 *  git-workflow lock deaths. markSettled is idempotent. */
export function makeWorkLivenessFlag(): {
  shouldContinue: () => boolean;
  markSettled: () => void;
} {
  let settled = false;
  return {
    shouldContinue: () => !settled,
    markSettled: () => { settled = true; },
  };
}

/**
 * Maps a CommandResult to the process exit code `pa run` should exit with
 * (AI-179 WP-2, 2026-09-03): success → 0; a failure whose exitCode lands in
 * 1..255 keeps that code; anything else → 1 (null exit code, the -1 lock-busy
 * skip at handleSkillResult, and a lock-lost downgrade that kept the worker's
 * 0). Consumers: bin/pa.ts's `case 'run'` sets process.exitCode from this, so
 * chains.ts's spawnPa (`success: code === 0`) now sees real skill failures and
 * on_failure actually fires. (Pre-WP-12 the bot's fire-and-forget spawns
 * deliberately did NOT consume this — a lock-lost abort must not re-dispatch;
 * the bot died and the skill's own operator report + pa's lock-lost alerts
 * carry that signal now.)
 */
export function exitCodeForCommandResult(result: CommandResult): number {
  if (result.success) return 0;
  if (typeof result.exitCode === 'number' && result.exitCode >= 1 && result.exitCode <= 255) {
    return result.exitCode;
  }
  return 1;
}

/** Builds the per-run operator-arguments block appended to the skill prompt.
 *  AI-148 D-c introduced this for `--prompt-args`; since AI-187 (2026-09-03)
 *  runCommand ALSO builds it for LLM-worker skills invoked with `-- <extraArgs>`,
 *  because the args themselves are inert on every current worker CLI and the
 *  skills' binding-allowlist rules key on this block, not on CLI args. */
export function buildOperatorArgsBlock(promptArgs: string): string {
  return `\n\n## Operator arguments (this run)\n${promptArgs}\nTreat these as if the operator typed them alongside the skill trigger; they scope and constrain this run only.`;
}

/** Appended to every LLM-worker skill prompt (`## PA runtime (this run)`)
 *  — OD-8: the operator-facing pa commands existed but no prompt surface
 *  named them, so `pa run` workers could not page the operator, deliver
 *  cross-topic, register watches, or queue topic work. `pa/bin/pa.ts` owns
 *  the command roster. */
export const PA_RUNTIME_BLOCK =
  'You are a `pa run` skill dispatch. Logs: `~/.pa/logs/<skill-name>/` — `pa logs <name>` tails. Stalled: `pa ping`. Cross-topic: `pa notify --topic-thread <id>`. Watch: `pa watch add`. Asked-for work runs IN THAT TURN; queue only operator-asked background work: `pa topic-task add <chatId>_<threadId> --title "<t>" --prompt "<p>" [--new-conversation]`. From a voice-inbox task it continues that conversation as a new turn by default; pass --new-conversation only for genuinely different work. `_Ref:` lookup: `pa ref <id>`. Platform: `pa health`, then `pa doctor`. Recall: `pa recall "<terms>" --json`. Repo edits publish (`pa claims` shows who); `pa claim <paths> --session <label> --note "<what>"` for exclusivity only — coordinate on bus: `pa bus send <addr>`. Before building a capability, check what exists: `pa integration list`.';

/**
 * Builds the extra CLI args passed to the worker executable for a skill run.
 * Since AI-187 (2026-09-03), `-- <extraArgs>` for an LLM-worker skill (no
 * `cmd`) is bridged into the PROMPT (buildOperatorArgsBlock above) because the
 * args are inert or actively fatal on worker CLIs — agy exits 2 on any
 * positional argument (live failure, 2026-09-10: `pa run commit -- <files>`
 * got "unexpected argument" from agy, excluding it from failover and dying
 * with "No workers available" once the rest of the chain was cooling down).
 * Once bridged into the prompt, extraArgs must NOT also ride the worker argv
 * — riding both was the defect (this function's predecessor unconditionally
 * appended extraArgs here regardless of the bridge). `worker_args` (skill
 * frontmatter, e.g. agy `--include-directories`) are real worker CLI flags
 * declared for this skill and always ride the argv.
 *
 * `cmd` skills never reach this in practice (runSkillBody returns from its
 * own `cmd` branch, with extraArgs appended to the shell command string
 * instead, before this is called) — the branch below is kept explicit so the
 * invariant is self-contained and testable rather than implicit in caller
 * control flow.
 */
export function buildWorkerExtraArgs(skill: Skill, extraArgs: string[]): string[] {
  const workerArgs = skill.frontmatter.worker_args ?? [];
  if (skill.frontmatter.cmd) {
    return [...workerArgs, ...extraArgs];
  }
  return [...workerArgs];
}

/**
 * Returns true if the skill output should be suppressed (not delivered as the
 * operator card). Checks whether the last non-empty line is exactly "NO_OUTPUT"
 * — this handles workers like agy that may emit reasoning/preamble text
 * before the sentinel.
 */
export function isNoOutputSentinel(output: string): boolean {
  const trimmed = output.trim();
  if (!trimmed) return false;

  const lastLine = trimmed.split('\n').map((l) => l.trim()).filter(Boolean).at(-1) ?? '';
  if (lastLine === 'NO_OUTPUT') return true;

  const compactLeakPattern =
    /(?:^|[\s`"'()[\]{}<>.,!?;:-])NO_OUTPUT$/;
  if (!compactLeakPattern.test(trimmed)) return false;

  const sentinelIndex = trimmed.lastIndexOf('NO_OUTPUT');
  const prefix = trimmed.slice(0, sentinelIndex).trim();
  if (!prefix) return true;

  // Some workers collapse a short status preamble and the sentinel onto one line,
  // e.g. "Checking ... NO_OUTPUT". Suppress only when the prefix looks like
  // worker narration rather than real user-facing content.
  return /(?:^|[\s`"'()[\]{}<>])(?:checking|inspecting|parsing|reading|filtering|summarizing|reviewing|scanning|looking|searching|analyzing|analysing|verifying|loading|opening|processing|working|i(?:'m| am| will| ll)|let me|need to|going to)\b/i.test(prefix);
}

/**
 * The `[PA_KEYBOARD]:` envelope is RETIRED (wave kbtn, 2026-11-18; the telegram
 * bot was excised 2026-11-15). What remains is STRIP-ONLY TEXT HYGIENE: a
 * skill's output that still ends with a legacy line
 *
 *   [PA_KEYBOARD]: {"buttons":[...]}
 *
 * has that ONE line stripped from the delivered text, and the strip is
 * announced with one console.warn so a still-emitting stale script is
 * discoverable. There is no parsing, no grammar, no protected-skill refusal —
 * every legacy payload (valid JSON, invalid JSON, non-JSON) strips identically
 * and the envelope NEVER fails the run.
 *
 * Parsing mirrors parseMetadata's last-marker logic exactly: the LAST
 * `\n[PA_KEYBOARD]:` occurrence (or a whole-output marker line) strips; a
 * non-JSON payload strips silently (parseMetadata parity).
 */
export function stripKeyboardEnvelope(output: string, skillName: string): { text: string } {
  const MARKER = '[PA_KEYBOARD]:';
  const nlMarker = '\n' + MARKER;
  const nlPos = output.lastIndexOf(nlMarker);

  let cleanedEnd: number;
  let markerLineStart: number;
  if (nlPos >= 0) {
    cleanedEnd = nlPos;
    markerLineStart = nlPos + 1;
  } else if (output.startsWith(MARKER)) {
    cleanedEnd = 0;
    markerLineStart = 0;
  } else {
    return { text: output };
  }

  // The envelope is ONE line (`[PA_KEYBOARD]: {json}`), so the payload is bounded
  // at the line end — NOT at end-of-output. Everything AFTER the line stays in
  // the delivered text, which keeps the ordering real: for
  // `report\n[PA_KEYBOARD]: {...}\nNO_OUTPUT` the remainder keeps the sentinel
  // line and the send is suppressed.
  const afterMarkerRaw = output.slice(markerLineStart + MARKER.length);
  const lineNl = afterMarkerRaw.indexOf('\n');
  const cleaned = (output.slice(0, cleanedEnd) + (lineNl >= 0 ? afterMarkerRaw.slice(lineNl) : '')).trim();

  console.warn(`[run] ignoring retired [PA_KEYBOARD] envelope (skill '${skillName}')`);
  return { text: cleaned };
}

/**
 * A skill that declares `operator_output` exists to DELIVER something. If it exits 0
 * with empty/whitespace-only stdout, nothing is sent AND the run is recorded 'success'
 * — a completely silent no-op that no alert, log, or backoff ever notices. Reference
 * case from the 2026-07-16..21 audit: ~/.pa/logs/oracle/20260717-081242-b56c4e.log is
 * 0 BYTES after 436s of runtime, recorded status 'success', delivered nothing.
 * Treat that shape as a failure so it reaches consecutiveFailures / the AI-098 backoff.
 *
 * DO NOT WIDEN THIS SCOPE. The `operatorOutput` guard is load-bearing, not cosmetic:
 * `reminders` runs on `* * * * *` (1440 runs/day) and legitimately produces no output
 * on the overwhelming majority of them — it declares no operator_output, and applying
 * this rule to it would manufacture a 1440-failures-per-day outage.
 *
 * The designed escape hatch for an operator_output skill that legitimately has nothing
 * to say is the NO_OUTPUT sentinel (isNoOutputSentinel above) — an explicit "I ran, I
 * decided there is nothing to send". EMPTY output is not the sentinel; it is silence,
 * and silence is indistinguishable from a crashed pipeline.
 */
export function isSilentNoOp(
  success: boolean,
  output: string | undefined,
  operatorOutput?: boolean,
): boolean {
  if (!success) return false; // already recorded as a failure — nothing to reclassify
  if (operatorOutput !== true) return false; // SCOPE GUARD — see the 'reminders' note above
  return !output || output.trim() === '';
}

/**
 * AI-323 (WP13; AI-329 is its folded duplicate) — the strict_output contract's
 * verdict vocabulary. The silent-no-op rule above catches EMPTY output only; a
 * worker that narrates ("I have launched the build...") and exits 0 with no
 * Step-4 verdict is still recorded 'success'. A skill that declares
 * `strict_output: true` opted into "an exit-0 run must END in a verdict", so
 * success requires one of these markers in the output. This constant IS the
 * documented-equivalents table: a future skill with its own verdict vocabulary
 * appends its marker here (one line, one test), it is never special-cased at
 * the check site. The marker strings are emitted by real skills — e.g. the
 * git-workflow family's Step-4 report lines (`✅ commit: <sha> ...`,
 * `ℹ️ commit: nothing to commit ...`, `COMMIT-DEFERRED: <reason>`).
 */
export const STRICT_OUTPUT_VERDICT_MARKERS = ['✅', 'ℹ️', '⚠️', 'COMMIT-DEFERRED'] as const;

/**
 * Pure check behind the strict_output contract: does the worker's output carry
 * any verdict marker? Deliberately substring-based (not line-anchored): workers
 * prefix reasoning/preamble before the verdict line (the same reason the
 * NO_OUTPUT sentinel check looks at the last non-empty line rather than the
 * first). An empty/undefined output never satisfies — that shape is the
 * silent-no-op rule's territory when operator_output is declared, and is
 * equally action-less when it is not.
 */
export function hasStrictOutputVerdict(output: string | undefined): boolean {
  if (!output) return false;
  return STRICT_OUTPUT_VERDICT_MARKERS.some((m) => output.includes(m));
}

// ---------------------------------------------------------------------------
// AI-325 — the deterministic fast path for `pa run commit -- <files>`
// ---------------------------------------------------------------------------

/**
 * The one skill whose SKILL.md pipeline the fast path implements. The commit
 * skill's steps 1-5 ARE a mechanical pipeline when the caller names explicit
 * paths — reconcile --check, the claims gate, `git add` the named paths,
 * docs-lint when a budgeted doc is staged, `git commit -- <paths>`, verify
 * the commit landed — and the 2026-09-17/18 measurements showed the LLM
 * worker added only latency (104s-747s), a Chrome/Playwright spawn tree, and
 * the narration-only false-exit flake class. The fast path runs the same
 * pipeline deterministically, in seconds, holding the git-workflow lock for
 * seconds instead of ~10 minutes.
 *
 * The gate is name-keyed (`commit`), NOT frontmatter-keyed: the pipeline below
 * is that skill's own documented contract, so no new frontmatter field and no
 * skills.ts whitelist change is involved. `push`/`push-public`/
 * `investigate-flagged` share the `git-workflow` exclusive_resource but have
 * judgment-bearing pipelines and are never fast-pathed. No-args survey mode
 * (grouping judgment is real) keeps the LLM worker — unchanged behavior.
 */
export const COMMIT_FASTPATH_SKILL = 'commit';

/**
 * F2 (AI-325 verify, 2026-10-11): the operator-facing /commit wrapper
 * (.claude/skills/commit/SKILL.md) mandates `pa run commit -- -- <files>`;
 * bin/pa.ts slices extraArgs after the FIRST `--`, so the fast path receives
 * `['--', <files>...]` — a literal `'--'` element that is a separator
 * artifact of the CLI slice, never a path. ONE leading `'--'` is stripped by
 * BOTH the gate and the wiring (this one helper — they must never disagree).
 * A SECOND `--` survives as a list element, is not a path, and stays the hard
 * loud error it already was (git add refuses the pathspec, exit 128).
 */
export function stripLeadingDashDash(extraArgs: string[]): string[] {
  return extraArgs.length > 0 && extraArgs[0] === '--' ? extraArgs.slice(1) : extraArgs;
}

/** Extract the caller-supplied commit subject from `pa run commit` extraArgs
 *  before the path list reaches stripLeadingDashDash. `--message <text>`,
 *  `-m <text>`, `--message=<text>` and `-m=<text>` are recognized ANYWHERE
 *  except past a `--` separator — `--` keeps its existing escape semantics
 *  byte-for-byte (everything after it is a path, so a file literally named
 *  `-m` still commits). The returned `paths` keep their original order and
 *  every non-flag element verbatim (including a leading `--`).
 *  A flag with NO usable value (end of args, or an empty/whitespace value —
 *  which would otherwise silently fall back to the default subject) returns
 *  `error`; the call site surfaces it as a loud failure, never a quiet
 *  default. */
export function parseCommitFastPathArgs(extraArgs: string[]): { paths: string[]; subject?: string; error?: string } {
  const paths: string[] = [];
  let subject: string | undefined;
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i];
    if (arg === '--') {
      for (let j = i; j < extraArgs.length; j++) paths.push(extraArgs[j]);
      break;
    }
    if (arg === '--message' || arg === '-m') {
      const value = extraArgs[i + 1];
      if (value === undefined || value.trim() === '') {
        return { paths, error: `${arg} requires a value — the commit subject` };
      }
      subject = value;
      i++;
      continue;
    }
    if (arg.startsWith('--message=')) {
      const value = arg.slice('--message='.length);
      if (value.trim() === '') {
        return { paths, error: '--message requires a value — the commit subject' };
      }
      subject = value;
      continue;
    }
    if (arg.startsWith('-m=')) {
      const value = arg.slice(3);
      if (value.trim() === '') {
        return { paths, error: '-m requires a value — the commit subject' };
      }
      subject = value;
      continue;
    }
    paths.push(arg);
  }
  return subject === undefined ? { paths } : { paths, subject };
}

export function shouldUseCommitFastPath(skillName: string, extraArgs: string[]): boolean {
  if (skillName !== COMMIT_FASTPATH_SKILL) return false;
  const paths = stripLeadingDashDash(extraArgs);
  return paths.length > 0 && paths.join('').trim() !== '';
}

// ---------------------------------------------------------------------------
// Push landing gate (2026-11-23) — a `push` run is successful ONLY if the
// remote actually landed
// ---------------------------------------------------------------------------

/**
 * The one skill whose landing the run command verifies. Name-keyed (precedent:
 * COMMIT_FASTPATH_SKILL above), NOT frontmatter-keyed, and EXACT equality
 * only: `push-public` and every other skill are deliberately NOT gated —
 * push-public ships to a different remote, out of this gate's scope.
 *
 * Incident (meta ~/.pa/logs/push/20261123-033903-f87144): the 03:39Z push
 * run recorded `"status": "success"` but was torn down mid-work by the run
 * supervisor and never uploaded anything (origin/main unchanged since Nov 11;
 * 452 commits still local). `pa run push` records whatever the worker
 * settled, and a settled-success with no landing is a lie every consumer
 * inherits (conversation retries, run records, backoff resets). The nightly
 * wrapper (pa/scripts/push-cadence.mjs) already treats LANDING as
 * authoritative (its Step-8 post-check: remote tip === local HEAD ⇒ pushed).
 * This gate holds the run command to the same doctrine.
 */
export const PUSH_LANDING_SKILL = 'push';

/** Per-arm git timeout — same 30 s the nightly wrapper's gitOut uses; the
 *  whole gate is two synchronous spawns, ≤60 s worst case. */
const PUSH_LANDING_GIT_TIMEOUT_MS = 30_000;

export interface PushLandingDetail {
  verdict: 'landed' | 'not-landed' | 'unverifiable';
  /** Local HEAD sha (null when rev-parse failed). */
  localHead: string | null;
  /** Remote refs/heads/main tip (null when ls-remote failed or the ref is absent). */
  remoteTip: string | null;
  /** One-line git error backing an `unverifiable` verdict (null otherwise). */
  gitError: string | null;
}

/** One git invocation, push-cadence.mjs's gitOut shape: sync spawn, utf8,
 *  windowsHide, timeout, non-zero ⇒ { ok: false } with the FIRST stderr line
 *  kept for the honest unverifiable message. */
function pushLandingGitOut(args: string[], cwd: string): { ok: boolean; out: string; err: string | null } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: PUSH_LANDING_GIT_TIMEOUT_MS });
  if (r.status !== 0) {
    const raw = (r.stderr || r.stdout || '').trim();
    const err = raw.split(/\r?\n/)[0] || `git ${args[0]} exited ${r.status ?? 'signal'}`;
    return { ok: false, out: '', err };
  }
  return { ok: true, out: (r.stdout || '').trim(), err: null };
}

/**
 * The landing check, mirroring push-cadence.mjs's lsRemoteTip/revParseHead
 * doctrine: `git rev-parse HEAD` (non-zero ⇒ unverifiable), then
 * `git ls-remote origin refs/heads/main` (non-zero ⇒ unverifiable). Tips
 * equal (including both resolving to the same 40-hex) ⇒ landed — this covers
 * both a real push AND a legitimate nothing-to-push run (equal tips). Both
 * ok but different, or the remote ref absent while a local HEAD exists ⇒
 * not-landed.
 */
export function verifyPushLandingDetail(repoRoot: string, remoteName = 'origin', branchName = 'main'): PushLandingDetail {
  const head = pushLandingGitOut(['rev-parse', 'HEAD'], repoRoot);
  if (!head.ok) {
    return { verdict: 'unverifiable', localHead: null, remoteTip: null, gitError: head.err };
  }
  const localHead = head.out.split(/\r?\n/)[0].trim();
  const remote = pushLandingGitOut(['ls-remote', remoteName, `refs/heads/${branchName}`], repoRoot);
  if (!remote.ok) {
    return { verdict: 'unverifiable', localHead, remoteTip: null, gitError: remote.err };
  }
  const line = remote.out.split(/\r?\n/)[0] || '';
  const remoteTip = (line.split(/\s/)[0] || '') || null;
  if (!remoteTip) {
    // Remote ref absent (never pushed) while a local HEAD exists = not-landed.
    return { verdict: 'not-landed', localHead, remoteTip: null, gitError: null };
  }
  return remoteTip === localHead
    ? { verdict: 'landed', localHead, remoteTip, gitError: null }
    : { verdict: 'not-landed', localHead, remoteTip, gitError: null };
}

/** The last `APPROVAL: <tag>` line of a handover's output (build-spec 2.5), or null. */
export function lastApprovalTag(output: string): string | null {
  let tag: string | null = null;
  for (const line of output.split(/\r?\n/)) {
    const m = /^APPROVAL: (\S+)\s*$/.exec(line);
    if (m) tag = m[1];
  }
  return tag;
}

export interface FlowLandingDetail {
  verdict: 'landed' | 'queued' | 'not-landed' | 'unverifiable';
  /** One line for the error or the output note. */
  detail: string;
}

/**
 * Landing check with a NON-degenerate ref map (build-spec 2.2, 2.5, WP-18). The push
 * skill hands the candidate over and prints `APPROVAL: <tag>`; the Mac publisher answers
 * with the outcome tag `outcome/<machine>/<stamp>` on the private remote. The record is
 * read only through lib/flow/records.ts (the single parser).
 */
export function verifyFlowLanding(repoRoot: string, refs: TrunkRefs, output: string): FlowLandingDetail {
  const approval = lastApprovalTag(output);
  if (!approval) {
    return /FLOW HANDOVER NOTHING-NEW/.test(output)
      ? { verdict: 'landed', detail: 'nothing new to publish' }
      : { verdict: 'not-landed', detail: 'no APPROVAL line in the push output; nothing was handed over' };
  }
  let name: { machine: string; stamp: string };
  try { name = parseApprovalName(approval); } catch (e: any) {
    return { verdict: 'not-landed', detail: `malformed APPROVAL tag ${approval}: ${e?.message ?? e}` };
  }
  const outcomeRef = `refs/tags/${outcomeName(name.machine, name.stamp)}`;
  const ls = pushLandingGitOut(['ls-remote', refs.private_remote, outcomeRef], repoRoot);
  if (!ls.ok) return { verdict: 'unverifiable', detail: `cannot read the outcome tag from ${refs.private_remote} (${ls.err})` };
  if (!ls.out.trim()) return { verdict: 'queued', detail: `queued for publication (${approval})` };
  const fetched = pushLandingGitOut(['fetch', '--quiet', refs.private_remote, outcomeRef], repoRoot);
  if (!fetched.ok) return { verdict: 'unverifiable', detail: `cannot fetch the outcome tag (${fetched.err})` };
  const raw = pushLandingGitOut(['cat-file', 'tag', 'FETCH_HEAD'], repoRoot);
  if (!raw.ok) return { verdict: 'unverifiable', detail: `cannot read the outcome tag (${raw.err})` };
  let outcome;
  try { outcome = parseOutcome(tagBodyOf(raw.out)); } catch (e: any) {
    return { verdict: 'unverifiable', detail: `unreadable outcome record for ${approval}: ${e?.message ?? e}` };
  }
  if (outcome.result === 'refused') {
    return { verdict: 'not-landed', detail: `outcome refused for ${approval}: reason ${outcome.reason}` };
  }
  if (outcome.result !== 'published') {
    return { verdict: 'not-landed', detail: `outcome ${outcome.result} for ${approval}: reason ${outcome.reason}` };
  }
  const pub = pushLandingGitOut(['fetch', '--quiet', refs.public_remote, `refs/heads/${refs.merge_branch}`], repoRoot);
  if (!pub.ok) return { verdict: 'unverifiable', detail: `cannot read ${refs.public_remote}/${refs.merge_branch} (${pub.err})` };
  const tip = pushLandingGitOut(['rev-parse', 'FETCH_HEAD'], repoRoot);
  if (!tip.ok) return { verdict: 'unverifiable', detail: `cannot read the public ${refs.merge_branch} tip (${tip.err})` };
  const anc = spawnSync('git', ['merge-base', '--is-ancestor', outcome.published, tip.out], { cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: PUSH_LANDING_GIT_TIMEOUT_MS });
  return anc.status === 0
    ? { verdict: 'landed', detail: `published ${outcome.published}` }
    : { verdict: 'not-landed', detail: `outcome published ${outcome.published} but public ${refs.merge_branch} (${tip.out}) does not contain it` };
}

/** Tri-state form of the landing check (the exported test seam). */
export function verifyPushLanding(repoRoot: string): 'landed' | 'not-landed' | 'unverifiable' {
  return verifyPushLandingDetail(repoRoot).verdict;
}

/**
 * Repo root the landing check runs in, in order: PA_RUN_PUSH_LANDING_REPO
 * (test seam AND ops override) → the skill's frontmatter `cwd` (call sites
 * pass skill.frontmatter.cwd) → the PROFILE root resolved from THIS module's
 * location (restructure SPEC §5.7 step 3 / WP-14 "cwd=P"; single mode
 * resolves to the framework root — the same module-anchored doctrine as the
 * maintenance jobs: never process.cwd(), which Task Scheduler launches from
 * System32). Exported so the two-root default test exercises this exact
 * fallback.
 */
export async function resolvePushLandingRepoRoot(skillCwd?: string): Promise<string> {
  const seam = process.env.PA_RUN_PUSH_LANDING_REPO;
  if (seam && seam.trim() !== '') return resolvePath(seam);
  if (skillCwd && skillCwd.trim() !== '') return resolvePath(skillCwd);
  return profileRoot(__filename);
}

/** Injectable IO for runCommitFastPath — every arm defaults to the real
 *  producer; tests pin fakes per arm (the same doctrine as git-guard's
 *  GitGuardOptions / provision's ProvisionIo). */
export interface CommitFastPathDeps {
  /** Drift scan (reconcile --check's engine). Default: lib/tree-drift detectDrift. */
  detectDriftFn?: (repoRoot: string) => Promise<DriftFinding[]>;
  /** The claims gate. Default: checkGitWorkflowAllowed with claimsCheck. */
  gitGuardFn?: (cwd: string, session: string | undefined, paths: string[]) => Promise<GitGuardResult>;
  /** Budgeted-doc enumeration for the docs-lint arm. Default: docs-lint. */
  budgetedDocFilesFn?: (repoRoot: string) => string[];
  /** The budget check itself, restricted to this landing's staged docs. */
  docBudgetFailuresFn?: (repoRoot: string, only: string[]) => DocBudgetFailure[];
  /** Bus notify to a deferred path's claim holder. Default: sendBusMessage. */
  sendBusFn?: (input: { from: string; to: string; body: string }) => Promise<unknown>;
  /** Active-reservation reader used to resolve a deferred path's holder bus
   *  address (ClaimBlock.reservation deliberately omits `bus`).
   *  Default: lib/reservations readActive. */
  readActiveFn?: (now: number) => Promise<Reservation[]>;
  /** The git executor. Default: execFile('git', ...) with windowsHide. */
  runGitFn?: (cwd: string, args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  /** The calling session's claims-gate identity (exempts its own claims).
   *  Default: PA_SESSION — the same env `pa git-guard` children read. */
  session?: string;
  /** The caller's bus address, the `from` on holder notifications.
   *  Default: PA_BUS_ADDRESS. Absent/invalid → notifications are skipped
   *  (noted in the output), never fatal. */
  fromAddress?: string;
  /** Caller-supplied commit subject (`--message`/`-m` at the `pa run commit`
   *  call site). Present and non-blank after trimming → used verbatim as the
   *  git subject; blank/absent → the deterministic default. The ref-id stays
   *  in the body, never the subject. */
  subject?: string;
  /** Override the generated `_Ref:` id (tests; production generates 12 hex). */
  refId?: string;
}

function defaultRunGit(cwd: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      // Nonzero exit: err.code is the numeric exit status, stderr is git's.
      // Spawn failure (git missing): err.code is a string like 'ENOENT' —
      // normalize to code null so every caller's nonzero branch treats it as
      // the loud failure it is, with the error text preserved on stderr.
      const numericCode = err && typeof (err as any).code === 'number' ? (err as any).code as number : err ? null : 0;
      resolve({
        code: numericCode,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: err && typeof (err as any).code !== 'number'
          ? String(err)
          : (typeof stderr === 'string' ? stderr : ''),
      });
    });
  });
}

function normalizeComparePath(p: string): string {
  return p.split('\\').join('/').replace(/^\.\//, '');
}

/** A Windows drive-letter absolute spelling — absolute on every OS, so it
 *  must never be handed to POSIX path.resolve/relative (which read `C:/…`
 *  as a relative segment). Used by runCommitFastPath's F1 normalization. */
const WIN_DRIVE_ABS = /^[A-Za-z]:[/\\]/;

/**
 * The mechanical pipeline, in the commit skill's own step order. Every
 * terminal state emits a verdict marker (✅ / ℹ️ / ⚠️ / COMMIT-DEFERRED), so a
 * strict_output skill passes the gate honestly by construction — the fast
 * path IS the affirmative verdict; a silent no-op is impossible (AI-323
 * composition). Success-shaped terminals return success:true; the
 * `COMMIT-DEFERRED` all-blocked case DELIBERATELY returns success:true too —
 * handleSkillResult's existing deferred downgrade (AI-255 B1) owns it and
 * records the distinct exitCode 2, exactly as it does for the LLM path's
 * marker line. The claims-split semantics (defer foreign-claimed paths, notify
 * each holder on the bus, commit the remainder) are the 2026-09-29 phase-3
 * behavior, preserved through the same guard data (GitGuardResult.claimBlocks).
 */
export async function runCommitFastPath(
  namedPaths: string[],
  repoRoot: string,
  deps: CommitFastPathDeps = {},
): Promise<CommandResult> {
  const refId = deps.refId ?? `s-${randomBytes(6).toString('hex')}`;
  const detectDriftFn = deps.detectDriftFn ?? ((root: string) => detectDrift(root));
  const gitGuardFn = deps.gitGuardFn
    ?? ((cwd: string, session: string | undefined, paths: string[]) =>
      checkGitWorkflowAllowed({ cwd, claimsCheck: { ...(session ? { session } : {}), paths } }));
  const budgetedDocFilesFn = deps.budgetedDocFilesFn ?? ((root: string) => budgetedDocFiles(root));
  const docBudgetFailuresFn = deps.docBudgetFailuresFn ?? ((root: string, only: string[]) => docBudgetFailures(root, only));
  const sendBusFn = deps.sendBusFn ?? ((input: { from: string; to: string; body: string }) => sendBusMessage(input));
  const readActiveFn = deps.readActiveFn ?? readActive;
  const runGitFn = deps.runGitFn ?? defaultRunGit;
  const session = deps.session ?? process.env.PA_SESSION;
  const fromAddress = deps.fromAddress ?? process.env.PA_BUS_ADDRESS;

  const fail = (output: string, error: string): CommandResult => ({
    success: false,
    output,
    error,
    exitCode: 1,
  });
  const refTail = `\n_Ref: ${refId}_`;

  // F1 (AI-325 verify, 2026-10-11): normalize EVERY caller spelling to a
  // repo-relative path BEFORE anything gates or splits. git-guard's
  // normalizeTarget nulls absolute and `..`-spelled targets and its target
  // loop silently drops the nulls — a list that normalizes to nothing there
  // is a VACUOUS PASS, and the raw spelling then rode straight into
  // `git add -- <abs>`, which stages it fine: an absolute-spelled
  // foreign-claimed path COMMITTED through the fast path (proven live).
  // Structural closure: the guard, the split, the drift comparison, staging,
  // the commit pathspec and the landed-verify ALL consume only the normalized
  // forms — normalizeTarget never sees a raw spelling again. A spelling that
  // resolves OUTSIDE the repo (or normalizes to nothing) is itself a foreign
  // input: the run refuses with it named (exitCode 2, the deferred-class
  // code — never a vacuous pass, never a guess about what the caller meant).
  const toRepoRelative = (spelling: string): string | null => {
    let rel: string;
    if (WIN_DRIVE_ABS.test(spelling)) {
      // A Windows drive-letter spelling (C:/repo/docs/x.md) is absolute on
      // EVERY platform. POSIX path.resolve treats it as a relative segment
      // and mangles the normalization (CI ubuntu/macos 2026-11-01: the
      // fixture root `C:/repo` normalized to `C:/repo/docs/x.md`, and the
      // raw spelling rode into the guard). Relativize textually: forward
      // slashes, strip the repo-root prefix (case-insensitive — Windows
      // roots are), refuse anything not under the spelled root.
      const normRepo = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '');
      const normPath = spelling.replace(/\\/g, '/');
      if (normRepo === '' || !normPath.toLowerCase().startsWith(`${normRepo.toLowerCase()}/`)) return null;
      rel = normPath.slice(normRepo.length + 1);
    } else {
      const resolved = resolvePath(repoRoot, spelling);
      rel = relativePath(repoRoot, resolved).split('\\').join('/');
    }
    if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolutePath(rel) || WIN_DRIVE_ABS.test(rel)) return null;
    return rel;
  };
  const normalizedPaths: string[] = [];
  const refusedSpellings: string[] = [];
  for (const p of namedPaths) {
    const rel = toRepoRelative(p);
    if (rel === null) refusedSpellings.push(p);
    else normalizedPaths.push(rel);
  }
  if (refusedSpellings.length > 0) {
    return {
      success: false,
      exitCode: 2,
      output: `⚠️ commit: refused — ${refusedSpellings.length} named path(s) do not resolve inside the repo (${repoRoot}):`
        + `\n${refusedSpellings.map((p) => `  ${p}`).join('\n')}`
        + `\nName each path repo-relative; nothing was staged or committed.${refTail}`,
      error: `commit fast path: ${refusedSpellings.length} named path(s) resolve outside the repo — refusing (never an ungated pass)`,
    };
  }
  const named = normalizedPaths;

  // Step: reconcile --check. A named path whose worktree content matches an
  // ancestor of HEAD is a reversion — committing it mechanically would land
  // the reversion silently, so the run refuses BEFORE staging. Findings on
  // paths the caller did NOT name are other sessions' concern: reported in
  // the output, never blocking.
  let driftNotes: string[] = [];
  try {
    const findings = await detectDriftFn(repoRoot);
    const namedSet = new Set(named);
    const blocking = findings.filter((f) => namedSet.has(normalizeComparePath(f.path)));
    driftNotes = findings
      .filter((f) => !namedSet.has(normalizeComparePath(f.path)))
      .map((f) => `  drift (not a named path, informational): ${f.path} matches ${f.ancestorSha.slice(0, 12)} — pa reconcile --merge ${f.path}`);
    if (blocking.length > 0) {
      return fail(
        `⚠️ commit: refused — ${blocking.length} named path(s) reverted to an ancestor of HEAD:\n`
        + blocking.map((b) => `  ${b.path} (matches ${b.ancestorSha.slice(0, 12)})`).join('\n')
        + `\nRestore or fix forward first: pa reconcile --restore <path>${refTail}`,
        `commit fast path: the drift gate refused ${blocking.length} named path(s) — reverted content must not be committed mechanically`,
      );
    }
  } catch (err: any) {
    return fail(
      `⚠️ commit: reconcile --check failed: ${err?.message ?? String(err)}${refTail}`,
      `commit fast path: the drift scan itself failed — refusing to commit on an unverifiable tree: ${err?.message ?? String(err)}`,
    );
  }

  // Step: the claims gate (AI-243). Foreign-claimed paths are DEFERRED, not
  // fatal — the split behavior. A refusal WITHOUT claimBlocks (work-tree,
  // config, guard-error, git failure) is fatal: nothing here may be committed.
  let guard: GitGuardResult;
  try {
    guard = await gitGuardFn(repoRoot, session, named);
  } catch (err: any) {
    return fail(
      `⚠️ commit: claims gate crashed: ${err?.message ?? String(err)}${refTail}`,
      `commit fast path: the claims gate crashed: ${err?.message ?? String(err)}`,
    );
  }
  if (!guard.allowed && (guard.kind === 'guard-error' || !(guard.claimBlocks && guard.claimBlocks.length > 0))) {
    return fail(
      `⚠️ commit: git-guard refused — ${guard.reason}${refTail}`,
      `commit fast path: git-guard refused — ${guard.reason}`,
    );
  }
  const blocked = guard.claimBlocks ?? [];
  const blockedSet = new Set(blocked.map((b) => normalizeComparePath(b.path)));
  const remaining = named.filter((p) => !blockedSet.has(normalizeComparePath(p)));

  // ClaimBlock.reservation is Pick<Reservation, 'id'|'session'|'note'|
  // 'expiresAt'> — deliberately narrow, no bus address — so the holder
  // notification resolves the address from the reservations store itself (the
  // same active rows the guard read). An unreadable store degrades to
  // "not notified", noted in the output, never fatal.
  let activeRows: Reservation[] = [];
  if (blocked.length > 0) {
    try {
      activeRows = await readActiveFn(Date.now());
    } catch {
      activeRows = [];
    }
  }
  const busForBlockedPath = (path: string): string | undefined => {
    const norm = normalizeComparePath(path);
    const row = activeRows.find((r) => r.paths.some((p) => normalizeComparePath(p) === norm));
    return row?.bus;
  };

  // Best-effort bus notify to each deferred path's holder (the split contract:
  // the owner learns their claimed path was excluded, by whom and why). A
  // missing/invalid address on either side skips the send — noted, never fatal.
  const notifyNotes: string[] = [];
  for (const b of blocked) {
    const holder = busForBlockedPath(b.path);
    if (!holder || !fromAddress) {
      notifyNotes.push(`  deferred (foreign claim, holder ${b.reservation.session} — no bus address, not notified): ${b.path}`);
      continue;
    }
    if (!validateAddress(holder).ok || !validateAddress(fromAddress).ok) {
      notifyNotes.push(`  deferred (foreign claim, holder ${b.reservation.session} — invalid bus address, not notified): ${b.path}`);
      continue;
    }
    try {
      await sendBusFn({
        from: fromAddress,
        to: holder,
        body: `commit (deterministic fast path, ${refId}): excluded your claimed path "${b.path}" from this commit — held by ${b.reservation.session} until ${b.reservation.expiresAt}. The commit proceeded without it.`,
      });
      notifyNotes.push(`  deferred (foreign claim, holder ${b.reservation.session} — notified on the bus): ${b.path}`);
    } catch (err: any) {
      notifyNotes.push(`  deferred (foreign claim, holder ${b.reservation.session} — bus notify failed: ${err?.message ?? String(err)}): ${b.path}`);
    }
  }

  if (remaining.length === 0) {
    // Nothing remains: the COMMIT-DEFERRED marker line is the verdict. This
    // function returns success:true on purpose — handleSkillResult's existing
    // deferred downgrade (AI-255 B1) records the honest failure with the
    // distinct exitCode 2, the same path the LLM worker's marker line takes.
    return {
      success: true,
      exitCode: 0,
      output: notifyNotes.join('\n')
        + (notifyNotes.length > 0 ? '\n' : '')
        + `COMMIT-DEFERRED: all ${named.length} named path(s) are under foreign active claims — nothing committed.${refTail}`,
    };
  }

  // Step: stage EXACTLY the caller-named paths that survived the split. Never
  // -A, never -u; unlisted dirty files are other sessions' work-in-progress.
  const add = await runGitFn(repoRoot, ['add', '--', ...remaining]);
  if (add.code !== 0) {
    return fail(
      `⚠️ commit: git add failed (exit ${add.code}):\n${add.stderr.trim() || add.stdout.trim()}${refTail}`,
      `commit fast path: git add failed (exit ${add.code}): ${add.stderr.trim() || add.stdout.trim()}`,
    );
  }

  // Step: docs-lint ONLY when a budgeted doc is among the staged paths (the
  // budgeted set is repo-relative; normalize the caller's spelling before the
  // intersection). On a budget failure the paths stay STAGED — unstaging them
  // would be a `git reset`-family op the commit skill's standing rules forbid
  // — and the run fails loudly with each budget message.
  const budgeted = new Set(budgetedDocFilesFn(repoRoot));
  const stagedBudgeted = remaining.filter((p) => budgeted.has(normalizeDocPath(repoRoot, p)));
  if (stagedBudgeted.length > 0) {
    let failures: DocBudgetFailure[] = [];
    try {
      failures = docBudgetFailuresFn(repoRoot, stagedBudgeted);
    } catch (err: any) {
      return fail(
        `⚠️ commit: docs-lint crashed: ${err?.message ?? String(err)}${refTail}`,
        `commit fast path: docs-lint crashed: ${err?.message ?? String(err)}`,
      );
    }
    if (failures.length > 0) {
      return fail(
        `⚠️ commit: docs-lint budget failure(s) on the staged doc(s) — nothing was committed:\n`
        + failures.map((f) => `  ${f.message}`).join('\n')
        + `\nThe paths remain STAGED; fix the budgets and run the commit again.${refTail}`,
        `commit fast path: ${failures.length} docs-lint budget failure(s) on staged path(s)`,
      );
    }
  }

  // Step: commit with the pathspec form. Subject: the caller's --message
  // verbatim (deps.subject, trimmed non-blank) or the deterministic default
  // — the caller's text is never prefixed, decorated or suffixed. The body is
  // unchanged: one path per line + the run's ref-id.
  const subject = deps.subject?.trim() || `commit: ${remaining.length} caller-named path(s) (deterministic fast path)`;
  const body = `${remaining.map((p) => `- ${p}`).join('\n')}\n\n_Ref: ${refId}_`;
  const commit = await runGitFn(repoRoot, ['commit', '-m', subject, '-m', body, '--', ...remaining]);
  if (commit.code !== 0) {
    const combined = `${commit.stdout}\n${commit.stderr}`;
    if (/nothing to commit/i.test(combined)) {
      return {
        success: true,
        exitCode: 0,
        output: `ℹ️ commit: nothing to commit — the named path(s) had no changes.`
          + (driftNotes.length > 0 ? `\n${driftNotes.join('\n')}` : '')
          + refTail,
      };
    }
    // AI-436 landed-verify BEFORE failure classification, by CONTENT (not git's
    // message text): if no named path has a staged/unstaged diff or is untracked,
    // every path already equals HEAD — an idempotent landing, not a failure.
    const pending = await runGitFn(repoRoot, ['status', '--porcelain', '--', ...remaining]);
    if (pending.code === 0 && pending.stdout.trim() === '') {
      const headNow = await runGitFn(repoRoot, ['rev-parse', 'HEAD']);
      const headShort = headNow.code === 0 ? headNow.stdout.trim().slice(0, 12) : 'unresolved';
      return {
        success: true,
        exitCode: 0,
        output: `ℹ️ commit: idempotent landing — the named path(s) are already at HEAD (${headShort}); nothing left to commit.`
          + (driftNotes.length > 0 ? `\n${driftNotes.join('\n')}` : '')
          + refTail,
      };
    }
    return fail(
      `⚠️ commit: git commit failed (exit ${commit.code}):\n${commit.stderr.trim() || commit.stdout.trim()}${refTail}`,
      `commit fast path: git commit failed (exit ${commit.code}): ${commit.stderr.trim() || commit.stdout.trim()}`,
    );
  }

  // Step: verify the commit LANDED — the pathspec-limited log tip must be the
  // new HEAD. A commit that didn't land what it claimed is the exact
  // false-success class strict_output exists for; report it as the failure it is.
  const head = await runGitFn(repoRoot, ['rev-parse', 'HEAD']);
  const landed = await runGitFn(repoRoot, ['log', '-1', '--format=%H', '--', ...remaining]);
  const headSha = head.code === 0 ? head.stdout.trim() : '';
  const landedSha = landed.code === 0 ? landed.stdout.trim() : '';
  if (!headSha || !landedSha || headSha !== landedSha) {
    return fail(
      `⚠️ commit: post-commit verification FAILED — HEAD (${headSha.slice(0, 12) || 'unresolvable'}) is not the tip of the committed paths per git log (${landedSha.slice(0, 12) || 'nothing'}). Treat this commit as unverified.${refTail}`,
      `commit fast path: post-commit verification failed — HEAD ${headSha.slice(0, 12) || '(none)'} != pathspec log tip ${landedSha.slice(0, 12) || '(none)'}`,
    );
  }

  const lines = [
    `✅ commit: ${headSha} ("${subject}") — local only, not pushed. Run /push when ready to ship it.`,
    ...remaining.map((p) => `  committed: ${p}`),
    ...notifyNotes,
    ...driftNotes,
    `_Ref: ${refId}_`,
  ];
  return { success: true, exitCode: 0, output: lines.filter((l) => l !== '').join('\n') };
}

/**
 * PA-3 (2026-11-28): `runCommitFastPath` is a SINGLE-repo primitive — it resolves
 * every caller path against one root. The commit skill's cwd is the profile
 * root in two-root mode, so a bare framework path used to be staged in P, fail
 * there, and be reported as a false "idempotent landing" while F stayed dirty.
 * This SET-site wrapper classifies the paths against `resolveRepos` (framework
 * first, profile second), then runs the EXISTING primitive once per repo, in
 * repo order, under the git-workflow locks the caller already holds. Single
 * mode delegates to the primitive byte-for-byte; no new git logic is added.
 */
export async function runCommitFastPathSet(
  namedPaths: string[],
  legacyRoot: string,
  deps: CommitFastPathDeps & {
    repoSetFn?: RepoSetSeams['repoSetFn'];
    repoRootFn?: RepoSetSeams['repoRootFn'];
  },
): Promise<CommandResult> {
  const refId = deps.refId ?? `s-${randomBytes(6).toString('hex')}`;
  const refTail = `\n_Ref: ${refId}_`;
  const repos = await resolveRepos(__filename, { repoSetFn: deps.repoSetFn, repoRootFn: deps.repoRootFn });
  const framework = repos.find((r) => r.id === 'framework');
  const profile = repos.find((r) => r.id === 'profile');

  // Repo-relative spelling of a caller path under one root, or null when the
  // spelling does not sit inside that root. Drive-letter absolutes are compared
  // textually (case/slash insensitive) — POSIX path.resolve mangles them.
  const insideRoot = (root: string, spelling: string): string | null => {
    if (WIN_DRIVE_ABS.test(spelling)) {
      const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
      const normPath = spelling.replace(/\\/g, '/');
      if (normRoot === '' || !normPath.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) return null;
      return normPath.slice(normRoot.length + 1);
    }
    const absRoot = resolvePath(root);
    const rel = relativePath(absRoot, resolvePath(absRoot, spelling)).split('\\').join('/');
    if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolutePath(rel) || WIN_DRIVE_ABS.test(rel)) return null;
    return rel;
  };
  const treeHas = async (root: string, spelling: string): Promise<boolean> => {
    const rel = insideRoot(root, spelling);
    if (rel === null) return false;
    try { await stat(resolvePath(root, rel)); return true; } catch { return false; }
  };
  const refusal = (reasons: string[]): CommandResult => ({
    success: false,
    exitCode: 2,
    output: `⚠️ commit: refused — ${reasons.length} named path(s) cannot be classified into the repo set:`
      + `\n${reasons.map((r) => `  ${r}`).join('\n')}`
      + `\nName framework paths bare and profile paths with the profile:: prefix; nothing was staged or committed.${refTail}`,
    error: `commit fast path (two-root): ${reasons.length} named path(s) could not be classified — refusing (never a wrong-repo landing)`,
  });

  const reasons: string[] = [];
  const classified: Array<{ id: RepoId; path: string; bare: boolean }> = [];
  for (const p of namedPaths) {
    if (p.startsWith('profile::')) {
      const rest = p.slice('profile::'.length);
      if (!profile) {
        reasons.push(`${p} — the profile repo is not in this repo set (single mode)`);
      } else if (rest === '') {
        reasons.push(`${p} — empty profile-relative path`);
      } else {
        classified.push({ id: 'profile', path: rest, bare: false });
      }
      continue;
    }
    if (WIN_DRIVE_ABS.test(p)) {
      // Absolute spelling: the repo whose root contains it wins (the most
      // specific root when roots are nested). No owner → framework, where the
      // primitive itself refuses an escaping spelling loudly.
      const owners = repos
        .map((repo) => ({ repo, rel: insideRoot(repo.root, p) }))
        .filter((m) => m.rel !== null)
        .sort((a, b) => b.repo.root.length - a.repo.root.length);
      classified.push(owners.length > 0
        ? { id: owners[0].repo.id, path: owners[0].rel!, bare: false }
        : { id: 'framework', path: p, bare: false });
      continue;
    }
    classified.push({ id: 'framework', path: p, bare: true });
  }

  if (framework && profile) {
    for (const c of classified) {
      // A bare path that lives in P's tree but not F's tree is almost always a
      // forgotten `profile::` prefix. Refuse rather than guess (PA-3).
      if (!c.bare || c.id !== 'framework') continue;
      if (await treeHas(profile.root, c.path) && !(await treeHas(framework.root, c.path))) {
        reasons.push(`${c.path} — exists only in the profile repo; prefix it with profile:: if that is what you meant`);
      }
    }
  }
  if (reasons.length > 0) return refusal(reasons);

  // Single mode: byte-identical behaviour and output (the primitive gets the
  // caller's original spellings and legacy root, never a qualified form).
  if (repos.length === 1) return runCommitFastPath(namedPaths, legacyRoot, deps);

  const groups = groupPathsByRepo(repos, classified.map((c) => qualifyPath(c.id, c.path)));
  const groupDeps: CommitFastPathDeps = { ...deps, refId };
  const parts: string[] = [];
  const errors: string[] = [];
  let success = true;
  let exitCode = 0;
  for (const group of groups) {
    const result = await runCommitFastPath(group.paths, group.repo.root, groupDeps);
    const label = group.repo.id === 'framework' ? 'framework' : 'profile';
    const body = (result.output ?? '')
      .split(/\r?\n/)
      .filter((line) => !/^\s*_Ref:.*_$/.test(line))
      .join('\n')
      .replace(/\s+$/, '');
    parts.push(`=== ${label} repo: ${group.repo.root.replace(/\\/g, '/')}\n${body}`);
    if (!result.success) {
      success = false;
      if (result.error) errors.push(result.error);
    }
    const code = result.exitCode ?? 0;
    if (code !== 0 && exitCode === 0) exitCode = code;
  }
  return {
    success,
    exitCode,
    output: `${parts.join('\n\n')}${refTail}`,
    ...(errors.length > 0 ? { error: errors.join('\n') } : {}),
  };
}

/**
 * Test seam for `handleSkillResult`'s delivery call: a suite pins transports
 * hermetically by injecting the demux's opts (cardFn / loadConfigFn /
 * readRegistryFn / appendDlqFn / paHomeDir — the sendTelegramFn member died
 * with the telegram leg). Pinned run.ts fields (skillName, quiet) always win
 * over the bag — same doctrine as notify.ts's `delivery` seam (W3 WP-2
 * addendum 4).
 */
export const __runDeliveryTestOpts: { opts?: DeliveryCallOpts } = {};

/**
 * One-line failure text for a non-delivered DeliveryResult. (The pre-WP-06
 * flattened-telegram SendResult rebuild arm — `reason:status:detail` — died
 * with the telegram delivery leg at WP-06/WP-12; card-door failures carry
 * their text directly.)
 */
export function describeDeliveryFailure(delivery: DeliveryResult): string {
  if (delivery.reason === 'send-failed' && delivery.detail) {
    return `send-failed: ${delivery.detail.slice(0, 200)}`;
  }
  return delivery.detail ? `${delivery.reason}: ${delivery.detail.slice(0, 200)}` : delivery.reason;
}

/** Split a '<chatId>_<threadId>' delivery key back into its record fields.
 *  '0_<seq>' pwa keys yield chatId '0' — honest, matches the stored key. */
export function splitConversationKey(key: string | undefined): { chatId?: string; threadId?: number } {
  if (!key) return {};
  const sep = key.lastIndexOf('_');
  if (sep <= 0) return { chatId: key };
  return { chatId: key.slice(0, sep), threadId: Number(key.slice(sep + 1)) };
}

/**
 * For cmd: shell skills, only inject explicitly declared secrets into the child env.
 * Returns empty object if no secrets declared — least-privilege by default.
 */
export function filterSecretsForShell(
  allSecrets: Record<string, string>,
  declaredSecrets?: string[],
): Record<string, string> {
  if (!declaredSecrets) return {};
  const filtered: Record<string, string> = {};
  for (const key of declaredSecrets) {
    if (allSecrets[key] !== undefined) {
      filtered[key] = allSecrets[key];
    }
  }
  return filtered;
}

/**
 * AI-193: Python on Windows writes stdout/stderr in the machine's legacy ANSI
 * codepage (cp1252 here) while this runner collects with UTF-8 `toString()`, so
 * em-dashes and middots in Python skill output arrive as U+FFFD; text mode also
 * translates LF to CRLF. PYTHONUTF8=1 forces UTF-8 stdio for the child.
 * Scoped to python-family commands (first token) — a no-op for everyone else.
 */
export function shellSkillExtraEnv(cmd: string): Record<string, string> {
  return /^["']?\s*python(?:\d+(?:\.\d+)*)?(?:\.exe)?\s/i.test(cmd)
    ? { PYTHONUTF8: '1' }
    : {};
}

/**
 * AI-193: normalize child output collected on Windows — Python text mode emits
 * CRLF, and every downstream consumer (Telegram, logs, sentinels) expects LF.
 * Applied once to the fully-collected string, NOT per chunk: a `\r` ending one
 * chunk with `\n` starting the next must still collapse.
 */
export function normalizeCollectedText(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/**
 * Skill-dispatch provenance env (WP-T3, 2026-09-22): the per-hop
 * `RunOptions.getEnv` hook that stamps PA_WORKER_CLI / PA_WORKER_MODEL /
 * PA_WORKER_EFFORT into the worker child's env — the keys voice-inbox's
 * task_complete.py/task_telemetry.py read into the ledger's worker_* columns.
 * Until this existed, `pa run` passed NO getEnv, so every skill-created task
 * recorded NULL provenance while bot dispatches (dispatch.ts's
 * buildWorkerProvenanceEnv, the same mechanism) stamped correctly.
 *
 * Resolution follows the D12 provenance honesty rule (failover worker
 * attribution, 2026-10-30): resolveWorkerPinnedLlm / resolveWorkerPinnedEffort
 * return ONLY a value actually passed to the CLI (a hop/session override or a
 * configured args pin that Model Settings has not switched off), never a
 * spec.default, a catalog/known CLI default, spec.values[0] or the display
 * placeholder. An unresolvable model or effort stays NULL, so the stamp
 * carries what this hop was told to run. getEnv is
 * evaluated per failover hop in worker-exec AFTER the secret_allowlist
 * filter, so a hop stamps its own resolved identity and the keys survive
 * allowlist-stripped workers. CLI always stamps (worker.name is always
 * known); model/effort stay absent when unresolvable → ledger NULL → the
 * PWA fails open, never records a lie.
 *
 * `route` (WP-A7): a hop's model/effort resolve through the worker's DECLARED
 * tunables only — the rule `buildHopExtraArgs` uses — so the stamp never names
 * a value the argv did not get; the routing bag lands last.
 */
export function buildSkillProvenanceEnv(worker: WorkerConfig, occurrenceAt?: string, route?: { hop?: DispatchHop; routingEnv?: Record<string, string> }): Record<string, string> | undefined {
  const overrides = route?.hop ? { ...(route.hop.model ? { model: route.hop.model } : {}), ...(route.hop.effort ? { effort: route.hop.effort } : {}) } : undefined;
  const env: Record<string, string> = { PA_WORKER_CLI: worker.name };
  const model = resolveWorkerPinnedLlm(worker, overrides);
  const effort = resolveWorkerPinnedEffort(worker, overrides);
  if (model) env.PA_WORKER_MODEL = model;
  if (effort) env.PA_WORKER_EFFORT = effort;
  if (occurrenceAt) env.PA_SKILL_OCCURRENCE = occurrenceAt;
  if (route?.routingEnv) Object.assign(env, route.routingEnv);
  return env;
}

/**
 * Turn an undelivered operator_output run into a recorded failure. Mutating
 * `result` in place is deliberate for the same reason the silent-no-op rule
 * above does it: `result` IS the object runCommand returns, so the caller,
 * `writeLog`, and catchup all see one consistent verdict.
 *
 * `inboxDelivery` (unified-routing-brain WP-0G, G4): when the skill declares
 * `frontmatter.inbox_delivery: true`, its REAL answer already landed via
 * `task_complete.py --create` — the operator_output declaration is a
 * best-effort courtesy copy of the same text. A courtesy-copy failure still
 * logs (at 'warn', not 'error') and still appends the line to `result.error`
 * for operator visibility, but does NOT flip `result.success` — so
 * `getLastSuccessfulRun` advances and catchup's overdue scan does not re-fire
 * the skill on a delivery-only hiccup. Absent/false: today's behavior,
 * byte-identical.
 */
function recordDeliveryFailure(
  result: CommandResult,
  skillName: string,
  worker: string,
  duration: number,
  detail: string,
  extra: Record<string, unknown> = {},
  inboxDelivery = false,
): void {
  log(inboxDelivery ? 'warn' : 'error', 'run', `Skill ${skillName} Operator delivery failed — ${detail}`, {
    skill: skillName,
    worker,
    duration,
    deliveryFailed: true,
    ...extra,
  });
  const line = `Operator delivery failed (${detail}). The skill produced output but it was never delivered.`;
  result.error = result.error ? `${result.error}\n${line}` : line;
  if (!inboxDelivery) {
    result.success = false;
  }
}

/**
 * Subject/severity/dedupKey for a skill-failure alert, discriminating on
 * `worker === 'lock'` — the sentinel runCommand passes when the
 * exclusive_resource wait timed out (run.ts:399, see runSkillBody). Lock
 * contention is expected multi-session behaviour, not a page: it read to the
 * operator as "Skill failed: commit" three times in one week
 * (the 2026-08-23 alerts-week review §5.5). Extracted as a pure,
 * directly-testable function (2026-08-23).
 *
 * ONE key per failure (backlog P3, 2026-10-16): every alert leg of one
 * failure shares this dedupKey. The old `skill-fail-topic-<skill>`/
 * `skill-lock-busy-topic-<skill>` side families are retired: one failure must
 * never open two families. WP-04 removed the skill-topic mirror leg entirely
 * (its destination died with the telegram_output contract) — the primary is
 * the only leg.
 */
export function lockSkipAlertFields(
  worker: string,
  skillName: string,
): { subject: string; severity: 'info' | 'warn' | 'error'; dedupKey: string } {
  const isLockSkip = worker === 'lock';
  return {
    subject: isLockSkip ? `Skill skipped (lock busy): ${skillName}` : `Skill failed: ${skillName}`,
    severity: isLockSkip ? 'info' : 'error',
    dedupKey: isLockSkip ? `skill-lock-busy-${skillName}` : `skill-failed-${skillName}`,
  };
}

/**
 * Post-execution handler: deliver output, log result, print output, detect and run
 * trigger skills. Extracted to avoid duplicating this logic across the
 * preferred-worker and failover paths.
 */
async function handleSkillResult(
  result: CommandResult,
  worker: string,
  skillName: string,
  duration: number,
  extraArgs: string[],
  depth: number,
  preferredWorker?: string,
  operatorOutput?: boolean,
  secrets?: Record<string, string>,
  inboxDelivery = false,
  strictOutput = false,
  operatorOutputReceipts?: 'never',
  skillCwd?: string,
): Promise<void> {
  // Silent no-op detection (see isSilentNoOp for the scope guard and why it matters).
  // Mutating `result` in place is deliberate: it IS the object runCommand returns, so
  // catchup sees the same verdict writeLog records. Done before `meta` so the run is
  // logged status 'error' and counts toward consecutiveFailures / AI-098 backoff.
  if (isSilentNoOp(result.success, result.output, operatorOutput)) {
    const detail = 'declares operator_output but produced no output (silent no-op)';
    log('error', 'run', `Skill ${skillName} ${detail}`, {
      skill: skillName,
      worker,
      exitCode: result.exitCode, // kept as-is: exit 0 with no output IS the finding
      duration,
      silentNoOp: true,
    });
    result.success = false;
    result.error = result.error
      ? `${result.error}\nSkill ${detail}.`
      : `Skill ${detail}. Emit NO_OUTPUT as the last line if this run legitimately had nothing to send.`;
  }

  // AI-323 (WP13) — the strict_output contract. The silent-no-op rule above
  // catches EMPTY output only; a worker that narrates its intentions ("I have
  // launched...") and exits 0 with no Step-4 verdict was still recorded
  // 'success' — the commit-skill false-success class (AI-323, duplicate
  // AI-329). A skill that declares `strict_output: true` opted in: success
  // REQUIRES a verdict marker (hasStrictOutputVerdict / the
  // STRICT_OUTPUT_VERDICT_MARKERS table). Default OFF — skills without the
  // flag never reach this branch (strictOutput is false), byte-identically.
  // Mutating `result` in place before `meta`/writeLog gives the honest
  // outcome chain for free: status 'error' in the run record, no success log
  // line, the narration never rides the success delivery path, and the
  // failure branch below pages the operator through notifyUser instead.
  // (Pre-WP-06 the page rode a telegram alert; that leg died with the bot.)
  // exitCode is
  // kept as-is: exit 0 with no verdict IS the finding (same doctrine as the
  // silent-no-op rule). Placed BEFORE the COMMIT-DEFERRED block deliberately:
  // a `COMMIT-DEFERRED:` line IS a verdict, so it satisfies this check and
  // the existing deferred downgrade below then owns the failure verdict with
  // its distinct exitCode 2 — the two honest-failure paths compose, they do
  // not fight.
  if (result.success && strictOutput && !hasStrictOutputVerdict(result.output)) {
    const detail = 'declares strict_output but produced no verdict marker (worker produced no actionable output)';
    log('error', 'run', `Skill ${skillName} ${detail}`, {
      skill: skillName,
      worker,
      exitCode: result.exitCode, // kept as-is: exit 0 with no verdict IS the finding
      duration,
      strictOutputViolation: true,
    });
    result.success = false;
    result.error = result.error
      ? `${result.error}\nSkill ${detail}.`
      : `Skill ${detail}. Emit a Step-4 verdict line (✅ / ℹ️ / ⚠️ / COMMIT-DEFERRED) — the skill's strict_output contract requires one.`;
  }

  // Push landing gate (2026-11-23 incident — see PUSH_LANDING_SKILL above).
  // The strict_output rule above catches a worker that never produced a
  // verdict; this one catches the WORSE lie on the far side of a verdict: a
  // worker that settled "✅ pushed" while the remote never received anything
  // (the 03:39Z run recorded status success with origin/main unchanged
  // since Nov 11 — torn down mid-work by the run supervisor). One skill name,
  // exact equality (PUSH_LANDING_SKILL): push-public ships to a different
  // remote and every other skill stays byte-identical. `landed` covers both a
  // real push AND a legitimate nothing-to-push run (equal tips) — untouched.
  // Mutating `result` in place, pre-delivery, is the SAME honest-failure
  // pattern as the two blocks above: the run record, the ladder/backoff, and
  // the failure page below all see the honest outcome, and no success card
  // rides the delivery path for a push that never landed. exitCode is kept
  // as-is: exit 0 with no landing IS the finding (same doctrine as the
  // silent-no-op rule). Unverifiable downgrades too: a push whose landing
  // cannot be verified is NOT a success — the nightly wrapper already classes
  // precheck failure as a failure. Placed AFTER the strict_output block and
  // BEFORE the COMMIT-DEFERRED block: it only fires on `result.success ===
  // true`, so a run the strict contract already failed is never
  // double-mutated, and a deferred verdict keeps owning its own downgrade.
  // Exemption: the nightly push runner (scripts/push-flow-run.mjs) wakes ONE
  // `pa run push` in judgment mode with PA_PUSH_FLOW_JOURNAL set. That judge
  // never pushes (the runner pushes afterwards and verifies landing itself),
  // so gating it would mark every judge run failed. Read at call time.
  const pushFlowJudge = (process.env.PA_PUSH_FLOW_JOURNAL ?? '') !== '';
  if (result.success === true && skillName === PUSH_LANDING_SKILL && !pushFlowJudge) {
    const repoRoot = await resolvePushLandingRepoRoot(skillCwd);
    let refs = resolveTrunkRefs(undefined);
    try { refs = resolveTrunkRefs((await loadConfig()).git_workflow); } catch { /* no readable config: degenerate defaults */ }
    if (!isDegenerate(refs)) {
      const flow = verifyFlowLanding(repoRoot, refs, result.output ?? '');
      if (flow.verdict === 'queued') {
        result.output = `${result.output ?? ''}\n${flow.detail}`.replace(/^\n/, '');
      } else if (flow.verdict !== 'landed') {
        const detail = flow.verdict === 'not-landed'
          ? `push not-landed: ${flow.detail}`
          : `push landing unverifiable: ${flow.detail}`;
        log('error', 'run', `Skill ${skillName} ${detail}`, { skill: skillName, worker, exitCode: result.exitCode, duration, pushLanding: flow.verdict });
        result.success = false;
        result.error = result.error ? `${result.error}\n${detail}` : detail;
      }
    } else {
    const landing = verifyPushLandingDetail(repoRoot, refs.public_remote, refs.merge_branch);
    if (landing.verdict === 'not-landed') {
      const detail = `push not-landed: worker reported success but ${refs.public_remote}/${refs.merge_branch} (${landing.remoteTip ?? 'absent'}) != local HEAD (${landing.localHead}); nothing was uploaded`;
      log('error', 'run', `Skill ${skillName} ${detail}`, {
        skill: skillName,
        worker,
        exitCode: result.exitCode, // kept as-is: exit 0 with no landing IS the finding
        duration,
        pushLanding: 'not-landed',
        remoteTip: landing.remoteTip,
        localHead: landing.localHead,
      });
      result.success = false;
      result.error = result.error ? `${result.error}\n${detail}` : detail;
    } else if (landing.verdict === 'unverifiable') {
      const detail = `push landing unverifiable: the landing check could not read local HEAD / origin tip (${landing.gitError ?? 'git unavailable'})`;
      log('error', 'run', `Skill ${skillName} ${detail}`, {
        skill: skillName,
        worker,
        exitCode: result.exitCode, // kept as-is: an unverifiable landing IS the finding
        duration,
        pushLanding: 'unverifiable',
        remoteTip: landing.remoteTip,
        localHead: landing.localHead,
      });
      result.success = false;
      result.error = result.error ? `${result.error}\n${detail}` : detail;
    }
    }
  }

  // AI-255 B1: a commit gated by a foreign active reservation prints
  // `COMMIT-DEFERRED: <reason>` (commit skill contract). Exit 0 + that marker =
  // the silent no-op the marker exists to catch, so the run is downgraded to a
  // failure with exitCode 2 — distinct from crash (1) and lock-busy skip
  // (handleSkillResult's -1 → 1) — and a shell caller cannot miss it.
  const deferredMarker = /^COMMIT-DEFERRED:\s*(.*)$/m.exec(result.output ?? '');
  if (result.success && deferredMarker) {
    const detail = `COMMIT-DEFERRED: ${deferredMarker[1].trim() || '(no reason given)'}`;
    log('warn', 'run', `Skill ${skillName} deferred by the claims gate — ${detail}`, {
      skill: skillName,
      worker,
      duration,
      commitDeferred: true,
    });
    result.success = false;
    result.exitCode = 2;
    result.error = result.error ? `${result.error}\n${detail}` : detail;
  }

  // --- Output delivery, BEFORE the run is recorded ---------------------------
  // Suppression check: the NO_OUTPUT sentinel (last non-empty line) means "I ran
  // and decided there is nothing to send" — a success that delivers nothing on
  // purpose. Checking the last line rather than the whole output handles workers
  // like agy that prefix reasoning/preamble before the sentinel.
  //
  // Everything else that declares operator_output exists to DELIVER. Until
  // 2026-07-21 this call DISCARDED the send's return value, so a REJECTED
  // delivery was still recorded status 'success' — the same "recorded success,
  // delivered nothing" class the silent-no-op rule above closes, one branch
  // away from it.
  //
  // Two deliberate choices here; do NOT regress either:
  //  1. Delivery runs BEFORE `meta`/writeLog. Recording first and sending after
  //     is exactly what made the failure invisible: the .meta, the latest.json
  //     pointer and consecutiveFailures were all already written 'success' by
  //     the time the send was rejected. writeLog is not idempotent (a second
  //     call appends another run and double-counts the pointer), so the only
  //     honest order is deliver → record.
  //  2. A rejected delivery marks the RUN failed. The skill's own work did
  //     happen, but for an operator_output skill the delivery IS the deliverable
  //     — a briefing nobody received is not a success anyone can act on. Failing
  //     it is also the only thing that buys a retry (transient failure) and,
  //     once AI-098 backoff exhausts the retries, a pa-alerts page (permanent
  //     misconfig). A 'success' record buys neither.
  //
  // WP-04: the delivery is a PWA APP CARD through `deliverOperatorOutput`'s
  // pwa leg (the task_complete.py --create card door). `operator_output` is a
  // bare boolean with no destination fields — the destination is the
  // deployment's default pwa conversation (channels.pwa.default_conversation,
  // read fresh here; whenever it is set, an EXPLICIT destination is passed and
  // the demux's own chain is never consulted). Absent config or an absent pwa
  // default ⇒ destination-less call ⇒ the demux chain resolves in ITS order —
  // PA_ALERTS_CONVERSATION → channels.pwa.default_conversation →
  // 'no-conversation'. (The channels.telegram.default_conversation hop that
  // once rode ahead of the pwa leg died with the telegram card arm at WP-06;
  // no telegram secret is involved on the card leg.)
  if (result.success && result.output && operatorOutput) {
    // Card-noise Fix A (2026-11-17): `operator_output_receipts: never` means the
    // skill's success output is NEVER minted into a card — mechanical runs
    // (commit/push/update-brain et al.) stay silent on success. Failure paging,
    // the run record and the console output below are untouched, so calling
    // sessions keep reading the sha/verdict from result.output exactly as before.
    if (operatorOutputReceipts === 'never') {
      log('debug', 'run', `Skill ${skillName}: operator_output_receipts never — success output not delivered as a card`, { skill: skillName });
    } else {
    // [PA_KEYBOARD] envelope ordering: the envelope line is stripped FIRST
    // (strip-only text hygiene — the envelope was retired 2026-11-18, wave
    // kbtn); the NO_OUTPUT sentinel check then applies to the REMAINDER —
    // semantics unchanged. A still-emitting stale script loses the line and
    // gets one console.warn; the run never fails.
    const { text: deliveryText } = stripKeyboardEnvelope(result.output, skillName);
    if (!isNoOutputSentinel(deliveryText)) {
      let pwaConversation: string | undefined;
      try {
        const cfg = await loadConfig();
        pwaConversation = cfg?.channels?.pwa?.default_conversation;
      } catch {
        // absent config — the demux's own resolution chain decides below
      }
      const delivery = await deliverOperatorOutput({
        subject: `pa run: ${skillName}`,
        body: deliveryText,
        ...(pwaConversation ? { destination: { conversation: pwaConversation } } : {}),
        opts: {
          ...__runDeliveryTestOpts.opts,
          skillName,
          quiet: true,
        },
      });
      if (!delivery.delivered) {
        const { chatId, threadId } = splitConversationKey(delivery.key);
        recordDeliveryFailure(result, skillName, worker, duration, describeDeliveryFailure(delivery), {
          failure: delivery.reason,
          channel: delivery.channel,
          requestedChannel: delivery.requestedChannel,
          key: delivery.key,
          detail: delivery.detail,
          chatId,
          threadId,
          dlqQueued: delivery.dlqQueued === true,
        }, inboxDelivery);
      }
    }
    }
  }

  const meta: RunMeta = {
    worker,
    status: result.success ? 'success' : 'error',
    exitCode: result.exitCode,
    duration,
    timestamp: new Date().toISOString(),
    error: result.error,
    extraArgs: extraArgs.length > 0 ? extraArgs : undefined,
  };

  await writeLog(skillName, result.output, meta);

  // Print result
  console.log('');
  if (result.success) {
    console.log(`[OK] ${skillName} completed via ${worker} (${(duration / 1000).toFixed(1)}s)`);
  } else {
    console.log(`[FAIL] ${skillName} failed via ${worker} (${(duration / 1000).toFixed(1)}s)`);
    if (result.error) console.log(`Error: ${result.error.slice(0, 500)}`);

    // One failure = ONE alert family (backlog P3, 2026-10-16): every leg shares
    // the primary's dedupKey. The topic mirror used to carry its own
    // `skill-fail-topic-<skill>` family, so a single "Skill failed: commit"
    // landed as two independent pages (threads 4242 + 20699), doubling the
    // operator page and splitting dedup/escalation/breaker state; the 2026-10-16
    // fix re-keyed it onto the primary. WP-04 removed the mirror leg entirely —
    // its destination was the skill's own telegram_output topic, and that
    // destination died with the contract. The pa-alerts page below is the ONLY
    // leg. The pa-alerts page is skipped for a lock skip via
    // alreadyAlertedPaSupport. See lockSkipAlertFields for the lock-skip
    // discrimination.
    const { subject: failSubject, severity: failSeverity, dedupKey: paDedupKey } =
      lockSkipAlertFields(worker, skillName);

    // Alert pa-alerts on skill failure (unless already alerted by runWithFailover
    // exhaustion — worker-exec's own `skill-exhausted-<skill>` family covers it).
    if (!result.alreadyAlertedPaSupport) {
      void notifyUser(
          failSubject,
          `Skill: ${skillName}\nWorker: ${worker}\nDuration: ${(duration / 1000).toFixed(1)}s\nError: ${(result.error ?? '').slice(0, 500)}`,
          // The delivery bag rides this leg too (the delivery arm above): a
          // seam-injected transport must cover EVERY notifyUser leg, or a
          // scoped test's primary page reaches the real network (caught live
          // 2026-10-16: a 401 Unauthorized probe to api.telegram.org).
          { dedupKey: paDedupKey, severity: failSeverity, delivery: __runDeliveryTestOpts.opts },
        ).catch(() => {});
    }
  }

  if (result.output) {
    console.log('\n--- Output ---');
    console.log(result.output);

    // Detect triggers: [pa run <skill-name> <extra-args>]
    const triggerRegex = /\[pa run ([a-zA-Z0-9_-]+)(.*?)\]/g;
    let match;
    const triggers = new Map<string, string[]>();
    while ((match = triggerRegex.exec(result.output)) !== null) {
      const name = match[1];
      const rawArgs = match[2].trim();
      let triggeredArgs: string[] = [];
      if (rawArgs) {
        triggeredArgs = rawArgs.split(/\s+/);
      }
      triggers.set(name, triggeredArgs);
    }

    if (triggers.size > 0) {
      console.log(`\nDetected ${triggers.size} triggers: ${Array.from(triggers.keys()).join(', ')}`);
      for (const [t, tArgs] of triggers) {
        console.log(`\nExecuting triggered skill: ${t}${tArgs.length > 0 ? ` with args: ${tArgs.join(' ')}` : ''}`);
        try {
          await runCommand(t, tArgs, depth + 1, preferredWorker);
        } catch (err: any) {
          console.error(`Failed to execute triggered skill '${t}': ${err.message}`);
        }
      }
    }
  }
}

/** Parsed shape of the `pa run ...` CLI tail (everything after the `run` token). */
export interface RunCliArgs {
  /** First positional token before `--`; undefined when the invocation names no skill. */
  skillName: string | undefined;
  preferredWorker: string | undefined;
  promptArgs: string | undefined;
  sessionLabel: string | undefined;
  /** Verbatim tokens after the `--` separator (empty when there is none). */
  extraArgs: string[];
  /** Set when a known flag before `--` is missing its value; bin prints usage + exits 2. */
  usageError?: string;
}

/**
 * Parses the `pa run` CLI tail (backlog P2, 2026-10-16): the skill name is the
 * FIRST POSITIONAL token, not blindly args[1] — `pa run --worker claude commit -- <paths>`
 * used to fail with "Skill '--worker' not found". The worker-scoped flags
 * (`--worker`, `--prompt-args`, `--session`) are accepted in ANY position before
 * the `--` separator; tokens after `--` are extraArgs verbatim and never
 * consumed as flags. Bin-side PA_SESSION env pinning stays in bin/pa.ts.
 */
export function parseRunCliArgs(args: string[]): RunCliArgs {
  const out: RunCliArgs = {
    skillName: undefined, preferredWorker: undefined, promptArgs: undefined, sessionLabel: undefined, extraArgs: [],
  };
  const flagTargets: Record<string, 'preferredWorker' | 'promptArgs' | 'sessionLabel'> = {
    '--worker': 'preferredWorker',
    '--prompt-args': 'promptArgs',
    '--session': 'sessionLabel',
  };
  for (let i = 1; i < args.length; i++) {
    const tok = args[i];
    if (tok === '--') {
      out.extraArgs = args.slice(i + 1);
      break;
    }
    const target = flagTargets[tok];
    if (target) {
      if (i + 1 >= args.length || args[i + 1] === '--') {
        out.usageError = `Flag ${tok} requires a value before the -- separator`;
        break;
      }
      out[target] = args[++i];
      continue;
    }
    if (out.skillName === undefined) {
      out.skillName = tok;
    }
    // Unrecognized tokens after the skill name but before -- are ignored,
    // matching the previous dispatch's tolerance.
  }
  return out;
}

export async function runCommand(
  skillName: string,
  extraArgs: string[] = [],
  depth = 0,
  preferredWorker?: string,
  promptArgs?: string,
  occurrenceAt?: string,
): Promise<CommandResult> {
  assertNotMemberRole('pa run');
  if (!skillName) {
    throw new Error('Usage: pa run <skill-name>');
  }

  const MAX_RECURSION_DEPTH = 3;
  if (depth > MAX_RECURSION_DEPTH) {
    throw new Error(`Error: Maximum trigger recursion depth (${MAX_RECURSION_DEPTH}) exceeded.`);
  }

  const skill = await loadSkill(skillName);

  // Phase-5 integrations layer: a skill declaring `requires: [integration:<name>]` runs only while
  // that integration is installed and healthy. The refusal is a RECORDED failed run (log, failure
  // state, AI-098 backoff) — never a throw, which catchup would page every tick (C9). A degraded
  // integration already pages its own family, so that refusal is marked as already alerted.
  const requirement = await checkSkillRequires(skillName, skill.frontmatter.requires);
  if (!requirement.ok) {
    log('warn', 'run', `Skill ${skillName} refused: ${requirement.message}`, {
      skill: skillName, integration: requirement.integration, reason: requirement.reason,
    });
    const refused: CommandResult = {
      success: false, output: '', exitCode: 1, error: requirement.message,
      alreadyAlertedPaSupport: requirement.reason === 'degraded',
    };
    // Positional alignment fix while threading receipts (Fix A): this site passed
    // the strict_output flag in the inboxDelivery slot (11 args for 12 params).
    // Inert before (an integration-gate refusal never attempts delivery), but the
    // appended receipts arg surfaced the misalignment at tsc. Aligned properly.
    await handleSkillResult(refused, 'integration-gate', skillName, 0, extraArgs, depth, preferredWorker, undefined, undefined, undefined, skill.frontmatter.strict_output === true, skill.frontmatter.operator_output_receipts, skill.frontmatter.cwd);
    return refused;
  }

  let finalPrompt = skill.prompt;

  // If inject_triggers is set, find all other skills with trigger_descriptions
  if (skill.frontmatter.inject_triggers) {
    const allSkills = await listSkills();
    const roster = renderSkillRoster(
      await listIndexEntries(allSkills.filter((s) => s.name !== skillName)),
      { requireTriggerDescription: true },
    );

    if (roster) {
      finalPrompt = `${finalPrompt}\n\n## Trigger System: Available Skills\n` +
        `If the briefing content matches any of these triggers, output EXACTLY \`[pa run <skill-name>]\` on its own line after the briefing.\n\n` +
        roster;
    }
  }

  // AI-148 D-c: inject per-run operator arguments into the prompt
  if (promptArgs !== undefined && promptArgs.trim() !== '') {
    if (skill.frontmatter.cmd) {
      throw new Error('--prompt-args applies to LLM-worker skills only; cmd skills take their arguments after --');
    }
    finalPrompt = finalPrompt + buildOperatorArgsBlock(promptArgs);
    log('info', 'run', `Skill ${skillName}: prompt-args attached as the operator-arguments block`, {
      skill: skillName,
      promptArgs: promptArgs.slice(0, 300),
    });
  }

  // AI-187 (2026-09-03): bridge `--` extraArgs into the prompt for LLM-worker
  // skills. Before this, `pa run <llm-skill> -- <args>` handed the args ONLY to
  // the worker CLI (workerExtraArgs below), where they are inert on every
  // current worker (zclaude/codex splice them before the trailing `-` stdin
  // marker; agy gets them after the prompt-file arg). The commit skill's
  // binding-allowlist rule keys on the "## Operator arguments (this run)"
  // PROMPT block, so `pa run commit -- <9 paths>` produced NO block, the
  // worker's survey-everything fallback fired, and 13 dirty paths committed
  // against a 9-path allowlist (AI-185 wave, 2026-09-02; run
  // 20260902-043752-21b847). The bridge gives the block in BOTH invocation
  // forms — a safety rule must not depend on the caller knowing an
  // undocumented flag distinction. Worker-CLI passthrough is UNCHANGED (the
  // args still ride workerExtraArgs) — nothing that consumed them loses them.
  // cmd skills are exempt: their `--` args are real shell-command arguments.
  if (!skill.frontmatter.cmd && extraArgs.join('').trim() !== '') {
    finalPrompt = finalPrompt + buildOperatorArgsBlock(extraArgs.join('\n'));
    log('info', 'run', `Skill ${skillName}: ${extraArgs.length} extra arg(s) after -- bridged into the prompt as the operator-arguments block (AI-187)`, {
      skill: skillName,
      bridgedArgs: extraArgs,
    });
  }

  // OD-8 (2026-09-16 evangelism wave WP-6): the operator-facing pa commands
  // (ping/notify/watch/topic-task/ref/health/doctor) existed but no prompt
  // surface told `pa run` workers about them — orphaned infrastructure. The
  // runtime block is always-on for LLM-worker skills; cmd: shell skills get
  // no prompt at all.
  if (!skill.frontmatter.cmd) {
    finalPrompt += `\n\n## PA runtime (this run)\n` + PA_RUNTIME_BLOCK;
  }

  // Load all secrets. For cmd: shell skills, filter to only declared secrets (security hardening).
  // For LLM workers, pass all secrets (they need API keys injected via env).
  const allSecrets = await loadSecrets();
  let secrets: Record<string, string>;
  if (skill.frontmatter.cmd) {
    secrets = filterSecretsForShell(allSecrets, skill.frontmatter.secrets);
    // Warn on missing declared secrets (same UX as LLM path)
    for (const key of skill.frontmatter.secrets ?? []) {
      if (allSecrets[key] === undefined) {
        console.warn(`Warning: secret '${key}' not found in secrets.env`);
      }
    }
  } else {
    if (skill.frontmatter.secrets) {
      for (const key of skill.frontmatter.secrets) {
        if (allSecrets[key] === undefined) {
          console.warn(`Warning: secret '${key}' not found in secrets.env`);
        }
      }
    }
    secrets = allSecrets;
  }

  console.log(`Running skill: ${skillName}${extraArgs.length > 0 ? ` with extra args: ${extraArgs.join(' ')}` : ''}`);

  // Cross-skill mutual exclusion. Different skill names (e.g. commit/push/
  // push-public/investigate-flagged, all declaring exclusive_resource:
  // git-workflow) run as separate `pa run` processes with no shared in-process
  // state, so nothing but a real lock stops two of them mutating the same
  // working tree at once. NOT set on commit-and-push itself — it spawns those
  // as child `pa run` processes and would deadlock waiting on its own child.
  const exclusiveResource = skill.frontmatter.exclusive_resource;
  const lockKey = exclusiveResource ? exclusiveLockKey(exclusiveResource) : undefined;
  let lockHeld = false;
  let lockContextId: string | undefined;
  let lockRenewal: { stop: () => void } | undefined;
  let workFlag: ReturnType<typeof makeWorkLivenessFlag> | undefined;
  // Set by startLockRenewal's onLost: the run's result is downgraded to a failure once
  // runSkillBody() resolves, rather than trusting a "success" that raced an unknown
  // concurrent mutation. With the AI-179 tri-state renewal (2026-09-03), 'purged' means
  // the row was VERIFIED absent (renewHeartbeat returned row-absent, or its write
  // ladder failed and peekLockRow found no row) and 'expired' means the maxMs cap hit —
  // a transient heartbeat-write failure alone never fires onLost, so phantoms no longer
  // reach this downgrade.
  let lockLost: 'expired' | 'purged' | undefined;
  // AI-246 v4: recorded for logging only. Chrome is NEVER torn down by
  // `pa run` — it persists across runs so the credential profile accumulates
  // and task-lane `pa browser ensure` calls can reuse it. `pa browser stop`
  // is the manual teardown path.
  let browserChromeStartedByUs = false;

  // WP-13 (G13): `git-workflow` is a per-repo lock. Two-root mode adds the
  // `@profile` key, always taken AFTER the framework key; single mode has no
  // extra key (zero behavior change). A set-but-invalid profile root fails closed.
  let extraLockKeys: string[] = [];
  if (lockKey && exclusiveResource === 'git-workflow') {
    try {
      extraLockKeys = extraExclusiveLockKeys(await resolveRepos(__filename), exclusiveResource);
    } catch (err) {
      const rootsResult: CommandResult = {
        success: false,
        error: `Skipped: cannot resolve the repo set for the "${exclusiveResource}" lock (${err instanceof Error ? err.message : String(err)}).`,
        exitCode: -1,
        output: '',
      };
      await handleSkillResult(rootsResult, 'lock', skillName, 0, extraArgs, depth, preferredWorker, skill.frontmatter.operator_output === true, allSecrets, skill.frontmatter.inbox_delivery === true, skill.frontmatter.strict_output === true, skill.frontmatter.operator_output_receipts, skill.frontmatter.cwd);
      return rootsResult;
    }
  }
  const extraRenewals: Array<{ stop: () => void }> = [];
  let extraHeld: string[] = [];

  if (lockKey && exclusiveResource) {
    const waitStart = Date.now();
    const lockWaitMs = lockWaitBudgetMs(skill.frontmatter.timeout);
    lockContextId = randomUUID();
    const acquired = await acquireExclusiveLockSet(blackboard, lockKey, extraLockKeys, skillName, process.pid, lockWaitMs, lockContextId);
    lockHeld = acquired.held;
    extraHeld = acquired.extraHeld;
    if (!lockHeld) {
      const waitedS = Math.round((Date.now() - waitStart) / 1000);
      const lockResult: CommandResult = {
        success: false,
        alreadyAlertedPaSupport: true, // contention is expected, not a pa-alerts-worthy failure
        error: `Skipped: another skill holding exclusive_resource "${exclusiveResource}" was still running after waiting ${waitedS}s. Try again once it finishes.`,
        exitCode: -1,
        output: '',
      };
      await handleSkillResult(lockResult, 'lock', skillName, Date.now() - waitStart, extraArgs, depth, preferredWorker, skill.frontmatter.operator_output === true, allSecrets, skill.frontmatter.inbox_delivery === true, skill.frontmatter.strict_output === true, skill.frontmatter.operator_output_receipts, skill.frontmatter.cwd);
      return lockResult;
    }
    // build-spec 2.6.1: a skill holding the git-workflow lock tells its children
    // (`pa update --from` and friends) that the lock is already held, so they do not
    // wait on their own parent. Only set while the lock is actually held.
    if (exclusiveResource === 'git-workflow') {
      secrets = { ...secrets, PA_GIT_WORKFLOW_LOCK_HELD: '1' };
    }
    // Heartbeat while the run is in flight: acquireLock evicts a lock whose
    // heartbeat is older than HEARTBEAT_STALE_MS (5 min) PLUS a bounded grace
    // window (150s) when the holder's PID is still alive (see blackboard.ts's
    // classifyLock — 2026-09-01 followup-defects Defect 1; before that fix, an
    // alive holder was purged on staleness alone, which killed three real
    // push/push-public runs mid-gate on 2026-08-31), and dead-PID rows are
    // still purged immediately. push/push-public/investigate-flagged can all
    // legitimately run well past the stale threshold. Without this heartbeat,
    // a second run would eventually steal the lock mid-work once even the
    // grace window elapsed. Mirrors catchup.ts's own heartbeat.
    // startLockRenewal (2026-08-23) additionally detects a PURGED row via
    // onLost — the old hand-rolled setInterval renewed blindly and never
    // noticed a purge, so a concurrent commit could land undetected.
    // shouldContinue (2026-09-26): once the work-producing child/dispatch has
    // settled (workFlag.markSettled below), a hung post-work frontend stops
    // renewing and its row is reapable inside any waiter's ≥540s budget
    // (lockWaitBudgetMs) instead of being kept fresh for up to maxMs (6h).
    workFlag = makeWorkLivenessFlag();
    const renewalFor = (key: string): { stop: () => void } => startLockRenewal(key, skillName, lockContextId!, {
      shouldContinue: workFlag!.shouldContinue,
      maxMs: lockRenewalMaxMs(skill.frontmatter.timeout),
      onLost: (reason) => {
        lockLost = reason;
        const refId = `s-${randomBytes(6).toString('hex')}`;
        log('error', 'run', `Lock lost mid-run for skill ${skillName}`, { skill: skillName, lockKey: key, reason, refId });
        void notifyUser(
          'Skill failed (lock lost)',
          `Skill: ${skillName}\nLock: ${key}\nReason: ${reason}\n\n_Ref: ${refId}_`,
          { dedupKey: `skill-lock-lost:${skillName}`, severity: 'error' },
        ).catch(() => {});
      },
    });
    lockRenewal = renewalFor(lockKey);
    for (const k of extraHeld) extraRenewals.push(renewalFor(k));
  }

  try {
    const result = await runSkillBody();
    if (lockLost && lockKey) {
      // The run is deliberately NOT killed mid-gate: killing on a phantom and mid-push
      // on a real loss are both worse than continue-and-downgrade. Phantoms no longer
      // reach here — onLost fires on verified row-absence or the maxMs cap only
      // (AI-179, 2026-09-03).
      const downgraded: CommandResult = {
        ...result,
        success: false,
        alreadyAlertedPaSupport: true,
        error: `Lock lost (${lockLost}) mid-run — ${lockKey} was purged while this run held it; another process may have committed concurrently. Treat this run's tree mutations as unverified.`,
      };
      // Corrective note (AI-179 §3.5): the worker's report may claim a commit/push that
      // raced an unknown concurrent mutation. Whether the worker actually pushed is
      // unknown from the runner side, so this deliberately does NOT say "NOT pushed" —
      // ls-remote verification (push skill) is the decider.
      const refId = `s-${randomBytes(6).toString('hex')}`;
      log('error', 'run', `Lock-lost downgrade for skill ${skillName}`, { skill: skillName, lockKey, reason: lockLost, refId });
      void notifyUser(
        'Skill report unreliable (lock lost)',
        `⚠️ ${skillName}: this run LOST its "${exclusiveResource}" lock mid-run (${lockLost}). Its report above may be unreliable — before trusting any commit/push it claims, verify the remote with git ls-remote.\n\n_Ref: ${refId}_`,
        { dedupKey: `skill-lock-lost-followup:${skillName}`, severity: 'error' },
      ).catch(() => {});
      return downgraded;
    }
    return result;
  } finally {
    for (const r of extraRenewals) r.stop();
    if (lockRenewal) lockRenewal.stop();
    // AI-246 v4: no Chrome teardown here — the browser outlives the run (the
    // detached+unref'd spawn survives pa's exit by design). Only the lock is
    // released; the next `pa run`/`pa browser ensure` reuses the live Chrome.
    if (lockHeld && lockKey) {
      await releaseExclusiveLockSet(blackboard, lockKey, extraHeld, skillName, lockContextId, process.pid);
    }
  }

  async function runSkillBody(): Promise<CommandResult> {
  // AI-246 WP-D: a skill holding the browser-session lock drives the
  // operator-visible Chrome that PA launches — Playwright MCP attaches over
  // CDP via env instead of launching its own (the D1 registration is
  // unchanged; the env override reaches the MCP server through the worker's
  // inherited env). Chrome must be up BEFORE dispatch or the env injected
  // below points at nothing. A launch failure fails the run fast — a
  // browser-session skill without a browser can only flail.
  if (exclusiveResource === 'browser-session') {
    const browserPrepStart = Date.now();
    try {
      const paConfig = await loadConfig();
      const { env: browserEnv, startedByUs } = await buildBrowserSessionEnv(paConfig);
      Object.assign(secrets, browserEnv);
      // jev-browser-wingman's lockCheck (PA/src/lib/wingman-plugin.ts) reads
      // this to recognize its own run's held lock, not another run's.
      if (lockContextId) secrets.PA_BROWSER_SESSION_LOCK_CONTEXT = lockContextId;
      browserChromeStartedByUs = startedByUs;
      log('info', 'run', `Skill ${skillName}: browser-session Chrome ready`, {
        skill: skillName,
        port: browserEnv.PA_BROWSER_CDP_PORT,
        startedByUs: browserChromeStartedByUs,
      });
    } catch (err: any) {
      const failResult: CommandResult = {
        success: false,
        error: `browser-session Chrome launch failed: ${err?.message ?? String(err)}`,
        exitCode: -1,
        output: '',
      };
      await handleSkillResult(failResult, 'browser-launcher', skillName, Date.now() - browserPrepStart, extraArgs, depth, preferredWorker, skill.frontmatter.operator_output === true, allSecrets, skill.frontmatter.inbox_delivery === true, skill.frontmatter.strict_output === true, skill.frontmatter.operator_output_receipts, skill.frontmatter.cwd);
      return failResult;
    }
  }

  // Worker cwd (AI-320): the skill's declared cwd by default — or the caller's
  // toplevel when `pa run` was invoked from a linked worktree of that same repo
  // (same --git-common-dir) and the skill opts in via `worktree_cwd: true`.
  // Without this, a pinned `cwd:` made every worker operate on the main
  // checkout and rendered worktree callers' pending files invisible — a commit
  // run reported "nothing to commit" over six files that were modified in the
  // worktree it was invoked from. Opt-in, not universal: skills that push refs
  // or account `origin/main..HEAD` (push/push-public) must keep the declared
  // checkout until their branch semantics are reviewed. Resolved once here so
  // the shell path, the pinned worker and every failover attempt agree.
  const workerCwd = skill.frontmatter.worktree_cwd
    ? await resolveWorkerTreeRoot(skill.frontmatter.cwd)
    : skill.frontmatter.cwd;

  // 1. Direct command execution (bypasses LLM)
  if (skill.frontmatter.cmd) {
    const start = Date.now();
    const fullCmd = extraArgs.length > 0 ? `${skill.frontmatter.cmd} ${extraArgs.join(' ')}` : skill.frontmatter.cmd;
    const { spawn } = await import('child_process');
    const timeoutSec = skill.frontmatter.timeout;

    // Phase-1 awareness publication (§4.7): the `cmd:` path opens its own
    // dispatch window — PA_WORKER_DISPATCH_ID is NOT added to the shell env
    // (claims auto-release is a worker-exec concern).
    const cmdWindow = await openWindow({
      resource: `skill-${skillName}`,
      dispatchId: randomBytes(6).toString('hex'),
      provider: 'shell',
    });
    // Node can emit 'close' after 'error' on a spawn failure; the
    // once-wrapper keeps a second close from writing duplicate ledger
    // records. closeWindow(null, …) is already a no-op.
    let cmdWindowClose: Promise<unknown> | null = null;
    const closeCmdWindow = () => (cmdWindowClose ??= closeWindow(cmdWindow, { worker: 'shell' }).catch(() => {}));

    return new Promise<CommandResult>((resolve) => {
      const child = spawn(fullCmd, {
        shell: true,
        cwd: workerCwd,
        env: {
          ...process.env,
          ...secrets,
          ...shellSkillExtraEnv(fullCmd),
          ...(occurrenceAt ? { PA_SKILL_OCCURRENCE: occurrenceAt } : {}),
        },
        // POSIX only — see worker-exec.ts spawn for rationale (process-group
        // leader for killProcessTree; Windows keeps taskkill /T).
        detached: process.platform !== 'win32',
        // shell:true spawns a real cmd.exe console on Windows; without this
        // every cmd-based skill run flashes a visible window.
        windowsHide: true,
      });

      let output = '';
      let error = '';
      let killed = false;

      // PID tracking — reuses Phase 2C infrastructure for orphan cleanup on restart
      const pidTracked = child.pid
        ? addWorkerPid({
            pid: child.pid,
            spawnedBy: process.pid,
            worker: 'shell',
            skill: skillName,
            startedAt: new Date().toISOString(),
          }).catch(() => {})
        : undefined;

      // Timeout with process-tree kill → SIGKILL fallback
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutTimer = timeoutSec
        ? setTimeout(() => {
            killed = true;
            log('warn', 'run', `Shell skill ${skillName} timed out after ${timeoutSec}s`, { skill: skillName });
            if (child.pid) {
              killProcessTree(child.pid);
              // Fallback SIGKILL after 5s if still alive
              killTimer = setTimeout(() => {
                try { process.kill(child.pid!, 'SIGKILL'); } catch {}
              }, 5000);
            }
          }, timeoutSec * 1000)
        : undefined;

      child.stdout.on('data', (data: Buffer) => { output += data.toString(); });
      child.stderr.on('data', (data: Buffer) => { error += data.toString(); });

      child.on('close', async (code) => {
        workFlag?.markSettled();
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (child.pid) {
          await (pidTracked || Promise.resolve()).then(() => removeWorkerPid(child.pid!)).catch(() => {});
        }
        await closeCmdWindow();
        const collectedOutput = normalizeCollectedText(output);
        const collectedError = normalizeCollectedText(error);
        const result: CommandResult = {
          success: !killed && code === 0,
          output: killed ? `[Timed out after ${timeoutSec}s]\n${collectedOutput.trim()}` : collectedOutput.trim(),
          error: collectedError.trim() || undefined,
          exitCode: code,
        };
        await handleSkillResult(result, 'shell', skillName, Date.now() - start, extraArgs, depth, preferredWorker, skill.frontmatter.operator_output === true, allSecrets, skill.frontmatter.inbox_delivery === true, skill.frontmatter.strict_output === true, skill.frontmatter.operator_output_receipts, skill.frontmatter.cwd);
        resolve(result);
      });

      child.on('error', async (err) => {
        workFlag?.markSettled();
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (child.pid) {
          (pidTracked || Promise.resolve()).then(() => removeWorkerPid(child.pid!)).catch(() => {});
        }
        await closeCmdWindow();
        // Notify before resolving — shell-skill spawn failure
        await notifyUser(
          `Shell skill spawn failed: ${skillName}`,
          `Skill: ${skillName}\nCommand: ${fullCmd.slice(0, 200)}\nError: ${err.message}`,
          { dedupKey: `shell-skill-spawn-${skillName}`, severity: 'error' },
        ).catch(() => {});
        const failResult: CommandResult = {
          success: false,
          alreadyAlertedPaSupport: true,
          error: err.message ?? String(err),
          exitCode: -1,
          output: normalizeCollectedText(output).trim(),
        };
        await handleSkillResult(failResult, 'shell', skillName, Date.now() - start, extraArgs, depth, preferredWorker, skill.frontmatter.operator_output === true, allSecrets, skill.frontmatter.inbox_delivery === true, skill.frontmatter.strict_output === true, skill.frontmatter.operator_output_receipts, skill.frontmatter.cwd);
        resolve(failResult);
      });
    });
  }

  // 1.5 AI-325: the deterministic commit fast path — `pa run commit -- <files>`
  // with explicit paths runs the commit skill's own pipeline mechanically
  // (reconcile --check → claims gate → stage exactly the named paths →
  // docs-lint when a budgeted doc is staged → pathspec commit → landed-verify)
  // with NO LLM worker, NO router ask, and NO browser, holding the
  // git-workflow lock for seconds. Runs here — inside runSkillBody — so the
  // exclusive_resource lock acquisition/renewal above wraps it unchanged, and
  // the result rides the EXISTING handleSkillResult, which composes for free:
  // strict_output passes honestly (every fast-path terminal emits a verdict
  // marker), and an all-blocked claims split returns success:true carrying
  // `COMMIT-DEFERRED:` so the AI-255 B1 downgrade records exitCode 2 exactly
  // as it does for the LLM path. The no-args survey mode falls through to the
  // LLM worker below, unchanged.
  // Two-root rule (PA-3, 2026-11-28): a bare path names the framework repo and
  // a `profile::`-qualified path names the profile repo; an absolute spelling
  // goes to the repo whose root contains it. The set wrapper runs the existing
  // single-repo pipeline once per repo, framework then profile, under the locks
  // already acquired above — it never guesses a wrong-repo landing.
  if (shouldUseCommitFastPath(skillName, extraArgs)) {
    const fpStart = Date.now();
    let fpResult: CommandResult;
    try {
      // Extract a caller-supplied subject FIRST (--message/-m, incl. the
      // --message=<text> form) so the flag and its value never reach the path
      // list. A flag with no usable value fails LOUDLY — never a silent
      // fallback to the default subject. So does an empty post-extraction
      // path list (`--message x` alone): named paths are the fast path's
      // entry condition and an all-deferred quiet no-op would hide the slip.
      const fpArgs = parseCommitFastPathArgs(extraArgs);
      const fpPaths = stripLeadingDashDash(fpArgs.paths);
      if (fpArgs.error || fpPaths.length === 0) {
        fpResult = {
          success: false,
          exitCode: 1,
          output: `⚠️ commit: ${fpArgs.error ?? 'no paths named — the deterministic fast path commits only explicitly-named paths'}`
            + `\n_Ref: s-${randomBytes(6).toString('hex')}_`,
          error: `commit fast path: ${fpArgs.error ?? 'no paths named'}`,
        };
      } else {
        // F2 (AI-325 verify): strip ONE leading '--' — the separator artifact of
        // bin/pa.ts's slice for the documented `pa run commit -- -- <files>`
        // wrapper form — before the pipeline sees the list. handleSkillResult
        // still logs the RAW extraArgs as the run's provenance below.
        fpResult = await runCommitFastPathSet(fpPaths, workerCwd ?? process.cwd(), {
          session: process.env.PA_SESSION,
          fromAddress: process.env.PA_BUS_ADDRESS,
          ...(fpArgs.subject !== undefined ? { subject: fpArgs.subject } : {}),
        });
      }
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      fpResult = {
        success: false,
        output: `⚠️ commit: fast path crashed — ${msg}`,
        error: `commit fast path crashed: ${msg}`,
        exitCode: 1,
      };
    }
    await handleSkillResult(fpResult, 'fastpath', skillName, Date.now() - fpStart, extraArgs, depth, preferredWorker, skill.frontmatter.operator_output === true, allSecrets, skill.frontmatter.inbox_delivery === true, skill.frontmatter.strict_output === true, skill.frontmatter.operator_output_receipts, skill.frontmatter.cwd);
    return fpResult;
  }

  // 2. LLM worker execution
  // Skill-declared worker_args (e.g. agy --include-directories to widen its
  // file-tool workspace past the shim-forced repo cwd) ride the worker argv.
  // Run-time extraArgs do NOT — they're bridged into the prompt above instead
  // (buildWorkerExtraArgs / AI-187 follow-up, 2026-09-10).
  const workerExtraArgs = buildWorkerExtraArgs(skill, extraArgs);
  // Unified-routing-brain WP-A7 (SPEC §4.8): ONE decision per LLM-worker
  // skill dispatch, from the same brain the Telegram and PWA realizers ask.
  // Placed after the `cmd:` branch (a script-only skill never asks) and after
  // the exclusive_resource lock (a lock-busy skip never asks). This file only
  // FORWARDS the answer: `command`/`rule` ride the preferred-worker arm below
  // unchanged; a `router` or rung-3 `floor` bag becomes the failover order.
  // Operator model select (decision A4, 2026-12-07): a caller that dispatches
  // a skill run FROM a picked conversation passes the governing envelope
  // through PA_MANUAL_SELECT — raw JSON-TEXT, exactly what tasks.manual_select
  // snapshots — and THE one parser reads it. Tolerant by construction:
  // absent/invalid ⇒ undefined ⇒ today's no-pick behavior, never a failure.
  // Precedence is untouched: the `--worker` command, `worker_pin: hard` /
  // `no_fallback` and manual_only rows all decide (or bail) BEFORE the ask,
  // where the pick alone applies.
  const envManualSelect = parseManualSelect(process.env.PA_MANUAL_SELECT);
  const decision = await decideSkillDispatch({
    skillName,
    frontmatter: skill.frontmatter,
    body: skill.prompt,
    runArgs: [promptArgs?.trim() ?? '', extraArgs.join('\n').trim()].filter((s) => s !== '').join('\n'),
    ...(preferredWorker ? { commandWorker: preferredWorker } : {}),
    ...(envManualSelect ? { manualSelect: envManualSelect } : {}),
    config: await loadConfig(),
  });
  log('info', 'run', `Skill ${skillName}: worker decision ${decision.decision} (${decision.reason})`, {
    skill: skillName,
    decision: decision.decision,
    reason: decision.reason,
    ...(decision.preferredWorker ? { preferredWorker: decision.preferredWorker } : {}),
    ...(decision.bag ? { candidateOrder: decision.bag.candidateOrder } : {}),
  });
  const routingEnv = buildRoutingProvenanceEnv({
    decision: decision.decision,
    ...(decision.effortProj ? { effortProj: decision.effortProj } : {}),
  });
  const bag = decision.bag;
  const hopFor = (w: WorkerConfig): DispatchHop | undefined => bag?.hops.find((h) => h.worker === w.name);
  const routeStampFor = (w: WorkerConfig) => {
    const hop = hopFor(w);
    // Operator model select honor word (decision A4 + item 1c + follow-up,
    // 2026-12-07): the lane executor's per-hop semantics — the SERVING hop's
    // word lands (last-event-wins over the cascade's per-attempt getEnv).
    // Stamped ONLY on bag rows, the paths where the pick machinery actually
    // ran; the `--worker` command and hard-pin rows keep today's silence (an
    // explicit operator command outranked the pick — not an availability
    // fact, so the `unavailable` word would lie). A RESOLVED-but-unavailable
    // pick clears the carrier (decision.manualSelectUnavailable) so the word
    // is `unavailable`, not `overridden` — but the marker is DECISION-time
    // truth: the serving hop that IS the pick's worker (a cooldown expired
    // before the attempt) prefers the honor comparison, and the marker only
    // wins on a hop that is not the pick's worker.
    const pickUnavailableHere =
      decision.manualSelectUnavailable === true
      && decision.manualSelect !== undefined
      && w.name !== decision.manualSelect.cli;
    const stampEnv = bag !== undefined && envManualSelect !== undefined
      ? {
          ...routingEnv,
          ...operatorSelectEnv(
            pickUnavailableHere ? undefined : decision.manualSelect,
            {
              worker: w.name,
              ...(hop?.model !== undefined ? { model: hop.model } : {}),
              ...(hop?.effort !== undefined ? { effort: hop.effort } : {}),
            },
            envManualSelect,
          ),
        }
      : routingEnv;
    return { hop, routingEnv: stampEnv };
  };
  const workerPref = decision.preferredWorker;
  const willFailover = !skill.frontmatter.no_fallback;
  if (workerPref) {
    const config = await loadConfig();
    const workerConfig = config.workers.find((w) => w.name === workerPref);
    // Constraint ban (unified-routing-brain phase A). This arm exists because
    // the preferred worker is dispatched DIRECTLY, never through
    // runWithFailover — without it a ban would be honored by the cascade and
    // silently ignored by the pin that normally precedes it.
    const bannedPref = constraintSetsAt(resolveConstraintRules(config), new Date()).banned.has(workerPref);
    if (workerConfig && bannedPref) {
      const banStart = Date.now();
      console.warn(
        `[run] preferred worker ${workerPref} is banned by a constraint rule right now; ${willFailover ? `falling back to failover for ${skillName}` : `not running ${skillName}`}`,
      );
      if (!willFailover) {
        const banResult: CommandResult = {
          success: false,
          output: '',
          error: `worker ${workerPref} is banned by a constraint rule`,
          exitCode: -1,
        };
        await handleSkillResult(banResult, workerPref, skillName, Date.now() - banStart, extraArgs, depth, preferredWorker, skill.frontmatter.operator_output === true, secrets, skill.frontmatter.inbox_delivery === true, skill.frontmatter.strict_output === true, skill.frontmatter.operator_output_receipts, skill.frontmatter.cwd);
        return banResult;
      }
    } else if (workerConfig) {
      const start = Date.now();
      const prefResult = await executeWorker(workerConfig, finalPrompt, {
        cwd: workerCwd,
        env: secrets,
        getEnv: (w) => buildSkillProvenanceEnv(w, occurrenceAt, routeStampFor(w)),
        timeout: skill.frontmatter.timeout,
        idleTimeout: skill.frontmatter.idle_timeout,
        extraArgs: workerExtraArgs,
        resource: `skill-${skillName}`,
        agentName: workerPref,
        suppressExitAlert: willFailover,
      });
      workFlag?.markSettled();
      if (prefResult.success) {
        // Silent no-op (operator_output skill, exit 0, empty output) is a
        // failure of the pinned worker too — fall into failover rather than
        // returning a "success" that handleSkillResult can only reclassify
        // after the chance to try another worker has passed (2026-08-21).
        // NO_OUTPUT sentinel is non-empty output and passes.
        if (skill.frontmatter.operator_output === true && (!prefResult.output || !prefResult.output.trim()) && willFailover) {
          console.warn(`[run] preferred worker ${workerPref} exited 0 with empty output for ${skillName} (silent no-op), falling back to failover`);
        } else {
          await handleSkillResult(prefResult, workerPref, skillName, Date.now() - start, extraArgs, depth, preferredWorker, skill.frontmatter.operator_output === true, secrets, skill.frontmatter.inbox_delivery === true, skill.frontmatter.strict_output === true, skill.frontmatter.operator_output_receipts, skill.frontmatter.cwd);
          return prefResult;
        }
      }
      // Pinned worker failed
      if (willFailover) {
        console.warn(`[run] preferred worker ${workerPref} failed for ${skillName}, falling back to failover`);
      } else {
        await handleSkillResult(prefResult, workerPref, skillName, Date.now() - start, extraArgs, depth, preferredWorker, skill.frontmatter.operator_output === true, secrets, skill.frontmatter.inbox_delivery === true, skill.frontmatter.strict_output === true, skill.frontmatter.operator_output_receipts, skill.frontmatter.cwd);
        return prefResult;
      }
    } else {
      console.warn(`[run] preferred worker '${workerPref}' not found in config, falling back to failover`);
    }
  }

  const start = Date.now();
  const failoverOpts: RunOptions = {
    cwd: workerCwd,
    env: secrets,
    getEnv: (w) => buildSkillProvenanceEnv(w, occurrenceAt, routeStampFor(w)),
    timeout: skill.frontmatter.timeout,
    idleTimeout: skill.frontmatter.idle_timeout,
    // Skill worker_args (types.ts: real CLI flags declared for the skill's
    // named worker) ride ONLY that named worker. When the preferred arm above
    // already tried it, its args stop here: a failover worker handed another
    // CLI's flags prints usage help or worse (kilo on zclaude-only
    // `--add-dir`, live 2026-11-29). A skill with NO named worker keeps
    // carrying them — every candidate is then equally "named" by the skill.
    ...(workerPref ? {} : { extraArgs: workerExtraArgs }),
    resource: `skill-${skillName}`,
    noFallback: !!skill.frontmatter.no_fallback,
    // An operator_output skill exists to DELIVER — a worker that exits 0 with
    // empty output fails over instead of ending the cascade as a fake
    // success (workers.ts applies the check inside the loop).
    requireNonEmptyOutput: skill.frontmatter.operator_output === true,
    // WP-A7: follow the brain's order. `ignoreWorkerPin` keeps a deprecated
    // global worker_pin from pre-empting it; the hop list REPLACES the base
    // args (buildHopExtraArgs includes them), and a hop-less worker keeps
    // exactly today's argv.
    ...(bag
      ? {
          candidateOrder: bag.candidateOrder,
          ignoreWorkerPin: true,
          getExtraArgs: (w: WorkerConfig) => buildHopExtraArgs(w, hopFor(w), workerExtraArgs) ?? workerExtraArgs,
        }
      : {}),
  };
  // When pinned worker failed and we're falling back, exclude it and record the prior attempt
  if (workerPref && willFailover) {
    failoverOpts.excludeWorkers = new Set([workerPref]);
    failoverOpts.priorAttempts = [workerPref];
  }
  const { result, worker } = await runWithFailover(finalPrompt, failoverOpts);
  workFlag?.markSettled();

  await handleSkillResult(result, worker, skillName, Date.now() - start, extraArgs, depth, preferredWorker, skill.frontmatter.operator_output === true, secrets, skill.frontmatter.inbox_delivery === true, skill.frontmatter.strict_output === true, skill.frontmatter.operator_output_receipts, skill.frontmatter.cwd);
  return result;
  }
}
