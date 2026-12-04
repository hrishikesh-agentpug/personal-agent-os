/**
 * routing-policy-cycle — the 5-minute tick that turns the operator's policy text
 * into checked routing settings (WP-RP14, SPEC §2.14).
 *
 * Five steps, in §2.14's order, and the order is the contract:
 *   1. `policy.enabled !== true` → `{touched: 0, detail: {skipped: 'disabled'}}`
 *   2. consume answered decision cards (the funnel's other end)
 *   3. a compile in flight: ingest its output, or retry once, or card T8
 *   4. policy text changed (or `forceCompile`) → write PT4 input, spawn, return;
 *      nothing changed → the DRIFT check against PT2's assertions
 *   5. validated output → stamp PT2 → split auto/tap → two grids → apply → cards
 *
 * Every effect is injectable, so the E2E can fake the LLM spawn and the card
 * transport while the splice, the parse, the grid, the apply and LK1 all run for
 * real against a temp config.
 *
 * LOCK SCOPE (§2.2 LK1, binding): an LK1 section wraps ONLY the PT3/PT5
 * read-modify-write. Card opening, answer reading, `completeDecisionTask`,
 * `deliverOperatorOutput`, the backlog spawn and the compile spawn all run
 * AFTER the section returns — `withTopicRegistryLock` refuses a nested section on
 * a different target, and the card transport may reach the topic registry's own
 * lock. CY9 proves it.
 *
 * NOT registered here: `MAINTENANCE_JOBS` is WP-RP18's file.
 */

import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'fs/promises';
import { join } from 'path';
import { parseConfigTextCapturingWarnings } from '../../../config.js';
import { paHome } from '../../../paths.js';
import type { ModelRouterPolicyConfig, PaConfig } from '../../../types.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';
import {
  completeDecisionTask,
  openDecisionCard,
  readDecisionAnswer,
  type OpenDecisionCardInput,
  type OpenDecisionCardResult,
} from '../../decision-card.js';
import { deliverOperatorOutput } from '../../operator-output.js';
import { repoRootFromModule } from '../../git-root.js';
import { profileRoot } from '../../roots.js';
import { applyPolicyDelta, readTargetPath, undoApply, type ApplyResult } from '../../model-router/policy/apply.js';
import { decideRoutingPolicy, type DecisionOutcome } from '../../model-router/policy/decide.js';
import {
  buildCompileInput,
  compileInputPath,
  compileOutputPath,
  compileProvenance,
  narrowAssertions,
  prepareProposal,
  readCompileOutput,
  readCompiledArtifact,
  spawnCompile,
  writeCompileInput,
  writeCompiledArtifact,
  type CompileInput,
  type CompileSpawnArgs,
} from '../../model-router/policy/compile.js';
import {
  ASK_PROMPT,
  KIND_CHOICES,
  T1,
  T2,
  T3,
  T4,
  T5,
  T6,
  T8,
  T_CLI,
  TB5,
  TB11,
  TB12,
  buildCardBody,
  choiceForLabel,
  describeOp,
  readPolicyFile,
  type DecisionKind,
  type PolicyFile,
} from '../../model-router/policy/text.js';
import { runPolicyGrid, type GridReport } from '../../model-router/policy/simulate.js';
import {
  targetsHash,
  validateCompileOutput,
  type CompileOutput,
  type CompiledArtifact,
  type DeltaOp,
} from '../../model-router/policy/artifact.js';
import { shippedOnlyProfiles, type MergedProfiles } from '../../model-router/profiles.js';
import {
  mutatePolicyState,
  newApplyId,
  newViolationId,
  policyDir,
  readApplyRecord,
  readPolicyState,
  snapshotsDir,
  withPolicyLock,
  writeApplyRecord,
  type ApplyRecord,
  type PolicyCard,
  type PolicyState,
} from '../../model-router/policy/store.js';

const MINUTE_MS = 60_000;
const DEFAULT_COMPILE_TIMEOUT_MINUTES = 30;
const SNAPSHOT_MAX_AGE_MS = 30 * 86_400_000;
const SKILL = 'routing-policy';
const BACKLOG_SECTION = 'features';
const BACKLOG_SESSION = 'routing-policy';
const MAX_BACKLOG_MARKERS = 50;
const MAX_CARDS = 100;

/** §2.2's `homeTopic` for a policy card. Resolved per call, never at import. */
function homeTopic(): string {
  return process.env.PA_ROUTING_POLICY_TOPIC ?? '0_0';
}

// ---------------------------------------------------------------------------
// The declared job (§2.14 row 1)
// ---------------------------------------------------------------------------

export const routingPolicyCycleJob: MaintenanceJob = {
  name: 'routing-policy-cycle',
  host: 'pa',
  everyMs: 5 * MINUTE_MS,
  description:
    "Routing policy cycle: compile the operator's policy text, check the result against the static grid, apply what may be applied and open one decision card for the rest.",
  destructive: true,
  shedWhenDegraded: true,
  targets: [
    {
      resolve: () => snapshotsDir(),
      match: /^ra-[0-9a-f]{12}\.yaml$/,
      maxAgeMs: SNAPSHOT_MAX_AGE_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence:
        'routing-policy apply snapshots, routing-policy-as-prose wave 2026-10-01 (AI-100): undo window 7 d + evidence 23 d',
      note: 'Selection is by apply record as well as mtime: a snapshot whose apply is still `pending-tap` is kept whatever its age, because the tap decision has not been made yet.',
    },
  ],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    const cycle = await runPolicyCycle(ctx, {});
    const pruned = await pruneSnapshots(ctx.now);
    return {
      touched: cycle.touched + pruned,
      detail: { ...(cycle.detail ?? {}), snapshots: { pruned } },
    };
  },
};

