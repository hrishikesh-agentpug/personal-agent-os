/**
 * Unified routing brain phase C — rung 2's WORKER side: which fleet worker
 * judges, the machine-wide judge slots, and the single bounded dispatch. The
 * prompt and the reply parse live in judge-ask.ts.
 *
 * Envelope (operator decision 3): the judge is the rung-3 floor pick (the
 * first healthy, non-manual-only table row in rank order) unless a configured
 * pin names a healthy, unbanned configured worker; it runs in a neutral
 * directory with the operator's system-prompt file stripped, holds one of
 * `max_concurrent` machine-wide blackboard slots, and is bounded by
 * `timeout_ms`. It is dispatched with executeWorker directly — never
 * runWithFailover — so a judge failure pages nothing; the ladder simply falls
 * to rung 3 (phase-C spec C-D11).
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { blackboard } from '../../blackboard.js';
import { loadConfig } from '../../config.js';
import { loadSecrets } from '../../secrets.js';
import { paHome } from '../../paths.js';
import type { CommandResult, JudgeFallbackConfig, ModelRouterPolicyRow, RunOptions, WorkerConfig } from '../../types.js';
import { pickFloorWorker } from './floor.js';
import type { FloorHealth, FloorPick } from './floor.js';
import { buildHopExtraArgs } from './dispatch-hops.js';
import { loadModelResolutionDeps } from './model-resolution.js';

export const DEFAULT_JUDGE_TIMEOUT_MS = 90_000;
export const DEFAULT_JUDGE_MAX_CONCURRENT = 2;
export const JUDGE_MAX_CONCURRENT_CAP = 8;
export const JUDGE_SLOT_RESOURCE_PREFIX = 'routing-judge-slot-';
export const JUDGE_SLOT_AGENT = 'routing-judge';
export const JUDGE_RESOURCE_PREFIX = 'routing-judge-';
export const JUDGE_CWD_DIRNAME = 'routing-judge';
export const JUDGE_STRIP_ARGS: readonly string[] = ['--append-system-prompt-file'];

export interface JudgeRunResult {
  ok: boolean;
  output: string;
  timedOut?: boolean;
}

export type RunJudgeFn = (pick: FloorPick, prompt: string, timeoutMs: number, slotIndex: number) => Promise<JudgeRunResult>;

export interface JudgeSlot {
  index: number;
  release(): Promise<void>;
}

export interface JudgeSlotDeps {
  acquireFn?: (resource: string, agent: string, pid: number, timeoutMs: number, contextId: string) => Promise<boolean>;
  releaseFn?: (resource: string, agent: string, contextId: string, opts: { pid: number }) => Promise<void>;
}

/** One of `maxConcurrent` machine-wide judge slots (blackboard try-once locks,
 *  cross-process), or null when every slot is held. Never waits. */
export async function acquireJudgeSlot(maxConcurrent: number, deps: JudgeSlotDeps = {}): Promise<JudgeSlot | null> {
  const acquire =
    deps.acquireFn ??
    ((r: string, a: string, p: number, t: number, c: string) => blackboard.acquireLock(r, a, p, t, c));
  const release =
    deps.releaseFn ??
    ((r: string, a: string, c: string, o: { pid: number }) => blackboard.releaseLock(r, a, c, o));
  const wanted = Number.isFinite(maxConcurrent) ? Math.trunc(maxConcurrent) : DEFAULT_JUDGE_MAX_CONCURRENT;
  const n = Math.max(1, Math.min(JUDGE_MAX_CONCURRENT_CAP, wanted));
  for (let i = 1; i <= n; i++) {
    const resource = `${JUDGE_SLOT_RESOURCE_PREFIX}${i}`;
    const contextId = randomUUID();
    let ok = false;
    try {
      ok = await acquire(resource, JUDGE_SLOT_AGENT, process.pid, 0, contextId);
    } catch {
      ok = false;
    }
    if (ok) {
      return {
        index: i,
        release: async () => {
          try {
            await release(resource, JUDGE_SLOT_AGENT, contextId, { pid: process.pid });
          } catch {
            /* best-effort: a dead holder is purged by the next acquire */
          }
        },
      };
    }
  }
  return null;
}

