import { existsSync, readdirSync, statSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { configPath, paHome } from '../../../paths.js';
import { parse as parseYaml } from 'yaml';
import { repoRootFromModule } from '../../git-root.js';
import { readActive } from '../../reservations.js';
import { BUILD_LOCK_RESOURCE } from '../../build-lock.js';
import { readLiveAsyncWork } from '../../observations.js';
import { getCommandLines, getProcessSnapshot, type ProcessRecord } from '../../../process-tree.js';
import { svcCommand, voiceInboxServicePid, type SvcDeps } from '../../../commands/svc.js';
import { log } from '../../log.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'inbox-idle-restart';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const IDLE_TICKS_REQUIRED = 2;
const JOB_EVERY_MS = MINUTE;
const COOLDOWN_MS = 10 * MINUTE;
/** A restart pending this long takes the next tick with no build or test
 *  running, without waiting for a second one. */
const PENDING_CAP_MS = 15 * MINUTE;
const STALE_CEILING_MS = 6 * HOUR;
const CEILING_WARN_INTERVAL_MS = HOUR;
/** macOS/Linux start times are derived from elapsed whole seconds, so one
 *  server's reading jitters; a bigger move means it was restarted. */
const START_TIME_JITTER_MS = 5_000;
/** The vi-build wave marker self-expires after 30 min by its mtime (AI-429). */
const WATCHDOG_PAUSE_MAX_AGE_MS = 30 * MINUTE;

/** `<PA_HOME>/voice-inbox/watchdog-pause` — the marker every vi-tree build
 *  creates BEFORE compiling (AI-429, 2026-10-10). Cross-OS since 2026-12-07:
 *  before that only the Windows launcher (run-server-hidden.vbs) read it, so
 *  on macOS/ubuntu a build-heavy wave restarted the server once per rebuild,
 *  each restart killing live dispatches. This job now honours it on every OS:
 *  a FRESH marker (exists, mtime within 30 min) reads as busy — the same arm
 *  as the @build reservation — collapsing the storm to one restart per wave;
 *  an expired marker blocks nothing. */
function hasFreshWatchdogPauseMarker(now: number): boolean {
  try {
    return now - statSync(join(paHome(), 'voice-inbox', 'watchdog-pause')).mtimeMs <= WATCHDOG_PAUSE_MAX_AGE_MS;
  } catch {
    return false; // absent marker — never busy on its account
  }
}

interface StaleState {
  /** Start time of the server the pending clock belongs to. */
  serverStartTime: number;
  /** When the pending restart was first seen; null while nothing is pending. */
  firstStaleAt: number | null;
  consecutiveIdleTicks: number;
  lastRestartAt: number | null;
  lastCeilingWarnAt: number | null;
}

let staleState: StaleState | null = null;

/** Test-only overrides. Production defaults are the real module behaviour;
 *  the seam exists so the job's own logic (busy rule, 2-tick rule, cap,
 *  cooldown, ceiling warn) is provable without a live launchd service or a
 *  real dist tree. */
export interface InboxIdleRestartDeps {
  /** Deps handed to `voiceInboxServicePid` and the restart `svcCommand`. */
  svcDeps?: SvcDeps;
  /** The server process start-time lookup (production: ps snapshot). */
  processStartTime?: (pid: number) => Promise<number | null> | number | null;
  /** The newest-dist mtime lookup (production: the two dist trees). */
  newestDistMtime?: () => Promise<number> | number;
  hasBuildOrTestLock?: () => boolean | Promise<boolean>;
  /** Is a tracked background run executing a build, test or gate right now? */
  hasLiveBuildOrTestRun?: () => boolean | Promise<boolean>;
  /** The process table read behind the tracked-run check. */
  processSnapshot?: () => Promise<Map<number, ProcessRecord>>;
  /** The command-line read behind the tracked-run check. */
  commandLines?: (pids: number[]) => Promise<Map<number, string>>;
  /** Which processes are `pa run-tracked` wrappers (production: by command
   *  line). Tests narrow it so other runs on the machine stay out. */
  isTrackedWrapper?: (pid: number, cmdline: string) => boolean;
  isEnabled?: () => boolean;
  /** The restart call (production: `svcCommand(['restart','voice-inbox'], deps)`). */
  restart?: (args: string[], deps: SvcDeps) => Promise<number>;
}

let testDeps: InboxIdleRestartDeps = {};

export function setInboxIdleRestartDepsForTest(partial: InboxIdleRestartDeps): void {
  testDeps = { ...testDeps, ...partial };
}

export function resetInboxIdleRestartStateForTest(): void {
  staleState = null;
  testDeps = {};
}

function activeSvcDeps(): SvcDeps {
  return testDeps.svcDeps ?? {};
}

function serverPid(): number | null {
  return voiceInboxServicePid(activeSvcDeps());
}

async function resolveProcessStartTime(pid: number): Promise<number | null> {
  if (testDeps.processStartTime) return await testDeps.processStartTime(pid);
  const snapshot = await getProcessSnapshot(undefined, true);
  return getProcessStartTime(pid, snapshot);
}

async function resolveNewestDistMtime(): Promise<number> {
  if (testDeps.newestDistMtime) return await testDeps.newestDistMtime();
  return getNewestDistMtime();
}

async function resolveHasBuildOrTestLock(now: number): Promise<boolean> {
  return testDeps.hasBuildOrTestLock ? testDeps.hasBuildOrTestLock() : hasBuildOrTestLock(now);
}

async function resolveHasLiveBuildOrTestRun(): Promise<boolean> {
  return testDeps.hasLiveBuildOrTestRun ? testDeps.hasLiveBuildOrTestRun() : hasLiveBuildOrTestRun();
}

function resolveIsEnabled(): boolean {
  return testDeps.isEnabled ? testDeps.isEnabled() : getIdleRestartEnabled();
}

function resolveRestart(args: string[], deps: SvcDeps): Promise<number> {
  return testDeps.restart ? testDeps.restart(args, deps) : svcCommand(args, deps);
}

async function getDistPaths(): Promise<string[]> {
  const repoRoot = await repoRootFromModule(__filename);
  return [
    join(repoRoot, 'projects', 'voice-inbox', 'dist'),
    join(repoRoot, 'pa', 'dist', 'src'),
  ];
}

async function getNewestDistMtime(): Promise<number> {
  let newest = 0;
  for (const distPath of await getDistPaths()) {
    if (!existsSync(distPath)) continue;
    try {
      const entries = readdirSync(distPath, { recursive: true, encoding: 'utf8' });
      for (const entry of entries) {
        const fullPath = join(distPath, entry);
        try {
          const s = statSync(fullPath);
          if (s.isFile() && s.mtimeMs > newest) {
            newest = s.mtimeMs;
          }
        } catch {
          // skip unreadable
        }
      }
    } catch {
      // skip unreadable dir
    }
  }
  return newest;
}

function getProcessStartTime(pid: number, snapshot: Map<number, ProcessRecord>): number | null {
  const record = snapshot.get(pid);
  if (record?.createdMs !== undefined && record.createdMs > 0) {
    return record.createdMs;
  }
  return null;
}

/** Script names that are a build, test or gate by convention. */
const BUILD_OR_TEST_SCRIPT_RE =
  /^(?:run-build\.sh|run-verify\.sh|run-tests\.mjs|build\.mjs|gate[_-]\S*\.(?:ps1|sh|py|mjs|js)|test_\S*\.py|\S*_test\.py)$/i;
/** Test and compile tools, as a program or as the script an interpreter runs. */
const TOOL_RE = /^(?:tsc|vitest|jest|pytest)(?:\.(?:js|mjs|cjs))?$/i;
/** Every file name that can end a script path containing spaces. */
const KNOWN_SCRIPT_RE = new RegExp(
  `${BUILD_OR_TEST_SCRIPT_RE.source}|${TOOL_RE.source}|^(?:npm-cli\\.js|npx-cli\\.js|pa(?:\\.js)?)$`,
  'i',
);
const SCRIPT_EXT_RE = /\.(?:sh|ps1|py|mjs|cjs|js|ts)$/i;
const SHELL_RE = /^(?:bash|sh|zsh|dash)$/i;
const POWERSHELL_RE = /^(?:powershell|pwsh)$/i;
const NODE_RE = /^(?:node|tsx)$/i;
const PYTHON_RE = /^python[\d.]*$/i;
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file',
  '--conditions', '-C', '--title', '--test-reporter', '--test-reporter-destination',
]);
const POWERSHELL_VALUE_FLAGS = /^-(?:executionpolicy|ep|ex|windowstyle|w|workingdirectory|wd|inputformat|outputformat|version|v)$/i;

