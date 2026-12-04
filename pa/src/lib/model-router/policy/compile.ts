/**
 * policy/compile — the compile hand-off: the input the skill reads, the detached
 * spawn that runs it, the freshness rule on its output, and the proposal check
 * that stands between a compile and a write (WP-RP14).
 *
 * Four jobs:
 *  1. `buildCompileInput` — §2.15's JSON, with the policy text redacted (it is
 *     operator prose that may quote a token; §2.3 egress) and the §2.4/§2.5
 *     tables rendered as TEXT so the compiler never has to guess a target.
 *  2. `spawnCompile` / `readCompileOutput` — the detached `pa run
 *     routing-policy-compile` and the ONE freshness rule (§12 R3-07): an output
 *     file older than `startedAt − COMPILE_SPAWN_GRACE_MS` belongs to a previous
 *     compile and is ignored. A bare "newer than startedAt" would discard a
 *     valid output on a coarse filesystem clock and recompile forever.
 *  3. `compileProvenance` — F27, the worker the compile actually ran on.
 *  4. `prepareProposal` — §2.4's `value` reject, the one rule `validateCompileOutput`
 *     cannot decide: it splices the delta into the CURRENT text and parses the
 *     result with `parseConfigTextCapturingWarnings`, so a value the parser would
 *     drop is caught here and again on apply.
 */

import { spawn } from 'child_process';
import { mkdir, readFile, stat } from 'fs/promises';
import { dirname, join } from 'path';
import { logsDir, paHome } from '../../../paths.js';
import { parseConfigTextCapturingWarnings } from '../../../config.js';
import type { ModelRouterEffortProjection, ModelRouterPolicyConfig, PaConfig } from '../../../types.js';
import { repoRootFromModule } from '../../git-root.js';
import { redactSecrets } from '../../redact.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { type MergedProfiles } from '../profiles.js';
import { ASSERTION_KINDS, validateAssertion, type Assertion } from './assert.js';
import {
  DEFAULT_TAP_REQUIRED,
  WHITELIST,
  isTapRequired,
  targetsObject,
  targetsHash,
  type CompileOutput,
  type CompiledArtifact,
  type DeltaOp,
} from './artifact.js';
import { spliceConfigText, SpliceError } from './yaml-splice.js';

/** §2.15 — the skill the cycle spawns. */
export const COMPILE_SKILL = 'routing-policy-compile';

/** §2.18 — the freshness grace. An output older than `startedAt − grace` is
 *  from a previous compile; anything newer belongs to THIS one. */
export const COMPILE_SPAWN_GRACE_MS = 10_000;

// ---------------------------------------------------------------------------
// §2.2 PT2 / PT4 — the paths, resolved at RUN time
// ---------------------------------------------------------------------------

/** PT2 — the stamped artifact. */
export function compiledArtifactPath(): string {
  return join(paHome(), 'routing-policy-compiled.json');
}

/** PT4 — the input the compile skill reads. */
export function compileInputPath(): string {
  return join(paHome(), 'routing-policy', 'compile-input.json');
}

/** PT4 — the output the compile skill writes. */
export function compileOutputPath(): string {
  return join(paHome(), 'routing-policy', 'compile-output.json');
}

// ---------------------------------------------------------------------------
// The prompt-side text (§2.15)
// ---------------------------------------------------------------------------

const WHITELIST_TEXT = [
  'Only these paths may be changed, each as a whole value:',
  ...WHITELIST.map(
    (e) => `- ${e.re.source}  (tap class: ${e.cls}${e.removable ? ', removable' : ', not removable'})`,
  ),
].join('\n');

