/**
 * Deterministic voice-ledger stamp, shared by every realizer (failover worker
 * attribution WP-1, 2026-10-30; D1/D10/D12).
 *
 * Moved verbatim (behavior-identical) from the bot's thread-executor so the
 * Telegram thread executor, the human lane and the PWA lane executor all stamp
 * the ledger with ONE implementation:
 *   - the hop-start stamp (`task_telemetry.py start`, dispatch-durability WP-15)
 *   - the served-model stamp (`task_telemetry.py served-model`, D12)
 *
 * Leaf-only imports on purpose (python resolver, logger, the ledger state
 * reader): both the bot and the vi server import this module.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolvePythonCommand } from './python.js';
import { logger } from './log.js';
import { voiceInboxTaskStates, voiceInboxFoldedTaskIds } from './voice-inbox-ledger.js';
import type { VoiceInboxTaskState } from './voice-inbox-ledger.js';
import { walkUpToRepoRoot } from './git-root.js';
import type { DispatchPhaseEvent } from '../types.js';

/** Structural slice of a ChildProcess the stamp consumes (a fake spawn
 *  satisfies it without a real process). Mirrors the bot's MirrorChild. */
export interface StampChild {
  stdout: { on(event: 'data', listener: (chunk: string | Buffer) => void): void };
  stderr: { on(event: 'data', listener: (chunk: string | Buffer) => void): void };
  on(event: 'error' | 'close', listener: (...args: unknown[]) => void): void;
  kill(): void;
}

export interface StampSpawnOptions {
  windowsHide: boolean;
  stdio: ['ignore', 'pipe', 'pipe'];
  shell: false;
  /** PA_WORKER_* identity env. */
  env?: NodeJS.ProcessEnv;
}

export type StampSpawnFn = (command: string, args: string[], options: StampSpawnOptions) => StampChild;

/** Structurally identical to the bot's MirrorDeps, so existing callers type-check. */
export interface StampDeps {
  pythonCmd?: string;
  scriptPath?: string;
  spawnFn?: StampSpawnFn;
  /** Test seam; production is the frozen 5 s. */
  timeoutMs?: number;
}

/** One voice task per call, best-effort, never throws. */
export interface VoiceLedgerResult {
  ok: boolean;
  taskId: string;
  error?: string;
}

/** One-JSON-line scan (the emit contract is one JSON line). */
export function firstJsonObject(text: string): Record<string, unknown> | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      // Not JSON — keep scanning; the emit contract is one JSON line.
    }
  }
  return undefined;
}

/** Repo-rooted path to one of the voice-inbox worker scripts, or undefined when
 *  the checkout layout is not what we expect. Resolved from this module's own
 *  location (never cwd). The sync walk-up is used because callers resolve the
 *  path synchronously; works from src/ and dist/ alike. */
export function voiceInboxWorkerScriptPath(fileName: string): string | undefined {
  try {
    const root = walkUpToRepoRoot(dirname(__filename));
    const script = join(root, 'projects', 'voice-inbox', 'scripts', fileName);
    return existsSync(script) ? script : undefined;
  } catch {
    return undefined;
  }
}

/** Shared spawn runner for the voice-ledger worker verbs: collect stdout (8 KiB
 *  cap) + stderr, resolve on close/error or the 5 s timeout (kill + `timeout`),
 *  NEVER throw. The scripts' fail() prints their JSON error on stdout and exits
 *  1, so the close handler prefers the parsed error text over the bare
 *  exit-code shape — that keeps the `task …` rejection classification
 *  reachable in production. */
