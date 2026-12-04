/**
 * CLI Hop Ledger — append-only JSONL log of CLI-to-CLI hops (WP-A, 2026-10-30).
 *
 * File: `<PA_HOME>/logs/cli-hops.jsonl`, self-bounded to the last 5,000 rows.
 * Shape per §S2 of the spec:
 * {"ts":"2026-10-30T04:00:00.000Z","from":"lane","to":"opencode",
 *  "model":"opencode/space-bunny-free","tag":"opencode-opencode_space-bunny-free",
 *  "exit":0,"ms":123456,"tokensIn":1200,"tokensOut":800,
 *  "tokensThinking":null,"tokensCacheRead":null,"estCostUsd":null,
 *  "rateLimited":false,"resetSecs":null,"log":"D:/.../run-x.log",
 *  "guard":null,"dispatch":null}
 *
 * Exact keys, this order, absent optionals null (never omitted).
 */
import { appendFile, mkdir, readFile, stat, writeFile } from 'fs/promises';
import { join } from 'path';
import { paHome } from '../paths.js';
import { StringDecoder } from 'node:string_decoder';
import { extractUsageFromEvent } from './usage-ledger.js';
import { appendObservation, writerForDispatch } from './observations.js';
import { resolveProfileCliEnvSync } from './profiles.js';

export const HOP_LEDGER_MAX_ROWS = 5000;
export const HOP_LEDGER_FILENAME = 'cli-hops.jsonl';

export interface HopLedgerRow {
  ts: string;
  from: string;
  to: string;
  model: string;
  tag: string;
  exit: number;
  ms: number;
  tokensIn: number;
  tokensOut: number;
  tokensThinking: number | null;
  tokensCacheRead: number | null;
  estCostUsd: number | null;
  rateLimited: boolean;
  resetSecs: number | null;
  log: string | null;
  guard: string | null;
  dispatch: string | null;
}

export interface HopDeps {
  spawnFn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions
  ) => ChildProcessLike;
  appendFn?: (path: string, line: string) => Promise<void>;
  clockFn?: () => Date;
  exitFn?: (code: number) => never;
  paHomeFn?: () => string;
}

export interface SpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  windowsHide?: boolean;
  detached?: boolean;
  shell?: boolean;
  stdio?: 'inherit' | 'pipe' | 'ignore' | ('pipe' | 'ignore' | 'inherit')[];
}

export interface ChildProcessLike {
  pid: number;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: string, listener: (...args: unknown[]) => void): this;
  kill(signal?: string | number): boolean;
}

function defaultSpawnFn(
  command: string,
  args: readonly string[],
  options: SpawnOptions
): ChildProcessLike {
  const { spawn } = require('node:child_process');
  return spawn(command, args, options) as ChildProcessLike;
}

function defaultAppendFn(path: string, line: string): Promise<void> {
  return appendFile(path, line, 'utf8');
}

function defaultClockFn(): Date {
  return new Date();
}

function defaultExitFn(code: number): never {
  process.exit(code);
}

function defaultPaHomeFn(): string {
  return paHome();
}

const HOP_ROW_KEYS: (keyof HopLedgerRow)[] = [
  'ts',
  'from',
  'to',
  'model',
  'tag',
  'exit',
  'ms',
  'tokensIn',
  'tokensOut',
  'tokensThinking',
  'tokensCacheRead',
  'estCostUsd',
  'rateLimited',
  'resetSecs',
  'log',
  'guard',
  'dispatch',
];

export const RATE_LIMIT_MARKERS = [
  'Rate limit exceeded',
  'rate_limit_error',
  'Too Many Requests',
  'HTTP 429',
  'statusCode=429',
  'status=429',
  'Quota exceeded',
  'Insufficient credits',
  'Insufficient balance',
  'FreeUsageLimitError',
  'resource_exhausted',
  'Reached free model rate limit',
  'Reached model rate limit',
  'Reached rate limit',
  'rate-limited',
  'rate limited',
  'rate limit will reset',
  'limit will reset in',
];

