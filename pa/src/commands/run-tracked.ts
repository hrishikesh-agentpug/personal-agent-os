/**
 * `pa run-tracked --task <vi-id> -- <command...>` (brief 05, 2026-10-29).
 *
 * Registers a background run into the async-work registry BEFORE spawning
 * the command, and writes the terminal row (done/failed) when it exits.
 * The registry row uses the SAME shape lane.sh's `async_emit` writes
 * (`provider:"lane"`, `dispatchId:"lane-<id>"`, path `@dispatch:lane-<id>`)
 * so `readLiveAsyncWork` (pa/src/lib/observations.ts) and `live_async_run_for`
 * (task_complete.py) both see the run with zero new reading logic:
 *  - the close seam refuses a `done` close while this row is live
 *  - the completion arm queues a verification/wake turn on a terminal row
 *  - the dispatch decision pins the wake to `launchedBy` (WP-3, 2026-11-03):
 *    the started row records the launching worker (`--launched-by`, defaulted
 *    from PA_WORKER_CLI) and the router prefers it for the served task
 *
 * The spawned command is the lane's child: it runs in the foreground of the
 * `pa run-tracked` process, which itself is launched detached by the caller
 * (a worker spawning background work). When the child exits, the wrapper
 * writes the terminal token and exits with the child's code — making the
 * registry row dead (`live: false`) and the turn eligible for close/completion.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendObservation, writerForDispatch } from '../lib/observations.js';
import { log } from '../lib/log.js';
import { runVoiceLedgerScript, voiceInboxWorkerScriptPath } from '../lib/voice-running-stamp.js';
import { isMemberRole, MEMBER_REFUSAL_TEXT } from '../lib/member-gate.js';
import { memberOwnsTask } from '../lib/member-scope.js';

const MODULE = 'run-tracked';

/** Default `--label` (2026-11-25 operator feedback): what the inbox progress
 *  posts call the job when the caller did not name it. */
const DEFAULT_LABEL = 'a background job';

/** `vi-<12 hex>` — mirrors observations.ts's `parseAsyncNote` grammar. */
const TASK_ID_RE = /^vi-[0-9a-f]{12}$/;

/** Launching-worker names (WP-3, 2026-11-03): `PA_WORKER_CLI` is stamped from
 *  `worker.name` (`pa run`'s env hook, run.ts), so the same grammar validates
 *  the `--launched-by` flag and the env default. */
const WORKER_NAME_RE = /^[A-Za-z0-9_-]{1,24}$/;

export interface RunTrackedResult {
  laneId: string;
  exitCode: number;
}