export async function runVoiceLedgerScript(
  scriptArgs: string[],
  deps: StampDeps | undefined,
  scriptLabel: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const cmd = deps?.pythonCmd ?? resolvePythonCommand(process.env);
  const timeoutMs = deps?.timeoutMs ?? 5_000;
  const spawnFn: StampSpawnFn = deps?.spawnFn ?? ((command, cArgs, options) => spawn(command, cArgs, options));
  return new Promise((resolve) => {
    let child: ReturnType<StampSpawnFn>;
    try {
      child = spawnFn(cmd, scriptArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: false, ...(env ? { env } : {}) });
    } catch (err) {
      resolve({ ok: false, error: (err as Error).message });
      return;
    }
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (result: { ok: true } | { ok: false; error: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Best-effort kill; the timeout result stands either way.
      }
      finish({ ok: false, error: 'timeout' });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (settled || stdout.length >= 8 * 1024) return;
      stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stdout.length > 8 * 1024) stdout = stdout.slice(0, 8 * 1024);
    });
    child.stderr.on('data', (chunk) => {
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    child.on('error', (err) => {
      finish({ ok: false, error: (err as Error).message });
    });
    child.on('close', (code) => {
      const parsed = firstJsonObject(stdout);
      if (parsed && typeof parsed.error === 'string') {
        finish({ ok: false, error: parsed.error });
        return;
      }
      if (parsed && parsed.ok === true) {
        finish({ ok: true });
        return;
      }
      if (code !== 0) {
        const tail = stderr.trim().slice(0, 200);
        finish({ ok: false, error: `${scriptLabel} exited ${code ?? 'null'}${tail ? `: ${tail}` : ''}` });
        return;
      }
      finish({ ok: false, error: `unparseable ${scriptLabel} output` });
    });
  });
}

/** One stamp for a dispatch hop (WP-15): the lane resource, the hop's dispatch
 *  id and the worker CLI that is about to run. */
export interface VoiceRunningStamp {
  resource: string;
  dispatchId: string;
  worker?: string;
  /** The dispatching lane's topic key. Only tasks whose ledger routed_to equals it are
   *  stamped — a routing run never stamps a task it routed elsewhere. */
  topicKey: string;
  /** Per-hop provenance env (PA_WORKER_MODEL/_EFFORT, PA_ROUTING_*): the script's
   *  UPDATE writes these last-writer-wins, so omitting them would NULL them. */
  env?: Record<string, string>;
}

/** 2026-11-01: an outer pa-run dispatch's own provenance env (PA_WORKER_CLI/
 *  MODEL/EFFORT, PA_ROUTING_*) used to leak into the child env via process.env
 *  inheritance, defeating the omission-must-NULL contract (D12) — an unpinned
 *  hop stamped the OUTER dispatch's model. stamp.env is the sole writer of hop
 *  identity: this base strips every hop-owned provenance key before stamp.env
 *  spreads over it. */
const HOP_PROVENANCE_ENV_KEYS = ['PA_WORKER_CLI', 'PA_WORKER_MODEL', 'PA_WORKER_EFFORT'] as const;

function hopStampBaseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of HOP_PROVENANCE_ENV_KEYS) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith('PA_ROUTING_')) delete env[key];
  }
  return env;
}

/** Test seam: marks carried voice tasks running; never throws. */
export type VoiceMarkRunningFn = (taskIds: readonly string[], stamp: VoiceRunningStamp) => Promise<VoiceLedgerResult[]>;

/** Test seam: records the served model on carried running tasks; never throws. */
export type VoiceMarkServedFn = (taskIds: readonly string[], stamp: VoiceRunningStamp & { model: string }) => Promise<VoiceLedgerResult[]>;