export function scanRateLimit(text: string): { rateLimited: boolean; resetSecs: number | null } {
  if (!text) return { rateLimited: false, resetSecs: null };
  const lower = text.toLowerCase();
  for (const marker of RATE_LIMIT_MARKERS) {
    if (lower.includes(marker.toLowerCase())) {
      const resetSecs = extractResetSecs(text);
      return { rateLimited: true, resetSecs };
    }
  }
  return { rateLimited: false, resetSecs: null };
}

function extractResetSecs(text: string): number | null {
  const regex = /(?:reset(?:s| in| after)?[^0-9]{0,25}([0-9]+)[ ]*(seconds?|secs?|s|minutes?|mins?|m)\b|retry[ -]?after[^0-9]{0,25}([0-9]+)[ ]*(seconds?|secs?|s)?\b)/gi;
  let match: RegExpExecArray | null;
  let best: number | null = null;
  while ((match = regex.exec(text)) !== null) {
    const n = Number(match[1] ?? match[3]);
    const unit = (match[2] ?? match[4] ?? '').toLowerCase();
    let secs: number;
    if (!unit || unit === 's' || unit === 'sec' || unit === 'secs' || unit === 'second' || unit === 'seconds') {
      secs = n;
    } else {
      secs = n * 60;
    }
    if (secs <= 300 && (best === null || secs < best)) {
      best = secs;
    }
  }
  return best;
}

export function modelTag(cli: string, model?: string | null): string {
  return `${cli}-${model ?? 'default'}`.replace(/[/:]/g, '_');
}

export function ledgerPath(home?: string): string {
  const base = home ?? paHome();
  return join(base, 'logs', HOP_LEDGER_FILENAME);
}

export async function appendHopRow(
  row: HopLedgerRow,
  deps: HopDeps = {}
): Promise<void> {
  const append = deps.appendFn ?? defaultAppendFn;
  const home = deps.paHomeFn ?? defaultPaHomeFn;
  const path = ledgerPath(home());

  await mkdir(join(home(), 'logs'), { recursive: true });

  const ordered: Record<string, unknown> = {};
  for (const key of HOP_ROW_KEYS) {
    ordered[key] = row[key];
  }
  const line = JSON.stringify(ordered) + '\n';
  await append(path, line);

  await enforceTailCap(path);
}

async function enforceTailCap(path: string): Promise<void> {
  try {
    const raw = await readFile(path, 'utf8');
    const lines = raw.split('\n').filter((l) => l.trim());
    if (lines.length > HOP_LEDGER_MAX_ROWS) {
      const tail = lines.slice(-HOP_LEDGER_MAX_ROWS);
      await writeFile(path, tail.join('\n') + '\n', 'utf8');
    }
  } catch {
    // File doesn't exist or read error — nothing to trim
  }
}

export async function readHopRows(pathOrHome?: string): Promise<HopLedgerRow[]> {
  const path = pathOrHome ?? ledgerPath();
  try {
    const raw = await readFile(path, 'utf8');
    const rows: HopLedgerRow[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (isValidHopRow(obj)) {
          rows.push(obj as HopLedgerRow);
        }
      } catch {
        // Skip malformed lines
      }
    }
    return rows;
  } catch {
    return [];
  }
}

function isValidHopRow(obj: unknown): obj is HopLedgerRow {
  if (!obj || typeof obj !== 'object') return false;
  const o = obj as Record<string, unknown>;
  return (
    typeof o.ts === 'string' &&
    typeof o.from === 'string' &&
    typeof o.to === 'string' &&
    typeof o.model === 'string' &&
    typeof o.tag === 'string' &&
    typeof o.exit === 'number' &&
    typeof o.ms === 'number' &&
    typeof o.tokensIn === 'number' &&
    typeof o.tokensOut === 'number' &&
    (o.tokensThinking === null || typeof o.tokensThinking === 'number') &&
    (o.tokensCacheRead === null || typeof o.tokensCacheRead === 'number') &&
    (o.estCostUsd === null || typeof o.estCostUsd === 'number') &&
    typeof o.rateLimited === 'boolean' &&
    (o.resetSecs === null || typeof o.resetSecs === 'number') &&
    (o.log === null || typeof o.log === 'string') &&
    (o.guard === null || typeof o.guard === 'string') &&
    (o.dispatch === null || typeof o.dispatch === 'string')
  );
}