/**
 * PT6 retention. A snapshot is the pre-edit bytes of ONE apply; it is worth
 * keeping while that apply can still be undone (30 d is more than three times the
 * 7 d undo window) and no longer once the apply is decided. The one exception is
 * a `pending-tap` record: its operator decision is still outstanding, so its
 * evidence stays whatever its age.
 */
async function pruneSnapshots(nowMs: number): Promise<number> {
  const dir = snapshotsDir();
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => /^ra-[0-9a-f]{12}\.yaml$/.test(n));
  } catch {
    return 0;
  }
  let pruned = 0;
  for (const name of names) {
    const path = join(dir, name);
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(path)).mtimeMs;
    } catch {
      continue;
    }
    if (mtimeMs >= nowMs - SNAPSHOT_MAX_AGE_MS) continue;
    const rec = await readApplyRecord(name.replace(/\.yaml$/, ''));
    if (rec !== null && rec.status === 'pending-tap') continue;
    try {
      await rm(path, { force: true });
      pruned += 1;
    } catch {
      // A snapshot we cannot remove is retried next pass — never fatal here.
    }
  }
  return pruned;
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface CycleDeps {
  /** The parsed live config. */
  loadConfig?: () => Promise<PaConfig>;
  /** `config.yaml` as bytes — the splice needs the REAL text, never a re-serialised object. */
  readConfigRaw?: () => Promise<string>;
  /** PT1. */
  readPolicy?: (path: string) => Promise<PolicyFile>;
  /** PT4 input write / output read. */
  writeCompileInput?: (input: CompileInput) => Promise<void>;
  readCompileOutput?: (startedAtMs: number) => Promise<string | null>;
  /** The detached compile spawn. Returns the pid, or null when it failed. */
  spawn?: (args: CompileSpawnArgs) => Promise<number | null>;
  /** PT2 read/write. */
  readArtifact?: () => Promise<CompiledArtifact | null>;
  writeArtifact?: (artifact: CompiledArtifact) => Promise<void>;
  /** §2.6's grid — the real one by default. */
  grid?: typeof runPolicyGrid;
  /** §2.7's apply/undo, §2.8's decision function. */
  apply?: typeof applyPolicyDelta;
  undo?: typeof undoApply;
  decide?: typeof decideRoutingPolicy;
  /** The card transport + the decision ledger. */
  openCard?: typeof openDecisionCard;
  readAnswer?: typeof readDecisionAnswer;
  completeTask?: typeof completeDecisionTask;
  /** The card fallback door. */
  deliver?: typeof deliverOperatorOutput;
  /** `pa backlog add` for a piece of the policy settings cannot express. */
  backlogSpawn?: (args: string[]) => Promise<void>;
  /** Whether the repo carries a `backlog/` directory to file into. */
  repoHasBacklog?: () => boolean | Promise<boolean>;
  /** The merged profiles the compile roster and the grid read. */
  profiles?: () => MergedProfiles | Promise<MergedProfiles>;
  /** LK1. Every PT3/PT5 write goes through this seam. */
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** The clock. §1 F23: no `Date.now()` in new code — time comes from `ctx`. */
  clock?: () => number;
  /** §2.14's compile-timeout default when the config knob is absent. */
  compileTimeoutMinutes?: number;
}

interface Resolved {
  loadConfig: () => Promise<PaConfig>;
  readConfigRaw: () => Promise<string>;
  readPolicy: (path: string) => Promise<PolicyFile>;
  writeCompileInput: (input: CompileInput) => Promise<void>;
  readCompileOutput: (startedAtMs: number) => Promise<string | null>;
  spawn: (args: CompileSpawnArgs) => Promise<number | null>;
  readArtifact: () => Promise<CompiledArtifact | null>;
  writeArtifact: (artifact: CompiledArtifact) => Promise<void>;
  grid: typeof runPolicyGrid;
  apply: typeof applyPolicyDelta;
  undo: typeof undoApply;
  decide: typeof decideRoutingPolicy;
  openCard: typeof openDecisionCard;
  readAnswer: typeof readDecisionAnswer;
  completeTask: typeof completeDecisionTask;
  deliver: typeof deliverOperatorOutput;
  backlogSpawn: (args: string[]) => Promise<void>;
  repoHasBacklog: () => Promise<boolean>;
  profiles: () => Promise<MergedProfiles>;
  withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  nowMs: () => number;
  /** §2.14's compile timeout, resolved per tick from the config knob. */
  compileTimeoutMs(policy: ModelRouterPolicyConfig): number;
}

function configPath(): string {
  return join(paHome(), 'config.yaml');
}

async function readConfigRawDefault(): Promise<string> {
  return readFile(configPath(), 'utf8');
}

export async function repoHasBacklogDefault(): Promise<boolean> {
  try {
    return existsSync(join(await profileRoot(__filename), 'backlog'));
  } catch {
    return false;
  }
}