/**
 * dispatch-durability WP-15 (2026-10-22): the deterministic `routed -> running`
 * flip + dispatch-id stamp for the voice tasks a bot spawn carries. Until now
 * the ONLY writer was the worker's own prompt-taught task_telemetry.py call; a
 * worker that never made it left the row `routed` (worker_dispatch_id NULL)
 * for the whole run and after it. This reuses that same writer — `task_telemetry.py
 * start --task <id>` with the PA_WORKER_* identity env it already reads — so the
 * transition, event and identity columns are the ledger's own.
 *
 * Only tasks the ledger shows `routed` (needs the flip) or `running` (a later
 * failover hop re-stamps the identity — dispatch id, worker and the hop env;
 * when the CLI changed, the script's bare `start` writes the worker-switch
 * line and the new hop's own `started` line — failover attribution, 2026-10-30)
 * are touched. A `received` (never routed — the routing run owns
 * it; a running stamp would make route_task.py refuse it), awaiting_input or
 * terminal task is left alone. Since WP-FOLD (2026-11-10, vi-f0ed8aa4344c) a
 * FOLD-CONSUMED task is also left alone: a steer folded into a not-yet-started
 * sibling has no dispatch of its own — its work rides the carrier's run — so
 * the caller's id sweep (the bot's `extractVoiceInboxTaskIds` over the injected
 * combined text) must not stamp it with the carrier's dispatch id. The fold
 * signal is the task's newest `steer_outcome` marker word
 * `'folded-before-start'` (`task_steer.py fold-note`). Fail-open: a ledger
 * read that fails stamps nothing (and an unreadable fold marker never blocks
 * a stamp — a fold marker not yet landed keeps today's behavior).
 */
export async function markVoiceTasksRunningInLedger(
  taskIds: readonly string[],
  stamp: VoiceRunningStamp,
  deps?: StampDeps & {
    readVoiceTaskStates?: (ids: readonly string[]) => Map<string, VoiceInboxTaskState>;
    /** Test seam; production is `voiceInboxFoldedTaskIds`. */
    readFoldedTaskIds?: (ids: readonly string[]) => Set<string>;
  },
): Promise<VoiceLedgerResult[]> {
  const out: VoiceLedgerResult[] = [];
  try {
    const script = deps?.scriptPath ?? voiceInboxWorkerScriptPath('task_telemetry.py');
    if (!script) return [{ ok: false, taskId: taskIds[0] ?? '', error: 'task_telemetry.py not found' }];
    const states = (deps?.readVoiceTaskStates ?? voiceInboxTaskStates)(taskIds);
    const foldedIds = (deps?.readFoldedTaskIds ?? voiceInboxFoldedTaskIds)(taskIds);
    const env: NodeJS.ProcessEnv = {
      ...hopStampBaseEnv(),
      ...(stamp.env ?? {}),
      PA_WORKER_RESOURCE: stamp.resource,
      PA_WORKER_DISPATCH_ID: stamp.dispatchId,
      ...(stamp.worker ? { PA_WORKER_CLI: stamp.worker } : {}),
    };
    for (const taskId of taskIds) {
      // WP-FOLD: a fold-consumed steer carries no dispatch of its own.
      if (foldedIds.has(taskId)) continue;
      const row = states.get(taskId);
      // Ownership: only a task routed to THIS lane's topic (state routed/running).
      if (!row || (row.state !== 'routed' && row.state !== 'running') || row.routedTo !== stamp.topicKey) continue;
      const run = await runVoiceLedgerScript([script, 'start', '--task', taskId], deps, 'task_telemetry.py', env);
      out.push(run.ok ? { ok: true, taskId } : { ok: false, taskId, error: run.error });
    }
  } catch (err) {
    out.push({ ok: false, taskId: taskIds[0] ?? '', error: (err as Error).message });
  }
  return out;
}

/** Served-model stamp (2026-10-30, D12): records the model the run itself
 *  reported on the owned RUNNING tasks of this hop — via the shared writer
 *  (`task_telemetry.py served-model`), which writes only while the row's
 *  worker_dispatch_id still names THIS hop. Advisory, never throws. */