export interface HopRunResult {
  exitCode: number;
  row: HopLedgerRow | null;
}

function cliBasename(s: string): string {
  return s.split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat)$/i, '') || s;
}

/** The row's `to`: the TARGET CLI, looking through a launcher prefix. Lanes
 *  run `bash <npm-global>/<cli> …` (extensionless npm shims) and
 *  `cmd //c <cli> …` (kg/dclaude), so a bare basename recorded every lane row
 *  as `bash`/`cmd` (deep-recheck 2026-10-30). bash/sh skip `-`flags; cmd skips
 *  `/x` / `//x` switches; no target found => the launcher name. */
export function targetCliOf(command: string, args: readonly string[]): string {
  const base = cliBasename(command);
  const lower = base.toLowerCase();
  let skip: RegExp | null = null;
  if (lower === 'bash' || lower === 'sh') skip = /^-/;
  else if (lower === 'cmd') skip = /^\/\/?[a-z]$/i;
  if (skip === null) return base;
  const next = args.find((a) => !skip!.test(a));
  return next ? cliBasename(next) : base;
}

export interface HopOptions {
  from: string;
  model?: string | null;
  timeoutSecs?: number;
  guard?: 'git-stash' | null;
  dispatchId?: string | null;
  logPath?: string | null;
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export async function runHop(
  opts: HopOptions,
  deps: HopDeps = {}
): Promise<HopRunResult> {
  const spawn = deps.spawnFn ?? defaultSpawnFn;
  const append = deps.appendFn ?? defaultAppendFn;
  const clock = deps.clockFn ?? defaultClockFn;
  const exit = deps.exitFn ?? defaultExitFn;
  const home = deps.paHomeFn ?? defaultPaHomeFn;

  const startMs = Date.now();
  const startTime = clock().toISOString();
  const toCli = targetCliOf(opts.command, opts.args);

  let child: ChildProcessLike | null = null;
  let stdoutBuffer = '';
  let stderrBuffer = '';
  let childPid = 0;
  let childExitCode = 0;
  let timedOut = false;
  let dispatchStartedWritten = false;

  const decoder = new StringDecoder('utf8');

  const writeDispatchRow = async (note: 'start' | 'terminal') => {
    if (!opts.dispatchId) return;
    try {
      await appendObservation(writerForDispatch(opts.dispatchId), {
        source: 'window',
        provider: 'lane',
        session: `lane:${opts.dispatchId}`,
        dispatchId: opts.dispatchId,
        pid: childPid,
        note,
        paths: [`@dispatch:${opts.dispatchId}`],
      });
    } catch (err) {
      // Best-effort: failure skips the row, never the run
      // Log for debugging
      console.error('[hop] dispatch observation write failed:', err instanceof Error ? err.message : String(err));
    }
  };

  const guardPath = opts.guard === 'git-stash' ? await setupGitStashGuard() : null;

  let effectiveCommand = opts.command;
  let effectiveArgs = opts.args;
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    // Profiles phase 2 follow-up: this install's profile.cli_env — per-profile
    // worker-CLI config dirs (e.g. CLAUDE_CONFIG_DIR). Same merge position as
    // worker-exec's mergedEnv: above ambient, below caller-supplied opts.env.
    // Fail-open: absent/invalid block ⇒ {}.
    ...resolveProfileCliEnvSync(),
    ...(opts.env ?? {}),
  };

  const isGitCommand = opts.command === 'git' || opts.command === 'git.exe' || opts.command === 'git.cmd' || opts.command === 'git.bat';