const ASSERTION_KINDS_TEXT = [
  'Assertion kinds (id / kind / params / text / strength):',
  "- never-dispatch { worker, when } — hard — violated when the worker is chosen or is anywhere in the chain inside `when`",
  "- try-last { worker, when } — hard — violated when the worker is in the chain with a later chain worker that is not demoted",
  '- serve-with { tier, score_min, score_max, workers[] } — hard — violated when a worker outside `workers` serves that tier and score band',
  '- effort-cap { worker, max_effort } — hard — violated when the chosen worker is asked for more effort than max_effort (minimal < low < medium < high < xhigh < max)',
  '- min-headroom { worker, floor } — hard — violated when the chosen worker has less allowance left than floor and a healthy alternative exists',
  '- prefer { worker, over, tiers?, score_min?, score_max?, when } — soft — violated when `over` is ranked ahead of `worker` on a fresh resolve',
  'A window is "always" or { days: 0-6, start_hour: 0-23, end_hour: 1-24 exclusive } in UTC.',
  'id must match /^[a-z0-9-]{1,40}$/, must be unique, and may not be A0 (A0a/A0b are built in).',
].join('\n');

const MAPPING_TEXT = [
  'How sentences map:',
  '"never use X [when]" becomes a ban rule (tap-required) plus a never-dispatch assertion.',
  '"X only off-peak / try X last [when]" becomes a demote rule plus a try-last assertion.',
  '"prefer Y [for quick asks]" becomes table order and/or a scoring.prefer entry plus a prefer assertion.',
  '"keep N % of my X quota" becomes scoring.min_headroom.X = N/100 plus a min-headroom assertion.',
  '"never more than <effort> on X" becomes effort_projection.X plus an effort-cap assertion.',
  "per-request state (\"when I have five minutes\") goes to unexpressible with reason per-request.",
].join('\n');

// ---------------------------------------------------------------------------
// buildCompileInput
// ---------------------------------------------------------------------------

export interface CompileInput {
  policyText: string;
  currentTargets: Record<string, unknown>;
  workers: Array<{
    name: string;
    manual_only?: boolean;
    priority?: number;
    inTable: boolean;
    /** §2.15 pins this member. The effort ladder the router projects for THIS
     *  worker, so "never more than <effort> on X" can be checked against what X
     *  gets today instead of against nothing. */
    effortProjection?: ModelRouterEffortProjection;
  }>;
  profiles: string[];
  whitelist: string;
  assertionKinds: string;
  mapping: string;
}

