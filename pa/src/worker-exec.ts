// Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
import { spawn } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { writeFile, unlink, mkdir } from 'fs/promises';
import { createWriteStream, statSync } from 'fs';
import { join } from 'path';
import { paHome } from './paths.js';
import { tmpdir, platform } from 'os';
import { randomBytes, randomUUID } from 'crypto';
import { DEFAULT_TIMEOUT, DEFAULT_IDLE_TIMEOUT } from './types.js';
import type { WorkerConfig, CommandResult, RunOptions, DispatchPhaseEvent, DispatchPhase, AdmissionClass } from './types.js';
import { blackboard } from './blackboard.js';
import { resolveStateDir, scopeStateDirForCwd, getLatestStateMtime, analyzeAgentState, readUsableStateTail } from './state-monitor.js';
import { hasChildProcesses, killProcessTree, getDescendantPids, getCommandLines, areProcessesAlive, getProcessSnapshot, partitionVerifiedTreeMembers } from './process-tree.js';
import type { ProcessRecord } from './process-tree.js';
import { evaluateWorkerState } from './worker-evaluator.js';
import { addWorkerPid, removeWorkerPid, updateWorkerPidDescendants, listWorkerPids, isProcessAlive, type WorkerPidEntry } from './worker-pids.js';
import { logger } from './lib/log.js';
import { isSupervisorCmdline, isVerifiedWorkerCmdline } from './lib/worker-liveness.js';
import { modelTag, modelFromArgs, claimModelSlot, claimCliScopeSlot, releaseModelSlot, noteModelRunSuccess, type ModelSlotClaim } from './lib/model-concurrency.js';
import { effectiveSlotCount, resolveCeiling, admissionClassFor, memoryAdmission, setStallCountProvider } from './lib/dynamic-slots.js';
import { resolveWorkerStartDeadlineMs, WorkerStartDeadlineError, WORKER_START_DEADLINE_ERROR, WORKER_CANCELLED_BEFORE_SPAWN_ERROR } from './lib/worker-start.js';
import { recordWorkerFault, clearWorkerFaultStreak } from './rate-limits.js';
import { retireNegative } from './lib/worker-availability.js';
import { notifyUser } from './lib/notify.js';
import { resolveProfileCliEnvSync } from './lib/profiles.js';
import { release as releaseReservations } from './lib/reservations.js';
import { getSkillTranslationPatterns } from './lib/skill-translations.js';
import { discoverSessionId, opencodeFreeLimitSince } from './lib/session-discovery.js';
import { appendUsage, extractUsageFromEvent, type UsageRecord } from './lib/usage-ledger.js';
import { appendTelemetryRecord } from './lib/model-router/telemetry.js';
import { writeQuotaState } from './lib/model-router/quota-headroom.js';
import { codexWindowsFromRateLimits, codexQuotaStateFromWindows, type CodexRateLimitWindow } from './rate-limits-codex.js';
import { loadConfig } from './config.js';
import { redactSecrets } from './lib/redact.js';
import { appendSessionCopy } from './lib/session-copies.js';
import { filterEnabledWorkers, isModelEnabled, loadAliasTargets, loadModelPrefs, type ModelPrefs } from './model-prefs.js';
import {
  TraceCollector,
  appendTurnTrace,
  agyArgPreview,
  classifyOrigin,
  classifyOutcome,
  parseBotResource,
  skillFromResource,
  taskRefFromResource,
  type TurnTraceV1,
} from './lib/turn-trace.js';
import {
  openWindow,
  tickWindow,
  closeWindow,
  WINDOW_TICK_MS,
  type DispatchWindow,
} from './lib/worker-edit-audit.js';

export const WORKER_ALREADY_ACTIVE_ERROR = 'worker already active on this resource';

export function findActiveWorkerEntry(
  resource: string,
  entries: WorkerPidEntry[],
  now: number,
  opts?: {
    excludeDispatchId?: string;
    /** Process snapshot (pid → record). Liveness of a dead wrapper's
     *  descendants is judged on WHO they are (worker-liveness.ts); a survivor
     *  with no snapshot record proves nothing. null/empty = degraded (blind)
     *  mode: today's any-alive-descendant behavior, minus the pid exclusions. */
    snapshot?: ReadonlyMap<number, ProcessRecord> | null;
    /** Pids to never count as this entry's live workers. Defaults to
     *  [process.pid] — the executor/bot itself is never its own worker's
     *  descendant (2026-11-11 dispatch-self-adoption incident). */
    selfPids?: readonly number[];
  }
): WorkerPidEntry | null {
  const selfPids = new Set(opts?.selfPids ?? [process.pid]);
  const snapshot = opts?.snapshot ?? null;
  const blind = !snapshot || snapshot.size === 0;
  for (const entry of entries) {
    if (entry.skill !== resource) continue;
    if (opts?.excludeDispatchId !== undefined && entry.dispatchId === opts.excludeDispatchId) continue;

    const pidAlive = isProcessAlive(entry.pid);
    // Descendant filtering, applied BEFORE the alive check: drop the executor's
    // own pid, the entry's spawner, and (when a snapshot exists) any
    // supervisor-shaped process — a worker's child can never be its parent
    // supervisor, and a recycled pid that happens to be alive proves nothing.
    const survivors = (entry.descendants ?? []).filter((d) => {
      if (selfPids.has(d) || d === entry.spawnedBy) return false;
      if (!blind) {
        const rec = snapshot!.get(d);
        if (rec && isSupervisorCmdline(rec.cmdline)) return false;
      }
      return isProcessAlive(d);
    });
    const descendantsAlive = blind
      ? survivors.length > 0 // degraded: today's behavior for the remaining pids
      : survivors.some((d) => {
          const rec = snapshot!.get(d);
          return rec !== undefined && isVerifiedWorkerCmdline(rec.cmdline);
        });
    if (!pidAlive && !descendantsAlive) continue;

    let supervised = false;
    if (entry.heartbeatAt !== undefined && now - entry.heartbeatAt < 2 * 60 * 60 * 1000) {
      supervised = true;
    }
    if (!supervised && isProcessAlive(entry.spawnedBy)) {
      supervised = true;
    }
    if (!supervised) {
      try {
        const harvest = Date.parse(entry.harvestUntil ?? '');
        if (!Number.isNaN(harvest) && harvest > now) supervised = true;
      } catch {}
    }
    if (!supervised) {
      try {
        const started = Date.parse(entry.startedAt);
        if (!Number.isNaN(started) && now - started < 30 * 60 * 1000) supervised = true;
      } catch {}
    }

    if (!supervised) continue;
    return entry;
  }
  return null;
}

function sanitizeCmdline(cmdline: string): string {
  return cmdline.replace(/([?&](api_key|token|password|secret)=)[^\s&]*/gi, '$1<redacted>').slice(0, 200);
}

/**
 * Raw-send guard (2026-09-04, plans/2026-09-04-raw-send-guard-SPEC.md WP2.1):
 * pure detector over a run's collected tool commands. A command matches iff it
 * contains `api.telegram.org` OR `telegramFetch(` — the two shapes the
 * hand-written scratch send into pa-support used. Deterministic, no I/O;
 * returns at most 3 matches, each truncated to 200 chars. Accepted
 * false-positive class (alert-only, never blocking): dev commands that grep or
 * edit source containing these strings.
 */
export function detectRawTelegramSends(commands: string[]): string[] {
  const matches: string[] = [];
  for (const c of commands) {
    if (typeof c !== 'string') continue;
    if (c.includes('api.telegram.org') || c.includes('telegramFetch(')) {
      matches.push(c.slice(0, 200));
      if (matches.length >= 3) break;
    }
  }
  return matches;
}

/**
 * Auth-prompt sentinel (auth broker Phase A, 2026-09-10 build spec §5 WP-G,
 * decisions C6/D8): pure detector over a worker turn's raw stdout, looking
 * for shapes a human has to act on by hand — an auth-looking URL, a
 * device-style XXXX-XXXX code, or an "enter/paste the code" instruction —
 * that the worker printed instead of raising a proper `pa auth request`.
 * Deterministic, no I/O; returns at most 3 matching lines, each truncated to
 * 200 chars. Accepted false-positive class (nudge-only, never blocking): a
 * worker discussing auth prompts in prose without actually being stuck on
 * one.
 */
export const AUTH_PROMPT_PATTERNS: readonly RegExp[] = [
  /https?:\/\/\S*(?:oauth|authorize|device|login|verify)\S*/i,
  /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/,
  /\benter the code\b/i,
  /\bpaste (?:the |this )?(?:code|token|url)\b/i,
  /\bone-time code\b/i,
];

export function detectAuthPrompts(output: string): string[] {
  const matches: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    for (const pattern of AUTH_PROMPT_PATTERNS) {
      if (pattern.test(line)) {
        matches.push(line.slice(0, 200));
        break;
      }
    }
    if (matches.length >= 3) break;
  }
  return matches;
}

export interface BgEntry {
  firstSeen: number;
  cmdline?: string;
  lastRepeatBucket: number;
}

export interface BgAlertEntry {
  pid: number;
  ageSec: number;
  cmdline: string;
}

/**
 * Decides which bg-task entries have aged past `alertMs` AND crossed into a
 * new repeat bucket (age divided into `repeatMs`-wide windows) since they
 * were last alerted on. Mutates `lastRepeatBucket` in place on every entry
 * it returns — the per-PID bucket IS the dedup mechanism (no separate
 * dedupKey), so this can't be pure-functional about entry state, but it has
 * no I/O and calls no notifier itself; the caller decides what to do with
 * the returned list.
 */
export function collectBgAlerts(
  bgTaskMap: Map<number, BgEntry>,
  now: number,
  alertMs: number,
  repeatMs: number
): BgAlertEntry[] {
  const alerting: BgAlertEntry[] = [];
  for (const [pid, entry] of bgTaskMap) {
    const ageMs = now - entry.firstSeen;
    if (ageMs > alertMs) {
      const bucket = Math.floor(ageMs / repeatMs);
      if (bucket > entry.lastRepeatBucket) {
        entry.lastRepeatBucket = bucket;
        alerting.push({ pid, ageSec: Math.round(ageMs / 1000), cmdline: entry.cmdline ?? '(unknown)' });
      }
    }
  }
  return alerting;
}