  if (guardPath) {
    const isWin = process.platform === 'win32';
    // ALWAYS prepend the guard dir to the child's PATH (SPEC S2a), on the
    // existing PATH key (case-insensitive; Windows spells it `Path`).
    const pathKey = Object.keys(childEnv).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    const existing = childEnv[pathKey];
    childEnv[pathKey] = existing ? `${guardPath}${isWin ? ';' : ':'}${existing}` : guardPath;
    if (isGitCommand && isWin) {
      // node shell:false cannot exec a .cmd directly — wrap a direct git child.
      effectiveCommand = 'cmd.exe';
      effectiveArgs = ['/c', join(guardPath, 'git.cmd'), ...opts.args];
    }
  }

  const signalHandler = () => {
    if (child) {
      killTree(child.pid);
      child.kill('SIGTERM');
    }
  };

  let timeoutTimer: NodeJS.Timeout | null = null;
  if (opts.timeoutSecs && opts.timeoutSecs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      signalHandler();
    }, opts.timeoutSecs * 1000);
  }

  process.on('SIGINT', signalHandler);
  process.on('SIGTERM', signalHandler);

  try {
    child = spawn(effectiveCommand, effectiveArgs, {
      cwd: opts.cwd,
      env: childEnv,
      windowsHide: true,
      detached: false,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    childPid = child.pid;

    // Attach exit/error listeners BEFORE any awaited work: Node does NOT
    // buffer 'exit'. The dispatch-start write below can outlast a fast child
    // (mkdir + a cold repoRootFromModule git spawn); an exit event fired with
    // no listener attached is lost, the await pends forever, the event loop
    // drains, and node:test collapses the file ("Promise resolution is still
    // pending but the event loop has already resolved", 2026-10-31 gate).
    const exitPromise = new Promise<void>((resolve) => {
      child!.on('exit', (code) => {
        if (timedOut) {
          childExitCode = 124;
        } else {
          childExitCode = code ?? 0;
        }
        resolve();
      });
      child!.on('error', () => {
        childExitCode = 1;
        resolve();
      });
    });

    const stdout = child.stdout!;
    const stderr = child.stderr!;

    stdout.on('data', (chunk: Buffer) => {
      const str = decoder.write(chunk);
      stdoutBuffer += str;
      process.stdout.write(chunk);
    });

    stderr.on('data', (chunk: Buffer) => {
      const str = decoder.write(chunk);
      stderrBuffer += str;
      process.stderr.write(chunk);
    });

    // Write start dispatch row after child is spawned and pid is known
    await writeDispatchRow('start');
    dispatchStartedWritten = true;

    await exitPromise;
  } finally {
    // Once the child settles, the --timeout timer must neither hold the event
    // loop open for the remaining window nor fire signalHandler at a recycled
    // pid (killTree's taskkill). Clearing an already-fired timer is a no-op.
    if (timeoutTimer) clearTimeout(timeoutTimer);
    process.off('SIGINT', signalHandler);
    process.off('SIGTERM', signalHandler);
    await writeDispatchRow('terminal');
  }

  const endMs = Date.now();
  const durationMs = endMs - startMs;

  const fullOutput = stdoutBuffer + stderrBuffer;
  const usage = extractUsageFromEvent({ usage: null }, opts.from);
  const rateLimit = scanRateLimit(fullOutput);

  let tokensIn = 0;
  let tokensOut = 0;
  let tokensThinking: number | null = null;
  let tokensCacheRead: number | null = null;

  if (usage) {
    tokensIn = usage.tokensIn;
    tokensOut = usage.tokensOut;
    tokensThinking = usage.tokensThinking ?? null;
    tokensCacheRead = usage.tokensCacheRead ?? null;
  } else {
    const ndjsonUsage = extractUsageFromNdjson(fullOutput);
    if (ndjsonUsage) {
      tokensIn = ndjsonUsage.tokensIn;
      tokensOut = ndjsonUsage.tokensOut;
      tokensThinking = ndjsonUsage.tokensThinking ?? null;
      tokensCacheRead = ndjsonUsage.tokensCacheRead ?? null;
    }
  }

  const tag = modelTag(toCli, opts.model ?? undefined);

  const row: HopLedgerRow = {
    ts: startTime,
    from: opts.from,
    to: toCli,
    model: opts.model ?? 'default',
    tag,
    exit: childExitCode,
    ms: durationMs,
    tokensIn,
    tokensOut,
    tokensThinking,
    tokensCacheRead,
    estCostUsd: null,
    rateLimited: rateLimit.rateLimited,
    resetSecs: rateLimit.resetSecs,
    log: opts.logPath ?? null,
    guard: opts.guard ?? null,
    dispatch: opts.dispatchId ?? null,
  };

  try {
    await appendHopRow(row, { appendFn: append, paHomeFn: home });
  } catch {
    // Fail-open: skip the row on any internal error
  }

  return { exitCode: childExitCode, row };
}

function extractUsageFromNdjson(text: string): { tokensIn: number; tokensOut: number; tokensThinking?: number; tokensCacheRead?: number } | null {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const event = JSON.parse(trimmed);
      const usage = extractUsageFromEvent(event, 'hop');
      if (usage) return usage;
    } catch {
      // Not JSON, continue
    }
  }
  return null;
}