/** The models the router can actually choose, in table order. */
function modelIds(cfg: PaConfig): string[] {
  const out: string[] = [];
  for (const row of cfg.model_router?.table ?? []) {
    const id = (row as unknown as { model?: unknown }).model;
    if (typeof id === 'string' && id.length > 0 && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * §2.15's compile input. `policyText` passes `redactSecrets` first: it is
 * operator prose that may quote a token, and PT4 is a file the operator can read.
 * It never enters a TypeSafe ask.
 */
export function buildCompileInput(
  cfg: PaConfig,
  policyText: string,
  profiles: MergedProfiles,
): CompileInput {
  const tableWorkers = (cfg.model_router?.table ?? []).map((r) => (r as unknown as { worker: string }).worker);
  const projection = cfg.model_router?.effort_projection ?? {};
  const workers = (cfg.workers ?? []).map((w) => ({
    name: w.name,
    ...(w.manual_only === undefined ? {} : { manual_only: w.manual_only }),
    ...(w.priority === undefined ? {} : { priority: w.priority }),
    inTable: tableWorkers.includes(w.name),
    ...(projection[w.name] === undefined ? {} : { effortProjection: projection[w.name] }),
  }));
  const models = modelIds(cfg);
  const lines = models.map((id) => {
    const workers_ = (cfg.workers ?? [])
      .filter((w) => modelOf(w, id) === id)
      .map((w) => w.name);
    const strengths = profiles.lookup(id, id).strengths;
    const parts = Object.entries(strengths)
      .filter(([, v]) => typeof v === 'number')
      .map(([k, v]) => `${k}=${(v as number).toFixed(2)}`);
    return `${id} (${workers_.length > 0 ? workers_.join(', ') : '-'}): ${parts.join(' ')}`;
  });
  return {
    policyText: redactSecrets(policyText) as string,
    currentTargets: targetsObject(cfg),
    workers,
    profiles: lines,
    whitelist: WHITELIST_TEXT,
    assertionKinds: ASSERTION_KINDS_TEXT,
    mapping: MAPPING_TEXT,
  };
}

function modelOf(worker: PaConfig['workers'][number], id: string): string | undefined {
  const direct = (worker as unknown as { model?: unknown }).model;
  return typeof direct === 'string' ? direct : undefined;
}

/** The compile input, written atomically to PT4. */
export async function writeCompileInput(input: CompileInput): Promise<void> {
  const path = compileInputPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, `${JSON.stringify(input, null, 2)}\n`);
}

/** PT2, written atomically. */
export async function writeCompiledArtifact(artifact: CompiledArtifact): Promise<void> {
  await writeFileAtomic(compiledArtifactPath(), `${JSON.stringify(artifact, null, 2)}\n`);
}

/** PT2 read back. Missing, unparseable or a foreign schemaVersion reads null. */
export async function readCompiledArtifact(): Promise<CompiledArtifact | null> {
  try {
    const parsed = JSON.parse(await readFile(compiledArtifactPath(), 'utf8')) as CompiledArtifact;
    return parsed && parsed.schemaVersion === 1 ? parsed : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The spawn
// ---------------------------------------------------------------------------

export interface CompileSpawnArgs {
  input: string;
  output: string;
  /** `policy.compile_worker` — D5. Absent = routed like any other skill. */
  worker?: string;
}

export interface CompileSpawnDeps {
  spawnFn?: typeof spawn;
  repoRootFn?: () => string;
}

/** `input=<abs> output=<abs>` — §2.15's `COMPILE_ARGS`. */
export function compilePromptArgs(input: string, output: string): string {
  return `input=${input} output=${output}`;
}

/**
 * Run the compile skill DETACHED: the job returns long before the model answers,
 * so the child must not hold the catchup loop's stdio, its window, or its
 * lifetime. `process.execPath` + the built `pa/dist/bin/pa.js` (never
 * `process.cwd()`). Returns the pid, or null when the spawn itself failed —
 * the cycle job records `pid: null` and still records the attempt.
 */
export async function spawnCompile(
  args: CompileSpawnArgs,
  deps: CompileSpawnDeps = {},
): Promise<number | null> {
  try {
    const repoRoot = deps.repoRootFn ? deps.repoRootFn() : await repoRootFromModule(__filename);
    const paJs = join(repoRoot, 'pa', 'dist', 'bin', 'pa.js');
    const argv = [
      paJs,
      'run',
      COMPILE_SKILL,
      '--prompt-args',
      compilePromptArgs(args.input, args.output),
    ];
    if (args.worker !== undefined && args.worker !== '') argv.push('--worker', args.worker);
    const child = (deps.spawnFn ?? spawn)(process.execPath, argv, {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();
    return typeof child.pid === 'number' ? child.pid : null;
  } catch {
    return null;
  }
}

/**
 * The compile output, but only when it belongs to THIS attempt (§12 R3-07).
 * `startedAtMs` is when PT3's `compile.startedAt` says the spawn happened;
 * anything written before `startedAt − COMPILE_SPAWN_GRACE_MS` is the previous
 * compile's file and reads as absent (null), which is what makes the tick spawn
 * again instead of re-ingesting stale output.
 */
export async function readCompileOutput(startedAtMs: number): Promise<string | null> {
  const path = compileOutputPath();
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
  if (!(Number.isFinite(startedAtMs) && Number.isFinite(mtimeMs))) return null;
  if (mtimeMs < startedAtMs - COMPILE_SPAWN_GRACE_MS) return null;
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** F27 — the worker the compile ran on (`logsDir()/routing-policy-compile/latest.json`). */
export async function compileProvenance(deps: { logsDirFn?: () => string } = {}): Promise<{ worker: string | null }> {
  try {
    const raw = await readFile(join((deps.logsDirFn ?? logsDir)(), COMPILE_SKILL, 'latest.json'), 'utf8');
    const parsed = JSON.parse(raw) as { latest?: { worker?: unknown } };
    const worker = parsed?.latest?.worker;
    return { worker: typeof worker === 'string' && worker !== '' ? worker : null };
  } catch {
    return { worker: null };
  }
}

// ---------------------------------------------------------------------------
// prepareProposal — §2.4's `value` reject (R3-03)
// ---------------------------------------------------------------------------

export interface PreparedProposal {
  ok: true;
  /** `current ⊕ every op` — what the operator would have in force if they tapped
   *  Apply on everything. */
  proposedFull: PaConfig;
  /** `current ⊕ the auto ops` — what may be applied without asking. */
  proposedAuto: PaConfig;
  autoOps: DeltaOp[];
  tapOps: DeltaOp[];
  /** Always empty on the success path (any warning is the `value` reject). */
  warnings: string[];
}

export interface ProposalReject {
  ok: false;
  code: string;
  detail: string;
}

export interface PrepareProposalDeps {
  parse?: typeof parseConfigTextCapturingWarnings;
  policy?: ModelRouterPolicyConfig | undefined;
  /** The tap classes when `policy.tap_required` is absent (§2.4). */
  tapRequired?: readonly string[];
}

function opsOf(out: CompileOutput): DeltaOp[] {
  return [
    ...out.delta.set.map((s) => ({ op: 'set' as const, path: s.path, value: s.value })),
    ...out.delta.remove.map((p) => ({ op: 'remove' as const, path: p })),
  ];
}

function spliceAndParse(
  raw: string,
  ops: DeltaOp[],
  parse: typeof parseConfigTextCapturingWarnings,
): { ok: true; config: PaConfig; warnings: string[] } | ProposalReject {
  if (ops.length === 0) {
    try {
      const parsed = parse(raw, 'routing-policy/config.yaml');
      return { ok: true, config: parsed.config, warnings: parsed.warnings };
    } catch (err) {
      return { ok: false, code: 'value', detail: `the current settings cannot be read: ${(err as Error).message}` };
    }
  }
  let text: string;
  try {
    text = spliceConfigText(raw, ops).text;
  } catch (err) {
    if (!(err instanceof SpliceError)) throw err;
    return { ok: false, code: 'value', detail: `the change cannot be placed in the settings: ${err.message}` };
  }
  try {
    const parsed = parse(text, 'routing-policy/config.yaml');
    // RP-C15: a value the PARSER would drop is not a value. Any `[config]`
    // warning on the proposed text refuses the whole compile.
    if (parsed.warnings.length > 0) {
      return { ok: false, code: 'value', detail: `the settings it named would not be accepted: ${parsed.warnings[0]}` };
    }
    return { ok: true, config: parsed.config, warnings: parsed.warnings };
  } catch (err) {
    return { ok: false, code: 'value', detail: `the settings it named are not valid: ${(err as Error).message}` };
  }
}

/**
 * Split a validated compile output into the part that may be applied now and the
 * part that waits for a tap, and materialize BOTH configurations by splicing into
 * the CURRENT raw text — never by mutating a parsed object. A `[config]` warning
 * on either parse is a `value` reject (§2.4, R3-03).
 */
export function prepareProposal(
  raw: string,
  out: CompileOutput,
  current: PaConfig,
  deps: PrepareProposalDeps = {},
): PreparedProposal | ProposalReject {
  const parse = deps.parse ?? parseConfigTextCapturingWarnings;
  const policy = deps.policy ?? current.model_router?.policy;
  const all = opsOf(out);
  const tapOps = all.filter((op) => isTapRequired(op, current, policy));
  const autoOps = all.filter((op) => !tapOps.includes(op));

  const full = spliceAndParse(raw, all, parse);
  if (!full.ok) return full;
  const auto = spliceAndParse(raw, autoOps, parse);
  if (!auto.ok) return auto;

  return { ok: true, proposedFull: full.config, proposedAuto: auto.config, autoOps, tapOps, warnings: [] };
}

/** The compile output's assertions, narrowed through §2.5's schema. A compile
 *  output that reached here was already validated, so a narrowing failure here is
 *  a `value`-class defect, not a new one. */
export function narrowAssertions(out: CompileOutput): Assertion[] {
  const out2: Assertion[] = [];
  for (const raw of out.assertions) {
    const got = validateAssertion(raw);
    if (got.ok) out2.push(got.assertion);
  }
  return out2;
}

export { ASSERTION_KINDS, DEFAULT_TAP_REQUIRED, targetsHash, targetsObject };
export type { Assertion, CompiledArtifact, CompileOutput, DeltaOp };