/** `pa backlog add` — the one filing this job makes. Detached like every other
 *  pa spawn, never under LK1. A filing that cannot start is retried: the marker
 *  is written only after the spawn returns. */
async function backlogAddSpawn(args: string[]): Promise<void> {
  try {
    const paJs = join(await repoRootFromModule(__filename), 'pa', 'dist', 'bin', 'pa.js');
    const child = spawn(process.execPath, [paJs, ...args], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {
    // Reported by the next tick's own attempt — never fatal here.
  }
}

function resolveDeps(ctx: MaintenanceJobContext, deps: CycleDeps): Resolved {
  const nowMs = deps.clock ?? (() => ctx.now);
  return {
    loadConfig:
      deps.loadConfig ??
      (async () => parseConfigTextCapturingWarnings(await readConfigRawDefault(), configPath()).config),
    readConfigRaw: deps.readConfigRaw ?? readConfigRawDefault,
    readPolicy: deps.readPolicy ?? readPolicyFile,
    writeCompileInput: deps.writeCompileInput ?? writeCompileInput,
    readCompileOutput: deps.readCompileOutput ?? readCompileOutput,
    spawn: deps.spawn ?? ((args) => spawnCompile(args)),
    readArtifact: deps.readArtifact ?? readCompiledArtifact,
    writeArtifact: deps.writeArtifact ?? writeCompiledArtifact,
    grid: deps.grid ?? runPolicyGrid,
    apply: deps.apply ?? applyPolicyDelta,
    undo: deps.undo ?? undoApply,
    decide: deps.decide ?? decideRoutingPolicy,
    openCard: deps.openCard ?? openDecisionCard,
    readAnswer: deps.readAnswer ?? readDecisionAnswer,
    completeTask: deps.completeTask ?? completeDecisionTask,
    deliver: deps.deliver ?? deliverOperatorOutput,
    backlogSpawn: deps.backlogSpawn ?? backlogAddSpawn,
    repoHasBacklog: async () => (deps.repoHasBacklog ? deps.repoHasBacklog() : repoHasBacklogDefault()),
    profiles: async () => (deps.profiles ? deps.profiles() : shippedOnlyProfiles()),
    withLock: deps.withLock ?? withPolicyLock,
    nowMs,
    compileTimeoutMs: (policy) =>
      (deps.compileTimeoutMinutes ?? policy.compile_timeout_minutes ?? DEFAULT_COMPILE_TIMEOUT_MINUTES) * MINUTE_MS,
  };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function policyPathOf(cfg: ModelRouterPolicyConfig): string {
  return cfg.path ?? join(paHome(), 'routing-policy.md');
}

/** The workers whose remaining allowance is unknowable because no plan limits
 *  them (R4-D5): `quota.source: estimate` with no `quota.plan`. */
function workersWithoutPlanLimits(cfg: PaConfig): string[] {
  const out: string[] = [];
  for (const w of cfg.workers ?? []) {
    const quota = w.quota;
    if (quota === undefined || quota.enabled === false) continue;
    if (quota.source !== 'estimate') continue;
    if (Array.isArray(quota.plan) && quota.plan.length > 0) continue;
    out.push(w.name);
  }
  return out;
}

function appendCard(state: PolicyState, card: PolicyCard): void {
  state.cards.push(card);
  if (state.cards.length > MAX_CARDS) state.cards = state.cards.slice(state.cards.length - MAX_CARDS);
}

/** One card, or the §2.8 fallback when the transport refuses. Both carry the same
 *  title and body; the fallback adds the CLI line, the only place a command
 *  appears in operator text. */
async function openOrDeliver(
  D: Resolved,
  input: Omit<OpenDecisionCardInput, 'skill' | 'homeTopic'>,
): Promise<OpenDecisionCardResult> {
  const full: OpenDecisionCardInput = { ...input, skill: SKILL, homeTopic: homeTopic() };
  let result: OpenDecisionCardResult;
  try {
    result = await D.openCard(full);
  } catch (err) {
    result = { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (result.ok) return result;
  try {
    await D.deliver({ subject: full.title, body: `${full.body}\n\n${T_CLI}` });
  } catch {
    // Nothing further can be done; the decision, if any, already landed.
  }
  return result;
}

// ---------------------------------------------------------------------------
// Step 2 — consume answered cards
// ---------------------------------------------------------------------------

async function consumeAnswers(D: Resolved): Promise<{ count: number; detail: Record<string, unknown> }> {
  const state = await readPolicyState();
  const pending = state.cards.filter((c) => c.status === 'pending' && c.requestId && c.taskId && c.tenantId);
  const choices: string[] = [];
  let touched = 0;
  for (const card of pending) {
    const ref = {
      tenantId: card.tenantId as string,
      taskId: card.taskId as string,
      requestId: card.requestId as string,
    };
    let answer: Awaited<ReturnType<typeof readDecisionAnswer>>;
    try {
      answer = await D.readAnswer(ref);
    } catch {
      continue;
    }
    if (answer.status === 'pending') continue;
    touched += 1;

    if (answer.status === 'answered') {
      // §2.8: the LABEL is the only string that acts; anything else is `later`.
      const choice = choiceForLabel(answer.value);
      let outcome: DecisionOutcome;
      try {
        outcome = await D.decide({ kind: card.kind, key: card.key, choice, via: 'pwa' });
      } catch (err) {
        outcome = {
          status: 'failed',
          text: `That could not be done (${err instanceof Error ? err.message : String(err)}).`,
        };
      }
      // NOT under LK1: the completion is a python subprocess.
      try {
        await D.completeTask({ tenantId: ref.tenantId, taskId: ref.taskId }, outcome.text, outcome.text);
      } catch {
        // The decision already landed; a missing completion is a delivery problem.
      }
      choices.push(`${card.kind}:${choice}`);
      if (outcome.card !== undefined) await openFollowUp(D, outcome.card);
      await closeCard(D, card.requestId);
      continue;
    }

    // `closed` — the ask was cancelled, expired or unreadable. Nothing to decide.
    choices.push(`${card.kind}:closed`);
    await closeCard(D, card.requestId);
  }
  const detail: Record<string, unknown> = { decided: choices[0] };
  if (choices.length > 1) detail.decidedAll = choices;
  return { count: touched, detail };
}

/**
 * The follow-up a refusal asks for. A drift refusal is the T6 card's whole reason
 * to exist — it carries the Undo anyway / Keep / Later choices, so the operator's
 * answer routes back through `decideRoutingPolicy` as an `undo-drift` decision.
 * Everything else is a T4 notice: there is nothing to answer, only to know.
 */
async function openFollowUp(
  D: Resolved,
  card: NonNullable<DecisionOutcome['card']>,
): Promise<void> {
  const drift = card.kind === 'undo-drift';
  const title = drift ? T6 : T4;
  // §12 amendment (2026-10-05): the T4 notice here is the TAP-DRIFT path — the
  // settings moved after the compile, so nothing failed to compile and TB11
  // would lie. The compile-failure T4 sites keep TB11.
  const body = drift
    ? TB11.replace('<plain reason>', card.detail ?? 'the settings moved')
    : TB12;
  const openedAt = new Date(D.nowMs()).toISOString();
  const input: Omit<OpenDecisionCardInput, 'skill' | 'homeTopic'> = {
    title,
    short: title,
    body,
    ...(drift ? { ask: { prompt: ASK_PROMPT, options: [...KIND_CHOICES['undo-drift']] } } : {}),
    requestText: `${title}: ${card.detail ?? 'the settings moved'}`,
  };
  const res = await openOrDeliver(D, input);
  if (!drift || !res.ok || res.requestId === undefined || res.taskId === undefined) return;
  await D.withLock(() =>
    mutatePolicyState((s) => {
      appendCard(s, {
        kind: 'undo-drift',
        key: card.key,
        requestId: res.requestId as string,
        taskId: res.taskId as string,
        tenantId: res.tenantId ?? null,
        conversationId: res.conversationId ?? null,
        openedAt,
        status: 'pending',
      });
    }),
  );
}

async function closeCard(D: Resolved, requestId: string | null): Promise<void> {
  if (requestId === null) return;
  await D.withLock(() =>
    mutatePolicyState((state) => {
      const card = state.cards.find((c) => c.requestId === requestId);
      if (card !== undefined) card.status = 'closed';
    }),
  );
}

// ---------------------------------------------------------------------------
// Step 4 — the compile spawn
// ---------------------------------------------------------------------------

async function startCompile(
  D: Resolved,
  args: { cfg: PaConfig; policyCfg: ModelRouterPolicyConfig; policy: PolicyFile; attempt: 1 | 2 },
): Promise<number | null> {
  const input = buildCompileInput(args.cfg, args.policy.normalized, await D.profiles());
  // PT4 input FIRST: the child may finish before this tick returns.
  await D.writeCompileInput(input);
  const pid = await D.spawn({
    input: compileInputPath(),
    output: compileOutputPath(),
    ...(args.policyCfg.compile_worker === undefined ? {} : { worker: args.policyCfg.compile_worker }),
  });
  const startedAt = new Date(D.nowMs()).toISOString();
  const targets = targetsHash(args.cfg);
  await D.withLock(() =>
    mutatePolicyState((state) => {
      state.compile = { startedAt, pid, policyHash: args.policy.hash, targetsHash: targets, attempt: args.attempt };
      state.forceCompile = false;
    }),
  );
  return pid;
}

// ---------------------------------------------------------------------------
// Step 5 — ingest a validated compile output
// ---------------------------------------------------------------------------

interface IngestArgs {
  cfg: PaConfig;
  policyCfg: ModelRouterPolicyConfig;
  policy: PolicyFile;
  compile: NonNullable<PolicyState['compile']>;
  raw: string;
  touched: number;
}

async function ingest(D: Resolved, args: IngestArgs): Promise<MaintenanceJobResult> {
  const { cfg, policyCfg, compile, raw } = args;
  const nowMs = D.nowMs();
  const validated = validateCompileOutput(raw, {
    policyText: args.policy.normalized,
    current: cfg,
  });
  if (!validated.ok) return rejectCompile(D, args, validated.detail, validated.code);
  const out = validated.out;

  const currentRaw = await D.readConfigRaw();
  const prepared = prepareProposal(currentRaw, out, cfg, { policy: policyCfg });
  if (!prepared.ok) return rejectCompile(D, args, prepared.detail, prepared.code);

  const provenance = await compileProvenance().catch(() => ({ worker: null }));
  const artifact: CompiledArtifact = {
    schemaVersion: 1,
    policyHash: compile.policyHash,
    targetsHash: compile.targetsHash,
    compiledAt: new Date(nowMs).toISOString(),
    worker: provenance.worker,
    model: null,
    understanding: out.understanding,
    delta: out.delta,
    assertions: out.assertions,
    unexpressible: out.unexpressible,
    dropsLegacyPeak: out.dropsLegacyPeak,
  };
  await D.writeArtifact(artifact);

  const assertions = narrowAssertions(out);
  const assertionTexts = new Map(out.assertions.map((a) => [a.id, a.text]));
  const profiles = await D.profiles();
  const gridBase = {
    current: cfg,
    assertions,
    policyText: args.policy.normalized,
    dropsLegacyPeak: out.dropsLegacyPeak,
    profiles,
    nowMs: () => D.nowMs(),
  };
  const full = await D.grid({ ...gridBase, proposed: prepared.proposedFull });

  if (!full.passed) {
    // §2.14 step 5: the full proposal failing means NOTHING is applied.
    const failed = [...new Set(full.failed.map((f) => f.assertionId))];
    const body = buildCardBody({
      understanding: out.understanding,
      checks: {
        total: assertions.length,
        situations: full.cells,
        failed: failed.length,
        ...(failed[0] !== undefined ? { firstFailedText: assertionTexts.get(failed[0]) ?? failed[0] } : {}),
      },
      unexpressible: out.unexpressible.map((u) => u.text),
    });
    await finishCompile(D, compile.policyHash, { expectedHash: targetsHash(cfg) });
    await supersedePendingTaps(D);
    await openOrDeliver(D, {
      title: T4,
      short: T4,
      body:
        body === ''
          ? TB5
              .replace('<F>', String(failed.length))
              .replace('<A>', String(assertions.length))
              .replace('<assertion text>', failed[0] ?? 'a rule of yours')
          : body,
      requestText: `Routing policy could not be applied: ${failed.join(', ') || 'a rule of yours did not hold'}.`,
    });
    return { touched: args.touched, detail: { apply: 'refused', reason: 'grid', failed: failed.length } };
  }

  // `P_auto`'s A0 (a0b + unresolvable) gates the automatic part. When it fails,
  // the auto ops are DEMOTED to the tap set — §2.14 step 5: "hard failures on
  // P_auto that pass on P_full are 'waiting on your tap'".
  let auto = prepared.autoOps;
  let tap = prepared.tapOps;
  if (auto.length > 0) {
    const autoReport = await D.grid({ ...gridBase, proposed: prepared.proposedAuto });
    if (!autoReport.passed || autoReport.a0b !== undefined || autoReport.unresolvable.length > 0) {
      tap = [...auto, ...tap];
      auto = [];
    }
  }

  let record: ApplyResult | undefined;
  if (auto.length > 0) {
    // The AUTO part is an ordinary initial apply: RP12's `applyPolicyDelta`
    // refuses to carry a pending tap set on the same call (its `tapOps !== undefined`
    // branch is the TAP apply, which takes its drift base from the pending record,
    // so there is nothing to take it from yet), so the waiting ops get their own
    // PT5 record below. Two records, one compile — reported as a cross-WP gap.
    record = await D.apply({
      ops: auto,
      compiledTargetsHash: compile.targetsHash,
      policyHash: compile.policyHash,
    });
  }

  if (record !== undefined && record.status === 'refused') {
    // §2.7 step 2: a refusal (drift above all) recompiles on the next tick.
    await D.withLock(() =>
      mutatePolicyState((state) => {
        state.compile = null;
        state.lastCompiledPolicyHash = compile.policyHash;
        state.forceCompile = true;
      }),
    );
    await openOrDeliver(D, {
      title: T4,
      short: T4,
      body: TB11.replace('<plain reason>', `the settings moved (${record.reason ?? 'refused'})`),
      requestText: `Routing policy could not be applied: ${record.reason ?? 'refused'}.`,
    });
    return { touched: args.touched, detail: { apply: 'refused', reason: record.reason ?? 'refused' } };
  }

  // No ops at all (an empty delta, or every op demoted and none waiting): stamp
  // the expected hash so the drift check stays quiet. Applying zero ops would
  // write a record and rewrite config.yaml with identical bytes.
  await finishCompile(D, compile.policyHash, record === undefined ? { expectedHash: targetsHash(cfg) } : {});
  // §2.14 step 5's last clause is UNCONDITIONAL: every older pending `tap` record
  // is superseded once a new compile has been stamped, whatever this compile
  // applied. Gating it on `record === undefined` left the CY1 case (auto applied
  // + tap waiting) able to leave the PREVIOUS compile's pending record decidable
  // — a card the operator can still answer, whose delta is one compile stale.
  // Runs before `openOutcomeCards`, which is what writes THIS compile's record.
  await supersedePendingTaps(D);

  await fileBacklogFragment(D, args.policy, out.unexpressible.map((u) => u.text));
  await openOutcomeCards(D, {
    cfg,
    out,
    assertionCount: assertions.length,
    full,
    autoOps: auto,
    tapOps: tap,
    record,
    nowMs,
  });
  return {
    touched: args.touched + 1,
    detail: {
      apply: record?.status ?? 'nothing',
      autoOps: auto.length,
      tapOps: tap.length,
      cells: full.cells,
      unexpressible: out.unexpressible.length,
    },
  };
}

/** Clear the in-flight compile and mark this policy text compiled. `expectedHash`
 *  is passed in (not recomputed) because it is the CALLER's parsed config: the
 *  only tick that needs it is the one that applied nothing. */
async function finishCompile(
  D: Resolved,
  policyHash: string,
  opts: { expectedHash?: string } = {},
): Promise<void> {
  await D.withLock(() =>
    mutatePolicyState((state) => {
      state.compile = null;
      state.lastCompiledPolicyHash = policyHash;
      if (opts.expectedHash !== undefined) state.expectedTargetsHash = opts.expectedHash;
    }),
  );
}

/**
 * The CompileReject branch (§12 R3-04, binding). Write NOTHING; mark the policy
 * hash compiled and clear `compile` so the SAME text never recompiles — which is
 * what stops §2.14 step 4 from running a 5-minute loop against a compile the
 * policy can never satisfy. `forceCompile` is deliberately NOT set: only a change
 * to the policy text may start a new compile.
 */
async function rejectCompile(
  D: Resolved,
  args: IngestArgs,
  detail: string,
  code: string,
): Promise<MaintenanceJobResult> {
  await finishCompile(D, args.compile.policyHash);
  await supersedePendingTaps(D);
  await openOrDeliver(D, {
    title: T4,
    short: T4,
    // A compile reject renders its plain reason, never a JSON blob.
    body: TB11.replace('<plain reason>', detail),
    requestText: `Routing policy could not be turned into settings: ${detail}`,
  });
  return { touched: args.touched, detail: { compile: 'rejected', code } };
}

/** Older pending `tap` records are `superseded` — §2.14 step 5's last clause. */
async function supersedePendingTaps(D: Resolved): Promise<void> {
  let names: string[];
  try {
    names = (await readdir(join(policyDir(), 'applies'))).filter((n) => n.endsWith('.json'));
  } catch {
    return;
  }
  for (const name of names) {
    const rec = await readApplyRecord(name.replace(/\.json$/, ''));
    if (rec === null) continue;
    if (rec.status !== 'pending-tap' && rec.status !== 'partially-applied') continue;
    await D.withLock(async () => {
      await writeApplyRecord({ ...rec, status: 'superseded' });
    });
  }
}

/** §2.14 step 5's backlog filing — ONE spawn per policy hash. */
async function fileBacklogFragment(D: Resolved, policy: PolicyFile, lines: readonly string[]): Promise<void> {
  if (lines.length === 0) return;
  const state = await readPolicyState();
  if (state.backlogFiledFor.includes(policy.hash)) return;
  if (!(await D.repoHasBacklog())) return;
  const bodyFile = join(paHome(), 'routing-policy', `unexpressible-${policy.hash.slice(0, 12)}.md`);
  await mkdir(join(paHome(), 'routing-policy'), { recursive: true });
  await writeFile(bodyFile, `${lines.map((l) => `- ${l}`).join('\n')}\n`, 'utf8');
  await D.backlogSpawn([
    'backlog',
    'add',
    '--section',
    BACKLOG_SECTION,
    '--title',
    `Routing policy: ${policy.normalized.slice(0, 60).trim()}`,
    '--body-file',
    bodyFile,
    '--session',
    BACKLOG_SESSION,
  ]);
  await D.withLock(() =>
    mutatePolicyState((s) => {
      s.backlogFiledFor.push(policy.hash);
      if (s.backlogFiledFor.length > MAX_BACKLOG_MARKERS) {
        s.backlogFiledFor = s.backlogFiledFor.slice(s.backlogFiledFor.length - MAX_BACKLOG_MARKERS);
      }
    }),
  );
}

// ---------------------------------------------------------------------------
// Step 5 — the cards
// ---------------------------------------------------------------------------

async function openOutcomeCards(
  D: Resolved,
  args: {
    cfg: PaConfig;
    out: CompileOutput;
    assertionCount: number;
    full: GridReport;
    autoOps: DeltaOp[];
    tapOps: DeltaOp[];
    record: ApplyResult | undefined;
    nowMs: number;
  },
): Promise<void> {
  const { cfg, out, full, autoOps, tapOps, record } = args;
  const state = await readPolicyState();
  const nameOf = (w: string): string | undefined => {
    const row = (cfg.model_router?.table ?? []).find((r) => (r as unknown as { worker: string }).worker === w);
    const model = (row as unknown as { model?: unknown } | undefined)?.model;
    return typeof model === 'string' ? model : undefined;
  };
  const recordId = record?.record?.id;

  // R4-D5: ask about the plan limits ONCE, the first time a card is opened.
  let planAsk: { workers: string[] } | undefined;
  if (state.planAskShownFor.length === 0) {
    const unknown = workersWithoutPlanLimits(cfg);
    if (unknown.length > 0) {
      planAsk = { workers: unknown };
      await D.withLock(() =>
        mutatePolicyState((s) => {
          s.planAskShownFor = unknown;
        }),
      );
    }
  }

  const appliedOps: DeltaOp[] =
    record?.record !== undefined
      ? record.record.ops
          .filter((o) => o.applied)
          .map((o) =>
            o.after.present
              ? { op: 'set' as const, path: o.path, value: o.after.value }
              : { op: 'remove' as const, path: o.path },
          )
      : autoOps;
  const appliedSentences = appliedOps.map((op) => describeOp(op, cfg, nameOf));
  const tapSentences = tapOps.map((op) => describeOp(op, cfg, nameOf));

  // The waiting ops live in their own PT5 record, so the T3 card's key is that
  // record's id and a tap Apply looks up exactly the ops it is answering.
  const tapId = tapOps.length > 0 ? await writePendingTapRecord(D, { cfg, tapOps, record, nowMs: args.nowMs }) : undefined;

  const body = buildCardBody({
    understanding: out.understanding,
    applied: appliedSentences,
    tap: tapSentences,
    checks: { total: args.assertionCount, situations: full.cells, failed: 0 },
    unexpressible: out.unexpressible.map((u) => u.text),
    ...(planAsk === undefined ? {} : { planAsk }),
  });

  const openedAt = new Date(args.nowMs).toISOString();
  const ask = async (title: string, kind: DecisionKind, key: string, requestText: string): Promise<void> => {
    const res = await openOrDeliver(D, {
      title,
      short: title,
      body,
      ask: { prompt: ASK_PROMPT, options: [...KIND_CHOICES[kind]] },
      requestText,
    });
    if (!res.ok || res.requestId === undefined || res.taskId === undefined) return;
    await D.withLock(() =>
      mutatePolicyState((s) => {
        appendCard(s, {
          kind,
          key,
          requestId: res.requestId as string,
          taskId: res.taskId as string,
          tenantId: res.tenantId ?? null,
          conversationId: res.conversationId ?? null,
          openedAt,
          status: 'pending',
        });
      }),
    );
  };

  const appliedSomething = appliedSentences.length > 0 && recordId !== undefined;
  if (appliedSomething) {
    // §2.14 step 5: T1 carries the change that landed; when tap ops also exist a
    // SECOND card carries them. Both bodies are the same, so "what changed" and
    // "what is waiting" read the same on either card.
    await ask(T1, 'applied', recordId, 'Routing policy applied. Keep it, undo it, or decide later.');
  }
  if (tapId !== undefined) {
    await ask(T3, 'tap', tapId, 'Routing policy needs a tap. Apply it, discard it, or decide later.');
  }
  if (!appliedSomething && tapOps.length === 0) {
    // Nothing landed and nothing waits: the T2 notice.
    await openOrDeliver(D, { title: T2, short: T2, body, requestText: 'Routing policy: nothing to change.' });
  }
}

/**
 * The PT5 record for the ops that are WAITING for a tap. Its `preTargetsHash` is
 * the hash of the config as the auto part left it, which is the drift base
 * `applyPolicyDelta` and `decideRoutingPolicy` both read when the tap is applied.
 * `snapshot` names a path that was never written: this record changed nothing, so
 * there are no pre-edit bytes to restore — the emergency `--force-snapshot` path
 * refuses it rather than restoring another apply's file.
 */
async function writePendingTapRecord(
  D: Resolved,
  args: { cfg: PaConfig; tapOps: DeltaOp[]; record: ApplyResult | undefined; nowMs: number },
): Promise<string> {
  const id = newApplyId();
  const base = args.record?.record?.postTargetsHash ?? targetsHash(args.cfg);
  const rec: ApplyRecord = {
    schemaVersion: 1,
    id,
    at: new Date(args.nowMs).toISOString(),
    policyHash: args.record?.record?.policyHash ?? '',
    compiledTargetsHash: args.record?.record?.compiledTargetsHash ?? '',
    preTargetsHash: base,
    postTargetsHash: null,
    ops: args.tapOps.map((op) => {
      const before = readTargetPath(args.cfg, op.path);
      return {
        path: op.path,
        tap: true,
        applied: false,
        before: before === undefined ? { present: false } : { present: true, value: before },
        after: op.op === 'set' ? { present: true, value: op.value } : { present: false },
      };
    }),
    snapshot: `snapshots/${id}.yaml`,
    cardKind: 'tap',
    status: 'pending-tap',
  };
  await D.withLock(async () => {
    await writeApplyRecord(rec);
  });
  return id;
}

// ---------------------------------------------------------------------------
// The drift check (§2.14 step 4, second clause)
// ---------------------------------------------------------------------------

async function driftCheck(
  D: Resolved,
  args: { policy: PolicyFile; state: PolicyState; touched: number; extra?: Record<string, unknown> },
): Promise<MaintenanceJobResult> {
  const { policy, state } = args;
  const extra = args.extra ?? {};
  let current: PaConfig;
  try {
    current = parseConfigTextCapturingWarnings(await D.readConfigRaw(), 'routing-policy/config.yaml').config;
  } catch (err) {
    return { touched: args.touched, detail: { drift: `config-unreadable: ${(err as Error).message}` } };
  }
  const currentHash = targetsHash(current);
  if (currentHash === state.expectedTargetsHash) {
    return { touched: args.touched, detail: { policy: 'unchanged', ...extra } };
  }
  const artifact = await D.readArtifact();
  if (artifact === null) {
    await D.withLock(() =>
      mutatePolicyState((s) => {
        s.expectedTargetsHash = currentHash;
      }),
    );
    return { touched: args.touched, detail: { drift: 'no-artifact', ...extra } };
  }
  const report = await D.grid({
    proposed: current,
    current,
    assertions: narrowAssertions({
      understanding: artifact.understanding,
      delta: artifact.delta,
      assertions: artifact.assertions,
      unexpressible: artifact.unexpressible,
      dropsLegacyPeak: artifact.dropsLegacyPeak,
    }),
    policyText: policy.normalized,
    dropsLegacyPeak: artifact.dropsLegacyPeak,
    profiles: await D.profiles(),
    nowMs: () => D.nowMs(),
  });
  if (report.passed) {
    // The operator's edit agrees with their own rules: accept it silently. The
    // job NEVER re-applies.
    await D.withLock(() =>
      mutatePolicyState((s) => {
        s.expectedTargetsHash = currentHash;
      }),
    );
    return { touched: args.touched, detail: { drift: 'accepted', ...extra } };
  }
  if (state.lastDriftCardForTargetsHash === currentHash) {
    return { touched: args.touched, detail: { drift: 'already-carded', ...extra } };
  }
  const assertionIds = [...new Set(report.failed.map((f) => f.assertionId))];
  const texts = new Map(artifact.assertions.map((a) => [a.id, a.text]));
  const body = buildCardBody({
    checks: {
      total: assertionIds.length,
      situations: report.cells,
      failed: report.failed.length,
      ...(assertionIds[0] !== undefined ? { firstFailedText: texts.get(assertionIds[0]) ?? assertionIds[0] } : {}),
    },
  });
  const openedAt = new Date(D.nowMs()).toISOString();
  const key = newViolationId();
  const res = await openOrDeliver(D, {
    title: T5,
    short: T5,
    body,
    ask: { prompt: ASK_PROMPT, options: [...KIND_CHOICES.violation] },
    requestText: `Routing policy check found a problem: ${assertionIds.join(', ')}.`,
  });
  await D.withLock(() =>
    mutatePolicyState((s) => {
      s.lastDriftCardForTargetsHash = currentHash;
      if (res.ok && res.requestId !== undefined && res.taskId !== undefined) {
        appendCard(s, {
          kind: 'violation',
          key,
          requestId: res.requestId,
          taskId: res.taskId,
          tenantId: res.tenantId ?? null,
          conversationId: res.conversationId ?? null,
          openedAt,
          status: 'pending',
          assertionIds,
        });
      }
    }),
  );
  return { touched: args.touched + 1, detail: { drift: 'violation', failed: report.failed.length, ...extra } };
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

export async function runPolicyCycle(
  ctx: MaintenanceJobContext,
  deps: CycleDeps = {},
): Promise<MaintenanceJobResult> {
  const D = resolveDeps(ctx, deps);

  // --- step 1 --------------------------------------------------------------
  let cfg: PaConfig;
  try {
    cfg = await D.loadConfig();
  } catch (err) {
    return { touched: 0, detail: { skipped: 'config-unreadable', error: (err as Error).message } };
  }
  const policyCfg = cfg.model_router?.policy;
  if (policyCfg?.enabled !== true) return { touched: 0, detail: { skipped: 'disabled' } };

  // --- step 2 --------------------------------------------------------------
  const decided = await consumeAnswers(D);

  const policy = await D.readPolicy(policyPathOf(policyCfg));
  const state = await readPolicyState();
  const touched = decided.count;

  // --- step 3 --------------------------------------------------------------
  if (state.compile !== null) {
    const compile = state.compile;
    const raw = await D.readCompileOutput(Date.parse(compile.startedAt));
    if (raw !== null) return ingest(D, { cfg, policyCfg, policy, compile, raw, touched });
    if (D.nowMs() - Date.parse(compile.startedAt) > D.compileTimeoutMs(policyCfg)) {
      if (compile.attempt === 1) {
        // One second attempt, then T8. The freshness grace is authoritative for
        // this restart too (§12 R3-07).
        const pid = await startCompile(D, { cfg, policyCfg, policy, attempt: 2 });
        return { touched, detail: { compile: 'retry', pid: pid ?? null, ...decided.detail } };
      }
      await openOrDeliver(D, {
        title: T8,
        short: T8,
        body: TB11.replace('<plain reason>', 'the compile did not finish in time'),
        requestText: 'Routing policy could not be read: the compile did not finish in time.',
      });
      await D.withLock(() =>
        mutatePolicyState((s) => {
          s.compile = null;
        }),
      );
      return { touched, detail: { compile: 'timeout', ...decided.detail } };
    }
    return { touched, detail: { compile: 'in-flight', attempt: compile.attempt } };
  }

  // --- step 4 --------------------------------------------------------------
  if (policy.normalized === '') {
    // §2.3: an absent or whitespace-only body is no policy — nothing compiles and
    // nothing changes.
    return { touched, detail: { policy: 'empty', ...decided.detail } };
  }
  if (policy.hash !== state.lastCompiledPolicyHash || state.forceCompile === true) {
    const pid = await startCompile(D, { cfg, policyCfg, policy, attempt: 1 });
    return { touched, detail: { compile: 'spawned', pid: pid ?? null, ...decided.detail } };
  }
  return driftCheck(D, { policy, state, touched, extra: decided.detail });
}

export type { CompileInput, CompileSpawnArgs };