export async function markVoiceTasksServedModel(
  taskIds: readonly string[],
  stamp: VoiceRunningStamp & { model: string },
  deps?: StampDeps & { readVoiceTaskStates?: (ids: readonly string[]) => Map<string, VoiceInboxTaskState> },
): Promise<VoiceLedgerResult[]> {
  const out: VoiceLedgerResult[] = [];
  try {
    if (typeof stamp.model !== 'string' || stamp.model === '') return out;
    const script = deps?.scriptPath ?? voiceInboxWorkerScriptPath('task_telemetry.py');
    if (!script) return [{ ok: false, taskId: taskIds[0] ?? '', error: 'task_telemetry.py not found' }];
    const states = (deps?.readVoiceTaskStates ?? voiceInboxTaskStates)(taskIds);
    const env: NodeJS.ProcessEnv = {
      ...hopStampBaseEnv(),
      ...(stamp.env ?? {}),
      PA_WORKER_RESOURCE: stamp.resource,
      PA_WORKER_DISPATCH_ID: stamp.dispatchId,
      ...(stamp.worker ? { PA_WORKER_CLI: stamp.worker } : {}),
    };
    for (const taskId of taskIds) {
      const row = states.get(taskId);
      // Ownership: only a RUNNING task routed to THIS lane's topic.
      if (!row || row.state !== 'running' || row.routedTo !== stamp.topicKey) continue;
      const run = await runVoiceLedgerScript([script, 'served-model', '--task', taskId, '--model', stamp.model], deps, 'task_telemetry.py', env);
      out.push(run.ok ? { ok: true, taskId } : { ok: false, taskId, error: run.error });
    }
  } catch (err) {
    out.push({ ok: false, taskId: taskIds[0] ?? '', error: (err as Error).message });
  }
  return out;
}

/** The `RunOptions.onDispatchPhase` hook that stamps carried voice tasks at
 *  each hop's `starting` phase (the dispatch id is minted there). `pending()`
 *  resolves once every stamp issued so far has settled. `served()` queues the
 *  served-model stamp on the SAME chain, so the order is hop-start stamp ->
 *  served stamp -> next hop's start stamp. Advisory by contract: never throws
 *  into worker-exec. */
export function makeVoiceRunningStampHook(
  taskIds: readonly string[],
  resource: string,
  topicKey: string,
  mark: VoiceMarkRunningFn = markVoiceTasksRunningInLedger,
  served: VoiceMarkServedFn = markVoiceTasksServedModel,
): ((ev: DispatchPhaseEvent, hopEnv?: (worker: string) => Promise<Record<string, string>>) => void) & {
  pending: () => Promise<void>;
  served: (model: string, info: { worker: string; dispatchId: string }, hopEnv?: (worker: string) => Promise<Record<string, string>>) => void;
} {
  let chain: Promise<void> = Promise.resolve();
  const hook = (ev: DispatchPhaseEvent, hopEnv?: (worker: string) => Promise<Record<string, string>>): void => {
    if (ev.phase !== 'starting' || !ev.dispatchId || taskIds.length === 0) return;
    chain = chain.then(async () => {
      const env = hopEnv ? await hopEnv(ev.worker).catch(() => ({} as Record<string, string>)) : undefined;
      const stamp: VoiceRunningStamp = { resource, dispatchId: ev.dispatchId!, worker: ev.worker, topicKey, ...(env ? { env } : {}) };
      const results = await mark(taskIds, stamp).catch(() => [] as VoiceLedgerResult[]);
      for (const r of results) {
        if (!r.ok) logger.warn('voice-running-stamp', `could not stamp ${r.taskId} running in the voice ledger: ${r.error}`, { taskId: r.taskId, dispatchId: stamp.dispatchId });
      }
    }).catch(() => {});
  };
  const servedHook = (
    model: string,
    info: { worker: string; dispatchId: string },
    hopEnv?: (worker: string) => Promise<Record<string, string>>,
  ): void => {
    if (taskIds.length === 0 || typeof model !== 'string' || model === '') return;
    chain = chain.then(async () => {
      const env = hopEnv ? await hopEnv(info.worker).catch(() => ({} as Record<string, string>)) : undefined;
      const stamp = { resource, dispatchId: info.dispatchId, worker: info.worker, topicKey, model, ...(env ? { env } : {}) };
      const results = await served(taskIds, stamp).catch(() => [] as VoiceLedgerResult[]);
      for (const r of results) {
        if (!r.ok) logger.warn('voice-running-stamp', `could not stamp ${r.taskId} served model in the voice ledger: ${r.error}`, { taskId: r.taskId, dispatchId: stamp.dispatchId });
      }
    }).catch(() => {});
  };
  return Object.assign(hook, { pending: () => chain, served: servedHook });
}