function tokenize(cmdline: string): string[] {
  return cmdline.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
}

function unquote(token: string): string {
  return token.replace(/^["']|["']$/g, '');
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? '';
}

function programName(token: string): string {
  return baseName(unquote(token)).replace(/\.(?:exe|cmd)$/i, '');
}

function isFile(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The script path starting at `tokens[at]`. `ps` prints arguments unquoted, so
 *  a path with spaces arrives as several tokens: they are joined only while
 *  that ends in a known script name. Otherwise the first token is the script. */
function scriptAt(tokens: string[], at: number): { script: string; args: string[] } {
  const first = unquote(tokens[at]);
  const asIs = { script: first, args: tokens.slice(at + 1) };
  const complete = first !== tokens[at] || SCRIPT_EXT_RE.test(first) || KNOWN_SCRIPT_RE.test(baseName(first));
  if (complete || !/[\\/]/.test(first) || isFile(first)) return asIs;
  let joined = first;
  for (let i = at + 1; i < tokens.length; i++) {
    // A flag, a quote or another path starts an argument, not more of this path.
    if (/^(?:["'-]|\.{0,2}[\\/]|[a-z]:)/i.test(tokens[i])) break;
    joined += ` ${tokens[i]}`;
    if (/[\\/]/.test(tokens[i]) && KNOWN_SCRIPT_RE.test(baseName(joined))) {
      return { script: joined, args: tokens.slice(i + 1) };
    }
    if (SCRIPT_EXT_RE.test(tokens[i])) break;
  }
  return asIs;
}

type Invocation =
  | { script: string; args: string[] }
  | { module: string }
  | { commandText: string }
  | { nodeTest: true }
  | null;

/** What does this interpreter run? Its own flags and their values are skipped. */
function invocation(program: string, tokens: string[]): Invocation {
  for (let i = 0; i < tokens.length; i++) {
    const flag = unquote(tokens[i]);
    const isCmdFlag = /^cmd$/i.test(program) && /^\/[a-z?](?::\S*)?$/i.test(flag);
    if (!flag.startsWith('-') && !isCmdFlag) return scriptAt(tokens, i);
    if (POWERSHELL_RE.test(program)) {
      if (flag.length > 1 && '-command'.startsWith(flag.toLowerCase())) {
        return { commandText: tokens.slice(i + 1).join(' ') };
      }
      if (POWERSHELL_VALUE_FLAGS.test(flag)) i++;
    } else if (SHELL_RE.test(program)) {
      // What an inline `-c` string runs shows up as a child process.
      if (/^-[a-z]*c$/.test(flag)) return null;
      if (/^-o$/i.test(flag)) i++;
    } else if (NODE_RE.test(program)) {
      if (flag === '--test') return { nodeTest: true };
      if (/^(?:-e|-p|-pe|--eval|--print)$/.test(flag)) return null;
      if (NODE_VALUE_FLAGS.has(flag)) i++;
    } else if (PYTHON_RE.test(program)) {
      if (flag === '-c') return null;
      if (flag === '-m') return { module: unquote(tokens[i + 1] ?? '') };
      if (flag === '-W' || flag === '-X') i++;
    }
  }
  return null;
}

function isInterpreter(program: string): boolean {
  return [SHELL_RE, POWERSHELL_RE, NODE_RE, PYTHON_RE, /^cmd$/i].some((re) => re.test(program));
}

function isTool(name: string, args: string[]): boolean {
  if (!TOOL_RE.test(name)) return false;
  // A watching compiler never finishes, so it must not hold the restart.
  return !(/^tsc/i.test(name) && args.some((a) => a === '-w' || a === '--watch'));
}

/** `npx <tool>` and `npm exec <tool>`. */
function isNpxBuildOrTest(args: string[]): boolean {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += ['-p', '--package'].includes(args[i]) ? 2 : 1;
  return i < args.length && isBuildOrTestCommand(args.slice(i).join(' '));
}

function isNpmBuildOrTest(args: string[]): boolean {
  const words: string[] = [];
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    if (['--prefix', '-C', '--workspace', '-w'].includes(args[i])) i++;
    else if (!args[i].startsWith('-')) words.push(args[i]);
  }
  if (words[0] === 'exec' || words[0] === 'x') {
    return isNpxBuildOrTest(args.slice(args.indexOf(words[0]) + 1).filter((a) => a !== '--'));
  }
  const script = words[0] === 'run' || words[0] === 'run-script' ? words[1] : words[0] === 't' ? 'test' : words[0];
  return /^(?:build|test)(?::.*)?$/.test(script ?? '');
}

/** Is this process command line itself a build, test or gate? Decided by the
 *  program (first token) and, for a shell or interpreter, the script it runs.
 *  Arguments never count, so a worker whose prompt names `npm test` or a build
 *  script is not one. PowerShell `-Command` text is read as its own command. */
export function isBuildOrTestCommand(cmdline: string): boolean {
  const tokens = tokenize(cmdline);
  if (tokens.length === 0) return false;
  const program = programName(tokens[0]);
  const args = tokens.slice(1);
  if (BUILD_OR_TEST_SCRIPT_RE.test(program) || isTool(program, args)) return true;
  if (program === 'npm') return isNpmBuildOrTest(args);
  if (program === 'npx') return isNpxBuildOrTest(args);
  if (!isInterpreter(program)) return false;

  const run = invocation(program, args);
  if (run === null) return false;
  if ('nodeTest' in run) return true;
  if ('module' in run) return /^(?:pytest|unittest)$/.test(run.module);
  if ('commandText' in run) {
    const text = run.commandText.replace(/^["']|["']$/g, '').replace(/^\s*[&.]\s+/, '');
    return text.split(/[;|&]+/).some((part) => {
      const first = tokenize(part)[0];
      return first !== undefined && !POWERSHELL_RE.test(programName(first)) && isBuildOrTestCommand(part.trim());
    });
  }
  const name = baseName(run.script);
  if (name === 'npm-cli.js') return isNpmBuildOrTest(run.args);
  if (name === 'npx-cli.js') return isNpxBuildOrTest(run.args);
  return BUILD_OR_TEST_SCRIPT_RE.test(name) || isTool(name, run.args);
}

/** Is this a `pa run-tracked` wrapper process? The program must be `pa`, or
 *  node running `pa.js`. */
export function isRunTrackedWrapper(cmdline: string): boolean {
  const tokens = tokenize(cmdline);
  if (tokens.length === 0) return false;
  const program = programName(tokens[0]);
  if (program === 'pa') return tokens[1] === 'run-tracked';
  if (!NODE_RE.test(program)) return false;
  const run = invocation(program, tokens.slice(1));
  return run !== null && 'script' in run && /^pa(?:\.js)?$/i.test(baseName(run.script)) && run.args[0] === 'run-tracked';
}

/** The async-work registry records no command, so read it off the processes
 *  running under each tracked run's wrapper. A wrapper writes no row between
 *  start and exit, and the 6 h prune then deletes a still-running one, so the
 *  wrappers are also found in the process table itself. */
async function hasLiveBuildOrTestRun(): Promise<boolean> {
  const snapshot = testDeps.processSnapshot
    ? await testDeps.processSnapshot()
    : await getProcessSnapshot(undefined, true);
  // An unreadable process table proves nothing: never cut a possible build.
  if (snapshot.size === 0) return true;
  // The POSIX snapshot carries no command lines; this fetches them.
  const cmdlines = await (testDeps.commandLines ?? getCommandLines)([...snapshot.keys()]);
  if (cmdlines.size === 0) return true;

  // No age window and no `live` flag: both expire a long run. A dead wrapper
  // has no descendants in the table, so it cannot block.
  const rows = await readLiveAsyncWork(Date.now(), { windowMs: Number.MAX_SAFE_INTEGER });
  const wrappers = rows
    .filter((r) => ['started', 'running', 'blocked'].includes(r.state))
    .flatMap((r) => (r.pid === null ? [] : [r.pid]));
  const isWrapper = testDeps.isTrackedWrapper ?? ((_pid: number, cmd: string) => isRunTrackedWrapper(cmd));
  for (const [pid, cmd] of cmdlines) {
    if (isWrapper(pid, cmd)) wrappers.push(pid);
  }

  const children = new Map<number, number[]>();
  for (const [pid, record] of snapshot) {
    children.set(record.parentPid, [...(children.get(record.parentPid) ?? []), pid]);
  }
  const descendants = new Set<number>();
  // Descendants only: the wrapper itself is never the build.
  const queue = wrappers.flatMap((pid) => children.get(pid) ?? []);
  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    if (descendants.has(pid)) continue;
    // The shell and `ps` that took the snapshot are our own and have exited by
    // the time command lines are read; they show when this process is tracked.
    if (!cmdlines.has(pid) && snapshot.get(pid)?.parentPid === process.pid) continue;
    descendants.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  if (descendants.size === 0) return false;

  const running = [...descendants].map((pid) => cmdlines.get(pid) ?? '');
  // One unreadable descendant could be the build.
  return running.some((cmd) => !cmd || isBuildOrTestCommand(cmd));
}

/** Builds and tests share the one `@build` reservation (build-lock.ts). */
async function hasBuildOrTestLock(now: number): Promise<boolean> {
  const active = await readActive(now);
  return active.some((r) => r.paths.includes(BUILD_LOCK_RESOURCE));
}

function getIdleRestartEnabled(): boolean {
  try {
    const parsed = parseYaml(readFileSync(configPath(), 'utf8'));
    const vi = parsed?.voice_inbox;
    if (vi && typeof vi.idle_restart === 'boolean') {
      return vi.idle_restart;
    }
  } catch {
    // missing/unparsable config — stay off
  }
  return false; // opt-in: off unless the config says true
}

async function performRestart(ctx: MaintenanceJobContext): Promise<{ success: boolean; newPid: number | null; detail: string }> {
  const result = await resolveRestart(['restart', 'voice-inbox'], activeSvcDeps());
  const newPid = serverPid();
  const nowIso = new Date(ctx.now).toISOString();
  const distMtime = await resolveNewestDistMtime();
  const distBuiltIso = distMtime > 0 ? new Date(distMtime).toISOString() : 'unknown';

  if (result === 0 && newPid !== null) {
    const startTime = await resolveProcessStartTime(newPid);
    if (startTime !== null && startTime > ctx.now - 30_000) {
      log('info', MODULE, `inbox-idle-restart: restarted to load dist built ${distBuiltIso}`, {
        newPid,
        startTime: new Date(startTime).toISOString(),
        distBuilt: distBuiltIso,
      });
      return { success: true, newPid, detail: `restarted to load dist built ${distBuiltIso}` };
    }
    log('warn', MODULE, 'inbox-idle-restart: restart succeeded but new pid start time not confirmed', {
      newPid,
      distBuilt: distBuiltIso,
    });
    return { success: false, newPid, detail: 'restart succeeded but new pid start time not confirmed' };
  }
  log('warn', MODULE, 'inbox-idle-restart: restart command failed', { exitCode: result });
  return { success: false, newPid: null, detail: `restart command failed with exit code ${result}` };
}

export const inboxIdleRestartJob: MaintenanceJob = {
  name: 'inbox-idle-restart',
  host: 'pa',
  everyMs: JOB_EVERY_MS,
  description: 'Restart voice-inbox server when dist is newer than server start and no build or test is running.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  runWhen: 'always',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    if (!resolveIsEnabled()) {
      return { touched: 0 };
    }

    const pid = serverPid();
    if (pid === null) {
      if (staleState) {
        staleState.consecutiveIdleTicks = 0;
      }
      return { touched: 0 };
    }

    const serverStartTime = await resolveProcessStartTime(pid);
    if (serverStartTime === null) {
      if (staleState) {
        staleState.consecutiveIdleTicks = 0;
      }
      return { touched: 0 };
    }

    // Restarted by anyone: whatever was pending belonged to the old server.
    if (staleState && Math.abs(serverStartTime - staleState.serverStartTime) > START_TIME_JITTER_MS) {
      staleState.serverStartTime = serverStartTime;
      staleState.firstStaleAt = null;
      staleState.consecutiveIdleTicks = 0;
    }

    const newestDistMtime = await resolveNewestDistMtime();
    const isStale = newestDistMtime > serverStartTime;

    if (!isStale) {
      if (staleState) {
        staleState.firstStaleAt = null;
        staleState.consecutiveIdleTicks = 0;
      }
      return { touched: 0 };
    }

    staleState ??= {
      serverStartTime,
      firstStaleAt: null,
      consecutiveIdleTicks: 0,
      lastRestartAt: null,
      lastCeilingWarnAt: null,
    };
    const firstStaleAt = (staleState.firstStaleAt ??= ctx.now);

    // Conversations never block: they resume themselves after a restart.
    const busyWith = (await resolveHasBuildOrTestLock(ctx.now))
      ? '@build reservation'
      : (await resolveHasLiveBuildOrTestRun())
        ? 'tracked build/test run'
        : hasFreshWatchdogPauseMarker(ctx.now)
          ? 'watchdog pause marker'
          : null;
    const isIdle = busyWith === null;
    staleState.consecutiveIdleTicks = isIdle ? staleState.consecutiveIdleTicks + 1 : 0;

    const staleDurationMs = ctx.now - firstStaleAt;

    // Also when idle: restarts that keep failing must be heard.
    if (
      staleDurationMs > STALE_CEILING_MS &&
      (staleState.lastCeilingWarnAt === null || ctx.now - staleState.lastCeilingWarnAt >= CEILING_WARN_INTERVAL_MS)
    ) {
      log('warn', MODULE, 'inbox-idle-restart: STALE > 6h with no idle window', {
        staleDurationHours: (staleDurationMs / HOUR).toFixed(1),
        busyWith,
      });
      staleState.lastCeilingWarnAt = ctx.now;
    }

    if (staleState.lastRestartAt !== null && ctx.now - staleState.lastRestartAt < COOLDOWN_MS) {
      return { touched: 0 };
    }

    const capReached = staleDurationMs >= PENDING_CAP_MS;
    if (isIdle && (capReached || staleState.consecutiveIdleTicks >= IDLE_TICKS_REQUIRED)) {
      const result = await performRestart(ctx);
      if (result.success) {
        staleState.lastRestartAt = ctx.now;
        staleState.consecutiveIdleTicks = 0;
        staleState.firstStaleAt = null;
        return { touched: 1, detail: { ...result, staleDurationMs } };
      }
      return { touched: 0, detail: { ...result, staleDurationMs } };
    }

    return { touched: 0, detail: { staleDurationMs, consecutiveIdleTicks: staleState.consecutiveIdleTicks, isStale, isIdle } };
  },
};