/**
 * Conversation steer outcomes and landings (unified routing brain phase B,
 * phase-B spec §2.3/§2.4, B-D15). Both route-queue drains (bot + voice-inbox
 * channel engine) and the lane executor hand their records here; the ledger
 * write happens in projects/voice-inbox/scripts/task_steer.py (the bot never
 * opens the ledger read-write). Fire-and-forget, serialized on one promise
 * chain, never throws. Deliberately leaf-only imports: route-queue-drain.ts
 * imports this module, and a heavy import here would close a module cycle.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { resolvePythonCommand } from './python.js';
import { repoRootFromModule } from './git-root.js';
import { logger } from './log.js';

/** V1 — twin of projects/voice-inbox/src/contracts.ts STEER_OUTCOMES. */
export const STEER_OUTCOMES = ['redirected', 'queued', 'queued-instead', 'started'] as const;
export type SteerOutcome = (typeof STEER_OUTCOMES)[number];

export type ConversationRecordOp =
  | { op: 'outcome'; taskId: string; outcome: SteerOutcome; redirected?: string[] }
  | { op: 'land'; taskIds: string[]; claimedAt?: string }
  | { op: 'turn'; taskIds: string[]; turnId: string }
  /** WP-FOLD (2026-11-10): the honest fold line appended to a steer folded
   *  into a not-yet-started sibling — a `task.progress` marker with the fold
   *  line, never worker coverage. */
  | { op: 'fold-note'; taskId: string; summary: string };

/** §2.4: a steer realizer's raw outcome → the recorded word (undefined = no record). */
export function steerOutcomeFor(
  outcome: string | undefined,
  mode: string | undefined,
  channel: 'telegram' | 'pwa',
): SteerOutcome | undefined {
  const interrupt = mode === 'interrupt';
  switch (outcome) {
    case 'interrupted-thread':
    case 'interrupted-dispatch':
      return 'redirected';
    case 'queued-into-thread':
    case 'queued-into-lane':
      return interrupt ? 'queued-instead' : 'queued';
    case 'folded-before-start':
      return 'queued';
    case 'woke-terminal-thread':
      return 'started';
    case 'queued-into-topic':
      return channel === 'pwa' ? 'started' : interrupt ? 'queued-instead' : 'queued';
    default:
      return undefined;
  }
}

const TASK_ID_RE = /^vi-[0-9a-f]{12}$/;
const MAX_LAND = 50;
const TASK_STEER_TIMEOUT_MS = 30_000;

/** One op → task_steer.py argv (after the script path); undefined = invalid, dropped. */
export function taskSteerArgs(op: ConversationRecordOp): string[] | undefined {
  if (op.op === 'outcome') {
    if (!TASK_ID_RE.test(op.taskId) || !(STEER_OUTCOMES as readonly string[]).includes(op.outcome)) return undefined;
    const redirected = [...new Set((op.redirected ?? []).filter((id) => TASK_ID_RE.test(id) && id !== op.taskId))];
    return ['outcome', '--task', op.taskId, '--outcome', op.outcome, ...redirected.flatMap((id) => ['--redirected', id])];
  }
  if (op.op === 'turn') {
    // Turn marker (annotation-comments D6): the script writes nothing for
    // fewer than two live members; no valid id or an empty turn id is dropped.
    const turnIds = [...new Set(op.taskIds.filter((id) => TASK_ID_RE.test(id)))];
    if (turnIds.length === 0 || op.turnId === '') return undefined;
    return ['turn', ...turnIds.flatMap((t) => ['--task', t]), '--turn-id', op.turnId];
  }
  if (op.op === 'fold-note') {
    // WP-FOLD: one plain operator-readable line, bounded like the trigger
    // summaries; an invalid id or a blank/over-cap summary is dropped.
    const summary = op.summary.trim();
    if (!TASK_ID_RE.test(op.taskId) || summary === '' || summary.length > 300) return undefined;
    return ['fold-note', '--task', op.taskId, '--summary', summary];
  }
  const ids = [...new Set(op.taskIds.filter((id) => TASK_ID_RE.test(id)))].slice(0, MAX_LAND);
  if (ids.length === 0) return undefined;
  // AI-475: the claim stamp rides after the --task pairs; absent/empty keeps
  // the argv byte-identical to the legacy form.
  return ['land', ...ids.flatMap((id) => ['--task', id]),
    ...(op.claimedAt ? ['--claimed-at', op.claimedAt] : [])];
}

export interface RecordConversationDeps {
  /** Test seam: run task_steer.py with argv; resolves to the exit code. */
  runFn?: (script: string, args: string[]) => Promise<number>;
  repoRoot?: string;
}

let recordChain: Promise<void> = Promise.resolve();

/** Queue the ops' task_steer.py runs behind any earlier ones. The returned
 *  promise settles when THESE ops are done (tests await it; production
 *  callers do not). Never rejects. */
export function recordConversationOps(
  ops: readonly ConversationRecordOp[],
  deps: RecordConversationDeps = {},
): Promise<void> {
  const argvs = ops.map(taskSteerArgs).filter((a): a is string[] => a !== undefined);
  if (argvs.length === 0) return recordChain;
  recordChain = recordChain.then(async () => {
    let root: string;
    try {
      root = deps.repoRoot ?? (await repoRootFromModule(__filename));
    } catch (err) {
      logger.warn('conversation-events', `task_steer.py skipped: no repo root (${(err as Error).message})`);
      return;
    }
    const script = join(root, 'projects', 'voice-inbox', 'scripts', 'task_steer.py');
    for (const args of argvs) {
      try {
        const code = await (deps.runFn ?? defaultRun)(script, args);
        if (code !== 0) logger.warn('conversation-events', `task_steer.py exited ${code}`, { args: args.join(' ') });
      } catch (err) {
        logger.warn('conversation-events', `task_steer.py failed: ${(err as Error).message}`, { args: args.join(' ') });
      }
    }
  });
  return recordChain;
}

function defaultRun(script: string, args: string[]): Promise<number> {
  return new Promise<number>((resolve) => {
    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(resolvePythonCommand(process.env), [script, ...args], {
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      finish(1);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish(124);
    }, TASK_STEER_TIMEOUT_MS);
    child.on('error', () => { clearTimeout(timer); finish(1); });
    child.on('exit', (code) => { clearTimeout(timer); finish(code ?? 1); });
  });
}