async function setupGitStashGuard(): Promise<string> {
  const { mkdtemp } = await import('fs/promises');
  const { join } = await import('path');
  const { tmpdir } = await import('os');
  const { platform } = await import('process');
  const { writeFile } = await import('fs/promises');

  const guardDir = await mkdtemp(join(tmpdir(), 'pa-hop-guard-'));

  const winScript = `@echo off
if /i "%1"=="stash" (
  echo git stash refused: shared-tree guard (pa hop --guard git-stash^) >&2
  exit /b 1
)
git.exe %*
`;
  // Walks PATH and execs the first git OUTSIDE the guard dir (the mkdtemp
  // prefix is always `pa-hop-guard-`) — a bare `exec git` would re-find itself.
  const shScript = `#!/bin/sh
case "$1" in
  stash)
    echo "git stash refused: shared-tree guard (pa hop --guard git-stash)" >&2
    exit 1
    ;;
esac
oldIFS=$IFS; IFS=:
for d in $PATH; do IFS=$oldIFS
  for c in "$d/git" "$d/git.exe"; do
    [ -x "$c" ] || continue
    case "$c" in *pa-hop-guard*) continue ;; esac
    exec "$c" "$@"
  done
done
IFS=$oldIFS
echo "git stash guard: real git not found on PATH" >&2
exit 127
`;

  // Extensionless sh shim is ALWAYS written (Git Bash children resolve `git` to it).
  const gitPath = join(guardDir, 'git');
  await writeFile(gitPath, shScript, 'utf8');

  if (platform === 'win32') {
    await writeFile(join(guardDir, 'git.bat'), winScript, 'utf8');
    await writeFile(join(guardDir, 'git.cmd'), winScript, 'utf8');
  } else {
    const { chmod } = await import('fs/promises');
    await chmod(gitPath, 0o755);
  }

  return guardDir;
}

function killTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      const { spawnSync } = require('node:child_process');
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // Best-effort
    }
  }
}

export function hopLogCommand(args: string[]): number {
  const tailArg = args.indexOf('--tail');
  const tail = tailArg !== -1 && args[tailArg + 1] ? parseInt(args[tailArg + 1], 10) : 20;

  const rows = readHopRowsSync();
  const toPrint = rows.slice(-tail);

  for (const row of toPrint) {
    console.log(JSON.stringify(row));
  }
  return 0;
}

function readHopRowsSync(): HopLedgerRow[] {
  const path = ledgerPath();
  try {
    const raw = require('fs').readFileSync(path, 'utf8');
    const rows: HopLedgerRow[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (isValidHopRow(obj)) {
          rows.push(obj as HopLedgerRow);
        }
      } catch {
        // Skip malformed lines
      }
    }
    return rows;
  } catch {
    return [];
  }
}