export interface RunTrackedDeps {
  /** Override for the child spawn (test seam). Default: `spawn`. */
  spawnFn?: (command: string, args: string[], cwd?: string) => ChildProcess;
  /** Override for the pid-liveness check used when writing the terminal row.
   *  Default: checks `process.pid` of this wrapper (always alive at that point
   *  but injected so tests can assert the value). */
  pidOf?: () => number;
  /** Test seam (2026-11-25): the inbox progress writer — posts one plain
   *  `task.progress` line into the served voice-inbox task. The default reuses
   *  the existing `task_telemetry.py` writer (`voiceInboxWorkerScriptPath` +
   *  `runVoiceLedgerScript`). Best-effort: a rejection is logged, never thrown
   *  into the caller, and never changes the child's exit code. */
  postProgress?: (taskId: string, step: string) => Promise<void>;
  /** Test seam (member capabilities wave): the env read for the member check. Default process.env. */
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

/** One lane record written at start and at terminal. */
interface LaneRecord {
  kind: 'observed';
  source: 'window';
  provider: 'lane';
  session: string;
  dispatchId: string;
  pid: number;
  note: string;
  paths: string[];
  /** The worker that launched this tracked run (WP-3). Absent when unknown,
   *  so today's row shape is byte-identical in that case. */
  launchedBy?: string;
}

/** Capitalise the label's first letter where it starts a clause of its own
 *  ("The T5 runs stopped with an error…"); left as-is inside the Started/
 *  Finished sentences, which already open with a capital. */
function capitalizeFirst(label: string): string {
  return label.length === 0 ? label : label.charAt(0).toUpperCase() + label.slice(1);
}

function startProgressStep(label: string): string {
  return `Started ${label}. It keeps running after this turn; the conversation picks up again when it finishes.`;
}

function finishProgressStep(label: string): string {
  return `Finished ${label}.`;
}

function errorProgressStep(label: string): string {
  return `${capitalizeFirst(label)} stopped with an error (exit code is in the job log).`;
}

/** Production progress writer (2026-11-25): the SAME writer the worker's own
 *  prompt-taught call uses — `task_telemetry.py --event task.progress --task
 *  <id> --step <text>` via the shared voice-ledger runner (10 s bounded).
 *  Throws on any failure; callers treat it as best-effort. */
async function defaultPostProgress(taskId: string, step: string): Promise<void> {
  const script = voiceInboxWorkerScriptPath('task_telemetry.py');
  if (!script) {
    throw new Error('task_telemetry.py not found');
  }
  const run = await runVoiceLedgerScript(
    [script, '--event', 'task.progress', '--task', taskId, '--step', step],
    { timeoutMs: 10_000 },
    'task_telemetry.py',
  );
  if (!run.ok) {
    throw new Error(run.error);
  }
}

/** Wait for a queued progress post, bounded at 10 s so a wedged writer can
 *  never hold the wrapper past its own exit. */
async function awaitBounded(post: Promise<void>, taskId: string, step: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 10_000);
    // Never hold the process open just for the bound timer.
    timer.unref?.();
  });
  try {
    await Promise.race([post, bound]);
  } catch (err) {
    log('warn', MODULE, 'failed to post task progress to the voice-inbox task', {
      taskId,
      step,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Spawn `command` as a child, bracketed by async-work registry rows.
 * The child runs in the wrapper's foreground — the wrapper IS the lane
 * process that the registry pid-liveness check sees as alive.
 */
export async function runTracked(
  taskId: string,
  command: string,
  args: string[],
  cwd: string | undefined,
  deps: RunTrackedDeps = {},
  launchedBy?: string,
  label: string = DEFAULT_LABEL,
): Promise<RunTrackedResult> {
  if (!TASK_ID_RE.test(taskId)) {
    throw new Error(`--task must be a vi-<12 hex> task id, got: ${taskId}`);
  }
  if (!command) {
    throw new Error('no command specified after `--`');
  }

  const laneId = `run-${taskId}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const dispatchId = `lane-${laneId}`;
  const writer = writerForDispatch(dispatchId);
  const pid = (deps.pidOf ?? (() => process.pid))();

  const makeRecord = (note: string): LaneRecord => ({
    kind: 'observed',
    source: 'window',
    provider: 'lane',
    session: `lane:${laneId}`,
    dispatchId,
    pid,
    note,
    paths: [`@dispatch:${dispatchId}`],
    // Absent when unknown — the row is byte-identical to the pre-WP-3 shape.
    ...(launchedBy !== undefined ? { launchedBy } : {}),
  });

  // Started row — the note grammar is `started:<taskId>` (brief is empty).
  // The close seam and completion arm read this row's taskId.
   const startedRecord = makeRecord(`started:${taskId}`);
  const startedAppend = appendObservation(writer, startedRecord);

  // Inbox progress (2026-11-25 operator feedback, "Is conversation turn
  // moving?"): the only other writer is the worker's own prompt-taught
  // task_telemetry.py call, which a sleeping worker can skip — so the wrapper
  // posts ONE start line and ONE exit line into the task itself. Posts are
  // serialized on a chain anchored on the started row's append (the registry
  // row lands first), so the exit post can never overtake the start post even
  // when the child exits before the start post is queued. Best-effort: every
  // rejection is swallowed into a warn log — the child's exit code is sacred.
  const postProgress = deps.postProgress ?? defaultPostProgress;
  let progressChain: Promise<void> = startedAppend.then(() => {}, () => {});
  const queueProgress = (step: string): Promise<void> => {
    const run = progressChain
      .then(() => postProgress(taskId, step))
      .catch((err: unknown) => {
        log('warn', MODULE, 'failed to post task progress to the voice-inbox task', {
          taskId,
          step,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    progressChain = run;
    return run;
  };

  // Queue the start post BEFORE the spawn: no await sits between these sync
  // calls, so the child spawn is not delayed, and the chain's anchor keeps it
  // executing only after the started registry row is written.
  queueProgress(startProgressStep(label));

  // Attach exit handlers synchronously — before any await — so that an
  // immediate child exit (common in tests with mock children, and possible in
  // production for fast-exiting commands) is never lost. The started row's
  // append races with the exit handler, so the terminal handler AWAITS the
  // started append before writing its own row: appendObservation stamps `ts`
  // at write time and the reader sorts by ts, so a terminal row written
  // before the started row would leave the started row as the NEWEST token —
  // the run would read `started` forever and the completion arm would never
  // fire.
  const spawnFn = deps.spawnFn ?? defaultSpawn;
  const child = spawnFn(command, args, cwd);

  const promise = new Promise<RunTrackedResult>((resolve) => {
    child.on('exit', async (code, signal) => {
      const exitCode = code ?? (signal ? 1 : 0);
      const state = exitCode === 0 ? 'done' : 'failed';
      const terminalRecord = makeRecord(`${state}:${taskId}`);
      await startedAppend.catch(() => {});
      await appendObservation(writer, terminalRecord).catch((err) => {
        log('warn', MODULE, 'failed to write terminal observation row', {
          laneId, taskId, error: err instanceof Error ? err.message : String(err),
        });
      });
      // Exit post: awaited (bounded 10 s) before the wrapper settles so the
      // finish line is never lost with the process.
      await awaitBounded(queueProgress(exitCode === 0 ? finishProgressStep(label) : errorProgressStep(label)), taskId, 'exit');
      log('info', MODULE, 'track finished', { laneId, taskId, exitCode, state });
      resolve({ laneId, exitCode });
    });
    child.on('error', async (err) => {
      const terminalRecord = makeRecord(`failed:${taskId}`);
      await startedAppend.catch(() => {});
      await appendObservation(writer, terminalRecord).catch(() => {});
      await awaitBounded(queueProgress(errorProgressStep(label)), taskId, 'exit');
      log('error', MODULE, 'track process errored', {
        laneId, taskId, error: err.message,
      });
      resolve({ laneId, exitCode: 1 });
    });
  });

  // Settle the started row (handlers above chain behind it) before returning.
  await startedAppend;
  log('info', MODULE, 'track spawned', { laneId, taskId, command, args, pid });

  return promise;
}

function defaultSpawn(command: string, args: string[], cwd?: string): ChildProcess {
  return spawn(command, args, {
    cwd,
    stdio: 'inherit',
  });
}

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

const USAGE = `Usage:
  pa run-tracked --task <vi-id> -- <command...> [-- <args...>]

Launches <command...> as a tracked background run: writes a registry row in
the async-work registry (the same shape lane.sh writes) before spawning, and
a done/failed terminal row on exit. The close seam (task_complete.py) and the
completion wake (orchestration-turn-close) then cover the run — a 'done' close
is refused while the run is live, and a verification turn is queued on finish.

Options:
  --task <vi-id>   The voice-inbox task id this run serves (required).
  --cwd <dir>      Spawn cwd (default: the wrapper's cwd).
  --launched-by <worker>
                   The worker launching this run (WP-3). Defaulted from
                   PA_WORKER_CLI when the flag is absent; the wake dispatch
                   for <vi-id> prefers this worker.
  --label "<words>"
                   What the job is, in plain product language (1..120 chars,
                   e.g. "the T5 and T7 model runs"). The wrapper posts a
                   start line and a finish/error line with it into the task's
                   progress feed. Default: "a background job".
`;

interface ParsedRunTrackedArgs {
  taskId?: string;
  command?: string;
  commandArgs: string[];
  cwd?: string;
  launchedBy?: string;
  label?: string;
  help: boolean;
  unknownFlags: string[];
}

/** Exported as a test seam (WP2, 2026-11-24) — the parser contract is pinned
 *  by pa/tests/run-tracked.test.ts at the pure-function level. */
export function parseRunTrackedArgs(args: string[]): ParsedRunTrackedArgs {
  const parsed: ParsedRunTrackedArgs = { commandArgs: [], help: false, unknownFlags: [] };
  let doubleDashSeen = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (!doubleDashSeen && (arg === '--help' || arg === '-h')) {
      parsed.help = true;
      continue;
    }
    if (!doubleDashSeen && arg === '--task') {
      parsed.taskId = args[++i];
      continue;
    }
    if (!doubleDashSeen && arg === '--cwd') {
      parsed.cwd = args[++i];
      continue;
    }
    if (!doubleDashSeen && arg === '--launched-by') {
      parsed.launchedBy = args[++i];
      continue;
    }
    if (!doubleDashSeen && arg === '--label') {
      // A missing value lands as '' so the 1..120 validation below refuses it
      // instead of silently falling back to the default label.
      const value = args[++i];
      parsed.label = typeof value === 'string' ? value : '';
      continue;
    }
    if (!doubleDashSeen && arg === '--') {
      doubleDashSeen = true;
      continue;
    }
    if (!doubleDashSeen && arg.startsWith('--')) {
      parsed.unknownFlags.push(arg);
      continue;
    }

    if (!doubleDashSeen) {
      // The first positional before `--` is the command (if --task was already set)
      if (!parsed.taskId) {
        parsed.unknownFlags.push(arg);
        continue;
      }
      parsed.command = arg;
      doubleDashSeen = true;
      continue;
    }

    // After `--`: the FIRST following arg is the command, the rest are its
    // args (WP2 fix, 2026-11-24). The old parser pushed every post-`--` arg
    // into commandArgs, so `command` stayed unset and the documented
    // `pa run-tracked --task X -- cmd args...` form failed with "no command
    // specified after `--`"; only the undocumented positional form worked.
    if (parsed.command === undefined) {
      parsed.command = arg;
    } else {
      parsed.commandArgs.push(arg);
    }
  }

  return parsed;
}

/**
 * `pa run-tracked --task <vi-id> [--label "<words>"] -- <command...> [args...]`
 * Exit code: the spawned command's exit code. `deps` carries the test seams
 * through to `runTracked` (notably `postProgress`).
 */
export async function runTrackedCommand(args: string[], deps: RunTrackedDeps = {}): Promise<number> {
  const parsed = parseRunTrackedArgs(args);

  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }

  if (parsed.unknownFlags.length > 0) {
    console.error(USAGE);
    console.error(`Unrecognized option(s): ${parsed.unknownFlags.join(', ')}`);
    return 2;
  }

  if (!parsed.taskId) {
    console.error(USAGE);
    console.error('Error: --task is required.');
    return 2;
  }

  if (!TASK_ID_RE.test(parsed.taskId)) {
    console.error(`Error: --task must be a vi-<12 hex> task id, got: ${parsed.taskId}`);
    return 2;
  }

  // Member capabilities wave (2026-11-30): a member worker tracks only a task
  // its own dispatch serves - the progress posts and the completion wake land
  // in that task's conversation, never another account's.
  const memberEnv = deps.env ?? process.env;
  if (isMemberRole(memberEnv) && !memberOwnsTask(parsed.taskId, memberEnv)) {
    console.error(MEMBER_REFUSAL_TEXT);
    return 2;
  }

  // WP-3 launcher pin: the flag wins; when absent, PA_WORKER_CLI (stamped by
  // `pa run` for every dispatched session) is the default — but only when it
  // matches the same worker-name grammar, otherwise unknown.
  let launchedBy = parsed.launchedBy;
  if (launchedBy !== undefined && !WORKER_NAME_RE.test(launchedBy)) {
    console.error(`Error: --launched-by must match [A-Za-z0-9_-]{1,24}, got: ${launchedBy}`);
    return 2;
  }
  if (launchedBy === undefined) {
    const envWorker = process.env.PA_WORKER_CLI;
    launchedBy = envWorker !== undefined && WORKER_NAME_RE.test(envWorker) ? envWorker : undefined;
  }

  if (!parsed.command) {
    console.error(USAGE);
    console.error('Error: no command specified after `--`.');
    return 2;
  }

  const label = parsed.label ?? DEFAULT_LABEL;
  if (label.length < 1 || label.length > 120) {
    console.error(USAGE);
    console.error('Error: --label must be 1..120 characters of plain product language.');
    return 2;
  }

  const result = await runTracked(
    parsed.taskId,
    parsed.command,
    parsed.commandArgs,
    parsed.cwd,
    deps,
    launchedBy,
    label,
  );

  return result.exitCode;
}