/** The judge worker: a healthy, unbanned configured pin (manual_only allowed —
 *  naming it is the explicit choice), else the rung-3 floor pick. */
export function pickJudgeWorker(input: {
  judge: JudgeFallbackConfig;
  table: readonly ModelRouterPolicyRow[];
  workers: ReadonlyArray<{ name: string; manual_only?: boolean }>;
  health: ReadonlyMap<string, FloorHealth>;
  demoted?: ReadonlySet<string>;
  banned?: ReadonlySet<string>;
}): FloorPick | undefined {
  const pin = input.judge.worker;
  if (pin !== undefined && input.workers.some((w) => w.name === pin) && !(input.banned?.has(pin) ?? false)) {
    const h = input.health.get(pin);
    if (h && !h.isCoolingDown && h.consecutiveFailures === 0) {
      const row = input.table.find((r) => r.worker === pin);
      return row?.model ? { worker: pin, model: row.model } : { worker: pin };
    }
  }
  return pickFloorWorker({
    table: [...input.table],
    workers: input.workers,
    health: input.health,
    ...(input.demoted ? { demoted: input.demoted } : {}),
    ...(input.banned ? { banned: input.banned } : {}),
  // The judge dispatch is REAL work (runJudgeWorker -> buildHopExtraArgs), so
  // its floor pick rides the resolution seam (SPEC 2026-10-29 WP1.5). The
  // EXPLICIT pin arm above keeps its table-row model by design (operator
  // escape, SPEC decision D2); only this floor arm is seam-resolved.
  }, loadModelResolutionDeps());
}

export interface RunJudgeWorkerDeps {
  loadConfigFn?: typeof loadConfig;
  loadSecretsFn?: typeof loadSecrets;
  executeWorkerFn?: (worker: WorkerConfig, prompt: string, options: RunOptions) => Promise<CommandResult>;
  filterSecretsFn?: (all: Record<string, string>, worker: WorkerConfig) => Record<string, string>;
  judgeCwd?: string;
  nowFn?: () => number;
}

/** Run ONE judge dispatch on the picked worker. Never throws; a missing
 *  worker, an empty reply or any failure is `ok: false`. */
export async function runJudgeWorker(
  pick: FloorPick,
  prompt: string,
  timeoutMs: number,
  slotIndex: number,
  deps: RunJudgeWorkerDeps = {},
): Promise<JudgeRunResult> {
  const nowFn = deps.nowFn ?? Date.now;
  try {
    const config = await (deps.loadConfigFn ?? loadConfig)();
    const worker = config.workers.find((w) => w.name === pick.worker);
    if (!worker) return { ok: false, output: '' };
    const workersModule = deps.executeWorkerFn && deps.filterSecretsFn ? undefined : await import('../../workers.js');
    const execute = deps.executeWorkerFn ?? workersModule!.executeWorker;
    const filter = deps.filterSecretsFn ?? workersModule!.filterSecretsForWorker;
    const secrets = filter(await (deps.loadSecretsFn ?? loadSecrets)(), worker);
    const cwd = deps.judgeCwd ?? join(paHome(), JUDGE_CWD_DIRNAME);
    mkdirSync(cwd, { recursive: true });
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    const extraArgs = buildHopExtraArgs(worker, pick.model !== undefined ? { worker: pick.worker, model: pick.model } : undefined);
    const started = nowFn();
    const result = await execute(worker, prompt, {
      resource: `${JUDGE_RESOURCE_PREFIX}${slotIndex}`,
      agentName: worker.name,
      timeout: seconds,
      idleTimeout: seconds,
      env: secrets,
      cwd,
      ...(extraArgs ? { extraArgs } : {}),
      stripArgs: [...JUDGE_STRIP_ARGS],
      suppressExitAlert: true,
      slotPriority: 'routing',
      ...(config.bg_tasks ? { bgTasksConfig: config.bg_tasks } : {}),
    });
    const output = typeof result.output === 'string' ? result.output : '';
    const ok = result.success === true && output.trim().length > 0;
    const timedOut = !ok && nowFn() - started >= timeoutMs;
    return { ok, output, ...(timedOut ? { timedOut: true } : {}) };
  } catch {
    return { ok: false, output: '' };
  }
}