// With shell:true, Node joins command + args into a shell string on all platforms.
// Quote args containing spaces or metacharacters to prevent word-splitting.
export function quoteArg(a: string): string {
  if (process.platform === 'win32') {
    // SECURITY (do not regress, 2026-07-22): this used to quote only on
    // whitespace or '"' (/[\s"]/). Worker tunables (/llm, /effort) are
    // deliberately "free on value" — a value is NEVER rejected, only the
    // setting NAME is validated, because model catalogues move faster than
    // an allowlist could track — so a Telegram message like "/effort
    // high&calc.exe" (no whitespace around '&') reached spawn(shell:true)
    // UNQUOTED, and cmd.exe treats a bare '&' as a command separator: a live
    // command-injection path from a chat message. Quote UNCONDITIONALLY
    // rather than enumerating cmd.exe's metacharacters (&|<>^%!()) one by
    // one — that enumeration is exactly how the original gap happened.
    // '%' needs its OWN escape: cmd.exe expands %VAR% (including secrets
    // this worker's env carries, e.g. TELEGRAM_BOT_TOKEN) even inside a
    // quoted span — quoting alone does not suppress it. Doubling ("%%")
    // does NOT work either at this "cmd /c <line>" call shape (verified
    // empirically 2026-07-22: %%PATH%% still expanded, just with stray
    // literal '%' around the leaked value) — that folklore is for escaping
    // '%' inside a .bat file's own body, a different parsing context.
    // The escape that DOES work here is the close-quote/caret/reopen-quote
    // splice ("^%"): it forces the '%' outside any quoted span so cmd.exe's
    // caret-escape actually applies, while the surrounding quotes still
    // protect against whitespace/'&'/'|' etc. Verified end-to-end via a
    // real spawned process, not just reasoned about (see
    // pa/tests/worker-exec-arg-injection.test.ts).
    const escaped = a.replace(/"/g, '\\"').split('%').join('"^%"');
    return `"${escaped}"`;
  }
  // POSIX sh: wrap in single quotes, escape embedded single quotes via '\''
  return /[\s'"\\$`!|&;()<>]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a;
}

/**
 * Quote a WORKER COMMAND (not an argument) for spawn(shell:true) — AI-282,
 * 2026-10-10. quoteArg above already protects the args; worker.command went
 * in raw, so an installed worker under a spaced path word-split at the shell
 * and never ran. Quote only when the command contains whitespace AND is not
 * already fully wrapped in quotes — configs legitimately ship pre-quoted
 * commands (e.g. `"C:\Program Files\node.exe"`), and re-quoting those would
 * break them. Commands without whitespace pass through byte-identical, which
 * is every production worker today. Residual, documented: a command with an
 * unquoted cmd.exe metachar and NO whitespace stays unquoted (the spec's
 * trigger is whitespace/quotes); no such worker exists today.
 */
export function quoteCommandForShell(command: string): string {
  if (!/\s/.test(command)) return command;
  if (process.platform === 'win32') {
    if (/^".*"$/.test(command)) return command;
    return `"${command.replace(/"/g, '\\"')}"`;
  }
  if (/^'.*'$/.test(command)) return command;
  return `'${command.replace(/'/g, "'\\''")}'`;
}

/**
 * Remove configured flags for ONE run (RunOptions.stripArgs). Bare form drops
 * the flag and the token AFTER it unconditionally — a stripped bare flag is
 * assumed value-bearing, so '--flag --other x' also drops '--other'. '=form'
 * drops only the token carrying it. Repeats all drop. A stripped flag at the
 * end drops itself. Unset/empty strip ⇒ the input array is returned unchanged
 * (byte-identical contents). extraArgs are never passed here and are appended
 * after stripping — they are never stripped.
 */
export function stripConfiguredArgs(args: string[], strip: string[] | undefined): string[] {
  if (!strip || strip.length === 0) return args;
  const flags = new Set(strip);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (flags.has(a)) { i++; continue; } // bare form: consume flag + following token
    const eq = a.indexOf('=');
    if (eq > 0 && flags.has(a.slice(0, eq))) continue; // =form: drop the token
    out.push(a);
  }
  return out;
}

/**
 * The launch-seam model guard (settings-models wave, WP2, 2026-10-25): drop a
 * `--model` selection the operator switched off in Settings, in BOTH spellings
 * (`--model <value>` and `--model=<value>`).
 *
 * Why HERE, at the one args-assembly site, rather than at each producer: a
 * model reaches a command line from three directions — the worker's configured
 * args, the model router's per-hop tunables (`buildHopExtraArgs`), and a
 * caller's own extraArgs. Guarding the assembled array covers all three, so a
 * disabled model cannot reach ANY CLI even if a suggestion surface still lists
 * it. Dropping the flag is the deliberate degradation: the CLI runs its own
 * default model instead of failing the dispatch, because a disabled model is a
 * preference, not an outage.
 *
 * `cli` is the worker name (the same id prefs use). Values are compared raw —
 * `~/.pa/model-prefs.json` keys models as `${cli}/${model}` with no
 * normalisation on either side.
 */
export function stripDisabledModelArgs(cli: string, args: readonly string[], prefs?: ModelPrefs): string[] {
  const resolved = prefs ?? loadModelPrefs();
  // Fast path: nothing disabled ⇒ the array comes back byte-identical.
  if (Object.keys(resolved.model).length === 0) return [...args];
  // Aliases inherit their concrete models' switch (alias-leak fix, 2026-11-07).
  const aliasTargets = loadAliasTargets(cli);

  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--model') {
      const value = args[i + 1];
      if (value === undefined) { out.push(a); continue; } // dangling flag: leave it alone
      if (isModelEnabled(cli, value, resolved, aliasTargets)) out.push(a, value);
      i++; // the value token belongs to this flag — consume it even when dropped
      continue;
    }
    if (a.startsWith('--model=')) {
      const value = a.slice('--model='.length);
      if (isModelEnabled(cli, value, resolved, aliasTargets)) out.push(a);
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * Cosmetic stderr stripper (plans/2026-10-25-cleanup-briefs/05-strip-cosmetic-stderr):
 * removes known non-error banner lines from worker stderr BEFORE they are folded
 * into the result's error/result fields, so the self-improver and rate-limit
 * detector never read cosmetic banners as failures.
 *
 * Applied to a COPY of stderr (stderrBytes/stderrTail on the success debug row
 * keep the raw text — diagnostics are never destroyed). Two pattern classes:
 *  - Generic (ALL workers): the Advisor-disabled warning + the claude-code
 *    unrecognized-model banner. claude/kgzclaude/kgqclaude/zclaude all emit
 *    these regardless of model spelling, so they are never stripped per-worker.
 *  - zclaude-only: the ZHIPU GLM Coding Plan header + the echo.-emitted
 *    waterfall banner (`Model Waterfall`, `Peak hours:`, etc.) and the waterfall
 *    tier names. Gated on `worker === 'zclaude'` so the tier-token lines can't
 *    eat unrelated text from other CLI workers.
 */
const COSMETIC_STDERR_PATTERNS: readonly RegExp[] = [
  /^Warning: Advisor disabled — base model /,
  /^\[claude-code:unrecognized_model\] /,
];

const ZCL_COSMETIC_STDERR_PATTERNS: readonly RegExp[] = [
  /^\[ZHIPU GLM Coding Plan/,
  /^(Model Waterfall|Peak hours:|Off-peak:|Default Model:|GLM thinking:|Tavily web search:|\s*fable\s|\s*opus\s|\s*sonnet\s|\s*haiku\s)/,
];

export function stripCosmeticWorkerStderr(worker: string, stderr: string): string {
  const patterns = worker === 'zclaude'
    ? [...COSMETIC_STDERR_PATTERNS, ...ZCL_COSMETIC_STDERR_PATTERNS]
    : COSMETIC_STDERR_PATTERNS;
  return stderr
    .split(/\r?\n/)
    .filter((line) => !patterns.some((p) => p.test(line)))
    .join('\n');
}

/**
 * Mtime-freshness window for the kill-decision shortcut (OD-5, 2026-09-18
 * slow-machine RCA): a state file written inside the firing timer's silence
 * window proves the worker is alive without consulting the judge. Fixed
 * const, no env knob.
 */
export const EVALUATOR_MTIME_FRESH_MS = 60_000;

/**
 * Pure mtime-freshness predicate. False on null/non-Date/NaN; otherwise
 * strict `nowMs - mtime < windowMs` — future mtimes read fresh (the safe
 * direction: a clock-skewed fresh write must extend, never kill).
 */
export function isMtimeFresh(mtime: Date | null, nowMs: number, windowMs: number): boolean {
  if (!(mtime instanceof Date) || Number.isNaN(mtime.getTime())) return false;
  return nowMs - mtime.getTime() < windowMs;
}

/**
 * Kill-decision freshness probe: true when the latest state file under
 * `stateDir`/`statePattern` was written inside `windowMs`. False on null
 * dir; getLatestStateMtime never throws (state-monitor catches to null),
 * so a missing dir resolves to null → false.
 */
export async function isStateFreshForKillDecision(
  stateDir: string | null,
  statePattern: string,
  nowMs: number,
  windowMs: number,
): Promise<boolean> {
  if (!stateDir) return false;
  return isMtimeFresh(await getLatestStateMtime(stateDir, statePattern), nowMs, windowMs);
}

// every worker in this set is the SAME binary (agy.exe via the gemini-shim)
// emitting the SAME stream-json dialect — `event.event` as discriminator,
// response in result events, text_delta on step_update. Gating dialect parsing
// on the literal name 'agy' silently discarded replies from the other shim
// workers: exit 0, parsed output '' — the "silent no-op" that
// failed three commit runs (2026-08-18 ×2, 2026-08-21; the agent's completed
// report was in the tee file, unparse-gated). Any future worker that shells
// through the agy shim must be added here.
// AI-281 (2026-10-10): the literal name check is now a lookup into ONE
// exported set, so a renamed-but-registered stream worker is one set line.
// Defaults are exactly today's names — behavior is byte-identical until a
// deployment adds one. Exported for tests and for deployments.
export const AGY_STREAM_WORKERS = new Set<string>(['agy']);

export function isAgyStreamWorker(worker: WorkerConfig): boolean {
  return AGY_STREAM_WORKERS.has(worker.name) || worker.stream_dialect === 'agy';
}

// Kilo Code is an opencode fork: same `--format json` NDJSON envelope —
// `{type:'step_start'|'text'|'tool_use'|'step_finish', sessionID, part}`. The
// session id rides the TOP-LEVEL `sessionID` key (no dialect entry matched it
// before 2026-10-24), and the assistant's text is `part.text` on a `text`
// event. Gated on the worker name so no other dialect's `text`-typed event can
// leak into stdout. opencode shares the envelope; add any future fork here.
export const KILO_STREAM_WORKERS = new Set<string>(['kilo', 'opencode']);

export function isKiloStreamWorker(worker: WorkerConfig): boolean {
  return KILO_STREAM_WORKERS.has(worker.name) || worker.stream_dialect === 'kilo';
}

/**
 * Deterministic stringify for the agy-tool-loop streak key (2026-09-23, WP-1
 * SPEC D2): recursive sorted-key JSON so `{a:1,b:2}` equals `{b:2,a:1}` —
 * tool parameter objects arrive in whatever order the shim serialized them
 * and key ORDER must not defeat identity. Arrays keep order (`[1,2] ≠ [2,1]`
 * — argument order is semantically meaningful). Pure, no I/O.
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/**
 * Wait-class tool call (SPEC D1): `manage_task` with `parameters.Action ===
 * 'status'` is agy's sub-task WAIT poll — the corpus's longest identical-call
 * streak (5 consecutive) was a legitimate wait, not a loop. Transparent to
 * the streak detector: neither increments nor clears it, so a real loop
 * cannot launder itself by interleaving status polls, and a real wait can
 * never trip the kill. `manage_task` Action:'kill' and every other tool
 * count normally; an unlisted read-only action looping identically fails
 * safe toward the kill (never observed — acceptable direction).
 */
export function isWaitClassToolCall(toolName: unknown, parameters: unknown): boolean {
  return toolName === 'manage_task'
    && (parameters as Record<string, unknown> | null | undefined)?.Action === 'status';
}

/**
 * Identical-terminal-call streak length that kills a run as agy-tool-loop
 * (SPEC D5). Call-time env reader mirroring agyNoProgressTimeoutMs so tests
 * override per-case: PA_AGY_LOOP_REPEAT_N, parseInt, default 4 on
 * unset/invalid/<=0. Corpus evidence pins the default: longest legitimate
 * identical streak observed was a 5× wait-class run (exempt) and a 3×
 * view_file (legitimate re-reads) — 4 sits between "real loops start here"
 * and the longest verified-benign streak.
 */
export function agyLoopRepeatN(): number {
  const n = parseInt(process.env.PA_AGY_LOOP_REPEAT_N ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 4;
}

/**
 * The three agy fault-guard kill prefixes that must cool the worker down via
 * recordWorkerFault (SPEC D5). Extracted from killWithMessage's inline test
 * when the third prefix (agy-tool-loop) was added — an inline list is how
 * the tool-loop kill nearly shipped WITHOUT the cooldown. Ordinary kills
 * (idle, absolute/max timeout, evaluator verdicts, state-analyzer stuck
 * verdicts) return false and must keep returning false — cooling a healthy
 * worker on a routine timeout grinds the failover ladder.
 */
export function isWorkerFaultKillReason(reason: string): boolean {
  return reason.startsWith('Killed: agy-error-loop')
    || reason.startsWith('Killed: agy-no-progress')
    || reason.startsWith('Killed: agy-tool-loop')
    || reason.startsWith('worker first-output deadline exceeded');
}

/**
 * The failover chain's ENTRY filter (settings-models wave, WP2, 2026-10-25):
 * a CLI the operator switched off in Settings → Models is not part of the
 * candidate pool at all.
 *
 * Applied by `runWithFailover` where the chain is built (`workers.ts`, the
 * `let workers = ...` line), BEFORE any pin / candidateOrder / preferredWorker
 * / quota reorder — so no later reorder can resurrect a disabled CLI into the
 * ladder, and none of the ladder's "is there another hop?" scans can count it.
 * Filtering here rather than inside the loop is what makes it a pool fact
 * instead of a skip: a disabled CLI produces no hop, no switch notice and no
 * exhaustion page of its own.
 *
 * Absent preferences file ⇒ every worker is returned, unchanged and in order
 * (contract: zero behaviour change on an untouched machine).
 */
export function filterDispatchCandidates(workers: readonly WorkerConfig[]): WorkerConfig[] {
  return filterEnabledWorkers(workers);
}

/** One ring-buffer entry: what a single agy step_update looked like, compact. */
export interface AgyStepTailEntry {
  step_index: unknown;
  step_type: unknown;
  tool_name?: unknown;
  state?: unknown;
  argPreview?: string;
}

/** Everything buildAgyEvidenceDigest needs — per-run state, snapshotted. */
export interface AgyDigestSnapshot {
  worker: string;
  resource: string;
  agyStepsSeen: number;
  agyConsecutiveErrorSteps: number;
  lastUsableOutputAt: number;
  loopStreak: number;
  loopToolName: string;
  loopKeyPreview: string;
  paidExtends: number;
  maxPaidExtends: number;
  stepTail: AgyStepTailEntry[];
  // D3 amendment companion: productive-vs-total steps — how the judge tells
  // "narrating constantly, producing nothing" apart from "silent tool work".
  // Optional so callers built against the original snapshot still compile.
  agyProductiveStepsSeen?: number;
  // Pool-router buffered-attempt liveness (2026-10-30 agy-freeze RCA): when
  // `agy-pool-attempt` heartbeats arrived on the stream, the judge must see
  // them — a zero-step digest beside a fresh heartbeat reads "cold start in
  // progress", not "zero recorded activity". Optional; absent = no
  // heartbeats seen = digest byte-identical to the legacy shape.
  routerHeartbeatsSeen?: number;
  routerHeartbeatAgeSec?: number;
}

/**
 * Deterministic bounded digest of an agy run's recent stream activity (SPEC
 * D4). The evaluator cannot read agy's binary on-disk state — this digest is
 * ALL the evidence the judge gets, fed as evidenceOverride. Header counters
 * + a ≤25-entry step tail with ≤120-char arg previews; target ≤ ~4KB. The
 * whole text is passed through redactSecrets before interpolation — the same
 * treatment trace lines get, since tool args can carry file contents.
 */
export function buildAgyEvidenceDigest(snap: AgyDigestSnapshot): string {
  const usableAgeSec = Math.max(0, Math.round((Date.now() - snap.lastUsableOutputAt) / 1000));
  // Every interpolated field gets a hard cap — the digest is a bounded
  // evidence payload, and a pathological step_index/tool_name (shim-echoed
  // strings, attacker-ish sizes) must not let one entry blow the ~4KB bound.
  const cap = (v: unknown, n = 64): string => String(v).slice(0, n);
  const lines: string[] = [
    `worker: ${cap(snap.worker)}`,
    `resource: ${cap(snap.resource, 160)}`,
    `agy steps seen: ${snap.agyStepsSeen}`,
    ...(snap.agyProductiveStepsSeen !== undefined ? [`productive steps seen: ${snap.agyProductiveStepsSeen}`] : []),
    `consecutive error steps: ${snap.agyConsecutiveErrorSteps}`,
    `last-usable-output age s: ${usableAgeSec}`,
    `current identical-call streak n: ${snap.loopStreak}`,
    `tool key preview ≤120 chars: ${snap.loopKeyPreview.slice(0, 120)}`,
    `paid extensions n/${snap.maxPaidExtends}: ${snap.paidExtends}`,
    ...(snap.routerHeartbeatsSeen !== undefined && snap.routerHeartbeatsSeen > 0
      ? [`pool-router heartbeat ${snap.routerHeartbeatAgeSec}s ago (${snap.routerHeartbeatsSeen} heartbeats, buffered attempt in progress)`]
      : []),
    `recent steps (newest last, cap 25):`,
  ];
  for (const e of snap.stepTail) {
    let line = `  #${cap(e.step_index, 32)} ${cap(e.step_type, 24)}`;
    if (e.tool_name !== undefined) line += ` ${cap(e.tool_name, 80)}`;
    if (e.state !== undefined) line += ` state=${cap(e.state, 16)}`;
    if (e.argPreview) line += ` arg=${e.argPreview.slice(0, 120)}`;
    lines.push(line);
  }
  return String(redactSecrets(lines.join('\n')));
}

/**
 * Consecutive agy `step_update` events with `step_type: 'error_message'` and
 * no intervening event that produced usable output (a non-empty, non-
 * whitespace `text_delta` on an `agent_response` step, or a `result` event
 * carrying a real response) before a run is judged to be spinning rather than
 * working and killed outright (2026-09-10 incident: an agy dispatch
 * alternated `agent_response`/`error_message` steps — each `agent_response`
 * carrying an empty `text_delta` — for 11+ minutes without ever exiting,
 * holding the only worker slot and starving `pa catchup` for 38 minutes).
 *
 * Consecutive-`error_message` count alone is NOT a safe discriminator on its
 * own — a run legitimately recovering from one bad tool call also emits an
 * `error_message` step — so the counter resets on ANY usable output in
 * between (narration-only text_deltas excluded via isNarrationOnly — an
 * error/narration alternation still trips the counter); only an unbroken run
 * of them with nothing getting through counts.
 * N was 3 (the real production tee corpus for this account's prior
 * quota-exhaustion episodes: every sampled occurrence of this exact
 * empty-agent_response/error_message alternation, without exception, turned
 * out to be the account's quota exhausted, and the shortest of those episodes
 * had already reached 3 rounds before either recovering or giving up).
 * Lowered to 2 (Oracle, 2026-09-17): waiting for a 3rd occurrence burned most
 * of the run's time budget on a worker already shown to be looping — the 2nd
 * consecutive `error_message` step is itself the stuck signal. The
 * reset-on-usable-output guard is what keeps this from firing on a single
 * self-healing blip, independent of N, so lowering N does not reopen that
 * false-positive risk.
 */
const AGY_ERROR_LOOP_THRESHOLD = 2;

const NARRATION_PATTERNS: readonly RegExp[] = [
  /\bwaiting\b/i,
  /\bstand\s?by\b/i,
  /\bpolling\b/i,
  /\bchecking\s+(back|on|status)\b[\s\p{P}\p{N}]*$/iu,
  /\bstill\s+(running|going|working)\b/i,
];

/** Narration-only worker chatter (P8, 2026-09-18): "waiting for X" style turns that
 *  describe waiting without delivering anything (the six text_deltas of the 668 s
 *  incident). Conservative by construction: EVERY non-empty line must match, empty /
 *  whitespace-only is NOT narration (that stays "no output", caught elsewhere), and a
 *  single substantive line makes the whole delta usable. Misclassification escalates to
 *  the liveness ladder (live child => extend, bounded by NO_PROGRESS_MAX_EXTENDS), never
 *  to a summary kill. */
export function isNarrationOnly(text: string): boolean {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  return lines.every((l) => NARRATION_PATTERNS.some((p) => p.test(l)));
}

// The worker-fault cooldown lives in rate-limits.ts (recordWorkerFault):
// base rung = PA_WORKER_FAULT_COOLDOWN_MS env, default 10 min, then a doubling
// escalation ladder capped at WORKER_FAULT_MAX_COOLDOWN_MINUTES — a "we saw it
// fail, stop asking for a while" reflex that now backs OFF per consecutive kill
// instead of re-probing a dead worker on a flat 10-minute cadence (2026-09-21).

/**
 * Wall-clock companion to the counter above: fires when a run has produced no
 * *usable* output for this long, regardless of whether it is emitting
 * error_message steps at all. The existing idle timer cannot catch this
 * class — it resets on ANY stdout byte, and a spinning agy stream never
 * stops emitting step_update JSON, so idle timeout keeps extending forever
 * while genuinely no progress is made. Configurable (PA_AGY_NO_PROGRESS_TIMEOUT_MS,
 * milliseconds) because "usable output" can legitimately be sparse on a long
 * single-tool-call step; default sits well under the ~9-11 minute spins
 * observed in production while giving real slow steps room to finish. Read at
 * call time (like workerSlotCount() below) so tests can override the env var
 * per-case.
 *
 * vi-2638f25056ba (2026-09-11): the fire is no longer a summary execution.
 * A bare kill here discarded 5+ minutes of real work every time agy ran slow
 * but alive on the starved D: HDD — 7 such kills in one day, each followed by
 * a full failover re-run. The fire now goes through the same check-before-kill
 * ladder the idle timer uses (state analyzer → evaluator → process tree) and
 * kills outright only when that ladder finds no liveness signal or the
 * NO_PROGRESS_MAX_EXTENDS cap below is exhausted. The error-loop counter above
 * still kills its own signature in seconds, untouched. Narration-only
 * text_deltas ("waiting for X" chatter, isNarrationOnly) do NOT count as
 * usable output here — a run emitting nothing but that still trips this guard.
 */
function agyNoProgressTimeoutMs(): number {
  const n = parseInt(process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 5 * 60_000;
}

/**
 * Consecutive no-progress fires answered with "extend" before the run is
 * force-killed anyway. Every fire re-verifies liveness (evaluator verdict or
 * a live subprocess tree), so reaching this cap means the run produced zero
 * usable output for ~cap × the window (3 × 5 min default ≈ 15 min base,
 * plus per-fire evaluator latency) with no evaluator willing to call it done.
 * That is a deliberate loosening versus the old flat 5-minute kill: the
 * 2026-09-10 spin class this does NOT cover — alternating empty
 * agent_response / error_message steps — is still killed in seconds by the
 * AGY_ERROR_LOOP_THRESHOLD counter above, independent of these timers, so
 * the extra window is spent only on runs that are alive but silent (the
 * starved-D: pattern). Tune PA_AGY_NO_PROGRESS_TIMEOUT_MS, not this cap,
 * if the total feels too long.
 */
const NO_PROGRESS_MAX_EXTENDS = 3;

/**
 * Freshness window for the agy pool-router's buffered-attempt heartbeat
 * (agy-pool-router.js emits `{"type":"agy-pool-attempt"}` immediately, then
 * every 30s). A heartbeat younger than this proves the ROUTER process is
 * alive mid-attempt; 90s ≈ three missed ticks. Env-overridable so tests can
 * compress it.
 */
function agyRouterHeartbeatFreshMs(): number {
  const n = parseInt(process.env.PA_AGY_ROUTER_HEARTBEAT_FRESH_MS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 90_000;
}

/**
 * How many no-progress fires a FRESH router heartbeat may answer with a free
 * extension before the run re-enters the paid ladder. Default 2 → up to ~15
 * min of extra silent-cold-start rope at the 5-min window (the 2026-10-30
 * freeze was killed at 321s while its router was heartbeating every 30s and
 * agy had written its conversation store 110s in). Read at call time (like
 * agyNoProgressTimeoutMs) so tests can override per-case. A truly wedged
 * chain still dies: the cap is finite, and past it the ordinary paid ladder
 * (NO_PROGRESS_MAX_EXTENDS) runs unchanged.
 */
export function agyRouterHeartbeatMaxExtends(): number {
  const n = parseInt(process.env.PA_AGY_ROUTER_HEARTBEAT_MAX_EXTENDS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 2;
}

async function writeTempPrompt(prompt: string): Promise<string> {
  const id = randomBytes(8).toString('hex');
  const tmpPath = join(tmpdir(), `pa-prompt-${id}.txt`);
  await writeFile(tmpPath, prompt, 'utf8');
  return tmpPath;
}

/**
 * Which PIDs a kill should actually target: the wrapper (`rootPid`) plus every
 * live tracked descendant, deduped, root-first. Deliberately does NOT bail out
 * when the root is dead — a dead wrapper with a live descendant is exactly the
 * AI-112 bug (shell:true wrapper dies/gets killed while the real CLI child it
 * spawned keeps running), so a live descendant must still be returned.
 */
export function selectKillTargets(
  rootPid: number | undefined,
  descendants: number[],
  alive: (pid: number) => boolean = isProcessAlive
): number[] {
  if (rootPid === undefined) return [];
  const seen = new Set<number>();
  const targets: number[] = [];
  for (const pid of [rootPid, ...descendants]) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    if (alive(pid)) targets.push(pid);
  }
  return targets;
}

/** Test-only module-wide dep override for the orphan-sweep / kill-verification
 *  seams (AI-328 — mirrors browser-launcher's _setBrowserLauncherDepsForTest).
 *  _bgTaskHooks remains the per-dispatch injection surface; the sweep's
 *  snapshot + kill calls need a module seam because tests must observe kills
 *  without taskkilling real processes. Pass null to restore. */
export interface OrphanSweepTestDeps {
  getProcessSnapshot?: (fresh?: boolean) => Promise<Map<number, ProcessRecord>>;
  killProcessTree?: (pid: number) => void;
}
let _sweepDeps: OrphanSweepTestDeps | null = null;
export function _setOrphanSweepDepsForTest(deps: OrphanSweepTestDeps | null): void {
  _sweepDeps = deps;
}

/** Phase-1 awareness publication (§4.6) — test-only injection point for the
 *  dispatch window opened around every worker dispatch. Pass null to restore. */
export interface DispatchWindowTestDeps {
  openWindow?: typeof openWindow;
  tickWindow?: typeof tickWindow;
  closeWindow?: typeof closeWindow;
  tickIntervalMs?: number;
}
let _windowDeps: DispatchWindowTestDeps | null = null;
export function _setDispatchWindowDepsForTest(deps: DispatchWindowTestDeps | null): void {
  _windowDeps = deps;
}

/** Test-only override for getLatestStateMtime on the dispatch start path and the
 *  heartbeat liveness check (dispatch-durability 2026-10-22, WP-1). Lets tests
 *  assert spawn-wait attribution without touching a real state dir. Pass null
 *  to restore. Production is byte-identical: null default = the real scanner. */
let _stateMtimeForTest: typeof getLatestStateMtime | null = null;
export function _setStateMtimeForTest(fn: typeof getLatestStateMtime | null): void {
  _stateMtimeForTest = fn;
}

/** Test-only override for the kill/extend LADDER's process-tree liveness arm
 *  (the checkAndMaybeKill "Check 2" call only — the heartbeat's own
 *  idle-reset check is NOT routed through this). WP10 (AI-406): the ladder's
 *  real fresh WMI query missed a hanging stub's grandchild under load, so the
 *  no-liveness arm preempted the NO_PROGRESS_MAX_EXTENDS cap and the
 *  extension-ordering assertions flaked; tests inject a deterministic answer
 *  here instead of racing the OS. Pass null to restore. Production is
 *  byte-identical: null default = the real hasChildProcesses fresh query. */
export interface LadderLivenessTestDeps {
  hasChildProcesses?: typeof hasChildProcesses;
}
let _ladderLiveness: LadderLivenessTestDeps | null = null;
export function _setLadderLivenessForTest(deps: LadderLivenessTestDeps | null): void {
  _ladderLiveness = deps;
}

/** Test-only override of the bg heartbeat's scheduler clock (WP10, AI-406).
 *  The sanitizer tests need a SECOND completed tick inside the worker's short
 *  live window; under load the real 30ms interval could deliver only one
 *  before the window closed ("bg-leak poll deadline" flake). Injecting the
 *  clock lets a test DRIVE ticks deterministically instead of waiting on
 *  wall-clock intervals. Pass null to restore the global timers. */
export interface HeartbeatClockTestDeps {
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
}
let _heartbeatClock: HeartbeatClockTestDeps | null = null;
export function _setHeartbeatClockForTest(clock: HeartbeatClockTestDeps | null): void {
  _heartbeatClock = clock;
}

/** Grace between a claude success `result` event and a forced kill if the
 *  process has not exited. Incident class: claude emitted its final result but
 *  the process lingered until the idle timer, which then reported a finished
 *  turn as FAILED ("idle timeout") and stalled the lane's pending-input drain
 *  for the whole idle window. Overridable in tests; null restores the default. */
export const RESULT_LINGER_GRACE_MS = 20_000;
let _resultLingerGraceMs: number | null = null;
export function _setResultLingerGraceMsForTest(ms: number | null): void {
  _resultLingerGraceMs = ms;
}

/** Upper bound on how long the result-linger kill may DEFER while real
 *  background work lives under a signed-off worker (2026-11-23 push
 *  supervisor sign-off incident). Default 2 h. Env override
 *  PA_RESULT_LINGER_DEFER_BUDGET_MS: a positive integer wins; junk/zero/
 *  negative fall back to the default. NO disable path — a defer that can
 *  hold a run open forever is the 6-day push stall shape again. */
export const RESULT_LINGER_DEFER_BUDGET_MS = 7_200_000;
export const RESULT_LINGER_DEFER_BUDGET_ENV = 'PA_RESULT_LINGER_DEFER_BUDGET_MS';
let _resultLingerDeferBudgetMs: number | null = null;
export function _setResultLingerDeferBudgetMsForTest(ms: number | null): void {
  _resultLingerDeferBudgetMs = ms;
}
function resolveResultLingerDeferBudgetMs(): number {
  const n = parseInt(process.env[RESULT_LINGER_DEFER_BUDGET_ENV] ?? '', 10);
  if (Number.isFinite(n) && n > 0) return n;
  return _resultLingerDeferBudgetMs ?? RESULT_LINGER_DEFER_BUDGET_MS;
}

// Live-dispatch stall registry (2026-11-08): the slot governor's "alive but
// producing nothing" signal. Each running dispatch registers its
// `lastUsableOutputAt`; the governor asks how many are older than
// PA_SLOTS_STALL_MS (default 10 min). Registered at spawn, touched where
// lastUsableOutputAt moves, removed in done() — the single settle path.
const DEFAULT_SLOTS_STALL_MS = 600_000;
const _liveDispatches = new Map<number, number>();
let _liveDispatchSeq = 0;

export function registerLiveDispatch(lastUsableOutputAt: number): number {
  const id = ++_liveDispatchSeq;
  _liveDispatches.set(id, lastUsableOutputAt);
  return id;
}
export function touchLiveDispatch(id: number, lastUsableOutputAt: number): void {
  if (_liveDispatches.has(id)) _liveDispatches.set(id, lastUsableOutputAt);
}
export function unregisterLiveDispatch(id: number): void {
  _liveDispatches.delete(id);
}
export function liveStalledDispatchCount(nowMs: number = Date.now()): number {
  const n = parseInt(process.env.PA_SLOTS_STALL_MS ?? '', 10);
  const stallMs = Number.isFinite(n) && n > 0 ? n : DEFAULT_SLOTS_STALL_MS;
  let stalled = 0;
  for (const at of _liveDispatches.values()) if (nowMs - at > stallMs) stalled++;
  return stalled;
}
export function liveDispatchCountForTest(): number { return _liveDispatches.size; }
export function _clearLiveDispatchesForTest(): void { _liveDispatches.clear(); }
setStallCountProvider(() => liveStalledDispatchCount());

/** Prep-to-spawn time above which a dispatch start is worth a warn row
 *  (dispatch-durability 2026-10-22, WP-1 §4.3). */
export const SLOW_START_WARN_MS = 30_000;

/** First-output deadline (dispatch-durability 2026-10-22, WP-16):
 *  a spawned worker with ZERO stdout bytes after this many ms is killed
 *  and failed over. Default 120 s, env PA_WORKER_FIRST_OUTPUT_MS. 0 disables. */
export const DEFAULT_FIRST_OUTPUT_DEADLINE_MS = 120_000;
export const WORKER_FIRST_OUTPUT_DEADLINE_ENV = 'PA_WORKER_FIRST_OUTPUT_MS';
export function resolveFirstOutputDeadlineMs(): number {
  const n = parseInt(process.env[WORKER_FIRST_OUTPUT_DEADLINE_ENV] ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_FIRST_OUTPUT_DEADLINE_MS;
}
export const FIRST_OUTPUT_DEADLINE_ERROR = 'worker first-output deadline exceeded';
export class FirstOutputDeadlineError extends Error {}

// WP-B (plans/2026-10-19-open-items-closeout.md): command-line shapes of the
// known MCP-server wrappers a worker's descendants run. The natural-exit sweep
// reaps ONLY family members whose cmdline matches one of these (or rides such
// a member's taskkill /T) — a narrow, shape-bounded kill set, never an
// image-name or shape-blind sweep.
const MCP_WRAPPER_SHAPE_RE = /pa mcp serve|jev-browser-wingman\s+(?:mcp|with-chrome)|@playwright\/mcp|playwright-mcp/i;

// Shell/terminal host images whose presence under a worker is STRUCTURAL —
// they exist to wrap or host something else and live for the whole run, so
// they are never a liveness proof on their own (see countsAsBackgroundWork).
const RESULT_LINGER_SHELL_IMAGE_RE = /^(?:cmd|conhost|powershell|pwsh|bash|sh|dash|wsl)(?:\.exe)?$/i;

/** Pure classifier for the result-linger defer (2026-11-23 push supervisor
 *  sign-off incident): does a worker's descendant with this cmdline count as
 *  REAL background work? False for undefined, for the known MCP-server
 *  wrapper shapes (MCP_WRAPPER_SHAPE_RE), and for shell/terminal host images
 *  (first path-stripped token, case-insensitive) — those are long-lived
 *  structural children, and deferring on them would hold every MCP-equipped
 *  worker open until budget. True otherwise: the CLI's actual tool
 *  subprocesses (test suites, scans, pings, scripts). Blank cmdlines are
 *  false on purpose: an unidentifiable process is not provably work, and the
 *  pre-fix behavior (kill at grace) must stay the fallback, never "defer
 *  forever on unknown". */
export function countsAsBackgroundWork(cmdline: string | undefined): boolean {
  if (cmdline === undefined) return false;
  const trimmed = cmdline.trim();
  if (trimmed === '') return false;
  if (MCP_WRAPPER_SHAPE_RE.test(trimmed)) return false;
  const firstToken = trimmed.split(/\s+/)[0] ?? '';
  const image = firstToken.split(/[\\/]/).pop() ?? '';
  return !RESULT_LINGER_SHELL_IMAGE_RE.test(image);
}
// reapedDescendants is a bounded pid list on the close row (telemetry field,
// not an inventory) — cap it.
const REAPED_DESCENDANTS_ROW_CAP = 20;

/**
 * Compute the verified MCP-wrapper roots to reap after a worker's NATURAL exit
 * (WP-B, plans/2026-10-19-open-items-closeout.md). Pure over one process
 * snapshot — the caller fetches it through bgGetSnapshot(true) and does the
 * taskkill /T /F per returned pid, so tests inject the snapshot and observe
 * the kills without spawning anything.
 *
 * The AI-328 recipe, in order:
 *  1. Family = every live process whose ancestry BFS roots at the dead worker
 *     pid (raw ParentProcessId walk — immutable on Windows, so this alone
 *     proves nothing; it only bounds the candidate pool).
 *  2. Log-scan (cheap) before tree-walk: keep only family members whose
 *     cmdline matches a known MCP-wrapper shape. A member whose own cmdline is
 *     plain but whose in-family parent chain crosses a shape-matched pid rides
 *     that pid's taskkill /T ("or their node children").
 *  3. Verify: createdMs >= notBeforeMs (a pid-reuse impostor predates the run
 *     — ParentProcessId is set at spawn and never updated) AND no live
 *     ancestor outside the family (a live session host's own MCP servers hang
 *     under THAT host, never inside this dead family — isVerifiedTreeMember's
 *     ancestry rule excludes them).
 *  4. Roots only: drop a verified candidate whose in-family parent chain
 *     crosses another verified candidate — one taskkill /T per root covers the
 *     descendant subtree.
 * Returns [] when the snapshot is empty/unavailable — the post-exit asymmetry:
 * unverifiable state reaps NOTHING (a foreign kill is worse than a leak).
 */
export function reapNaturalExitMcpTargets(
  snapshot: ReadonlyMap<number, ProcessRecord>,
  workerPid: number,
  notBeforeMs: number,
): number[] {
  if (snapshot.size === 0) return [];
  const childMap = new Map<number, number[]>();
  for (const [pid, rec] of snapshot) {
    if (!childMap.has(rec.parentPid)) childMap.set(rec.parentPid, []);
    childMap.get(rec.parentPid)!.push(pid);
  }
  const family = new Set<number>();
  const queue: number[] = [workerPid];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const childPid of childMap.get(cur) ?? []) {
      if (!family.has(childPid)) {
        family.add(childPid);
        queue.push(childPid);
      }
    }
  }
  if (family.size === 0) return [];
  const shaped = new Set<number>();
  const riding = new Set<number>();
  for (const pid of family) {
    if (MCP_WRAPPER_SHAPE_RE.test(snapshot.get(pid)?.cmdline ?? '')) {
      shaped.add(pid);
      continue;
    }
    // Plain-cmdline member: does its in-family chain to the dead pid cross a
    // shape-matched ancestor? (walk stops at the dead root or a cycle)
    let cur = snapshot.get(pid)?.parentPid ?? 0;
    const seen = new Set<number>([pid]);
    while (cur > 0 && cur !== workerPid && !seen.has(cur)) {
      if (shaped.has(cur)) {
        riding.add(pid);
        break;
      }
      seen.add(cur);
      cur = snapshot.get(cur)?.parentPid ?? 0;
    }
  }
  const candidates = [...new Set([...shaped, ...riding])];
  const { verified } = partitionVerifiedTreeMembers(
    candidates, workerPid, family, snapshot, notBeforeMs,
  );
  const verifiedSet = new Set(verified);
  const roots = verified.filter(pid => {
    let cur = snapshot.get(pid)?.parentPid ?? 0;
    const seen = new Set<number>([pid]);
    while (cur > 0 && cur !== workerPid && !seen.has(cur)) {
      if (verifiedSet.has(cur)) return false;
      seen.add(cur);
      cur = snapshot.get(cur)?.parentPid ?? 0;
    }
    return true;
  });
  return roots.sort((a, b) => a - b);
}

export async function executeWorker(
  worker: WorkerConfig,
  prompt: string,
  options: RunOptions
): Promise<CommandResult> {
  const resource = options.resource || worker.name;
  const agentName = options.agentName || worker.name;
  const contextId = options.contextId;
  const maxTimeoutMs = (options.timeout || DEFAULT_TIMEOUT) * 1000;
  const runId = randomUUID();
  const tsStartMs = Date.now();

  // Codex Translation Layer: Translate /skill -> $skill for pass-through commands.
  // Skill list is loaded from ~/.pa/codex-skill-translations.json (scaffolded by `pa init`)
  // with an embedded fallback if the file is missing or malformed.
  let effectivePrompt = prompt;
  if (worker.name === 'codex') {
    const skills = getSkillTranslationPatterns();
    const pattern = new RegExp(`^\\/(${skills.join('|')})\\b`, 'gm');
    effectivePrompt = prompt.replace(pattern, '$$$1');
  }

  // Dispatch-phase emitter (dispatch-durability 2026-10-22, WP-1): advisory —
  // a throwing consumer callback is caught and logged, never breaks a run.
  const emitPhase = (ev: DispatchPhaseEvent) => {
    try {
      options.onDispatchPhase?.(ev);
    } catch (err) {
      logger.warn('worker-exec', 'onDispatchPhase callback failed', { error: err instanceof Error ? err.message : String(err) });
    }
  };

  // 1. Acquire lock on resource
  const acquired = await blackboard.acquireLock(resource, agentName, process.pid, maxTimeoutMs, contextId);
  if (!acquired) {
    return {
      success: false,
      output: '',
      error: `Failed to acquire lock for resource: ${resource} after ${maxTimeoutMs / 1000}s`,
      exitCode: -1,
      runId,
    };
  }
  const tLock = Date.now();

  // DDS-C guard (2026-10-28, dispatcher double-spawn): refuse a dispatch when a
  // live worker already holds this resource. The blackboard resource lock above
  // only serializes while the lock-holder PROCESS lives — after a bot self-
  // restart the lock was released on exit, so a re-dispatch can spawn a
  // second worker for the same resource. The worker-pids registry (written by
  // addWorkerPid after spawn) survives process death and is exactly that ledger.
  // dispatchId is minted later (runId scope) and addWorkerPid runs after spawn,
  // so at this point no entry for THIS run exists — no excludeDispatchId needed.
  // Belt-and-suspenders on top of the DDS-B sweep; fail-open on probe errors.
  try {
    const entries = await listWorkerPids();
    // 2026-11-11 dispatch-self-adoption: hand the probe a process snapshot so a
    // dead wrapper's survivors are judged on WHO they are, not just aliveness —
    // a recycled pid (the restarted bot, conhost, svchost) no longer keeps the
    // resource "active" for the rest of the supervision window. Probe errors
    // fail open to the blind (degraded) contract below via snapshot: null.
    // 2026-11-12 cost (wave-tail G3, RC3 triage): the snapshot is a raw CIM
    // query — only worth taking when this resource actually HAS entries that
    // could adopt it; an idle resource skipped the query entirely before this
    // wave and the heartbeat single-query invariant (worker-exec-bg-alert)
    // pins one raw query per tick, not two.
    const snapshot = entries.some((e) => e.skill === resource)
      ? await getProcessSnapshot().catch(() => null)
      : null;
    const active = findActiveWorkerEntry(resource, entries, Date.now(), { snapshot });
    if (active) {
      await blackboard.releaseLock(resource, agentName, contextId);
      logger.warn('worker-exec', 'concurrent-dispatch-refused', {
        resource, pid: active.pid, dispatchId: active.dispatchId, skill: active.skill,
      });
      return {
        success: false,
        output: '',
        error: WORKER_ALREADY_ACTIVE_ERROR,
        exitCode: -1,
        runId,
      };
    }
  } catch (err) {
    logger.warn('worker-exec', 'concurrent-dispatch-probe-failed', {
      resource, error: err instanceof Error ? err.message : String(err),
    });
  }

  // 1b. Admission control (AI-096 item 3): heavyweight CLI workers all hit the
  // same disk — unbounded concurrency is what collapsed the machine on
  // 2026-07-04. Acquire one of PA_MAX_CONCURRENT_WORKERS blackboard slots
  // (cross-process: bot + catchup share the pool) or queue until one frees.
  // Slot AFTER resource: slot holders never wait on resources → no deadlock.
  // Evaluators are exempt: they run WHILE a slot-holding worker awaits their
  // verdict — making them queue for a slot would be a circular wait.
  // Memory admission (dispatch-durability 2026-10-22, D8/WP-5): the slot wait
  // is preceded by a commit-headroom floor check. The wait it produces is a
  // REPORTED wait ('waiting-memory'), distinct from a slot wait.
  const admissionClass = admissionClassFor(options.resource, options.slotPriority, options.admissionClass);
  let lastWaitPhase: DispatchPhase | undefined;
  let lastWaitReason: 'slot' | 'memory' | undefined;
  let lastCommitFreeMb: number | undefined;
  let lastFloorMb: number | undefined;
  const slotHandle = options.isEvaluator
    ? ('disabled' as const)
    : await acquireWorkerSlot(agentName, maxTimeoutMs, blackboard, undefined, async (reason, detail) => {
        // Keep the already-held resource lock fresh while queued — a slot wait
        // can exceed HEARTBEAT_STALE_MS, and a purged topic lock would let a
        // concurrent same-topic dispatch through.
        await blackboard.updateHeartbeat(resource, agentName, contextId).catch(err => logger.warn('worker-exec', 'heartbeat update failed during slot queue', { error: err?.message ?? String(err) }));
        // The wait phase is emitted only when it CHANGES: the phase began when
        // this wait began (WP-1), and a continued wait of the same kind is not
        // a new phase (WP-5).
        if (reason === 'memory') {
          lastWaitReason = 'memory';
          lastCommitFreeMb = detail?.commitFreeMb;
          lastFloorMb = detail?.floorMb;
          if (lastWaitPhase !== 'waiting-memory') {
            lastWaitPhase = 'waiting-memory';
            emitPhase({
              phase: 'waiting-memory',
              at: Date.now(),
              worker: worker.name,
              ...(detail?.commitFreeMb !== undefined ? { commitFreeMb: detail.commitFreeMb } : {}),
              ...(detail?.floorMb !== undefined ? { floorMb: detail.floorMb } : {}),
            });
            // One row per wait episode (§4.3).
            logger.info('worker-exec', 'admission wait: commit headroom below floor', {
              resource,
              admissionClass,
              commitFreeMb: detail?.commitFreeMb,
              floorMb: detail?.floorMb,
            });
          }
        } else {
          lastWaitReason = 'slot';
          if (lastWaitPhase !== 'waiting-slot') {
            lastWaitPhase = 'waiting-slot';
            emitPhase({ phase: 'waiting-slot', at: Date.now(), worker: worker.name });
          }
        }
      },
      {
        ...(options.slotPriority ? { priority: options.slotPriority } : {}),
        admissionClass,
      });
  if (slotHandle === null) {
    await blackboard.releaseLock(resource, agentName, contextId);
    return {
      success: false,
      output: '',
      error: lastWaitReason === 'memory'
        ? `Waited ${maxTimeoutMs / 1000}s for memory: commit headroom ${lastCommitFreeMb} MB is below the ${lastFloorMb} MB floor — dispatch not started`
        : `All worker slots busy after ${maxTimeoutMs / 1000}s (PA_MAX_CONCURRENT_WORKERS=${workerSlotCount()}) — dispatch queued too long`,
      exitCode: -1,
      runId,
    };
  }
  // 1c. Per-model concurrency slot (cli-fleet WP-C). After the worker slot,
  // BEFORE the 'starting' phase / env build / spawn. Evaluators and the
  // PA_MODEL_CONCURRENCY=0 kill switch are exempt; any governor error fails
  // OPEN (dispatch proceeds unclaimed). The wait rides the existing
  // 'waiting-slot' phase (no new DispatchPhase). Denied after the bounded
  // wait -> typed failure so the failover ladder moves to the next hop.
  let modelClaim: ModelSlotClaim | null = null;
  // CLI-wide operator-row claim (key = bare CLI name); {dir:''} when no such row.
  let cliClaim: ModelSlotClaim | null = null;
  // The tag the claim was taken under — stamped on the returned result so a
  // recorded rate limit penalizes exactly this tag, and a success re-raises it
  // (deep-recheck 2026-10-30: the learning loop must close on the CLAIMED tag).
  let claimedCapTag: string | undefined;
  // The ONE strip call (source-invariant pinned): reused below for argv assembly.
  const strippedWorkerArgs = stripConfiguredArgs(worker.args, options.stripArgs);
  if (process.env.PA_MODEL_CONCURRENCY !== '0' && !options.isEvaluator) {
    const releaseHeld = async () => {
      await blackboard.releaseLock(resource, agentName, contextId);
      if (slotHandle !== 'disabled') {
        await blackboard.releaseLock(slotHandle.slot, agentName, slotHandle.ctx).catch(err => logger.warn('worker-exec', 'releaseLock failed for slot', { error: err?.message ?? String(err) }));
      }
    };
    let capTag: string | undefined;
    try {
      const capArgs = [...strippedWorkerArgs, ...(options.extraArgs || [])];
      capTag = modelTag(worker.name, modelFromArgs(worker.tunables?.model?.args, capArgs));
      // Fast path: a short probe (the deadline is armed before the slots-dir
      // mkdir, so a tiny budget can expire before the first pass). Only a
      // contended claim reports a wait.
      modelClaim = await claimModelSlot(capTag, { writer: 'worker-exec', waitMs: 500, heartbeat: true });
      if (!modelClaim) {
        if (lastWaitPhase !== 'waiting-slot') {
          lastWaitPhase = 'waiting-slot';
          emitPhase({ phase: 'waiting-slot', at: Date.now(), worker: worker.name });
        }
        lastWaitReason = 'slot';
        logger.info('worker-exec', 'admission wait: model cap', { resource, detail: `model-cap:${capTag}` });
        await blackboard.updateHeartbeat(resource, agentName, contextId).catch(() => {});
        // waitMs omitted: PA_MODEL_CAP_WAIT_MS applies.
        modelClaim = await claimModelSlot(capTag, { writer: 'worker-exec', heartbeat: true });
      }
      // CLI-wide cap (operator row keyed by the CLI name), always claimed AFTER
      // the model slot so claim order is acyclic. No row => no-op claim.
      if (modelClaim !== null) {
        cliClaim = await claimCliScopeSlot(worker.name, { writer: 'worker-exec', waitMs: 500, heartbeat: true });
        if (!cliClaim) {
          if (lastWaitPhase !== 'waiting-slot') {
            lastWaitPhase = 'waiting-slot';
            emitPhase({ phase: 'waiting-slot', at: Date.now(), worker: worker.name });
          }
          lastWaitReason = 'slot';
          logger.info('worker-exec', 'admission wait: model cap', { resource, detail: `model-cap:${worker.name}` });
          await blackboard.updateHeartbeat(resource, agentName, contextId).catch(() => {});
          cliClaim = await claimCliScopeSlot(worker.name, { writer: 'worker-exec', heartbeat: true });
          if (!cliClaim) {
            releaseModelSlot(modelClaim);
            modelClaim = null;
            capTag = worker.name;
          }
        }
      }
    } catch (err) {
      // A claim already taken (model slot, heartbeating) must be released
      // before failing open, or the heartbeat keeps the orphaned slot alive
      // for the life of this process.
      if (modelClaim) { try { releaseModelSlot(modelClaim); } catch {} }
      if (cliClaim) { try { releaseModelSlot(cliClaim); } catch {} }
      modelClaim = null;
      cliClaim = null;
      capTag = undefined; // fail-open: proceed without a claim
      logger.warn('worker-exec', 'model-cap governor failed, proceeding unclaimed', { error: err instanceof Error ? err.message : String(err) });
    }
    if (modelClaim !== null && modelClaim.dir !== '') claimedCapTag = modelClaim.tag;
    if (capTag !== undefined && modelClaim === null) {
      await releaseHeld();
      return {
        success: false,
        output: '',
        error: `model-cap busy: ${capTag}`,
        exitCode: -1,
        runId,
      };
    }
  }
  // Evaluators skip the slot: their clock starts at lock acquisition (WP-1).
  const tSlot = options.isEvaluator ? tLock : Date.now();

  // Start deadline (dispatch-durability 2026-10-22, WP-3): caps the pre-spawn
  // path so a stalled openWindow/writeTempPrompt/mkdir can never hold a slot
  // indefinitely. Clock starts at slot acquisition (lock/slot/memory waits are
  // legitimate reported waits, not "starting"). On breach the pending pre-spawn
  // work is abandoned — spawn is reachable only on the not-aborted path — and the
  // outer catch returns a failed CommandResult so the lane ladder fails over.
  const deadlineMs = resolveWorkerStartDeadlineMs();
  let deadlineFired = false;
  let rejectDeadline!: (e: Error) => void;
  const deadline = new Promise<never>((_, rej) => { rejectDeadline = rej; });
  deadline.catch(() => {});
  // The pre-spawn step the deadline was waiting on when it fired — the error
  // message names it. Declared BEFORE the timer so the callback never reads a
  // binding that is not initialised yet.
  let lastStep: 'window' | 'args' | 'tee' = 'window';
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  if (deadlineMs > 0) {
    deadlineTimer = setTimeout(() => {
      deadlineFired = true;
      rejectDeadline(new WorkerStartDeadlineError(
        `${WORKER_START_DEADLINE_ERROR}: no worker process ${deadlineMs}ms after admission (last step: ${lastStep})`
      ));
    }, deadlineMs);
    deadlineTimer.unref?.();
  }
  const beforeDeadline = <T>(p: Promise<T>, step: 'window' | 'args' | 'tee', onLate?: (v: T) => void): Promise<T> => {
    lastStep = step;
    if (deadlineMs === 0) return p;
    p.then((v) => { if (deadlineFired) onLate?.(v); }, () => {});
    return Promise.race([p, deadline]);
  };

  // Minted at function scope so the settle `finally` can release reservations
  // tagged with it (see the dispatch-identity comment where mergedEnv is built).
  const dispatchId = randomBytes(6).toString('hex');
  emitPhase({ phase: 'starting', at: tSlot, worker: worker.name, dispatchId });
  // Phase-1 awareness publication (§4.6) — function-scoped so the settle
  // `finally` below can close it regardless of how this dispatch resolved.
  let editWindow: DispatchWindow | null = null;
// The arg-mode temp prompt file — function-scoped so the settle `finally`
  // below can remove it on EVERY exit path. Before WP-3 the unlink sat at the
  // end of the `try` body, so the two new early exits (the pre-spawn cancel
  // return and the start-deadline catch) leaked a `pa-prompt-*.txt` file per
  // cancelled/breached dispatch (wp-dd3-verify F-1). The 'args' onLate
  // handler still unlinks the file when the prompt write itself is abandoned
  // (that path leaves `promptFile` null — the write never resolved).
  let promptFile: string | null = null;
  // First-output deadline (WP-16): function-scoped so the finally block can
  // clear the timer even when the deadline fires inside the Promise.
  let firstOutputDeadlineMs = 0;
  let firstOutputDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
  // Stall-registry handle, function-scoped so the settle `finally` removes it on
  // EVERY exit path (a spawn() that throws inside the Promise executor never
  // reaches done(); a leaked entry would read as a permanent stall).
  let liveDispatchId = 0;

  try {
    if (!options.isEvaluator) {
      editWindow = await beforeDeadline(
        (_windowDeps?.openWindow ?? openWindow)({
          resource,
          dispatchId,
          provider: worker.name,
          topic: parseBotResource(options.resource),
        }),
        'window',
        (win) => { if (win) void (_windowDeps?.closeWindow ?? closeWindow)(win, {
          worker: worker.name,
          topic: parseBotResource(options.resource),
        }).catch(() => {}); }
      );
    }
    const tWindow = Date.now();
    const idleTimeoutMs = Math.min((options.idleTimeout || DEFAULT_IDLE_TIMEOUT) * 1000, maxTimeoutMs);

    const useStdinJson = worker.input_mode === 'stdin-json';
    const useStdinText = worker.input_mode === 'stdin-text';
    const useStdin = useStdinJson || useStdinText;

    // Build args:
    // - stdin modes (json, text): no {prompt} substitution, prompt sent via stdin
    // - arg mode: write prompt to temp file and substitute {prompt}/{prompt_file}
    let args: string[];
    const extraArgs = options.extraArgs || [];
    const configuredArgs = strippedWorkerArgs;
    if (useStdin) {
      // Codex uses a trailing bare '-' as its stdin marker, and (on resume)
      // subcommand syntax ('resume', no dashes) ahead of it. Anything appended
      // AFTER that trailing '-' is not a valid position for codex args, so both
      // a resume subcommand and/or worker tunables (e.g. `-c model_reasoning_effort=high`
      // from a fresh, non-resume dispatch) must be spliced in BEFORE it instead
      // of appended after. This must fire for ANY non-empty extraArgs — not just
      // when extraArgs[0] === 'resume' — otherwise a fresh (non-resume) dispatch
      // carrying only tunable args falls into the `else` branch below and lands
      // after the stdin marker, where codex silently ignores or errors on it.
      // buildDispatchExtraArgs (telegram-bot/src/main.ts) already orders extraArgs
      // as [...baseArgs (e.g. resume args), ...tunableArgs], so no reordering is
      // needed here — the whole array goes in before the trailing '-' as-is.
      if (extraArgs.length > 0 && configuredArgs[configuredArgs.length - 1] === '-') {
        args = [...configuredArgs.slice(0, -1), ...extraArgs, '-'];
      } else {
        args = [...configuredArgs, ...extraArgs];
      }
    } else {
      promptFile = await beforeDeadline(
        writeTempPrompt(prompt),
        'args',
        (f) => { void unlink(f).catch(() => {}); }
      );
      const substitutedArgs = configuredArgs.map((a) => {
        if (a === '{prompt}') return `@${promptFile}`;
        if (a === '{prompt_file}') return promptFile!;
        return a.replace('{prompt}', `@${promptFile}`).replace('{prompt_file}', promptFile!);
      });
      args = [...substitutedArgs, ...extraArgs]; // APPEND extra args
    }

    // Model prefs (settings-models WP2): a model the operator switched off must
    // never reach the CLI — configured, router-chosen, or caller-supplied.
    // Runs BEFORE quoteArg so tokens are still raw flag/value pairs.
    args = stripDisabledModelArgs(worker.name, args);

    // shell:true runs on all platforms — quote args that contain spaces or
    // shell metacharacters so they aren't word-split by cmd.exe / sh.
    args = args.map(quoteArg);
    const tArgs = Date.now();

    // PA_WORKER_RESOURCE is the worker's own identity. For every dispatch
    // that carries a resource — every topic and thread dispatch, and
    // therefore every voice-inbox task — it is byte-identical to the `skill`
    // key this dispatch registers in worker-pids (see addWorkerPid below,
    // `options.resource || 'unknown'`), so a process holding it can record
    // exactly the string that later identifies its process tree. When no
    // resource is supplied the env is deliberately EMPTY rather than
    // 'unknown': 'unknown' would be a killable-looking placeholder that
    // could later match an unrelated worker's registry entry. Deliberately
    // NOT the local `resource` const (which falls back to worker.name) and
    // deliberately always present: spreading process.env first means an
    // unset value would otherwise inherit a parent's.
    //
    // Dispatch identity (WP-5 D12). `resource` names a LANE; a bare topic
    // resource is reused by every message in that topic, so a later kill that
    // matched on the resource alone could hit a stranger. This id names THIS
    // dispatch. Minted BEFORE the env is built and written onto the
    // worker-pids entry AFTER the spawn, so the worker is HANDED its identity
    // and never has to look one up — addWorkerPid runs after spawn and is not
    // awaited, so a lookup would race, and its key would be the same reused
    // `skill` string whose reuse is the problem. Declared at FUNCTION scope
    // (below the slot acquisition, before this `try`): AI-255 B4's settle
    // `finally` releases reservations by this id, and a `const` inside
    // `try {}` is a sibling block — invisible to `finally`.
    const mergedEnv = {
      ...process.env,
      // Profiles phase 2 (contract 8): this install's profile.cli_env —
      // per-profile worker-CLI config dirs (e.g. CLAUDE_CONFIG_DIR). Placed
      // so an ambient/inherited value is overridden, while dispatch-carried
      // env (options.env secrets, then options.getEnv hop identity) still
      // wins on a collision. Fail-open: absent/invalid block ⇒ {}.
      ...resolveProfileCliEnvSync(),
      ...(options.env || {}),
      // Per-hop env hook (WS3 answer provenance, 2026-09-18): evaluated with
      // THIS hop's WorkerConfig inside the per-candidate construction, so a
      // failover hop stamps its own identity — and lands AFTER options.env,
      // which runWithFailover replaces with the secret_allowlist-filtered
      // subset (an allowlisted worker drops every non-allowlisted key, so
      // framework-stamped env like PA_WORKER_CLI must ride this post-filter
      // hook or it never reaches the child).
      ...(options.getEnv?.(worker) ?? {}),
      PA_BOT_PID: String(process.pid),
      PA_WORKER_RESOURCE: options.resource ?? '',
      PA_WORKER_DISPATCH_ID: dispatchId,
    } as NodeJS.ProcessEnv;

    // Lean evaluator spawn (C4, 2026-09-18 slow-machine RCA): drop the three
    // browserSessionEnvOverlay pointer keys (Playwright CDP endpoint, browser
    // CDP port, voice-inbox port) — the judge never drives a browser, so it
    // must not inherit them. Secrets filtering is untouched (that stays the
    // dispatcher's job). Const-object property delete — no reassignment.
    if (options.isEvaluator) {
      delete mergedEnv.PLAYWRIGHT_MCP_CDP_ENDPOINT;
      delete mergedEnv.PA_BROWSER_CDP_PORT;
      delete mergedEnv.VOICE_INBOX_PORT;
    }

    // Account-isolation §3.8 (WP-18, 2026-11-26): member-dispatch stamp,
    // read off the COMPOSED spawn env (process.env + profile cli_env +
    // options.env + the getEnv hop hook — the env object the child actually
    // gets). Captured here because the appendTurnTrace call sits behind a
    // promise boundary; this boolean rides to it. Only the trace row changes
    // — the child's env is untouched.
    const isMemberDispatch = mergedEnv.PA_WORKER_TENANT_ROLE === 'member';

    // Tee stdout for all workers: for agy, the shim wraps agy with the tee
    // helper when AGY_TEE_OUT is set, capturing output to disk so the orphan
    // reaper can recover sessionless workers' replies after a bot crash.
    // For non-agy workers, we tee stdout here in Node.js so the tee file is
    // universally available for recovery.
    let teePath: string | undefined;
    const teeDir = join(paHome(), 'logs', 'worker-tee');
    await beforeDeadline(mkdir(teeDir, { recursive: true }), 'tee');
    const tTee = Date.now();
    const safeName = options.contextId || `${Date.now()}-${randomBytes(4).toString('hex')}`;
    const teeFilePath = join(teeDir, `${safeName}.out`);
    if (worker.name === 'agy') {
      teePath = mergedEnv.AGY_TEE_OUT || teeFilePath;
      mergedEnv.AGY_TEE_OUT = teePath;
    } else {
      teePath = teeFilePath;
    }
    // Where THIS run's output starts in the tee: a failover hop shares the
    // dispatch's context id (one tee file), so pa's session copy (below, at
    // the end of the run) copies only this hop's bytes.
    let teeStartOffset = 0;
    try { teeStartOffset = statSync(teePath).size; } catch { teeStartOffset = 0; }

    // State dir for the post-spawn liveness/evaluator monitors. Claude-family
    // dirs (~/.claude/projects after resolveStateDir) are narrowed to THIS
    // dispatch's project dir (dispatch-durability 2026-10-22, WP-2): the full
    // tree walk cost minutes under load and could read a concurrent worker's
    // newest state file. Every later scan below uses this one variable.
    // CLAUDE_CONFIG_DIR is read from mergedEnv — the very env the child gets —
    // so a relocated Claude config dir is followed (incident 2026-11-24: the
    // evaluator read an empty ~/.claude and the run was killed while active).
    const stateDir = worker.state_dir
      ? scopeStateDirForCwd(resolveStateDir(worker.state_dir), options.cwd || process.cwd(), mergedEnv.CLAUDE_CONFIG_DIR)
      : null;
    const statePattern = worker.state_pattern || '*.jsonl';
    // Spawn-path baseline is "now", taken immediately before spawn(): any state
    // file written after spawn is newer (same contract, zero I/O).
    let lastKnownMtime: Date | null = null;

    // Pre-spawn cancel (dispatch-durability 2026-10-22, WP-3): if this dispatch
    // was already superseded/cancelled by the time it reached the spawn gate,
    // bail with a failed result — no worker is started for abandoned work.
    if ((() => { try { return options.isCancelled?.() === true; } catch { return false; } })()) {
      return { success: false, output: '', error: WORKER_CANCELLED_BEFORE_SPAWN_ERROR, exitCode: -1, runId };
    }

    const result = await new Promise<CommandResult>((resolve) => {
      let resolved = false;
      let pidTracked: Promise<void> | undefined;
      let resultLingerTimer: ReturnType<typeof setTimeout> | undefined;
      let resultLingerKilled = false;
      // AI-471: the arming result event's content, retained at arm time so the
      // linger kill's captured output is the answer — never the kill note.
      let resultLingerResultText: string | undefined;
      const done = (r: CommandResult) => {
        if (resolved) return;
        resolved = true;
        unregisterLiveDispatch(liveDispatchId);
        // Session discovery (2026-10-24): workers that never print their id on
        // stdout (devin: plain-text only) are read back from their own state
        // store, matched by the exact prompt this run sent inside the spawn
        // window. Runs for every settle path — including kills — so a
        // half-done session stays resumable (capture-at-spawn doctrine).
        if (!r.sessionId) {
          const discovered = discoverSessionId({
            worker: worker.name,
            prompt,
            sinceMs: spawnedAtMs,
            cwd: options.cwd || process.cwd(),
            ...(worker.state_dir !== undefined ? { stateDir: worker.state_dir } : {}),
          });
          if (discovered !== undefined) r = { ...r, sessionId: discovered };
        }
        // opencode free-tier probe (2026-10-24): the CLI logs the Console's
        // FreeUsageLimitError to its OWN log and then hangs — it does not print
        // it on stderr (verified across ERROR/WARN/INFO), so the only reliable
        // signal is the log file. Surface the phrase on the failure so the
        // classifier benches the worker instead of every dispatch paying the
        // first-output deadline.
        if (worker.name === 'opencode' && !r.success && !/free\s*usage\s*limit/i.test(r.error ?? '')) {
          const hit = opencodeFreeLimitSince({
            sinceMs: spawnedAtMs,
            ...(worker.state_dir !== undefined ? { stateDir: worker.state_dir } : {}),
          });
          if (hit !== undefined) {
            r = { ...r, error: [r.error, 'Free usage limit reached (opencode free tier)'].filter(Boolean).join('\n') };
          }
        }
        clearTimeout(idleTimer);
        clearTimeout(resultLingerTimer);
        clearTimeout(maxTimer);
        clearTimeout(noProgressTimer);
        hbClearInterval(heartbeatInterval);
        if (child.pid) {
          (pidTracked || Promise.resolve()).then(() => removeWorkerPid(child.pid!)).catch(err => logger.warn('worker-exec', 'removeWorkerPid failed on done', { error: err?.message ?? String(err) }));
        }
        // The tee closes before pa copies it into the session's copy below.
        const teeClosed: Promise<void> = teeWriteStream
          ? new Promise<void>((res) => { teeWriteStream.end(() => res()); })
          : Promise.resolve();
        const outcome = classifyOutcome({
          exitCode: r.exitCode,
          cancelled: (() => { try { return options.isCancelled?.() === true; } catch { return false; } })(),
          suppressExitAlert: options.suppressExitAlert === true,
          error: r.error,
        });
        const bot = parseBotResource(options.resource);
        const taskRef = taskRefFromResource(options.resource);
        const h = trace.harvest();
        // Model-router telemetry (RP2, plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.12):
        // ONE line per worker dispatch EXIT (any worker, any outcome) while a
        // `model_router` block exists — token usage + latency + outcome for the
        // quota estimator and shadow joins. Fire-and-forget, never alters the
        // exit path, no turn text in the record.
        void (async () => {
          try {
            const cfg = await loadConfig();
            if (!cfg?.model_router) return;
            await appendTelemetryRecord({
              at: new Date().toISOString(),
              worker: worker.name,
              ...(trace.model !== undefined ? { model: trace.model } : {}),
              durationMs: Date.now() - tsStartMs,
              ...(capturedUsage !== undefined ? { inputTokens: capturedUsage.tokensIn } : {}),
              ...(capturedUsage !== undefined ? { outputTokens: capturedUsage.tokensOut } : {}),
              outcome,
              bytesOut: Buffer.byteLength(r.output ?? '', 'utf8'),
              toolCalls: h.tool_calls.length,
              exitCode: r.exitCode,
            });
          } catch {
            // best-effort — never alters the exit path
          }
        })();
        // Codex quota state (RP5, §4.8): the stream recorder's PT7 file. Only a
        // codex dispatch that actually SAW a rate_limits object writes, and only
        // while a `model_router` block exists (same gate as the telemetry block
        // above, so an absent block stays zero behavior). Fire-and-forget like it
        // — a failed quota write must never surface or alter the exit path.
        if (worker.name === 'codex' && lastCodexWindows.length > 0) {
          void (async () => {
            try {
              const cfg = await loadConfig();
              if (!cfg?.model_router) return;
              await writeQuotaState(codexQuotaStateFromWindows(lastCodexWindows, Date.now()));
            } catch {
              // best-effort — never alters the exit path
            }
          })();
        }
        // Raw-send guard (2026-09-04): scan this run's collected tool commands
        // for direct Telegram Bot API sends; attached to the result only when
        // non-empty (optional field — the bot alerts pa-support, never blocks).
        const rawSends = detectRawTelegramSends(h.commands);
        // Auth-prompt sentinel (auth broker Phase A, 2026-09-10, C6/D8): scan
        // this run's raw stdout for auth-shaped lines; attached to the result
        // only when non-empty (optional field — the bot nudges once and never
        // blocks the reply on it).
        const authHits = detectAuthPrompts(r.output ?? '');
        void appendTurnTrace({
          v: 1,
          run_id: runId,
          ts_start: new Date(tsStartMs).toISOString(),
          ts_end: new Date().toISOString(),
          duration_ms: Date.now() - tsStartMs,
          origin: classifyOrigin(options.resource),
          ...(bot ? { chat_id: bot.chatId, thread_id: bot.threadId } : {}),
          ...(options.updateId !== undefined ? { update_id: options.updateId } : {}),
          ...(taskRef ? { task_ref: taskRef } : {}),
          ...(skillFromResource(options.resource) ? { skill: skillFromResource(options.resource) } : {}),
          worker: worker.name,
          ...(trace.model ? { model: trace.model } : {}),
          ...(r.sessionId ?? capturedSessionId ? { session_id: r.sessionId ?? capturedSessionId } : {}),
          exit_code: r.exitCode,
          outcome,
          parsed: trace.parsed,
          // §3.8 (WP-18): a member-tenant dispatch's CONTENT never lands in
          // the operator's trace file — the four slices are emptied and the
          // row is stamped; counts and outcome stay. Operator rows keep the
          // harvested slices and spread-omit the stamp.
          tool_calls: isMemberDispatch ? [] : h.tool_calls,
          commands: isMemberDispatch ? [] : h.commands,
          files: isMemberDispatch ? [] : h.files,
          errors: isMemberDispatch ? [] : h.errors,
          ...(isMemberDispatch ? { tenant_role: 'member' as const } : {}),
          retries: 0,
          ...(trace.tokens ? { tokens: trace.tokens } : {}),
          bytes_out: Buffer.byteLength(r.output ?? '', 'utf8'),
          truncated: h.truncated,
        } satisfies TurnTraceV1);
        // pa's own copy of the session (2026-11-16): this run's prompt and
        // output appended to ONE file per CLI session, kept 2 days past the
        // session's last activity — the stand-in when the CLI's own history
        // cannot be read. Fire-and-forget; never alters the exit path.
        {
          const copySessionId = r.sessionId ?? capturedSessionId;
          if (copySessionId) {
            const startedAt = new Date(tsStartMs).toISOString();
            const endedAt = new Date().toISOString();
            void teeClosed
              .then(() => appendSessionCopy({
                worker: worker.name,
                sessionId: copySessionId,
                runId,
                prompt,
                ...(teePath !== undefined ? { teePath, teeOffset: teeStartOffset } : {}),
                startedAt,
                endedAt,
                outcome,
              }))
              .catch(() => undefined);
          }
        }
        // A clean run is the strongest evidence the worker-fault class is gone:
        // reset the escalation streak so the NEXT fault starts at the base rung
        // again (the streak otherwise survives cooldown expiry for 24h).
        // Fire-and-forget, like the fault stamp itself — never blocks the reply.
        if (r.success === true) {
          void clearWorkerFaultStreak(worker.name)
            .catch(err => logger.warn('worker-exec', 'clearWorkerFaultStreak failed', { error: err?.message ?? String(err) }));
          // Clear-on-success (operator ask 2026-11-13, the stale-zclaude-bench
          // incident): evidence beats stale state. A successful dispatch
          // through this worker proves the provider serves again, so its
          // recorded cooldown — however far in the future it claims to run —
          // must not keep the worker benched. UNTARGETED clear is correct here
          // (a success clears any class, 'account-exhausted' included); the
          // claimed model's `<worker>::<model>` bench clears too when the cap
          // tag names one. Every success shape funnels here: clean exits AND
          // the runner-side kills that settle success:true — killWithSuccess
          // on result-linger and on an evaluator 'done' verdict. Those clear
          // CORRECTLY, not accidentally: both carry a captured answer, so the
          // provider demonstrably served. Only failure settlements
          // (killWithMessage/killWithSummary, spawn errors, non-zero exits)
          // settle success:false and never reach this arm.
          void (async () => {
            // Success close retires through the ONE authority (availability-
            // unification WP-B): the bare worker key + the claimed model's
            // `<worker>::<model>` bench (from the claimed cap tag) in a single
            // untargeted success retirement. Behavior identical to the former
            // two clearWorkerCooldown calls.
            await retireNegative({ worker: worker.name, capTag: claimedCapTag }, 'success', { source: 'worker-exec-success' });
          })().catch(err => logger.warn('worker-exec', 'clearWorkerCooldown after success failed', { error: err?.message ?? String(err) }));
        }
        resolve({ ...r, teePath: r.teePath ?? teePath, runId, ...(rawSends.length > 0 ? { rawTelegramSends: rawSends } : {}), ...(authHits.length > 0 ? { authPrompts: authHits } : {}) });
      };

      let stdout = '';
      let stderr = '';
      let capturedSessionId: string | undefined;
      // Capture-at-spawn (2026-10-17): the last session id surfaced through
      // options.onSessionId — fires once per DISTINCT id, never after the
      // stream ends (the result's sessionId owns that path).
      let notifiedSessionId: string | undefined;
      const notifySessionId = (): void => {
        if (capturedSessionId === undefined || capturedSessionId === notifiedSessionId) return;
        notifiedSessionId = capturedSessionId;
        try {
          options.onSessionId?.(capturedSessionId, worker.name);
        } catch {
          // advisory — a throwing callback must never break the stream
        }
      };
      // Served model (2026-10-30, provenance honesty D12): the stream's own
      // init line names the model being served — fired once per DISTINCT
      // value per attempt, RAW, through the same try/catch advisory shape.
      let notifiedServedModel: string | undefined;
      const notifyServedModel = (model: string): void => {
        if (model === '' || model === notifiedServedModel) return;
        notifiedServedModel = model;
        try {
          options.onServedModel?.(model, { worker: worker.name, dispatchId });
        } catch {
          // advisory — a throwing callback must never break the stream
        }
      };
      let lastCodexTelemetry: { usedPercent: number; windowMinutes: number; resetsAt: number } | undefined;
      // Every codex rate-limit bucket seen this run (RP5), not just `primary` —
      // written to quota-state/codex.json on exit. Empty = nothing observed.
      let lastCodexWindows: CodexRateLimitWindow[] = [];
      let codexStreamError = ''; // captures {"type":"error",...} events from codex NDJSON stream
      let agyStreamError = ''; // captures error text from agy result events with status !== SUCCESS
      let kiloStreamError = ''; // captures kilo/opencode {"type":"error"} events (opencode 2 typed provider errors)
      let agyResultSeen = false; // tracks whether an agy result event was parsed (for fallback logic)
      let capturedUsage: { tokensIn: number; tokensOut: number; tokensThinking?: number; tokensCacheRead?: number } | undefined; // tracks usage from stream events
      // Error-loop / no-progress guard (2026-09-10 incident, agy only —
      // see AGY_ERROR_LOOP_THRESHOLD / agyNoProgressTimeoutMs above).
      let agyConsecutiveErrorSteps = 0; // resets on any usable output
      let agyStepsSeen = 0; // total step_update events observed; heartbeat progress marker only
      // Productive-step counter (2026-09-23, SPEC D3 amendment): every
      // step_update counts EXCEPT an agent_response whose text_delta is
      // narration-only per isNarrationOnly — a pure narration spinner must
      // look frozen to the no-progress comparator (the 668s incident class),
      // while an agent_response with an EMPTY/missing delta still counts
      // (it precedes tool calls in real work).
      let agyProductiveStepsSeen = 0;
      // Pool-router buffered-attempt heartbeat (2026-10-30 agy-freeze RCA):
      // `agy-pool-router.js` wraps the agy worker and, while attempt 1 is
      // buffered, emits `{"type":"agy-pool-attempt"}` lines — the ONLY bytes
      // pa receives during a pre-first-agy-event window. Counted and stamped
      // here; the no-progress ladder grants bounded free extensions while a
      // heartbeat is fresh, and the evidence digest surfaces them.
      let agyRouterHeartbeatsSeen = 0;
      let lastRouterHeartbeatAtMs = 0;
      let agyRouterHeartbeatExtends = 0;
      let lastUsableOutputAt = Date.now(); // wall-clock anchor for the no-progress guard
      liveDispatchId = registerLiveDispatch(lastUsableOutputAt);
      // Only agy-stream workers have a 'usable output' notion; for every other
      // worker any chunk is progress, so a long quiet-but-streaming run is never
      // counted as stalled by the slot governor.
      const stallTracksAnyChunk = !isAgyStreamWorker(worker);
      const isStreamJson = worker.output_format === 'stream-json';
      const trace = new TraceCollector({ isAgyDialect: isAgyStreamWorker(worker) });

      lastKnownMtime = new Date();
      const child = spawn(quoteCommandForShell(worker.command), args, {
        cwd: options.cwd || process.cwd(),
        shell: true,
        env: mergedEnv,
        // Arg-mode workers get NO stdin: opencode 2 blocks forever waiting for
        // EOF when stdin is an open pipe (verified 2026-10-24: identical argv
        // with stdin='ignore' answers in seconds, with stdin='pipe' it hangs
        // until killed). Stdin modes keep the writable pipe they need.
        stdio: useStdin ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
        // POSIX: detached ONLY for argv (non-stdin) workers (`detached:
        // !useStdin`; WP-4 + WP-5 of plans/2026-10-19-worker-console-flash-FIX.md).
        // POSIX detached keeps the process-group-leader behavior
        // killProcessTree expects.
        // WHY stdin workers must NOT be detached (2026-10-19, spec §WP-4):
        // detached (DETACHED_PROCESS) gives the chain NO console, and the
        // claude/zclaude stdin-json input mode dies silently (exit 1, EMPTY
        // stdout+stderr, no stream events) without an inherited console —
        // proven deterministically in the spec's evidence matrix. Stdin workers
        // therefore spawn non-detached: windowsHide below hides the inherited
        // console (the exact pre-2026-10-18 working shape), and job-object
        // kill-coupling is accepted for them until a proper breakaway exists.
        // WHY argv workers are ALSO non-detached on Windows (WP-5, same spec):
        // live process-tree evidence shows a DETACHED root makes every
        // console-app descendant (agy.cmd's tee node, then agy's own
        // MCP-server children) allocate a FRESH console at each layer, and
        // Windows 11 delegates those to Windows Terminal — intermittently a
        // VISIBLE window (delegation race under the WT default terminal;
        // deterministic under conhost). The only zero-window shape is ONE
        // hidden inherited console: a non-detached, windowsHide root whose
        // whole descendant chain inherits it. The former Windows argv
        // kill-survival (operator-approved vi-7dee0d157439: a non-detached
        // child sits in the host's job object and dies with it under ANY
        // termination — taskkill /F, Stop-Process, console or windowsHide
        // spawn; only detached children survived) is CEDED on Windows to the
        // resume machinery (capture-at-spawn + resume-all; a killed-mid-work
        // run is resumed, not re-spawned) and the agy tee's orphan-reaper (a
        // partial tee file survives).
        // No unref() — we still want this process tracked as a normal child
        // for waiting/reaping.
        detached: process.platform !== 'win32' && !useStdin,
        // windowsHide: shell:true spawns a real cmd.exe console on Windows;
        // without this every worker invocation flashes a visible window.
        windowsHide: true,
      });
      // Spawn returned: the start deadline is no longer needed — clear it so it
      // never fires on the running worker. (WP-3)
      if (deadlineTimer) clearTimeout(deadlineTimer);
      const tSpawn = Date.now();

      // First-output deadline (WP-16): if the worker produces ZERO stdout bytes
      // within the deadline, kill it and fail over. This catches workers that
      // hang on boot/auth without ever emitting output (e.g., agy MCP hang).
      // Applies ONLY to streaming-protocol workers (stream-json, agy stream),
      // which emit early. Text-mode workers (e.g. devin plain-text) may be
      // legitimately silent on stdout until the end, so they are exempt.
      firstOutputDeadlineMs = (isStreamJson || isAgyStreamWorker(worker))
        ? (worker.first_output_ms !== undefined ? worker.first_output_ms : resolveFirstOutputDeadlineMs())
        : 0;
      let firstOutputDeadlineFired = false;
      let firstOutputReceived = false;
      // Timer created after killWithMessage is defined (below), so it can call
      // killWithMessage directly instead of rejecting an un-awaited promise.
      emitPhase({ phase: 'worker-started', at: tSpawn, worker: worker.name, dispatchId, ...(child.pid ? { pid: child.pid } : {}) });
      // Dispatch start phases (dispatch-durability 2026-10-22, WP-1 §4.3): the
      // spawn-wait attribution the 2026-10-21 stall needed. prepMs = spawn
      // returned − slot acquired; totalMs = spawn returned − executeWorker
      // entry. WP-2 removed the spawn-path state scan (and its stateScanMs
      // field): the baseline is taken at spawn time, so no disk walk sits
      // between the window and the child.
      const prepMs = tSpawn - tSlot;
      const totalMs = tSpawn - tsStartMs;
      const startPhasesFields = {
        resource,
        dispatchId,
        worker: worker.name,
        childPid: child.pid ?? null,
        lockWaitMs: tLock - tsStartMs,
        slotWaitMs: tSlot - tLock,
        windowMs: tWindow - tSlot,
        argsMs: tArgs - tWindow,
        teeMs: tTee - tArgs,
        prepMs,
        totalMs,
      };
      logger.info('worker-exec', 'dispatch start phases', startPhasesFields);
      if (prepMs >= SLOW_START_WARN_MS) {
        logger.warn('worker-exec', 'slow dispatch start', startPhasesFields);
      }

      // Crash-class observability (BUGWAVE-B2, RCA-detectors §1b): spawn-to-exit
      // wall time for the spawn-failed / spawn-exited rows below. First tick
      // AFTER spawn() returns, so it measures the child's whole life — not the
      // pre-lock setup that tsStartMs covers. The RCA's instant-crash exit-1
      // class was undiagnosable from excerpt-only rows.
      const spawnedAtMs = Date.now();
      // AI-472: last stdout/stderr data seen — the close rows report how long
      // the child was silent before it died (the silent-then-gone diagnostic).
      let lastActivityAtMs = spawnedAtMs;
      // AI-472: set by every runner-side kill (idle, max timeout, linger,
      // evaluator verdict) so the close rows name WHO ended the run — a
      // self-exited crash leaves it undefined and the row reads as a crash.
      let runnerKillNote: string | undefined;
      // Set at close-handler entry: the child is gone, so every runner-side
      // kill path is moot and the close path owns the settlement. The WP-B
      // sweep await below is the FIRST await ever between 'close' and done();
      // before it, close → done was synchronous and no timer or in-flight
      // ladder check could interleave, so this flag only ever gates races
      // that await (re)opened. A late ceiling-arm call after settle is now a
      // TRUE no-op (the resolved-guard comment above promised exactly that).
      let closeSeen = false;

      // Worker-run ceiling (2026-10-18, lane watchdog open-bugs P2): arm the
      // caller's kill handle for THIS attempt. The lane watchdog's ceiling
      // timer calls it on breach, landing in killWithMessage — the close row's
      // runnerKillNote names the breach and the cascade sees a plain worker
      // failure (failover + session machinery unchanged). A late call after
      // settle is a no-op (done()'s resolved guard).
      try {
        options.onCeilingArm?.((reason) => killWithMessage(reason), { worker: worker.name });
      } catch (err) {
        logger.warn('worker-exec', 'onCeilingArm callback failed', { worker: worker.name, error: err instanceof Error ? err.message : String(err) });
      }

      // Hoisted above the kill helpers below (AI-112) — killWorkerTree reads
      // bgTaskMap, so declaring it after them would be a TDZ error.
      const bgTaskMap = new Map<number, BgEntry>();

      // Node.js stdout tee for non-agy workers. Agy uses the shim-based
      // AGY_TEE_OUT tee which writes from the shim process; duplicating
      // that here would be wasteful. For other workers, we tee stdout
      // here so the orphan reaper can recover the reply even when the
      // worker-pids registry entry is cleaned up by the worker's own
      // done() callback.
      const teeWriteStream = (teePath && worker.name !== 'agy')
        ? createWriteStream(teePath, { flags: 'a' })
        : null;

      pidTracked = child.pid
        ? addWorkerPid({
            pid: child.pid,
            spawnedBy: process.pid,
            worker: worker.name,
            skill: options.resource || 'unknown',
            dispatchId,
            startedAt: new Date().toISOString(),
            ...(options.harvestWindowMs
              ? { harvestUntil: new Date(Date.now() + options.harvestWindowMs).toISOString() }
              : {}),
            ...(teePath ? { teePath } : {}),
            ...(mergedEnv.PA_WORKER_TENANT_ROLE ? { tenantRole: String(mergedEnv.PA_WORKER_TENANT_ROLE) } : {}),
            ...(mergedEnv.PA_VOICE_INBOX_TENANT ? { tenantId: String(mergedEnv.PA_VOICE_INBOX_TENANT) } : {}),
          }).catch((err) => {
            logger.warn('worker-pids', 'Failed to register worker pid', {
              pid: child.pid, worker: worker.name, error: String(err),
            });
          })
        : undefined;

      // Handle prompt injection via stdin
      if (useStdin && child.stdin) {
        // A shell-exec failure (e.g. command not found) can close the pipe before or during
        // this write, throwing an uncaught EPIPE that crashes the process. child.on('error')/
        // ('close') below already produce the correct failure CommandResult — this just stops
        // the stream-level error from escaping as an unhandled exception.
        child.stdin.on('error', () => {});
        if (useStdinJson) {
          // Claude Code stream-json expects: {"type":"user","message":{"role":"user","content":"..."}}
          const message = JSON.stringify({
            type: 'user',
            message: {
              role: 'user',
              content: prompt,
            },
          });
          child.stdin.write(message + '\n');
        } else {
          // Plain text injection (useStdinText)
          child.stdin.write(prompt);
        }
        child.stdin.end();
      }

      const mergeKillError = (reason: string) =>
        [codexStreamError, agyStreamError, kiloStreamError].filter(Boolean).join('\n') ? `${reason}\n${[codexStreamError, agyStreamError, kiloStreamError].filter(Boolean).join('\n')}` : reason;

      // Kills the wrapper PID (child.pid) AND every live tracked descendant
      // (bgTaskMap — refreshed each heartbeat from the real OS process tree).
      // AI-112: the wrapper can die/be killed while the real CLI child it
      // spawned keeps running (shell:true always spawns a wrapper), so killing
      // only child.pid left that child alive while done() still deregistered
      // the worker-pids row unconditionally — /stop looked like it worked but
      // did nothing to the actual process.
      const killWorkerTree = (reason: string) => {
        void killWorkerTreeInner(reason).catch(err =>
          logger.warn('worker-exec', 'killWorkerTree failed', { error: err?.message ?? String(err) }));
      };
      const killWorkerTreeInner = async (reason: string) => {
        const candidates = selectKillTargets(child.pid, [...bgTaskMap.keys()]);
        let targets = candidates;
        // Stale-PPID verification (AI-328): bgTaskMap can contain phantoms —
        // Windows ParentProcessId is immutable, so pid reuse mis-attributes
        // foreign/system processes into the tree (observed: 211 "descendants"
        // incl. svchost on a commit run). Verify before taskkill: a verified
        // member was created during this run AND has no live ancestor outside
        // the family. On snapshot failure/emptiness we cannot verify — kill
        // candidates anyway: failing to kill a runaway worker is worse than
        // the phantom risk (taskkill on SYSTEM services fails as non-admin).
        if (candidates.length > 0) {
          try {
            const snapshot = await bgGetSnapshot(true);
            if (snapshot.size > 0) {
              const { verified, foreign } = partitionVerifiedTreeMembers(
                candidates, child.pid, new Set(bgTaskMap.keys()), snapshot, tsStartMs - 5_000,
              );
              if (foreign.length > 0) {
                logger.warn('worker-exec', 'killWorkerTree skipping non-family pids (stale-PPID mis-attribution)', {
                  worker: worker.name, resource, pid: child.pid, foreign,
                });
              }
              targets = verified;
            }
          } catch { /* snapshot unavailable → kill unverified (pre-AI-328 behavior) */ }
        }
        const level = reason === 'evaluator-done' ? 'info' : 'warn';
        logger[level]('worker-exec', 'Killing worker tree', {
          worker: worker.name, resource, pid: child.pid, targets, tracked: bgTaskMap.size,
        });
        if (targets.length > 0) {
          for (const pid of targets) bgKillTree(pid);
        } else if (!child.pid) {
          child.kill();
        }
      };

      const killWithMessage = (reason: string) => {
        if (closeSeen) return; // child already closed — the close path owns the settlement
        // S8: an agy fault guard fired. Remember it instead of re-probing on the
        // next dispatch. Ordinary kills (idle, absolute timeout, evaluator-done)
        // must NOT cool anything down, hence the prefix gate.
        // 2026-09-21: recordWorkerFault escalates the cooldown per consecutive
        // kill (doubling ladder, capped) — the old flat stamp re-tried the dead
        // worker every ~10 min and ground the failover ladder for hours during
        // an account outage. The streak resets on the next successful run.
        if (isWorkerFaultKillReason(reason)) {
          void recordWorkerFault(worker.name, `[worker-fault] ${reason}`)
            .catch(err => logger.warn('worker-exec', 'recordWorkerFault failed', { error: err?.message ?? String(err) }));
        }
        runnerKillNote = reason;
        killWorkerTree(reason);
        done({
          success: false,
          output: stdout,
          error: mergeKillError(reason),
          exitCode: -1,
          rateLimitTelemetry: lastCodexTelemetry,
        });
      };

      const killWithSummary = (reason: string, summary: string) => {
        if (closeSeen) return; // child already closed — the close path owns the settlement
        runnerKillNote = reason;
        killWorkerTree(reason);
        done({
          success: false,
          output: stdout,
          error: mergeKillError(reason),
          exitCode: -1,
          evaluatorSummary: summary,
          rateLimitTelemetry: lastCodexTelemetry,
        });
      };

      const killWithSuccess = (summary: string, keepSession = false, preferredOutput?: string) => {
        if (closeSeen) return; // child already closed — the close path owns the settlement
        runnerKillNote = summary;
        killWorkerTree('evaluator-done');
        done({
          success: true,
          // AI-471: when the caller retains a preferred output (the linger
          // kill's retained result-event content — the answer), it ALWAYS wins.
          // The kill note rides evaluatorSummary and the result-linger-kill
          // log line as diagnostics, never the captured output: the lane
          // capture writes output into the operator-visible result_summary.
          output: preferredOutput !== undefined ? preferredOutput : (stdout || summary),
          exitCode: 0,
          evaluatorSummary: summary,
          // Result-linger only: the turn completed normally, so the captured
          // session id must survive for resume exactly as on a clean exit.
          ...(keepSession && capturedSessionId ? { sessionId: capturedSessionId } : {}),
          rateLimitTelemetry: lastCodexTelemetry,
        });
      };

      // First-output deadline timer (WP-16): created here so it can call
      // killWithMessage directly. The deadline starts from spawn time (tSpawn),
      // and the few microseconds of synchronous setup between spawn and here are
      // negligible.
      if (firstOutputDeadlineMs > 0) {
        firstOutputDeadlineTimer = setTimeout(() => {
          firstOutputDeadlineFired = true;
          logger.warn('worker-exec', 'worker first-output deadline exceeded', {
            resource, dispatchId, worker: worker.name, deadlineMs: firstOutputDeadlineMs,
            slotWaitMs: tSlot - tLock,
          });
          killWithMessage(`${FIRST_OUTPUT_DEADLINE_ERROR}: no stdout bytes ${firstOutputDeadlineMs}ms after spawn`);
        }, firstOutputDeadlineMs);
        firstOutputDeadlineTimer.unref?.();
      }

      // One-shot: a claude success `result` event means the turn is finished.
      // If the process has not exited within the grace, kill it and report
      // success instead of waiting for the idle timer (see RESULT_LINGER_GRACE_MS).
      const armResultLingerKill = (event: any) => {
        if (resultLingerTimer || resolved) return;
        if (!(event.type === 'result' && event.subtype === 'success' && event.is_error !== true && typeof event.result === 'string')) return;
        // AI-471: retain the arming event's content BEFORE the empty-guard —
        // the kill's captured output is THIS text (the answer), never the kill
        // note, even if a future regression re-opens the empty-result arm
        // (retaining '' then honestly yields an empty output downstream).
        resultLingerResultText = event.result;
        // An empty result (e.g. a background-task notification turn, num_turns 0) is never a
        // final answer: the process keeps working on the real turn. Idle timer covers it.
        if (event.result.trim() === '') return;
        const graceMs = _resultLingerGraceMs ?? RESULT_LINGER_GRACE_MS;
        // 2026-11-23 push-supervisor-signoff incident: a claude worker that
        // signs off while its OWN background tool work is still running (its
        // checks/scan subprocesses) was killed at grace and recorded success
        // with the early result text — 452 commits queued, origin untouched,
        // 6 nights of "successful" pushes that uploaded nothing. While real
        // background work lives, the kill DEFERS instead; at budget
        // exhaustion it kills as a FAILURE, never a success.
        // Budget window starts at the FIRST deferral of this arming episode;
        // a fresh result (re-arm after a disarm) resets it — the waited figure
        // in the exhaustion note reads "past final result", so it must
        // measure this result's own grace window.
        let firstDeferAtMs: number | null = null;
        const lingerFire = (): void => {
          // C2 discipline: the probe below is async (fresh snapshot +
          // cmdlines). The sync body only captures the fired timer handle;
          // after EVERY await the callback re-checks `resolved`/`closeSeen`
          // (the close path owns settlement) and `resultLingerTimer ===
          // firedHandle` (a disarm or a fresh-result re-arm mid-probe means
          // this fire is stale — abort silently, never re-arm, never kill).
          // resultLingerTimer stays assigned for the whole probe so the arm
          // guard (`if (resultLingerTimer || resolved) return`) holds and no
          // second timer stacks.
          const firedHandle = resultLingerTimer;
          void (async () => {
            if (resolved || closeSeen) return;
            // Live background-work probe — the SAME signal heartbeat Check 1
            // already trusts for idle-ladder liveness: a fresh
            // hasChildProcesses(child, isShell=true) — grandchildren of the
            // shell wrapper, i.e. the CLI's own tool subprocesses. Each
            // grandchild cmdline is then classified: MCP-server wrappers and
            // shell hosts are long-lived structural children, not work.
            // Deliberately NOT bgTaskMap.size: it always contains the CLI
            // itself and the stdout tee wrapper (they are descendants), so it
            // is always non-empty while the run lives — useless as a signal
            // here. Do not "simplify" back to it.
            let liveWork = 0;
            try {
              const workerHasChildren = await hasChildProcesses(child.pid!, true, undefined, true);
              if (resolved || closeSeen) return;
              if (workerHasChildren) {
                const descendants = await getDescendantPids(child.pid!);
                if (resolved || closeSeen) return;
                const parentOf = new Map(descendants.map(d => [d.pid, d.parentPid] as const));
                let grandPids = descendants.filter(d => parentOf.get(d.parentPid) === child.pid).map(d => d.pid);
                // POSIX sh -c exec-collapse (macOS CI fail 2026-09-20 — the SAME rule
                // hasChildProcesses already encodes in process-tree.ts): when the shell
                // wrapper exec'd its payload, child.pid IS the agent process. The
                // shell-wrapper grandchild filter then reads ONE LEVEL TOO DEEP — it
                // classifies the tools' children (a grandchild filter keyed on a shell
                // that no longer exists), so on every macOS linger the filter either
                // sees nothing or misreads a tool's child as the tool. Probe child.pid's
                // own image on POSIX: collapsed to a non-shell → the direct children
                // ARE the tools; still a shell (or the probe fails) → the Windows
                // grandchild filter stands untouched. Windows never probes (cmd does
                // not exec-collapse) — its behavior is byte-preserved.
                if (platform() !== 'win32') {
                  let collapsed = false;
                  try {
                    const own = (await getCommandLines([child.pid!])).get(child.pid!) ?? '';
                    const ownArgv0 = (own.trim().split(/\s+/)[0] ?? '').split(/[\\/]/).pop() ?? '';
                    collapsed = ownArgv0 !== '' && !/^(?:-?\w*sh|cmd(?:\.exe)?|command)$/i.test(ownArgv0);
                  } catch { /* probe failed — keep the Windows grandchild filter */ }
                  if (collapsed) {
                    grandPids = descendants.filter(d => d.parentPid === child.pid).map(d => d.pid);
                  }
                }
                const cmdlines = await getCommandLines(grandPids);
                if (resolved || closeSeen) return;
                for (const cmdline of cmdlines.values()) {
                  if (countsAsBackgroundWork(cmdline)) liveWork++;
                }
              }
            } catch {
              liveWork = 0; // probe failure falls back to the exact pre-fix kill path
            }
            if (resolved || closeSeen) return;
            if (resultLingerTimer !== firedHandle) return; // disarmed / re-armed mid-probe
            if (liveWork > 0) {
              const budgetMs = resolveResultLingerDeferBudgetMs();
              const waitedMs = firstDeferAtMs === null ? 0 : Date.now() - firstDeferAtMs;
              if (firstDeferAtMs !== null && waitedMs >= budgetMs) {
                // Exhaustion is NEVER a success: killWithMessage (failure),
                // greppable marker in both the warn row and the kill reason.
                const reason = `Killed: result-linger-defer-exhausted — background work still live ${waitedMs}ms past final result (budget ${budgetMs}ms)`;
                logger.warn('worker-exec', 'result-linger-defer-exhausted', { worker: worker.name, resource, pid: child.pid, graceMs, waitedMs, budgetMs, liveWork });
                killWithMessage(reason);
                return;
              }
              if (firstDeferAtMs === null) firstDeferAtMs = Date.now();
              logger.info('worker-exec', 'result-linger-deferred', { worker: worker.name, resource, pid: child.pid, graceMs, liveWork });
              clearTimeout(firedHandle); // already fired — hygiene only
              resultLingerTimer = setTimeout(lingerFire, graceMs);
              return;
            }
            // Work has drained (or was never there): the pre-fix kill path, unchanged.
            resultLingerKilled = true; // our own kill: the close handler must not page it as a crash
            logger.info('worker-exec', 'result-linger-kill', { worker: worker.name, resource, pid: child.pid, graceMs });
            killWithSuccess(`result event received; process lingered ${graceMs}ms after final result — killed`, true, resultLingerResultText ?? '');
          })();
        };
        resultLingerTimer = setTimeout(lingerFire, graceMs);
      };

      // Further activity after an armed result means the turn was not final:
      // cancel the pending kill so a later real result can re-arm it. Never
      // touches the timer for the result event itself.
      const disarmResultLingerKill = (event: any) => {
        if (!resultLingerTimer) return;
        if (event.type !== 'assistant' && event.type !== 'user') return;
        clearTimeout(resultLingerTimer);
        resultLingerTimer = undefined;
      };

      // Shared tail of every "the run looks alive, keep going" verdict in
      // checkAndMaybeKill. The idle trigger keeps its original semantics:
      // reset the idle timer, unbounded. The no-progress trigger (vi-2638f25056ba,
      // 2026-09-11) counts its extensions and force-kills at
      // NO_PROGRESS_MAX_EXTENDS — a run that keeps answering "alive" while
      // producing nothing usable for ~cap × the window is a spin the
      // error-loop counter cannot see, and unbounded extension would regress
      // the 2026-09-10 slot-starvation protection. The kill reason keeps the
      // greppable `agy-no-progress` marker.
      // 2026-09-23 (WP-1, SPEC D3): noProgressExtends counts PAID extensions
      // only — post-ladder "still alive" answers. A no-progress fire that
      // finds agyProductiveStepsSeen still advancing takes a FREE extension
      // instead (no ladder work, no paid-slot consumption): step events
      // arriving while the usable-output window elapsed is distinct work,
      // not a spin.
      let noProgressExtends = 0;
      // agyProductiveStepsSeen as of the last no-progress fire — the "steps
      // still advancing?" comparator (D3 amendment: productive steps, not
      // raw steps — narration-only chatter must look frozen). Hoisted beside
      // noProgressExtends per D3; idle fires never touch it (idle extends
      // are already unbounded).
      let stepsSeenAtLastNoProgressFire = 0;
      const extendAfterCheck = (trigger: 'idle' | 'no-progress', status: string, opts?: { free?: boolean }): void => {
        if (trigger === 'no-progress') {
          // free === true: step advancement bought this extension — skip the
          // paid counter AND the cap check, but still re-arm the timer and
          // write the [check] line so the console shows WHY it extended.
          if (opts?.free === true) {
            resetNoProgressTimer();
          } else {
            noProgressExtends++;
            if (noProgressExtends >= NO_PROGRESS_MAX_EXTENDS) {
              const ageSec = Math.round((Date.now() - lastUsableOutputAt) / 1000);
              killWithMessage(`Killed: agy-no-progress — no usable output for ${ageSec}s (${noProgressExtends} liveness extensions without progress; forcing termination)`);
              return;
            }
            resetNoProgressTimer();
          }
        } else {
          resetIdleTimer();
        }
        process.stdout.write(`\r  [check] ${worker.name}: ${status}    `);
      };

      // --- Deterministic agy-tool-loop detector (2026-09-23, WP-1 SPEC D2/D6)
      // A run repeating the SAME terminal tool call — identical tool_name +
      // parameters + DONE output (or identical ERROR) — agyLoopRepeatN() times
      // consecutively is spinning, not working; kill at event time inside the
      // step_update handler's !resolved guard (pre-empts pending no-progress
      // fires — an identical-call streak is definitionally not distinct work).
      // Wait-class calls (isWaitClassToolCall) are transparent: they neither
      // count nor clear. Anything else terminal resets the streak to 1 on the
      // new key. text_delta/agent_response/result events never touch it.
      let agyToolLoopKey: string | undefined;
      let agyToolLoopStreak = 0;
      let agyToolLoopToolName = '';

      // Ring of the last ≤25 step_update events for buildAgyEvidenceDigest
      // (SPEC D4) — pushed on EVERY step_update regardless of type so the
      // evaluator sees the run's real recent shape, not just tool calls.
      const AGY_STEP_TAIL_CAP = 25;
      const agyStepTail: AgyStepTailEntry[] = [];
      const pushAgyStepTail = (su: any): void => {
        const entry: AgyStepTailEntry = { step_index: su?.step_index, step_type: su?.step_type };
        if (su?.step_type === 'tool') {
          entry.tool_name = su?.tool_name;
          entry.state = su?.state;
          entry.argPreview = agyArgPreview(su, 120);
        }
        agyStepTail.push(entry);
        if (agyStepTail.length > AGY_STEP_TAIL_CAP) agyStepTail.shift();
      };

      // D4 call-site helper: the digest this run hands evaluateWorkerState —
      // a bounded redact-safe snapshot of counters + the step tail. Uncondi-
      // tional for agy workers per the spec call site (a zero-step digest
      // still tells the judge "stream alive, N seconds silent, 0 steps").
      const currentAgyEvidence = (): string => {
        return buildAgyEvidenceDigest({
          worker: worker.name,
          resource,
          agyStepsSeen,
          agyProductiveStepsSeen,
          agyConsecutiveErrorSteps,
          lastUsableOutputAt,
          loopStreak: agyToolLoopStreak,
          loopToolName: agyToolLoopToolName,
          loopKeyPreview: agyToolLoopKey ?? '',
          paidExtends: noProgressExtends,
          maxPaidExtends: NO_PROGRESS_MAX_EXTENDS,
          stepTail: agyStepTail,
          ...(lastRouterHeartbeatAtMs > 0 ? {
            routerHeartbeatsSeen: agyRouterHeartbeatsSeen,
            routerHeartbeatAgeSec: Math.max(0, Math.round((Date.now() - lastRouterHeartbeatAtMs) / 1000)),
          } : {}),
        });
      };

      // --- Idle timeout with "check before kill" ---
      // When idle timer fires, don't kill immediately. First analyze the conversation
      // state to see if the agent is actually working (pending tool call, active thinking)
      // or genuinely stuck (asking a question, retry loop).
      // If heuristics are inconclusive, escalate to a separate LLM evaluator.

      // Guard against concurrent evaluator invocations (heartbeat can reschedule the
      // idle timer while an evaluator call is already in flight).
      let evaluating = false;
      let maxExtensions = 0;
      // Track consecutive extend verdicts for the same stuck evaluation (P2-17)
      let consecutiveExtends = 0;

      const checkAndMaybeKill = async (trigger: 'idle' | 'no-progress' = 'idle') => {
        if (resolved) return;
        // An evaluation already in flight must not swallow a no-progress fire:
        // the one-shot timer is consumed either way, so re-arm it — if the
        // in-flight evaluation extends via extendAfterCheck it re-arms again,
        // which is harmless (clearTimeout + fresh setTimeout).
        if (evaluating) {
          if (trigger === 'no-progress') resetNoProgressTimer();
          return;
        }
        evaluating = true;

        try {
          // Step-advancement free extension (2026-09-23, WP-1 SPEC D3,
          // amended): cheapest signal first, BEFORE the mtime shortcut:
          // PRODUCTIVE steps still arriving means distinct work is
          // happening, so the fire extends without burning a paid extension
          // or running the ladder. Narration-only agent_response steps do
          // not count as productive (the 668s spinner class) — a pure
          // narration stream is frozen here and proceeds down the paid
          // ladder to the cap kill. Only the no-progress trigger qualifies.
          if (trigger === 'no-progress') {
            const prevStepsSeen = stepsSeenAtLastNoProgressFire;
            const advanced = agyProductiveStepsSeen > stepsSeenAtLastNoProgressFire;
            stepsSeenAtLastNoProgressFire = agyProductiveStepsSeen;
            if (advanced) {
              extendAfterCheck(
                trigger,
                `steps advanced (${prevStepsSeen}→${agyProductiveStepsSeen}) since last no-progress check — extending without consuming a liveness extension`,
                { free: true },
              );
              return;
            }
            // Pool-router heartbeat free extension (2026-10-30 agy-freeze
            // RCA): a FRESH `agy-pool-attempt` heartbeat proves the router
            // process is alive mid-buffered-attempt — bounded free rope for
            // a slow agy cold start, capped so a wedged chain still reaches
            // the paid ladder. A STALE heartbeat (router died) buys nothing.
            if (lastRouterHeartbeatAtMs > 0) {
              const hbAgeMs = Date.now() - lastRouterHeartbeatAtMs;
              if (hbAgeMs < agyRouterHeartbeatFreshMs() && agyRouterHeartbeatExtends < agyRouterHeartbeatMaxExtends()) {
                agyRouterHeartbeatExtends++;
                extendAfterCheck(
                  trigger,
                  `pool-router heartbeat fresh (${Math.round(hbAgeMs / 1000)}s ago) — extending without consuming a liveness extension`,
                  { free: true },
                );
                return;
              }
            }
          }

          // Mtime-freshness shortcut (2026-09-18 slow-machine RCA): a state
          // file written inside the firing timer's silence window proves the
          // worker is alive — extend without consulting the judge. The window
          // is min(60s, firing timer's duration) so pre-spawn fixtures (older
          // than their own timer by construction) always run the ladder below.
          const freshWindowMs = Math.min(
            EVALUATOR_MTIME_FRESH_MS,
            trigger === 'no-progress' ? agyNoProgressTimeoutMs() : idleTimeoutMs,
          );
          if (await isStateFreshForKillDecision(stateDir, statePattern, Date.now(), freshWindowMs)) {
            extendAfterCheck(trigger, 'state file updated inside the silence window — extending without judge...');
            return;
          }

          // Check 1: analyze conversation state file (high-signal heuristics)
          if (stateDir) {
            const state = await analyzeAgentState(stateDir, statePattern, worker.name);

            if (state.verdict === 'stuck') {
              // Stuck verdict resets the consecutive-extend counter
              consecutiveExtends = 0;
              killWithMessage(`Killed: ${state.status}`);
              return;
            }

            // Heuristic says "alive" or "unknown" — escalate to LLM evaluation
            // unless this worker IS the evaluator (prevents recursion)
            if (!options.isEvaluator) {
              process.stdout.write(`\r  [check] ${worker.name}: ${state.status} — consulting evaluator...    `);
              // WP-1 D4: agy state is a binary store the evaluator cannot
              // read — hand it the deterministic stream digest as evidence
              // override instead. Non-agy workers keep passing undefined
              // (codex still falls through to process-tree when its sqlite
              // tail reads binary). evidenceOverride param lands with WP-1b.
              const verdict = await evaluateWorkerState(
                stateDir, statePattern, worker.name, options.env, executeWorker,
                isAgyStreamWorker(worker) ? currentAgyEvidence() : undefined,
              );
              if (verdict) {
                if (verdict.verdict === 'done') {
                  consecutiveExtends = 0;
                  killWithSuccess(verdict.summary);
                  return;
                }
                if (verdict.verdict === 'kill') {
                  consecutiveExtends = 0;
                  killWithSummary(
                    `Killed: LLM evaluator decided to stop (${verdict.reason})`,
                    verdict.summary,
                  );
                  return;
                }
                // verdict === 'extend'
                consecutiveExtends++;
                if (consecutiveExtends >= 3) {
                  killWithMessage(`Killed: ${consecutiveExtends} consecutive extend verdicts — forcing termination`);
                  return;
                }
                extendAfterCheck(trigger, `evaluator extending (${consecutiveExtends}/3) — ${verdict.summary}`);
                return;
              }
              // Evaluator unavailable/failed — fall through to heuristic result
              consecutiveExtends = 0;
              if (state.verdict === 'alive') {
                extendAfterCheck(trigger, `${state.status} — extending (no evaluator)...`);
                return;
              }
            } else if (state.verdict === 'alive') {
              // This IS the evaluator — use heuristic only, no recursion
              consecutiveExtends = 0;
              extendAfterCheck(trigger, `${state.status} — extending...`);
              return;
            }
          }

          // Check 2: process tree — if children exist, definitely alive
          // (For shell:true, we look for grandchildren, as the direct child is the worker itself)
          // fresh:true — this is a kill/extend DECISION: a ≤300ms-stale cached snapshot can
          // list a just-exited child as present and wrongly extend instead of killing (2026-08-31).
          // Routed through _ladderLiveness (WP10, AI-406): tests inject a
          // deterministic liveness answer instead of racing a real WMI query.
          const ladderHasChildren = _ladderLiveness?.hasChildProcesses ?? hasChildProcesses;
          if (child.pid && await ladderHasChildren(child.pid, true, undefined, true)) {
            extendAfterCheck(trigger, 'subprocess still running, extending...');
            return;
          }
        } catch {
          // Check failed — fall through to kill
        } finally {
          evaluating = false;
        }

        // No signal either way — kill. The no-progress trigger keeps its
        // greppable marker here too: a spin with no state file and no live
        // tool process must still show up as agy-no-progress in the logs
        // (vi-2638f25056ba, 2026-09-11).
        if (trigger === 'no-progress') {
          const ageSec = Math.round((Date.now() - lastUsableOutputAt) / 1000);
          killWithMessage(`Killed: agy-no-progress — no usable output for ${ageSec}s (no liveness signal from state or process tree)`);
        } else {
          killWithMessage(`Killed: no activity for ${idleTimeoutMs / 1000}s (idle timeout)`);
        }
      };

      let idleTimer = setTimeout(checkAndMaybeKill, idleTimeoutMs);

      const resetIdleTimer = (source?: string) => {
        clearTimeout(idleTimer);
        if (resolved) return;
        if (source) {
          process.stdout.write(`\r  [heartbeat] ${worker.name}: ${source}    `);
        }
        idleTimer = setTimeout(checkAndMaybeKill, idleTimeoutMs);
      };

      // 2026-09-10 incident: "[heartbeat] <worker>: subprocess running" reports
      // LIVENESS, not progress — a spinning agy stream keeps producing stdout
      // bytes forever, so this line alone made an 11-minute error loop look
      // identical to a healthy long-running task. Adds a progress marker for
      // the agy dialect only (steps seen, age of the last USABLE output);
      // unchanged for every other worker.
      const agyProgressMarker = (): string => {
        if (!isAgyStreamWorker(worker)) return 'subprocess running';
        const ageSec = Math.round((Date.now() - lastUsableOutputAt) / 1000);
        return `subprocess running (agy steps seen=${agyStepsSeen}, last-usable-output=${ageSec}s ago)`;
      };

      // BG-task tracking state
      const bgCfg = options.bgTasksConfig ?? { alert_seconds: 300, alert_repeat_seconds: 1800 };
      const bgAlertMs = bgCfg.alert_seconds * 1000;
      const bgRepeatMs = bgCfg.alert_repeat_seconds * 1000;
      const bgHooks = options._bgTaskHooks ?? {};
      const bgGetDescendants = bgHooks.getDescendantPids ?? getDescendantPids;
      const bgGetCmdlines = bgHooks.getCommandLines ?? getCommandLines;
      const bgAreAlive = bgHooks.areProcessesAlive ?? areProcessesAlive;
      const bgNotify = bgHooks.notifyUser ?? notifyUser;
      const bgGetSnapshot = _sweepDeps?.getProcessSnapshot ?? ((fresh?: boolean) => getProcessSnapshot(undefined, fresh));
      const bgKillTree = _sweepDeps?.killProcessTree ?? killProcessTree;
      const heartbeatMs = bgHooks.heartbeatIntervalMs ?? 30_000;
      // Heartbeat scheduler clock (WP10, AI-406): tests inject a drivable
      // clock via _setHeartbeatClockForTest; null default = global timers,
      // byte-identical in production. Resolved BEFORE the run promise's
      // executor so done()'s clearInterval below closes over the same pair.
      const hbSetInterval = _heartbeatClock?.setInterval ?? setInterval;
      const hbClearInterval = _heartbeatClock?.clearInterval ?? clearInterval;
      const startedAt = Date.now();

      // Periodic heartbeat: checks process tree AND state file mtime
      // Re-entrancy guard (2026-09-12, 4th storm variant): under WMI pressure a
      // tick's async body (snapshot query + BFS) can outlast the interval
      // period. Without this guard, ticks stack and each stacked tick spawns
      // its own snapshot query, compounding the very storm the timed/cached
      // exec in process-tree.ts was meant to bound. tickInFlight is scoped to
      // this one worker's heartbeat (this whole block runs per executeWorker
      // invocation, not globally).
      let tickInFlight = false;
      let consecutiveSkippedTicks = 0;
      let warnedStuckHeartbeatTick = false;
      // Phase-1 awareness publication (§4.6) — never awaited by the heartbeat
      // tick itself, so a slow window tick can never delay the kill/extend
      // decisions the heartbeat also makes.
      let windowTickInFlight = false;
      let lastWindowTickAt = Date.now();
      const heartbeatInterval = hbSetInterval(() => {
        if (resolved || !child.pid) return;

        if (tickInFlight) {
          consecutiveSkippedTicks++;
          if (consecutiveSkippedTicks >= 3 && !warnedStuckHeartbeatTick) {
            warnedStuckHeartbeatTick = true;
            logger.info('worker-exec', 'heartbeat tick skipped — previous tick still in flight', {
              worker: worker.name,
              pid: child.pid,
              resource,
              consecutiveSkippedTicks,
            });
          }
          return;
        }
        tickInFlight = true;

        (async () => {
          if (resolved) return; // guard: done() may have fired while we were awaiting
          try {
            // Update blackboard heartbeat
            if (resolved) return;
            await blackboard.updateHeartbeat(resource, agentName, contextId);
            if (slotHandle !== 'disabled') {
              await blackboard.updateHeartbeat(slotHandle.slot, agentName, slotHandle.ctx).catch(err => logger.warn('worker-exec', 'heartbeat update failed during periodic heartbeat', { error: err?.message ?? String(err) }));
            }

            // `!resolved` re-checked HERE, after the heartbeat awaits above: a
            // tick first started after the worker settled would slip past
            // closeWindow's in-flight-tick await and could re-create the
            // settled dispatch's observation file once close's finally ran.
            const nowTick = Date.now();
            if (editWindow && !resolved && !windowTickInFlight && nowTick - lastWindowTickAt >= (_windowDeps?.tickIntervalMs ?? WINDOW_TICK_MS)) {
              windowTickInFlight = true;
              lastWindowTickAt = nowTick;
              void (_windowDeps?.tickWindow ?? tickWindow)(editWindow).catch(() => {}).finally(() => { windowTickInFlight = false; });
            }

            // BG-task tracking: one OS query → BFS in memory
            const rawDescendants = await bgGetDescendants(child.pid!);
            if (resolved) return; // guard: worker may have exited while querying OS
            // Stale-PPID guard (AI-328): Windows ParentProcessId is set at spawn
            // and never updated — a dead ancestor's pid can be reused by an
            // unrelated process, and BFS then pulls phantoms into the tree
            // (observed: 211 "descendants" incl. svchost/WUDFHost/fontdrvhost).
            // A process created BEFORE this run cannot be its descendant —
            // drop it here so bgTaskMap, bg-leak and the persisted reaper list
            // stay honest. The snapshot query coalesces with the one
            // getDescendantPids just issued (300ms TTL) → ~free.
            let descendants = rawDescendants;
            try {
              const snap = await bgGetSnapshot();
              if (snap.size > 0) {
                descendants = rawDescendants.filter(d => {
                  const rec = snap.get(d.pid);
                  return rec?.createdMs === undefined || rec.createdMs >= tsStartMs - 5_000;
                });
              }
            } catch { /* snapshot unavailable → keep raw list (pre-AI-328 behavior) */ }
            if (resolved) return;
            // Persist the live worker tree so the orphan reaper can check liveness
            // even after the shell wrapper (child.pid) dies with a crashed spawner.
            // The executor itself is never inside its own worker's tree — if a
            // stale-PPID BFS ever pulls process.pid in, it is a phantom
            // (2026-11-11 dispatch-self-adoption incident).
            updateWorkerPidDescendants(child.pid!, descendants.map(d => d.pid).filter(pid => pid !== process.pid)).catch(err => logger.warn('worker-exec', 'updateWorkerPidDescendants failed', { error: err?.message ?? String(err) }));
            const now = Date.now();
            const currentPids = new Set(descendants.map(d => d.pid));

            // Add new entries
            for (const { pid } of descendants) {
              if (!bgTaskMap.has(pid)) bgTaskMap.set(pid, { firstSeen: now, lastRepeatBucket: -1 });
            }
            // Drop gone PIDs
            for (const pid of bgTaskMap.keys()) {
              if (!currentPids.has(pid)) bgTaskMap.delete(pid);
            }
            // Batch-fetch cmdlines for new entries
            const needCmdline = [...bgTaskMap.entries()].filter(([, e]) => !e.cmdline).map(([pid]) => pid);
            if (needCmdline.length > 0) {
              const cmdlines = await bgGetCmdlines(needCmdline);
              for (const [pid, cmdline] of cmdlines) {
                const entry = bgTaskMap.get(pid);
                if (entry) entry.cmdline = sanitizeCmdline(cmdline);
              }
            }
            // Collect entries whose age bucket advanced — batched into one alert per heartbeat
            const alerting = collectBgAlerts(bgTaskMap, now, bgAlertMs, bgRepeatMs);
            if (alerting.length > 0) {
              const lines = alerting.map(a => `  PID ${a.pid} (age ${a.ageSec}s): ${a.cmdline}`);
              // Log only — no Telegram (2026-08-23). 88 of the week's 548 alerts were
              // bg-leak pages, and all 153 sampled bodies resolved to conhost.exe, pa's
              // own worker_stdout_tee.js wrapper, the worker binary, or its in-flight
              // tool call (npm test, a gh check-runs CI wait). Descendants ARE reaped
              // (killWorkerTree on every exit path); the real-leak detector is bg-orphan
              // below, which is post-exit and HAS a dedupKey — one occurrence ever.
              // The subject embedded a PID, so its dedup could never apply, and it is
              // not a threshold problem: CI waits legitimately exceed 30 minutes.
              // (plans/2026-08-23-alerts-week-review.md §5.1.)
              logger.info('worker-exec', 'bg-leak', {
                worker: worker.name,
                pid: child.pid,
                resource,
                descendants: alerting.length,
                detail: lines.join('\n').slice(0, 3500),
              });
            }

            // Check 1: process tree (idle-timer reset) — fresh read: kill/extend decision (2026-08-31)
            const hasChildren = await hasChildProcesses(child.pid!, true, undefined, true);
            if (hasChildren) {
              // Non-agy: a live tool subprocess (a 20-min test suite under a
              // quiet claude/devin run) is the idle ladder's own liveness proof,
              // so the slot governor must not read it as a stall. agy stays on
              // usable output only (its silent-with-children runs ARE the stall).
              if (stallTracksAnyChunk) touchLiveDispatch(liveDispatchId, Date.now());
              resetIdleTimer(agyProgressMarker());
              return;
            }

            // Check 2: state file mtime changed since last check
            if (stateDir) {
              const currentMtime = await (_stateMtimeForTest ?? getLatestStateMtime)(stateDir, statePattern);
              if (currentMtime && (!lastKnownMtime || currentMtime > lastKnownMtime)) {
                lastKnownMtime = currentMtime;
                if (stallTracksAnyChunk) touchLiveDispatch(liveDispatchId, Date.now());
                const state = await analyzeAgentState(stateDir, statePattern, worker.name);
                resetIdleTimer(state.status);
                return;
              }
            }
          } catch {
            // Heartbeat check failed — don't crash, just let idle timer continue
          }
        })().finally(() => {
          // Reset regardless of which path the tick exited through — including
          // the `if (resolved) return;` guard above, which runs BEFORE the
          // try/catch. An internal try/finally would miss that early-return
          // path and leave tickInFlight stuck true forever.
          tickInFlight = false;
          consecutiveSkippedTicks = 0;
          warnedStuckHeartbeatTick = false;
        });
      }, heartbeatMs);

      // Hard max timeout: re-arms indefinitely while the run shows signs of
      // life (child output or the lane heartbeat file within the last
      // window); only a run silent on BOTH channels reaches the "check
      // before kill" escalation below.
      let hardMaxDeferrals = 0;
      const onMaxTimeout = async () => {
        if (resolved || evaluating) {
          // If evaluator is already running (via idle timer), wait for it
          maxTimer = setTimeout(onMaxTimeout, 30_000);
          return;
        }

        // Signs of life since the previous hard-max fire (2026-11-26,
        // operator ruling: "The one hour limit should be indefinitely
        // extendable if shown signs of life"): EITHER channel alive within
        // the last window defers this fire — no fixed wall-clock cap on a
        // run that is still alive. Output: lastActivityAtMs is bumped on
        // every stdout/stderr chunk. Heartbeat: the lane engine hands its
        // worker tee to the child as PA_LANE_HEARTBEAT_FILE (via getEnv) and
        // task_telemetry.py touches it on every progress event, so a worker
        // whose CLI never streams to the tee still shows life. A deferral
        // never consults the evaluator and never increments maxExtensions.
        const lastActivityAgeMs = Date.now() - lastActivityAtMs;
        const hbPath = mergedEnv.PA_LANE_HEARTBEAT_FILE;
        let heartbeatAgeMs: number | null = null;
        if (hbPath) {
          try {
            heartbeatAgeMs = Math.max(0, Date.now() - statSync(hbPath).mtimeMs);
          } catch {
            heartbeatAgeMs = null; // no readable heartbeat file = no heartbeat signal
          }
        }
        if (lastActivityAgeMs < maxTimeoutMs || (heartbeatAgeMs !== null && heartbeatAgeMs < maxTimeoutMs)) {
          hardMaxDeferrals++;
          logger.info('worker-exec', 'hard-max deferred: signs of life', {
            worker: worker.name, lastActivityAgeMs, heartbeatAgeMs, deferrals: hardMaxDeferrals,
          });
          maxTimer = setTimeout(onMaxTimeout, maxTimeoutMs);
          return;
        }

        if (maxExtensions >= 2) {
          killWithMessage(`Killed: absolute timeout exceeded after ${maxExtensions} extensions`);
          return;
        }

        evaluating = true;
        // One app-log line per hard-max outcome (stdout alone left the
        // 2026-11-24 kill undiagnosable).
        const logHardMax = (verdict: 'extend' | 'kill' | 'done' | 'none', why?: string) => {
          logger.info('worker-exec', 'hard-max evaluator verdict', {
            worker: worker.name, verdict, extension: maxExtensions, stateDir, ...(why ? { why } : {}),
          });
        };
        try {
          // Escalate to LLM evaluation (skip heuristic check for hard timeout)
          if (!options.isEvaluator && stateDir) {
            process.stdout.write(`\r  [timeout] ${worker.name}: absolute timeout reached — consulting evaluator...    `);
            const verdict = await evaluateWorkerState(
              stateDir, statePattern, worker.name, options.env, executeWorker,
              isAgyStreamWorker(worker) ? currentAgyEvidence() : undefined,
            );
            if (verdict && verdict.verdict === 'extend') {
              maxExtensions++;
              logHardMax('extend');
              process.stdout.write(`\r  [timeout] ${worker.name}: evaluator extending (extension ${maxExtensions}/2) — ${verdict.summary}    `);
              maxTimer = setTimeout(onMaxTimeout, maxTimeoutMs);
              return;
            }
            if (verdict) {
              logHardMax(verdict.verdict);
            } else {
              // A null verdict has several causes; say whether state was the one.
              // (agy's binary store is still judged, from its stream digest.)
              const tail = await readUsableStateTail(stateDir, statePattern, worker.name);
              const hasEvidence = !!tail.content || (!!tail.problem && isAgyStreamWorker(worker));
              logHardMax('none', hasEvidence ? 'evaluator unavailable or failed' : 'no usable state');
            }
          } else {
            logHardMax('none', options.isEvaluator ? 'evaluator run is not judged' : 'no state dir');
          }
        } catch {
          // Check failed — fall through to kill
          logHardMax('none', 'evaluator error');
        } finally {
          evaluating = false;
        }

        killWithMessage(`Killed: exceeded max timeout of ${maxTimeoutMs / 1000}s`);
      };

      let maxTimer = setTimeout(onMaxTimeout, maxTimeoutMs);

      // Buffer for incomplete NDJSON lines across chunks
      let ndjsonBuffer = '';
      // For agy (Gemini-format events): track the stdout position after the last tool_result event.
      // On exit, we trim stdout to only keep content accumulated after this point,
      // discarding all intermediate planning narration from multi-step tool use.
      let lastToolBoundary = 0;

      // Wall-clock no-progress guard (agy only, see agyNoProgressTimeoutMs
      // above): reset whenever usable output arrives; fires when none has for
      // that long, even if the stream keeps emitting bytes (which is exactly
      // what a spinning agy run does, and why the plain idle timer never
      // catches it — see AGY_ERROR_LOOP_THRESHOLD's comment for the incident).
      // vi-2638f25056ba (2026-09-11): the fire escalates through
      // checkAndMaybeKill (state analyzer → evaluator → process tree) instead
      // of killing outright — a run that is merely slow on the starved D: HDD
      // gets extended (bounded by NO_PROGRESS_MAX_EXTENDS) instead of having
      // minutes of real work discarded; the kill-reason `agy-no-progress`
      // marker now only appears when the ladder finds no liveness or the cap
      // is exhausted.
      let noProgressTimer: NodeJS.Timeout | undefined;
      const resetNoProgressTimer = () => {
        if (!isAgyStreamWorker(worker) || resolved) return;
        clearTimeout(noProgressTimer);
        noProgressTimer = setTimeout(() => {
          void checkAndMaybeKill('no-progress');
        }, agyNoProgressTimeoutMs());
      };
      resetNoProgressTimer();

      // UTF-8 decoders that survive pipe-chunk boundaries (ai246 WP-E,
      // 2026-09-15): data.toString() decodes each chunk on its own, so a
      // multi-byte char split across two OS reads (an em-dash inside a
      // PA_META envelope was the live casualty — U+FFFD fragments broke
      // JSON.parse and silently dropped spawn_thread actions) corrupts at
      // every boundary. StringDecoder holds the trailing partial sequence
      // until the rest arrives; the close handler flushes any remainder.
      // The tee still writes the raw Buffer — byte-exact, unaffected.
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');

      child.stdout?.on('data', (data: Buffer) => {
        if (teeWriteStream) teeWriteStream.write(data);
        // First-output deadline (WP-16): track that we've received at least one stdout byte
        if (!firstOutputReceived && data.length > 0) {
          firstOutputReceived = true;
          if (firstOutputDeadlineTimer) clearTimeout(firstOutputDeadlineTimer);
        }
        const chunk = stdoutDecoder.write(data);
        if (isStreamJson) {
          // Buffer chunks and process complete lines only
          ndjsonBuffer += chunk;
          const lines = ndjsonBuffer.split('\n');
          // Keep the last element (may be incomplete) in the buffer
          ndjsonBuffer = lines.pop() || '';

          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const event = JSON.parse(line);
              trace.observe(event);

              // Session ID detection
              if (event.sessionId) capturedSessionId = event.sessionId;
              if (event.session_id) capturedSessionId = event.session_id;
              if (event.type === 'init' && event.session_id) capturedSessionId = event.session_id;
              // Codex: { type: 'thread.started', thread_id: '...' }
              if (event.type === 'thread.started' && event.thread_id) capturedSessionId = event.thread_id;
              // kilo/opencode: { type: 'step_start', sessionID: 'ses_...' }
              if (isKiloStreamWorker(worker) && typeof event.sessionID === 'string' && event.sessionID) {
                capturedSessionId = event.sessionID;
              }
              notifySessionId();

              // Served model (2026-10-30, provenance honesty D12): the
              // claude-family init line reports the model being served —
              // record it RAW, once per distinct value. The second
              // notifySessionId() below (agy-only) is deliberately NOT an
              // anchor: agy uses a different dialect.
              if (event && event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string' && event.model !== '') notifyServedModel(event.model);

              // Codex error events: {"type":"error","message":"..."} — capture for rate-limit detection
              if (event.type === 'error' && typeof event.message === 'string' && worker.name === 'codex') {
                codexStreamError += (codexStreamError ? '\n' : '') + event.message;
              }

              // Codex proactive rate-limit telemetry from token_count events.
              // RP5: record EVERY bucket codex reports (not just `primary`), for the
              // PT7 quota file. A sibling block, deliberately placed BEFORE the
              // unchanged single-slot read below — which stays byte-identical so
              // classifyCodexError's fallback is untouched.
              if (event.type === 'event_msg'
                  && event.payload?.type === 'token_count'
                  && event.payload?.rate_limits
                  && typeof event.payload.rate_limits === 'object') {
                const ws = codexWindowsFromRateLimits(event.payload.rate_limits);
                if (ws.length > 0) lastCodexWindows = ws;
              }
              if (event.type === 'event_msg'
                  && event.payload?.type === 'token_count'
                  && event.payload?.rate_limits?.primary) {
                const p = event.payload.rate_limits.primary;
                if (typeof p.used_percent === 'number'
                    && typeof p.window_minutes === 'number'
                    && typeof p.resets_at === 'number') {
                  lastCodexTelemetry = {
                    usedPercent: p.used_percent,
                    windowMinutes: p.window_minutes,
                    resetsAt: p.resets_at,
                  };
                }
              }

              // Tool boundary tracking (agy): record stdout position after each tool_result
              // so we can discard intermediate planning narration on exit.
              if (event.type === 'tool_result' && isAgyStreamWorker(worker)) {
                lastToolBoundary = stdout.length;
              }

              // Pool-router buffered-attempt heartbeat (2026-10-30 agy-freeze
              // RCA): count and stamp `{"type":"agy-pool-attempt"}` lines from
              // agy-pool-router.js. Never counted as an agy step and never
              // usable output — the no-progress ladder consumes the stamp.
              if (isAgyStreamWorker(worker) && event.type === 'agy-pool-attempt') {
                agyRouterHeartbeatsSeen++;
                lastRouterHeartbeatAtMs = Date.now();
              }

              // Codex: { type: 'item.completed', item: { type: 'agent_message', text: '...' } }
              if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item?.text) {
                stdout += event.item.text;
              }

              // kilo/opencode: { type: 'text', part: { text: '...' } } — the
              // assistant's reply; tool_use/step_* events carry no prose.
              if (isKiloStreamWorker(worker) && event.type === 'text' && typeof event.part?.text === 'string') {
                stdout += event.part.text;
              }

              // kilo/opencode: { type: 'error', error: { message, retryAfterMs } }.
              // opencode 2 emits the typed provider error on STDOUT and exits
              // immediately; carry it into the result so the classifier can
              // bench the worker for the exact window.
              if (isKiloStreamWorker(worker) && event.type === 'error' && event.error) {
                const msg = typeof event.error.message === 'string' ? event.error.message : '';
                const retry = typeof event.error.retryAfterMs === 'number' ? ` retryAfterMs=${event.error.retryAfterMs}` : '';
                if (msg || retry) kiloStreamError += `${kiloStreamError ? '\n' : ''}${msg}${retry}`;
              }

              // Result (final output)
              disarmResultLingerKill(event);
              armResultLingerKill(event);
              if (event.type === 'result' && event.result) {
                stdout = event.result; // result replaces accumulated assistant text
              } else if (event.type === 'assistant' || (event.type === 'message' && event.role === 'assistant')) {
                // Accumulate streaming content
                // Claude: { type: 'assistant', message: { content: [{ type: 'text', text: '...' }] } }
                // agy (Gemini format): { type: 'message', role: 'assistant', content: '...' }
                const content = event.message?.content || event.content;
                if (typeof content === 'string') {
                  stdout += content;
                } else if (Array.isArray(content)) {
                  for (const block of content) {
                    if (block.type === 'text' && block.text) {
                      stdout += block.text;
                    }
                  }
                }
              }

              // agy stream-json: uses event.event (not event.type) as discriminator.
              // Gated on worker name to prevent non-agy workers from matching.
              if (isAgyStreamWorker(worker) && event.event) {
                // Session ID from init event (belt) and result event (suspenders)
                if ((event.event === 'init' || event.event === 'result') && typeof event.conversation_id === 'string') {
                  capturedSessionId = event.conversation_id;
                }
                // Also capture from event.result.conversation_id for result events (belt-and-suspenders)
                if (event.event === 'result' && event.result && typeof event.result === 'object' && typeof event.result.conversation_id === 'string') {
                  capturedSessionId = event.result.conversation_id;
                }
                notifySessionId();
                // Result event: extract final response
                if (event.event === 'result' && event.result && typeof event.result === 'object') {
                  agyResultSeen = true;
                  if (typeof event.result.response === 'string') {
                    stdout = event.result.response;
                  }
                  // 2026-09-10 fix: the quota-exhaustion phrase (and any other
                  // terminal-fault text) lives on `.error`, NOT `.response` — a
                  // real "Individual quota reached..." result event carries
                  // status:"ERROR", response:"" (or unrelated narration text)
                  // and the actual message on `.error`. Reading only `.response`
                  // silently dropped the phrase before it ever reached the
                  // rate-limit classifier (verified against real production agy
                  // result events — every sampled quota-exhaustion terminal
                  // event had status:"ERROR" with the quota text exclusively on
                  // `.error`). Fall back to `.response` when `.error` is absent
                  // so the pre-existing (synthetic) shape keeps working.
                  if (event.result.status && event.result.status !== 'SUCCESS') {
                    const errText = typeof event.result.error === 'string' && event.result.error
                      ? event.result.error
                      : (typeof event.result.response === 'string' ? event.result.response : '');
                    if (errText) agyStreamError += (agyStreamError ? '\n' : '') + errText;
                  } else if (typeof event.result.response === 'string' && event.result.response.trim()) {
                    lastUsableOutputAt = Date.now();
                    touchLiveDispatch(liveDispatchId, lastUsableOutputAt);
                    resetNoProgressTimer();
                  }
                }
                // step_update: track error-loop/no-progress state (see
                // AGY_ERROR_LOOP_THRESHOLD/agyNoProgressTimeoutMs above) and
                // accumulate text_delta as fallback (used if no result event).
                if (event.event === 'step_update') {
                  agyStepsSeen++;
                  const su = event.step_update;
                  pushAgyStepTail(su);
                  const usableText = typeof su?.text_delta === 'string' && su.text_delta.trim().length > 0 && !isNarrationOnly(su.text_delta);
                  // D3 amendment: productive = every step_update EXCEPT an
                  // agent_response whose text_delta is narration-only.
                  // Empty/missing delta still counts (precedes tool calls).
                  const narrationOnlyDelta = su?.step_type === 'agent_response'
                    && typeof su?.text_delta === 'string'
                    && su.text_delta.trim().length > 0
                    && isNarrationOnly(su.text_delta);
                  if (!narrationOnlyDelta) agyProductiveStepsSeen++;
                  if (su?.step_type === 'error_message') {
                    agyConsecutiveErrorSteps++;
                  } else if (usableText) {
                    agyConsecutiveErrorSteps = 0;
                  }
                  if (usableText) {
                    lastUsableOutputAt = Date.now();
                    touchLiveDispatch(liveDispatchId, lastUsableOutputAt);
                    resetNoProgressTimer();
                  }
                  if (su?.text_delta && !agyResultSeen) {
                    stdout += su.text_delta;
                  }
                  // agy-tool-loop streak (SPEC D1/D2): terminal tool events
                  // only. DONE keys name+sorted-params+output; ERROR keys
                  // name+sorted-params+serialized error; ACTIVE/anything else
                  // ignored; wait-class calls transparent (neither count nor
                  // clear). A non-matching terminal call resets to 1 on the
                  // new key; nothing else ever clears it.
                  if (su?.step_type === 'tool' && !isWaitClassToolCall(su?.tool_name, su?.tool_info?.parameters)) {
                    if (su?.state === 'DONE' || su?.state === 'ERROR') {
                      const loopKey = `${su.tool_name}|${stableStringify(su.tool_info?.parameters ?? {})}|${
                        su.state === 'DONE'
                          ? String(su.tool_info?.output ?? '')
                          : stableStringify(su.tool_info?.error ?? null)
                      }`;
                      if (loopKey === agyToolLoopKey) {
                        agyToolLoopStreak++;
                      } else {
                        agyToolLoopKey = loopKey;
                        agyToolLoopStreak = 1;
                        agyToolLoopToolName = String(su.tool_name ?? 'unknown');
                      }
                      if (!resolved && agyToolLoopStreak >= agyLoopRepeatN()) {
                        killWithMessage(`Killed: agy-tool-loop — ${agyToolLoopStreak} consecutive identical ${agyToolLoopToolName} calls (no usable output; worker: ${worker.name})`);
                        return;
                      }
                    }
                  }
                  if (!resolved && agyConsecutiveErrorSteps >= AGY_ERROR_LOOP_THRESHOLD) {
                    killWithMessage(`Killed: agy-error-loop after ${agyConsecutiveErrorSteps} consecutive error_message steps — no usable output (worker: ${worker.name})`);
                    return;
                  }
                }

                // Extract usage from agy events
                const usage = extractUsageFromEvent(event, worker.name);
                if (usage) capturedUsage = usage;
              }
            } catch {
              // Malformed JSON line — skip
            }
          }
        } else {
          stdout += chunk;
        }
        lastActivityAtMs = Date.now();
        if (stallTracksAnyChunk) touchLiveDispatch(liveDispatchId, lastActivityAtMs);
        resetIdleTimer();
      });

      child.stderr?.on('data', (data: Buffer) => {
        stderr += stderrDecoder.write(data);
        lastActivityAtMs = Date.now();
        if (stallTracksAnyChunk) touchLiveDispatch(liveDispatchId, lastActivityAtMs);
        resetIdleTimer();
      });

      child.on('error', (err: Error) => {
        logger.warn('worker-exec', 'spawn-failed', { worker: worker.name, exitCode: -1, stderr_excerpt: err.message, spawnDurationMs: Date.now() - spawnedAtMs, childPid: child.pid ?? null });
        notifyUser(
          `Worker spawn failed: ${worker.name}`,
          `Failed to start ${worker.name}: ${err.message}\nResource: ${resource}`,
          { dedupKey: `worker-spawn-${worker.name}`, severity: 'error' },
        ).catch(err => logger.warn('worker-exec', 'notifyUser failed for spawn error', { error: err?.message ?? String(err) }));
        done({
          success: false,
          output: stdout,
          error: `Failed to start ${worker.name}: ${err.message}`,
          exitCode: -1,
          rateLimitTelemetry: lastCodexTelemetry,
        });
      });

      child.on('close', async (code: number | null, signal: NodeJS.Signals | null) => {
        // Disarm the runner-side kill timers HERE, not only in done(): the
        // WP-B sweep await below (first await between 'close' and done())
        // leaves room for a timer due in that window to fire with `resolved`
        // still false, and its killWith* settles done() unconditionally — a
        // clean exit would be reported as an idle/max-timeout kill (the
        // cooldown ladder and failover react to the phantom) or lose its
        // sessionId to the linger kill. done()'s own clearTimeouts stay as
        // the no-op backstop.
        closeSeen = true;
        clearTimeout(idleTimer);
        clearTimeout(maxTimer);
        clearTimeout(noProgressTimer);
        clearTimeout(resultLingerTimer);
        // AI-472: every close path (crash, runner kill, clean exit) reports the
        // same exit context — how the child ended (code + signal), how long it
        // had been silent (lastActivityAgeMs), and who ended it when we did
        // (runnerKillNote). The silent ~3-min lane deaths (AI-472) were
        // undiagnable because none of this was captured.
        const exitContext = {
          exitSignal: signal ?? null,
          lastActivityAgeMs: Date.now() - lastActivityAtMs,
          ...(runnerKillNote !== undefined ? { runnerKillNote } : {}),
        };
        // Flush the decoders first — a multi-byte char split across the final
        // chunk boundary is still buffered inside them (see the StringDecoder
        // comment at the stdout handler).
        const stdoutTail = stdoutDecoder.end();
        const stderrTail = stderrDecoder.end();
        if (stderrTail) stderr += stderrTail;
        if (stdoutTail) {
          if (isStreamJson) ndjsonBuffer += stdoutTail;
          else stdout += stdoutTail;
        }
        // Flush any remaining NDJSON buffer content
        if (isStreamJson && ndjsonBuffer.trim()) {
          try {
            const event = JSON.parse(ndjsonBuffer);
            trace.observe(event);
            if (event.type === 'thread.started' && event.thread_id) capturedSessionId = event.thread_id;
            if (isKiloStreamWorker(worker) && typeof event.sessionID === 'string' && event.sessionID) {
              capturedSessionId = event.sessionID;
            }
            // Codex error events in trailing buffer (no terminating newline)
            if (event.type === 'error' && typeof event.message === 'string' && worker.name === 'codex') {
              codexStreamError += (codexStreamError ? '\n' : '') + event.message;
            }
            // Codex telemetry in trailing buffer
            if (event.type === 'event_msg'
                && event.payload?.type === 'token_count'
                && event.payload?.rate_limits
                && typeof event.payload.rate_limits === 'object') {
              const ws = codexWindowsFromRateLimits(event.payload.rate_limits);
              if (ws.length > 0) lastCodexWindows = ws;
            }
            if (event.type === 'event_msg'
                && event.payload?.type === 'token_count'
                && event.payload?.rate_limits?.primary) {
              const p = event.payload.rate_limits.primary;
              if (typeof p.used_percent === 'number'
                  && typeof p.window_minutes === 'number'
                  && typeof p.resets_at === 'number') {
                lastCodexTelemetry = {
                  usedPercent: p.used_percent,
                  windowMinutes: p.window_minutes,
                  resetsAt: p.resets_at,
                };
              }
            }
            disarmResultLingerKill(event);
            if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item?.text) {
              stdout += event.item.text;
            } else if (event.type === 'tool_result' && isAgyStreamWorker(worker)) {
              lastToolBoundary = stdout.length;
            } else if (isKiloStreamWorker(worker) && event.type === 'text' && typeof event.part?.text === 'string') {
              stdout += event.part.text;
            } else if (isKiloStreamWorker(worker) && event.type === 'error' && event.error) {
              const msg = typeof event.error.message === 'string' ? event.error.message : '';
              const retry = typeof event.error.retryAfterMs === 'number' ? ` retryAfterMs=${event.error.retryAfterMs}` : '';
              if (msg || retry) kiloStreamError += `${kiloStreamError ? '\n' : ''}${msg}${retry}`;
            } else if (event.type === 'result' && event.result) {
              armResultLingerKill(event);
              stdout = event.result;
            } else if (event.type === 'assistant' || (event.type === 'message' && event.role === 'assistant')) {
              const content = event.message?.content || event.content;
              if (typeof content === 'string') {
                stdout += content;
              } else if (Array.isArray(content)) {
                for (const block of content) {
                  if (block.type === 'text' && block.text) {
                    stdout += block.text;
                  }
                }
              }
            }

            // agy stream-json: trailing buffer flush (same logic as stdout handler)
            if (isAgyStreamWorker(worker) && event.event) {
              if ((event.event === 'init' || event.event === 'result') && typeof event.conversation_id === 'string') {
                capturedSessionId = event.conversation_id;
              }
              if (event.event === 'result' && event.result && typeof event.result === 'object' && typeof event.result.conversation_id === 'string') {
                capturedSessionId = event.result.conversation_id;
              }
              if (event.event === 'result' && event.result && typeof event.result === 'object') {
                agyResultSeen = true;
                if (typeof event.result.response === 'string') {
                  stdout = event.result.response;
                }
                // Same `.error`-preferring fix as the live stdout handler above.
                if (event.result.status && event.result.status !== 'SUCCESS') {
                  const errText = typeof event.result.error === 'string' && event.result.error
                    ? event.result.error
                    : (typeof event.result.response === 'string' ? event.result.response : '');
                  if (errText) agyStreamError += (agyStreamError ? '\n' : '') + errText;
                }
              }
              if (event.event === 'step_update' && event.step_update?.text_delta && !agyResultSeen) {
                stdout += event.step_update.text_delta;
              }

              // Extract usage from agy events in trailing buffer
              const usage = extractUsageFromEvent(event, worker.name);
              if (usage) capturedUsage = usage;
            }
          } catch {
            // Final buffer wasn't valid JSON — ignore
          }
        }

        // agy tool-boundary trim: discard all content accumulated before the last
        // tool_result. This strips intermediate planning narration from multi-step
        // tool-use conversations, keeping only the final response segment.
        //
        // DO NOT REGRESS the "trimmed still has content" guard. lastToolBoundary is
        // reset to stdout.length after EVERY tool_result, so any run whose final stream
        // event is a tool call with no assistant text after it ends with
        // lastToolBoundary === stdout.length — an unguarded slice then yields '' and pa
        // deletes the model's entire output. That is the likeliest explanation for the
        // 0-byte ~/.pa/logs/oracle/20260717-081242-b56c4e.log after a 436s run recorded
        // as success. It became actively dangerous once run.ts started treating empty
        // stdout from an operator_output skill as a hard failure: a CORRECT agy
        // run would be scored a failure, and three of those in a row park the skill via
        // the AI-098 backoff and page the user — a self-inflicted outage. A NO_OUTPUT
        // sentinel in the skill prompt cannot defend against this, because the trim
        // happens downstream of whatever the model actually printed.
        //
        // Whitespace-only trims fall back too, not just empty ones: every downstream
        // consumer compares on trimmed output, so a "\n\n" survivor is indistinguishable
        // from '' — and whitespace is not a final response segment worth paying the
        // whole output for. Runs that DID emit text after the last tool call are
        // unaffected; they trim exactly as before.
        if (isAgyStreamWorker(worker) && lastToolBoundary > 0) {
          const trimmed = stdout.slice(lastToolBoundary);
          if (trimmed.trim()) stdout = trimmed;
        }

        // WP-B natural-exit descendant sweep (plans/2026-10-19-open-items-closeout.md).
        // A NATURAL exit never tree-killed its descendants — the AI-112 tree
        // kill runs only on runner-side kills (runnerKillNote set), and the
        // post-exit bgTaskMap sweep below only sees pids a 30s heartbeat
        // happened to track (a short run exits with bgTaskMap empty), so
        // orphaned MCP-server subtrees (2026-10-19: jev-browser-wingman mcp +
        // with-chrome cmd/node trees survived an agy natural exit; 15 orphaned
        // MCP cmds the same day) persisted until manual cleanup. ONE fresh,
        // coalesced snapshot (process-tree invariant — O(snapshot) in memory,
        // never a per-PID CIM walk); reaped per verified root with
        // taskkill /T /F via the same module seam the post-exit sweep uses.
        // Awaited (this handler is async) so the close row can carry
        // reapedDescendants; the cost is one bounded query on a multi-minute
        // worker's exit, and done()'s resolved guard makes the delayed settle
        // idempotent. Snapshot unavailable → reap NOTHING (post-exit
        // asymmetry: a foreign kill is worse than a leak); a sweep that kills
        // nothing adds no field and no log line.
        let reapedDescendants: number[] = [];
        if (child.pid && !runnerKillNote) {
          try {
            const snapshot = await bgGetSnapshot(true);
            reapedDescendants = reapNaturalExitMcpTargets(snapshot, child.pid, spawnedAtMs - 5_000);
            for (const pid of reapedDescendants) bgKillTree(pid);
          } catch (err) {
            logger.warn('worker-exec', 'natural-exit descendant sweep failed', {
              worker: worker.name, resource, pid: child.pid, error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const reapedDescendantsField = reapedDescendants.length > 0
          ? { reapedDescendants: reapedDescendants.slice(0, REAPED_DESCENDANTS_ROW_CAP) }
          : {};

        // Clear the heartbeat line
        if (stateDir) process.stdout.write('\r' + ' '.repeat(60) + '\r');
        // Merge codex, agy and kilo/opencode stream errors into the error field
        // so rate-limit detection can see them (opencode 2's typed provider
        // error arrives on stdout only, never on stderr).
        // Strip cosmetic stderr FIRST (05-strip-cosmetic-stderr): the raw `stderr`
        // variable is preserved for stderrBytes/stderrTail on the success debug row;
        // only the filtered copy flows into the error/result fields below.
        const filteredStderr = stripCosmeticWorkerStderr(worker.name, stderr);
        const combinedError = [codexStreamError, agyStreamError, kiloStreamError, filteredStderr, code !== 0 && !codexStreamError && !agyStreamError && !kiloStreamError && !filteredStderr ? `Exited with code ${code}` : '']
          .filter(Boolean).join('\n') || undefined;
        if (code !== 0) {
          logger.warn('worker-exec', 'spawn-failed', {
            worker: worker.name,
            exitCode: code,
            stderr_excerpt: (combinedError ?? '').slice(0, 1000),
            // B2 crash-class fields (RCA-detectors §1b): full stderr
            // (8KB-bounded — the excerpt cap hid the crash class behind the
            // same limit as genuinely huge outputs), spawn-to-exit duration,
            // and the child pid. log() scrubs every context string through
            // redactSecrets, so secrets never reach the row. stderr_excerpt
            // stays byte-compatible: the systemic D9 detector reads it.
            stderr: (combinedError ?? '').slice(0, 8000),
            spawnDurationMs: Date.now() - spawnedAtMs,
            childPid: child.pid ?? null,
            // WP-B: verified MCP-wrapper roots reaped on this natural close.
            ...reapedDescendantsField,
            // AI-472: crash rows carry the FULL stderr above (more than a
            // tail) — these add the exit context every close shares.
            ...exitContext,
          });
          // Alert on non-zero exit (suppressed during mid-failover when
          // suppressExitAlert is set, and when the caller cancelled the run —
          // a /stop-killed worker is a user action, not an outage worth paging).
          // A throwing predicate must not escape this close handler.
          let exitWasCancelled = false;
          try { exitWasCancelled = options.isCancelled?.() === true; } catch { /* page as normal */ }
          // agy Antigravity Google OAuth expiry (2026-09-27): exit-path auth
          // failures page under their own dedupKey so they read as re-auth,
          // not a generic exit, and do not collapse into per-resource noise.
          // Hoisted above the page gate (2026-09-28): the auto-relogin hook
          // below keys off it even when the alert itself is suppressed.
          const isAgyAuthExpired = /antigravity\.google(?:\/|%2F)oauth-callback/i.test(combinedError ?? '') && /authentication (required|timed out|failed or timed out)/i.test(combinedError ?? '');
          // Auto-relogin hook (spec plans/2026-09-28-agy-phone-reauth-SPEC.md
          // §2j): remediation is not a page — it fires outside the
          // suppress-alert gate, vetoed only by a caller-cancelled run.
          // Detached self-spawn + all unattended bounds live in the lib.
          if (isAgyAuthExpired && !exitWasCancelled) { void (async () => { const { maybeAutoRelogin } = await import('./lib/auth/auto-relogin.js'); await maybeAutoRelogin(worker.name); })().catch(err => logger.warn('worker-exec', 'auto-relogin hook failed', { error: err?.message ?? String(err) })); }
          if (!options.suppressExitAlert && !exitWasCancelled && !resultLingerKilled) {
            const resourceKey = options.resource ?? 'unknown';
            const exitBody = `Worker: ${worker.name}\nResource: ${resourceKey}\nExit code: ${code}\nError: ${(combinedError ?? '').slice(0, 500)}`;
            notifyUser(
              isAgyAuthExpired ? `Worker auth expired: ${worker.name}` : `Worker exited with code ${code}: ${worker.name}`,
              isAgyAuthExpired ? `Auth expired — a phone re-auth card may already be in the voice inbox; if not, run \`pa auth relogin --provider agy\` or sign in interactively (\`agy\` on this PC); dispatches fail over until then.\n${exitBody}` : exitBody,
              isAgyAuthExpired ? { dedupKey: `worker-auth-expired-${worker.name}`, severity: 'error' } : { dedupKey: `worker-exit-${worker.name}-${resourceKey}`, severity: 'error' },
            ).catch(err => logger.warn('worker-exec', 'notifyUser failed for exit alert', { error: err?.message ?? String(err) }));
          }
        } else {
          // B2: the success path was fully silent, so the crash class had no
          // healthy baseline to compare spawnDurationMs against. Debug level —
          // one row per successful worker run, low-noise. AI-472: clean exits
          // now also carry the shared exit context and a BOUNDED stderr tail —
          // a clean-exit code with kill-shaped stderr is itself a signal, and
          // before this row the success path captured no stderr at all.
          logger.debug('worker-exec', 'spawn-exited', {
            worker: worker.name,
            exitCode: code,
            spawnDurationMs: Date.now() - spawnedAtMs,
            childPid: child.pid ?? null,
            ...(stderr.length > 0 ? { stderrBytes: stderr.length, stderrTail: stderr.slice(-1000) } : {}),
            // WP-B: verified MCP-wrapper roots reaped on this natural close.
            ...reapedDescendantsField,
            ...exitContext,
          });
        }
        done({
          success: code === 0,
          output: stdout,
          error: combinedError,
          exitCode: code,
          sessionId: capturedSessionId,
          teePath,
          rateLimitTelemetry: lastCodexTelemetry,
        });

        // Post-run hook: append usage to ledger if available (best-effort, never breaks the dispatch)
        if (capturedUsage) {
          const usageRecord: UsageRecord = {
            ts: new Date().toISOString(),
            worker: worker.name,
            resource,
            tokensIn: capturedUsage.tokensIn,
            tokensOut: capturedUsage.tokensOut,
            tokensThinking: capturedUsage.tokensThinking,
            tokensCacheRead: capturedUsage.tokensCacheRead,
          };
          // Best-effort append — fire-and-forget, don't await
          appendUsage(usageRecord).catch(err => logger.warn('worker-exec', 'Failed to append usage record', { error: err?.message ?? String(err) }));
        }

        // Post-exit orphan sweep: fire-and-forget, does not block the result.
        // AI-328: verified survivors are REAPED, not just alerted on — done()
        // already removed the worker-pids registry entry, so the periodic
        // cleanupOrphanedWorkers reaper never learns about them; without the
        // kill here they persist (the bg-orphan alerts this produced were the
        // symptom). partitionVerifiedTreeMembers strips stale-PPID phantoms
        // and pid-reuse victims from the kill set — a survivor whose live
        // ancestry or creation time doesn't belong to this run's family is
        // skipped and only logged, never taskkilled.
        if (bgTaskMap.size > 0 && child.pid) {
          const workerPid = child.pid;
          const tracked = Array.from(bgTaskMap.keys());
          bgAreAlive(tracked).then(async alive => {
            const orphans = tracked.filter(pid => alive.get(pid));
            if (orphans.length === 0) return;
            // verified: partitioned OK → reaped. unverifiable: snapshot
            // missing/failed → never killed, but still alert-worthy (the
            // pre-AI-328 alert-only contract survives as the degraded path).
            let reaped: number[] = [];
            let foreign: number[] = [];
            let unverifiable = false;
            try {
              const snapshot = await bgGetSnapshot(true);
              if (snapshot.size > 0) {
                const part = partitionVerifiedTreeMembers(
                  orphans, workerPid, tracked, snapshot, tsStartMs - 5_000,
                );
                reaped = part.verified;
                foreign = part.foreign;
              } else {
                unverifiable = true;
              }
            } catch { unverifiable = true; }
            for (const pid of reaped) bgKillTree(pid);
            if (foreign.length > 0) {
              logger.info('worker-exec', 'orphan sweep skipped non-family survivors', {
                worker: worker.name, resource, pid: workerPid, skipped: foreign,
              });
            }
            // Alert on what was ours (reaped) or what we cannot rule out
            // (unverifiable). foreign-only survivors are not this worker's
            // mess — log-only above, no page.
            const reported = unverifiable ? orphans : reaped;
            if (reported.length > 0) {
              const tag = (pid: number) => reaped.includes(pid) ? 'reaped'
                : foreign.includes(pid) ? 'skipped: not verified as this worker\'s descendant'
                : 'unverifiable: no snapshot — left running';
              const lines = reported.map(pid => {
                const entry = bgTaskMap.get(pid);
                return `  PID ${pid} (${tag(pid)}): ${entry?.cmdline ?? '(unknown)'}`;
              });
              const body = `Worker: ${worker.name} (pid ${workerPid}) exited with ${orphans.length} descendant(s) still running — reaped ${reaped.length}, skipped ${foreign.length} non-family${unverifiable ? ', snapshot unavailable — nothing killed' : ''}:\n${lines.join('\n')}`;
              bgNotify(
                `bg-orphan: ${reported.length} orphaned descendant(s) of ${worker.name}`,
                body.slice(0, 3500),
                { dedupKey: `bg-orphan-${startedAt}-${workerPid}` },
              ).catch(err => logger.warn('worker-exec', 'bgNotify failed for bg-orphan alert', { error: err?.message ?? String(err) }));
            }
          }).catch(err => logger.warn('worker-exec', 'orphan sweep failed', { error: err?.message ?? String(err) }));
        }
      });
    });

    if (claimedCapTag !== undefined) {
      result.modelCapTag = claimedCapTag;
      // Re-raise half of the governor loop (spec S4: event-driven at run
      // close). Awaited (a ~ms state write) so it can never land after a
      // caller tears PA_HOME down; any governor error fails open.
      if (result.success) {
        try { await noteModelRunSuccess(claimedCapTag); } catch { /* governor fail-open */ }
      }
    }
    return result;
  } catch (err) {
    if (err instanceof WorkerStartDeadlineError) {
      logger.warn('worker-exec', 'worker start deadline exceeded', {
        resource, dispatchId, worker: worker.name, deadlineMs, lastStep,
        slotWaitMs: tSlot - tLock,
      });
      return { success: false, output: '', error: err.message, exitCode: -1, runId };
    }
    if (err instanceof FirstOutputDeadlineError) {
      logger.warn('worker-exec', 'worker first-output deadline exceeded', {
        resource, dispatchId, worker: worker.name, deadlineMs: firstOutputDeadlineMs,
        slotWaitMs: tSlot - tLock,
      });
      return { success: false, output: '', error: err.message, exitCode: -1, runId };
    }
    throw err;
  } finally {
    // Kill the start deadline timer if spawn never returned (breach path or
    // pre-spawn cancel); it's already cleared above on a successful spawn.
    // FIRST: the timer must not be able to fire while the rest of this
    // `finally` awaits (wp-dd3-verify F-4).
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (firstOutputDeadlineTimer) clearTimeout(firstOutputDeadlineTimer);
    unregisterLiveDispatch(liveDispatchId); // idempotent; covers a throw before done()
    // The arg-mode temp prompt file is removed on EVERY exit path: the normal
    // return, the pre-spawn cancel return, the start-deadline catch and a
    // thrown error. It used to be unlinked at the end of the `try` body, which
    // the two new WP-3 early exits bypassed — one leaked `pa-prompt-*.txt` per
    // cancelled/breached dispatch (wp-dd3-verify F-1). The 'args' onLate
    // handler still unlinks the file when the prompt write itself is abandoned
    // (that path leaves `promptFile` null — the write never resolved).
    if (promptFile) {
      try { await unlink(promptFile); } catch {}
    }
    // AI-255 B4: reservations a dispatched worker claimed (they carry
    // PA_WORKER_DISPATCH_ID via `pa claim`'s auto-fill) release on dispatch
    // settlement — claims must not outlive the work they guarded. Awaited
    // but .catch-swallowed: a ~10ms store write that can't fail the result,
    // and a fire-and-forget write would race callers tearing down PA_HOME.
    await releaseReservations({ dispatchId }).catch((err) =>
      logger.warn('worker-exec', 'reservation release by dispatchId failed', {
        dispatchId, error: err?.message ?? String(err),
      }));
    // Phase-1 awareness publication (§4.6, OQ4 option (a)): closes and folds
    // the dispatch window before the resource/slot locks release, so a
    // release inside the window still counts as coverage.
    if (editWindow) {
      await (_windowDeps?.closeWindow ?? closeWindow)(editWindow, {
        worker: worker.name,
        topic: parseBotResource(options.resource),
      }).catch(() => {});
    }
    if (modelClaim) {
      try { releaseModelSlot(modelClaim); } catch {}
    }
    if (cliClaim) {
      try { releaseModelSlot(cliClaim); } catch {}
    }
    await blackboard.releaseLock(resource, agentName, contextId);
    if (slotHandle !== 'disabled') {
      await blackboard.releaseLock(slotHandle.slot, agentName, slotHandle.ctx).catch(err => logger.warn('worker-exec', 'releaseLock failed for slot', { error: err?.message ?? String(err) }));
    }
  }
}

// ---------------------------------------------------------------------------
// Worker admission control (AI-096 item 3)
// ---------------------------------------------------------------------------

const SLOT_RETRY_MS = 5_000;
const ROUTING_SLOT_RETRY_MS = 250;

export function workerSlotCount(): number {
  const { ceiling, origin } = resolveCeiling();
  if (ceiling <= 0) return ceiling;
  return effectiveSlotCount(ceiling, origin);
}

export interface WorkerSlotHandle { slot: string; ctx: string }

/**
 * Acquire one of N machine-wide worker slots via the blackboard (cross-process).
 * Returns 'disabled' when PA_MAX_CONCURRENT_WORKERS <= 0 (no limiting), a
 * handle when a slot was acquired, or null when maxWaitMs elapsed with every
 * slot busy. Each acquisition uses a fresh contextId so same-PID concurrent
 * spawns (the bot) still exclude each other. opts.priority === 'routing' waits
 * at the 250ms cadence instead of the 5s normal one — for short-lived routing
 * dispatches only. The slot-scan bound re-reads the EFFECTIVE slot count at the
 * top of every pass, so a queue that outlives a cap change adopts it next pass.
 *
 * opts.admissionClass (dispatch-durability 2026-10-22, D8/WP-5): when set, the
 * pass is gated on MEASURED commit headroom BEFORE any slot is attempted. A
 * denied pass reports 'memory' to onRetry (the caller turns that into the
 * 'waiting-memory' phase) and never touches a slot — the dispatch has not
 * started, so it must not hold one. An unknown sample admits.
 */
export async function acquireWorkerSlot(
  agent: string,
  maxWaitMs: number,
  bb: Pick<typeof blackboard, 'acquireLock'> = blackboard,
  sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  onRetry?: (reason?: 'slot' | 'memory', detail?: { commitFreeMb: number; floorMb: number }) => Promise<void>,
  opts?: { priority?: 'routing' | 'normal'; admissionClass?: AdmissionClass },
): Promise<WorkerSlotHandle | 'disabled' | null> {
  // Hoisted disabled check: a cap <= 0 never enters the dynamic path. With
  // ceiling > 0 the dynamic effective is always >= 1, so it can never regress
  // to disabled mid-wait — the loop re-reads the effective count per pass.
  if (workerSlotCount() <= 0) return 'disabled';
  const ctx = randomUUID();
  const start = Date.now();
  const cadence = opts?.priority === 'routing' ? ROUTING_SLOT_RETRY_MS : SLOT_RETRY_MS;
  do {
    // Memory admission (D8): deny while commit headroom is below the class
    // floor. The wait is a REPORTED wait, not a slot wait — no slot is
    // attempted, so a denied dispatch never holds a worker slot.
    if (opts?.admissionClass) {
      const mem = memoryAdmission(opts.admissionClass);
      if (!mem.admit) {
        await onRetry?.('memory', { commitFreeMb: mem.commitFreeMb, floorMb: mem.floorMb });
        await sleepFn(cadence);
        continue;
      }
    }
    const n = workerSlotCount();
    for (let i = 0; i < n; i++) {
      const slot = `worker-slot-${i}`;
      // timeoutMs=0: exactly ONE acquisition attempt per slot and no retry
      // sleep. acquireLock's first pass always runs, and its 1 s retry sleep
      // fires only while budget remains, so a zero budget returns a busy
      // verdict at once. The old 50 ms budget paid the full 1 s sleep on
      // every busy slot: k busy slots ahead of the free one cost about k
      // seconds (audit-fix wave AF-01; 88 of 197 logged dispatches waited
      // 0.9 s or more).
      if (await bb.acquireLock(slot, agent, process.pid, 0, ctx)) return { slot, ctx };
    }
    if (onRetry) await onRetry('slot');
    await sleepFn(cadence);
  } while (Date.now() - start < maxWaitMs);
  return null;
}
