/**
 * `pa svc` — the service verb backend (telegram-optional-channel wave 5,
 * spec D17): one allowlisted map behind the bot's control-plane
 * `/restart|/start|/stop <svc>` verbs and the `pa svc` CLI itself.
 *
 * Service map:
 *   voice-inbox — PA-VoiceInbox-Server (stop_server.ps1 for `stop`;
 *                 run-server-hidden.vbs for `start`/`restart` — the SAME
 *                 fire-and-forget launcher the 1-minute watchdog fires.
 *                 run_server.ps1's bind-confirm waits up to 45 s, so exec'ing
 *                 it synchronously under the 30 s op budget kills it
 *                 mid-confirm and the lock is never written — status then
 *                 misreports "stopped" while the orphaned node binds anyway.
 *                 The VBS returns instantly, run_server.ps1 writes
 *                 server.lock on its own schedule, and `pa svc status` is
 *                 the honest read-back).
 *   relay       — PA-VoiceInbox-RelayPoller (relay_start.ps1;
 *                 relay-poller.lock verified-holder kill — the lock's pid is
 *                 taskkilled only after its command line proves it's the
 *                 poller, the same doctrine Invoke-VoiceInboxStopServer uses).
 *                 darwin: LaunchAgent `com.pa.voice-inbox-relay[-<hash>]`
 *                 (cloud-gateway WP-11, contract 9.5) — bootout keeps the
 *                 plist; start requires <PA_HOME>/voice-inbox/relay.json
 *                 from the provisioning bundle and rewrites the wrapper +
 *                 plist before bootstrap.
 *   catchup     — scheduledTaskName('PA-Catchup') (schtasks /run|/end|/query).
 *
 * The `bot` service arm died with the telegram-elimination wave (WP-07,
 * 2026-11-15): PA-Telegram-Bot retires at WP-12, so the verb disappears
 * first — ops uses `schtasks` directly in the interim (OPS-7).
 *
 * ALL exec is execFileSync argv arrays — never a shell string with
 * interpolated input (the names/ops are allowlisted constants anyway);
 * windowsHide:true on every spawn; ≤30 s per op.
 */

import { execFileSync, spawn, type ExecFileSyncOptionsWithStringEncoding } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { homedir, platform } from 'os';
import { paHome } from '../paths.js';
import { scheduledTaskName, relayPollerTaskName } from '../scheduler.js';
import { repoRootFromModule, walkUpToRepoRoot } from '../lib/git-root.js';
import {
  buildRelayLaunchdPlist,
  buildRelayPollerSh,
  buildViLaunchdPlist,
  buildViServerSh,
  launchAgentsDir,
  relayLaunchdLabel,
  relayPollerWrapperPath,
  viLaunchdLabel,
  viLaunchdPlistPath,
  viServerWrapperPath,
} from '../lib/launchd.js';

/** The D17 allowlist — single source of truth. The bot's control-plane.ts
 *  imports this same array for its verb usage strings; the `bot` entry left
 *  with WP-07 (telegram-elimination 2026-11-15). */
export const SVC_NAMES = ['voice-inbox', 'relay', 'catchup'] as const;
export type SvcName = (typeof SVC_NAMES)[number];
export type SvcOp = 'status' | 'start' | 'stop' | 'restart';

export interface SvcResult {
  svc: string;
  op: SvcOp;
  ok: boolean;
  detail: string;
}

/** Injectable exec seam — shape mirrors execFileSync(file, args, opts). Tests
 *  assert the argv ARRAYS (the no-shell-string contract is only provable
 *  there). */
export type SvcExecFn = (
  file: string,
  args: readonly string[],
  opts: ExecFileSyncOptionsWithStringEncoding,
) => string | Buffer;

/** Detached-spawn seam (WP-05) — the POSIX catchup watchdog is launched
 *  fire-and-forget. The stub shape mirrors `spawn(file, args, opts)`; the
 *  returned object is `.unref()`'d. */
export type SvcSpawnFn = (
  file: string,
  args: readonly string[],
  opts: { detached?: boolean; stdio?: 'ignore' | 'inherit' | 'pipe'; windowsHide?: boolean },
) => { unref?: () => void };

/** Signal seam (WP-05) — POSIX stop/restart sends SIGTERM then SIGKILL to
 *  the lock pid. Mirrors `process.kill(pid, signal)`. */
export type SvcKillFn = (pid: number, signal: string | number) => void;

/** Fully-resolved dep set (post-defaults) — `svcOp`/`svcStatus` and the POSIX
 *  helpers take this; `viServerJsPath` stays optional because it resolves
 *  lazily per-op (async repoRootFromModule). */
export type ResolvedSvcDeps = Required<Pick<SvcDeps,
  'execFn' | 'paHomeDir' | 'scriptsDir' | 'isAliveFn' |
  'platform' | 'spawnFn' | 'killFn' | 'userHomeDir'>> &
  Pick<SvcDeps, 'viServerJsPath' | 'relayPollerJsPath'>;

export interface SvcDeps {
  execFn?: SvcExecFn;
  /** Override for tests; default paHome(). */
  paHomeDir?: string;
  /** Override for tests; default <repo>/projects/voice-inbox/scripts. */
  scriptsDir?: string;
  isAliveFn?: (pid: number) => boolean;
  platform?: NodeJS.Platform;
  /** Detached-spawn seam for the POSIX catchup watchdog (WP-05). Default `spawn`
   *  — the child is launched detached + stdio ignored + unref'd so `pa svc
   *  start catchup` returns while the watchdog pins the loop. */
  spawnFn?: SvcSpawnFn;
  /** Signal seam for POSIX lock-pid kills (WP-05). Default process.kill —
   *  tests inject a capture so no real pid is ever signalled. */
  killFn?: SvcKillFn;
  /** Override for tests; default os.homedir(). The darwin arm writes under
   *  <userHome>/Library/LaunchAgents — injected so tests never touch the
   *  operator's real LaunchAgents dir. */
  userHomeDir?: string;
  /** Override for tests; default <repo>/projects/voice-inbox/dist/server.js
   *  via repoRootFromModule (async). Injected so tests never need a built
   *  voice-inbox dist. */
  viServerJsPath?: string;
  /** Override for tests; default <repo>/projects/voice-inbox/scripts/
   *  relay_poller.mjs via repoRootFromModule (async). Injected so the darwin
   *  relay arm's tests never need the live vi tree (cloud-gateway WP-11). */
  relayPollerJsPath?: string;
  /** Console seam — tests capture rows; defaults to console.log/error. */
  out?: (line: string) => void;
  err?: (line: string) => void;
}

const USAGE =
  'Usage: pa svc status [name] | pa svc start|stop|restart <name>\n' +
  `  services: ${SVC_NAMES.join(', ')}`;

const EXEC_OPTS: ExecFileSyncOptionsWithStringEncoding = {
  encoding: 'utf8',
  windowsHide: true,
  timeout: 30_000,
  maxBuffer: 1024 * 1024,
};

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** execFileSync that never throws — returns {ok, stdout, stderr}. The ≤30 s
 *  budget is EXEC_OPTS.timeout; a timeout reads as a failed op, honestly. */
function runArgv(
  execFn: SvcExecFn,
  file: string,
  args: readonly string[],
): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFn(file, args, EXEC_OPTS);
    return { ok: true, stdout: String(stdout ?? ''), stderr: '' };
  } catch (err: any) {
    const stderrRaw = err?.stderr;
    const stderr = stderrRaw == null ? '' : String(stderrRaw).trim();
    return {
      ok: false,
      stdout: err?.stdout == null ? '' : String(err.stdout),
      stderr: stderr || err?.message || String(err),
    };
  }
}

interface LockJson { pid: number }

function readLockPid(lockPath: string): number | null {
  try {
    // BOM-safe (mirrors Read-VoiceInboxServerLock in server-lifecycle.psm1):
    // run_server.ps1 writes server.lock via PS5.1 `Set-Content -Encoding utf8`,
    // which prepends a UTF-8 BOM that JSON.parse rejects — unhandled it read
    // every live voice-inbox server as "stopped".
    const raw = readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as Partial<LockJson> | number;
    const pid = typeof parsed === 'number' ? parsed : Number(parsed?.pid);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function defaultScriptsDir(): string | null {
  try {
    return join(walkUpToRepoRoot(dirname(__filename)), 'projects', 'voice-inbox', 'scripts');
  } catch {
    return null;
  }
}

/** `schtasks /query /tn <name> /fo csv /nh` → the task's Status column, or
 *  'not installed' when the task doesn't exist / the query errors. */
function queryScheduledTask(execFn: SvcExecFn, taskName: string): string {
  const r = runArgv(execFn, 'schtasks', ['/query', '/tn', taskName, '/fo', 'csv', '/nh']);
  if (!r.ok) return 'not installed';
  const firstLine = r.stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
  if (!firstLine) return 'not installed';
  // CSV row: "TaskName","Next Run Time","Status" — the LAST quoted field is
  // Status; TaskName can itself contain commas so never split naively.
  const fields = firstLine.match(/"([^"]*)"/g);
  if (!fields || fields.length < 3) return 'installed';
  return fields[fields.length - 1].replace(/^"|"$/g, '') || 'installed';
}

function lockFileFor(deps: Required<Pick<SvcDeps, 'paHomeDir'>>, name: SvcName): string | null {
  switch (name) {
    case 'voice-inbox': return join(deps.paHomeDir, 'voice-inbox', 'server.lock');
    case 'relay': return join(deps.paHomeDir, 'voice-inbox', 'relay-poller.lock');
    // The long-lived `pa catchup --loop` heartbeats into a bare-pid file
    // (catchupLoopLockPath, pa/src/lib/catchup-contract.ts) — same read shape
    // as the JSON locks (a bare number parses through JSON.parse).
    case 'catchup': return join(deps.paHomeDir, 'catchup-loop.lock');
  }
}

function taskNameFor(name: SvcName): string {
  switch (name) {
    // vi joins scheduledTaskName isolation (sync's service arms register the derived name; pa svc must query the same name)
    case 'voice-inbox': return scheduledTaskName('PA-VoiceInbox-Server');
    // relay: bare literal (relay_setup.mjs registers it) plus the instance suffix when profile.task_suffix is set
    case 'relay': return relayPollerTaskName();
    case 'catchup': return scheduledTaskName('PA-Catchup');
  }
}

function svcStatus(name: SvcName, deps: ResolvedSvcDeps): SvcResult {
  if (deps.platform !== 'win32') return posixSvcStatus(name, deps);
  const task = queryScheduledTask(deps.execFn, taskNameFor(name));
  const lockPath = lockFileFor({ paHomeDir: deps.paHomeDir }, name);
  const pid = lockPath ? readLockPid(lockPath) : null;
  const alive = pid !== null && deps.isAliveFn(pid);
  let detail: string;
  if (alive) {
    detail = `running (pid ${pid}; task ${task})`;
  } else if (pid !== null) {
    detail = `dead (lock pid ${pid} not alive; task ${task})`;
  } else if (task === 'not installed') {
    detail = 'not installed';
  } else {
    detail = `stopped (no live lock; task ${task})`;
  }
  return { svc: name, op: 'status', ok: true, detail };
}

// ---------------------------------------------------------------------------
// POSIX arms (profiles Phase 2 WP-05, spike G5; relay arm cloud-gateway
// WP-11). darwin gets the launchd arms for voice-inbox and relay; catchup
// runs the crontab-sentinel + lock ops on ANY POSIX; every other name
// reports the honest unsupported line. All exec rides the same runArgv
// argv-array seam as the Windows arms.
// ---------------------------------------------------------------------------

function posixUnsupported(name: SvcName, pf: NodeJS.Platform): string {
  return `${name} service ops are not supported on ${pf} (schtasks on win32; launchd on darwin for voice-inbox and relay)`;
}

/** `launchctl print gui/<uid>/<label>` tolerant parse — pid + state are
 *  whitespace-separated `key = value` lines. */
function parseLaunchctlPrint(stdout: string): { pid: number | null; state: string | null } {
  const pidM = stdout.match(/\bpid\s*=\s*(\d+)/);
  const stateM = stdout.match(/\bstate\s*=\s*(\w+)/);
  return {
    pid: pidM ? Number(pidM[1]) : null,
    state: stateM ? stateM[1] : null,
  };
}

function darwinUid(deps: ResolvedSvcDeps): string | null {
  const r = runArgv(deps.execFn, 'id', ['-u']);
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

/** Shared launchd status reader (WP-11): same shape for every darwin
 *  LaunchAgent service — only the svc name and the label differ. */
function darwinLaunchdStatus(name: SvcName, label: string, deps: ResolvedSvcDeps): SvcResult {
  const uid = darwinUid(deps);
  if (uid === null) {
    return { svc: name, op: 'status', ok: true, detail: 'unknown (id -u failed — cannot query launchd)' };
  }
  const r = runArgv(deps.execFn, 'launchctl', ['print', `gui/${uid}/${label}`]);
  if (!r.ok) return { svc: name, op: 'status', ok: true, detail: 'not installed' };
  const { pid, state } = parseLaunchctlPrint(r.stdout);
  // pid 0/negative is launchd's loaded-not-running marker — never feed it to
  // isAliveFn: process.kill(0,0) tests the caller's OWN process group and
  // always succeeds, which would misreport a stopped service as running
  // (deep-recheck F-H).
  if (pid !== null && pid > 0 && deps.isAliveFn(pid)) {
    return { svc: name, op: 'status', ok: true, detail: `running (pid ${pid}; launchd ${label})` };
  }
  if (pid !== null && pid > 0) {
    return { svc: name, op: 'status', ok: true, detail: `dead (pid ${pid} not alive; launchd ${label}, state ${state ?? 'unknown'})` };
  }
  return { svc: name, op: 'status', ok: true, detail: `stopped (loaded, no pid; launchd ${label}, state ${state ?? 'unknown'})` };
}

function darwinViStatus(deps: ResolvedSvcDeps): SvcResult {
  return darwinLaunchdStatus('voice-inbox', viLaunchdLabel(), deps);
}

function darwinRelayStatus(deps: ResolvedSvcDeps): SvcResult {
  return darwinLaunchdStatus('relay', relayLaunchdLabel(), deps);
}

function posixCatchupStatus(deps: ResolvedSvcDeps): SvcResult {
  const name: SvcName = 'catchup';
  const pid = readLockPid(join(deps.paHomeDir, 'catchup-loop.lock'));
  const alive = pid !== null && deps.isAliveFn(pid);
  const cron = runArgv(deps.execFn, 'crontab', ['-l']);
  const sentinel = `# ${scheduledTaskName('PA-Catchup')} (managed by pa schedules sync)`;
  const sentinelPresent = cron.ok && cron.stdout.includes(sentinel);
  if (alive) {
    return {
      svc: name, op: 'status', ok: true,
      detail: `running (pid ${pid}; cron sentinel ${sentinelPresent ? 'present' : 'missing — run `pa schedules sync`'})`,
    };
  }
  if (pid !== null) {
    return {
      svc: name, op: 'status', ok: true,
      detail: `dead (lock pid ${pid} not alive; cron sentinel ${sentinelPresent ? 'present' : 'missing — run \`pa schedules sync\`'})`,
    };
  }
  return {
    svc: name, op: 'status', ok: true,
    detail: sentinelPresent ? 'stopped (no live lock; cron sentinel present)' : 'not installed',
  };
}

function posixSvcStatus(name: SvcName, deps: ResolvedSvcDeps): SvcResult {
  if (name === 'catchup') return posixCatchupStatus(deps);
  if (name === 'voice-inbox' && deps.platform === 'darwin') return darwinViStatus(deps);
  if (name === 'relay' && deps.platform === 'darwin') return darwinRelayStatus(deps);
  return { svc: name, op: 'status', ok: true, detail: 'unsupported on this platform' };
}

/** The live voice-inbox server pid, resolved the SAME way `pa svc status
 *  voice-inbox` resolves it: launchd on darwin (the server runs as a
 *  LaunchAgent, so no Windows lock file exists), the run_server.ps1 lock on
 *  win32, and null elsewhere. Exported for the inbox-idle-restart maintenance
 *  job — it must never re-implement platform pid lookup. */
export function voiceInboxServicePid(deps: SvcDeps = {}): number | null {
  const resolved = resolveSvcDeps(deps);
  if (resolved.platform === 'darwin') {
    const uid = darwinUid(resolved);
    if (uid === null) return null;
    const r = runArgv(resolved.execFn, 'launchctl', ['print', `gui/${uid}/${viLaunchdLabel()}`]);
    if (!r.ok) return null;
    const { pid } = parseLaunchctlPrint(r.stdout);
    // pid 0/negative is launchd's loaded-not-running marker (deep-recheck F-H);
    // it is never a server pid.
    return pid !== null && pid > 0 ? pid : null;
  }
  if (resolved.platform === 'win32') {
    const lockPath = lockFileFor({ paHomeDir: resolved.paHomeDir }, 'voice-inbox');
    return lockPath ? readLockPid(lockPath) : null;
  }
  return null;
}

/** Graceful-then-force kill of a VERIFIED pid — the Stop-VoiceInboxProcessTree
 *  shape: taskkill, ~3 s settle window, then taskkill /F /T and a bounded
 *  poll. Atomics.wait keeps this synchronous (svc ops are sync by contract). */
function syncSleep(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin fallback — never reached on supported runtimes */ }
  }
}

function waitDead(isAliveFn: (pid: number) => boolean, pid: number, timeoutMs: number): boolean {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAliveFn(pid)) return true;
    syncSleep(250);
  }
  return !isAliveFn(pid);
}

function stopVerifiedPid(pid: number, deps: Required<Pick<SvcDeps, 'execFn' | 'isAliveFn'>>): boolean {
  if (!deps.isAliveFn(pid)) return true;
  runArgv(deps.execFn, 'taskkill', ['/PID', String(pid)]);
  if (waitDead(deps.isAliveFn, pid, 3_000)) return true;
  runArgv(deps.execFn, 'taskkill', ['/F', '/T', '/PID', String(pid)]);
  return waitDead(deps.isAliveFn, pid, 5_000);
}

/** relay-poller.lock verified-holder kill (D17): the lock's pid is touched
 *  only when a live process at that pid proves, by command line, that it IS
 *  the poller — matching Invoke-VoiceInboxStopServer's refusal posture. The
 *  pid is a validated positive integer before it ever reaches a command
 *  string. */
function relayStop(deps: Required<Pick<SvcDeps, 'execFn' | 'isAliveFn' | 'paHomeDir' | 'platform'>>): SvcResult {
  const name: SvcName = 'relay';
  const lockPath = join(deps.paHomeDir, 'voice-inbox', 'relay-poller.lock');
  const pid = readLockPid(lockPath);
  if (pid === null || !deps.isAliveFn(pid)) {
    return { svc: name, op: 'stop', ok: true, detail: 'no live poller (lock absent or holder dead) — nothing to stop' };
  }
  if (deps.platform !== 'win32') {
    return { svc: name, op: 'stop', ok: false, detail: `poller pid ${pid} alive but service ops are Windows-only` };
  }
  // Verified-holder proof: command line must contain relay_poller.mjs.
  const cmd = runArgv(deps.execFn, 'powershell', [
    '-NoProfile', '-Command',
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -OperationTimeoutSec 15 -ErrorAction SilentlyContinue).CommandLine`,
  ]);
  const cmdline = cmd.ok ? cmd.stdout.replace(/\0/g, '').trim() : '';
  if (!cmdline.toLowerCase().includes('relay_poller.mjs')) {
    return {
      svc: name, op: 'stop', ok: false,
      detail: `lock pid ${pid} is alive but its command line does not prove the relay poller — refusing to touch it`,
    };
  }
  if (!stopVerifiedPid(pid, deps)) {
    return { svc: name, op: 'stop', ok: false, detail: `poller pid ${pid} still running after graceful+force stop — investigate manually` };
  }
  return { svc: name, op: 'stop', ok: true, detail: `poller pid ${pid} stopped; the 1-minute watchdog tick re-raises it` };
}

function runPowerShellScript(
  scriptPath: string | null,
  deps: Required<Pick<SvcDeps, 'execFn' | 'platform'>>,
): { ok: boolean; detail: string } {
  if (deps.platform !== 'win32') {
    return { ok: false, detail: 'service ops are Windows-only (PowerShell scripts + Task Scheduler)' };
  }
  if (!scriptPath || !existsSync(scriptPath)) {
    return { ok: false, detail: `script not found: ${scriptPath ?? '(repo root unresolved)'}` };
  }
  const r = runArgv(deps.execFn, 'powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath]);
  const out = (r.stdout || r.stderr).trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
  return { ok: r.ok, detail: r.ok ? (out || 'ok') : `failed: ${(r.stderr || out || 'unknown error').slice(0, 300)}` };
}

/** darwin voice-inbox ops — launchd arm (WP-05). The wrapper + plist are
 *  (re)written on every start so a rebuilt dist or moved PA_HOME never
 *  leaves a stale artifact; bootout keeps the plist on disk (stop ≠
 *  uninstall — the next start re-bootstraps the same file). */
async function darwinViOp(
  op: Exclude<SvcOp, 'status'>,
  deps: ResolvedSvcDeps,
): Promise<SvcResult> {
  const name: SvcName = 'voice-inbox';
  const label = viLaunchdLabel();
  const uid = darwinUid(deps);
  if (uid === null) {
    return { svc: name, op, ok: false, detail: 'id -u failed — cannot address the launchd gui domain' };
  }

  if (op === 'stop') {
    const r = runArgv(deps.execFn, 'launchctl', ['bootout', `gui/${uid}/${label}`]);
    const plistPath = viLaunchdPlistPath(label, deps.userHomeDir);
    return {
      svc: name, op,
      ok: r.ok,
      detail: r.ok
        ? `booted out ${label} (plist kept at ${plistPath} — a later start re-bootstraps it)`
        : `launchctl bootout failed: ${(r.stderr || r.stdout || 'unknown error').slice(0, 300)}`,
    };
  }

  if (op === 'restart') {
    const print = runArgv(deps.execFn, 'launchctl', ['print', `gui/${uid}/${label}`]);
    if (print.ok) {
      const r = runArgv(deps.execFn, 'launchctl', ['kickstart', '-k', `gui/${uid}/${label}`]);
      return {
        svc: name, op,
        ok: r.ok,
        detail: r.ok
          ? `launchctl kickstart -k gui/${uid}/${label} succeeded`
          : `launchctl kickstart failed: ${(r.stderr || r.stdout || 'unknown error').slice(0, 300)}`,
      };
    }
    // Label absent → fall through to the start path (fresh bootstrap).
  }

  // start (and restart-with-absent-label): write artifacts then bootstrap.
  let serverJs: string;
  if (deps.viServerJsPath) {
    serverJs = deps.viServerJsPath;
  } else {
    try {
      serverJs = join(await repoRootFromModule(__filename), 'projects', 'voice-inbox', 'dist', 'server.js');
    } catch (err) {
      return { svc: name, op, ok: false, detail: `cannot resolve repo root for voice-inbox dist: ${(err as Error).message}` };
    }
  }
  if (!existsSync(serverJs)) {
    return { svc: name, op, ok: false, detail: `voice-inbox dist not built at ${serverJs}` };
  }
  const wrapperPath = viServerWrapperPath(deps.paHomeDir);
  mkdirSync(dirname(wrapperPath), { recursive: true });
  writeFileSync(wrapperPath, buildViServerSh({
    nodeDir: dirname(process.execPath),
    nodePath: process.execPath,
    serverJs,
    paHome: deps.paHomeDir,
  }), { mode: 0o755 });
  const plistPath = viLaunchdPlistPath(label, deps.userHomeDir);
  mkdirSync(launchAgentsDir(deps.userHomeDir), { recursive: true });
  const logDir = join(deps.paHomeDir, 'logs');
  // launchd will not create the log dir — a hand-built adopted home without
  // logs/ would drop every byte of server stdout/stderr (deep-recheck F-B).
  mkdirSync(logDir, { recursive: true });
  writeFileSync(plistPath, buildViLaunchdPlist({
    label,
    wrapperPath,
    logDir,
  }));

  const boot = runArgv(deps.execFn, 'launchctl', ['bootstrap', `gui/${uid}`, plistPath]);
  if (boot.ok) {
    return { svc: name, op, ok: true, detail: `launchctl bootstrap gui/${uid} ${plistPath} succeeded (${label} now KeepAlive)` };
  }
  // Bootstrap fails when the label is already loaded — prove it, then kickstart.
  const print = runArgv(deps.execFn, 'launchctl', ['print', `gui/${uid}/${label}`]);
  if (print.ok) {
    const kick = runArgv(deps.execFn, 'launchctl', ['kickstart', `gui/${uid}/${label}`]);
    return {
      svc: name, op,
      ok: kick.ok,
      detail: kick.ok
        ? `bootstrap refused (already loaded) — launchctl kickstart gui/${uid}/${label} succeeded`
        : `already loaded but launchctl kickstart failed: ${(kick.stderr || kick.stdout || 'unknown error').slice(0, 300)}`,
    };
  }
  return {
    svc: name, op, ok: false,
    detail: `launchctl bootstrap failed: ${(boot.stderr || boot.stdout || 'unknown error').slice(0, 300)}`,
  };
}

/** darwin relay-poller ops — launchd arm (cloud-gateway WP-11, contract
 *  9.5). The darwinViOp control flow with a provisioning gate: start refuses
 *  unless <PA_HOME>/voice-inbox/relay.json exists (written by copying it from
 *  the provisioning bundle `relay_setup.mjs --provision-only` produces — the
 *  poller secret still loads from <PA_HOME>/secrets.env via the wrapper's
 *  sed extraction). stop = bootout (plist kept); restart kickstarts a loaded
 *  label, else falls through to the start path; the wrapper + plist are
 *  (re)written on every start so a moved poller script or PA_HOME never
 *  leaves a stale artifact. */
async function darwinRelayOp(
  op: Exclude<SvcOp, 'status'>,
  deps: ResolvedSvcDeps,
): Promise<SvcResult> {
  const name: SvcName = 'relay';
  const label = relayLaunchdLabel();
  const uid = darwinUid(deps);
  if (uid === null) {
    return { svc: name, op, ok: false, detail: 'id -u failed — cannot address the launchd gui domain' };
  }

  if (op === 'stop') {
    const r = runArgv(deps.execFn, 'launchctl', ['bootout', `gui/${uid}/${label}`]);
    const plistPath = join(launchAgentsDir(deps.userHomeDir), `${label}.plist`);
    return {
      svc: name, op,
      ok: r.ok,
      detail: r.ok
        ? `booted out ${label} (plist kept at ${plistPath} — a later start re-bootstraps it)`
        : `launchctl bootout failed: ${(r.stderr || r.stdout || 'unknown error').slice(0, 300)}`,
    };
  }

  if (op === 'restart') {
    const print = runArgv(deps.execFn, 'launchctl', ['print', `gui/${uid}/${label}`]);
    if (print.ok) {
      const r = runArgv(deps.execFn, 'launchctl', ['kickstart', '-k', `gui/${uid}/${label}`]);
      return {
        svc: name, op,
        ok: r.ok,
        detail: r.ok
          ? `launchctl kickstart -k gui/${uid}/${label} succeeded`
          : `launchctl kickstart failed: ${(r.stderr || r.stdout || 'unknown error').slice(0, 300)}`,
      };
    }
    // Label absent → fall through to the start path (fresh bootstrap).
  }

  // start (and restart-with-absent-label): provisioning gate, then write
  // artifacts and bootstrap — the vi arm's exact control flow.
  const relayJsonPath = join(deps.paHomeDir, 'voice-inbox', 'relay.json');
  if (!existsSync(relayJsonPath)) {
    return { svc: name, op, ok: false, detail: 'relay not provisioned: copy relay.json from the provisioning bundle first' };
  }
  let pollerJs: string;
  if (deps.relayPollerJsPath) {
    pollerJs = deps.relayPollerJsPath;
  } else {
    try {
      pollerJs = join(await repoRootFromModule(__filename), 'projects', 'voice-inbox', 'scripts', 'relay_poller.mjs');
    } catch (err) {
      return { svc: name, op, ok: false, detail: `cannot resolve repo root for the relay poller: ${(err as Error).message}` };
    }
  }
  if (!existsSync(pollerJs)) {
    return { svc: name, op, ok: false, detail: `relay poller script not found at ${pollerJs}` };
  }
  const wrapperPath = relayPollerWrapperPath(deps.paHomeDir);
  mkdirSync(dirname(wrapperPath), { recursive: true });
  writeFileSync(wrapperPath, buildRelayPollerSh({
    nodeDir: dirname(process.execPath),
    nodePath: process.execPath,
    pollerJs,
    paHome: deps.paHomeDir,
  }), { mode: 0o755 });
  const plistPath = join(launchAgentsDir(deps.userHomeDir), `${label}.plist`);
  mkdirSync(launchAgentsDir(deps.userHomeDir), { recursive: true });
  const logDir = join(deps.paHomeDir, 'voice-inbox', 'logs');
  // launchd will not create the log dir — without it every byte of poller
  // stdout/stderr is dropped (the vi arm's deep-recheck F-B lesson).
  mkdirSync(logDir, { recursive: true });
  writeFileSync(plistPath, buildRelayLaunchdPlist({
    label,
    wrapperPath,
    logDir,
  }));

  const boot = runArgv(deps.execFn, 'launchctl', ['bootstrap', `gui/${uid}`, plistPath]);
  if (boot.ok) {
    return { svc: name, op, ok: true, detail: `launchctl bootstrap gui/${uid} ${plistPath} succeeded (${label} now KeepAlive)` };
  }
  // Bootstrap fails when the label is already loaded — prove it, then kickstart.
  const print = runArgv(deps.execFn, 'launchctl', ['print', `gui/${uid}/${label}`]);
  if (print.ok) {
    const kick = runArgv(deps.execFn, 'launchctl', ['kickstart', `gui/${uid}/${label}`]);
    return {
      svc: name, op,
      ok: kick.ok,
      detail: kick.ok
        ? `bootstrap refused (already loaded) — launchctl kickstart gui/${uid}/${label} succeeded`
        : `already loaded but launchctl kickstart failed: ${(kick.stderr || kick.stdout || 'unknown error').slice(0, 300)}`,
    };
  }
  return {
    svc: name, op, ok: false,
    detail: `launchctl bootstrap failed: ${(boot.stderr || boot.stdout || 'unknown error').slice(0, 300)}`,
  };
}

/** POSIX catchup ops — the crontab sentinel + catchup-loop.lock pair, valid
 *  on ANY POSIX platform (the WP-01 watchdog script self-pins PA_HOME/PATH
 *  and writes the lock; a kickstart-style relaunch is just respawning it). */
async function posixCatchupOp(
  op: Exclude<SvcOp, 'status'>,
  deps: ResolvedSvcDeps,
): Promise<SvcResult> {
  const name: SvcName = 'catchup';
  const lockPath = join(deps.paHomeDir, 'catchup-loop.lock');

  const stopIt = (): { ok: boolean; detail: string } => {
    const pid = readLockPid(lockPath);
    if (pid === null || !deps.isAliveFn(pid)) {
      return { ok: true, detail: 'no live loop (lock absent or holder dead) — nothing to stop' };
    }
    try {
      deps.killFn(pid, 'SIGTERM');
    } catch (err) {
      return { ok: false, detail: `SIGTERM to pid ${pid} failed: ${(err as Error).message}` };
    }
    if (!waitDead(deps.isAliveFn, pid, 3_000)) {
      try {
        deps.killFn(pid, 'SIGKILL');
      } catch (err) {
        return { ok: false, detail: `pid ${pid} survived SIGTERM; SIGKILL failed: ${(err as Error).message}` };
      }
      if (!waitDead(deps.isAliveFn, pid, 5_000)) {
        return { ok: false, detail: `pid ${pid} still running after SIGTERM+SIGKILL — investigate manually` };
      }
      return { ok: true, detail: `pid ${pid} stopped (SIGTERM ignored — SIGKILL force-stopped it)` };
    }
    return { ok: true, detail: `pid ${pid} stopped (SIGTERM)` };
  };

  const startIt = (): { ok: boolean; detail: string } => {
    // Resolve under deps.paHomeDir (the same seam the lock path uses) — the
    // env-pinned catchupWatchdogScriptPath() would point a caller that
    // injected paHomeDir ≠ PA_HOME at the wrong home's script.
    const scriptPath = join(deps.paHomeDir, 'run-catchup-watchdog.sh');
    if (!existsSync(scriptPath)) {
      return {
        ok: false,
        detail: `catchup watchdog script missing at ${scriptPath} — run 'pa schedules sync' first`,
      };
    }
    try {
      const child = deps.spawnFn('sh', [scriptPath], { detached: true, stdio: 'ignore', windowsHide: true });
      child?.unref?.();
    } catch (err) {
      return { ok: false, detail: `watchdog spawn failed: ${(err as Error).message}` };
    }
    return {
      ok: true,
      detail: `watchdog spawned (${scriptPath}) — the loop self-pins via the script's PA_HOME/PATH exports`,
    };
  };

  if (op === 'stop') return { svc: name, op, ...stopIt() };
  if (op === 'start') return { svc: name, op, ...startIt() };
  // restart = stop-then-start through the same arms.
  const stop = stopIt();
  if (!stop.ok) return { svc: name, op, ok: false, detail: `pre-restart stop failed: ${stop.detail}` };
  const start = startIt();
  return {
    svc: name, op,
    ok: start.ok,
    detail: `${stop.ok ? `stop: ${stop.detail}` : ''} | start: ${start.detail}`,
  };
}

/** POSIX op router (WP-05; relay added WP-11): darwin+voice-inbox and
 *  darwin+relay → launchd arms; catchup → crontab/lock arm on any POSIX;
 *  everything else is honestly unsupported. */
async function posixSvcOp(
  name: SvcName,
  op: Exclude<SvcOp, 'status'>,
  deps: ResolvedSvcDeps,
): Promise<SvcResult> {
  if (name === 'catchup') return posixCatchupOp(op, deps);
  if (name === 'voice-inbox' && deps.platform === 'darwin') return darwinViOp(op, deps);
  if (name === 'relay' && deps.platform === 'darwin') return darwinRelayOp(op, deps);
  return { svc: name, op, ok: false, detail: posixUnsupported(name, deps.platform) };
}

async function svcOp(name: SvcName, op: SvcOp, deps: ResolvedSvcDeps): Promise<SvcResult> {
  const scripts = deps.scriptsDir;

  if (deps.platform !== 'win32') return posixSvcOp(name, op as Exclude<SvcOp, 'status'>, deps);

  switch (name) {
    case 'voice-inbox': {
      // start/restart ride the watchdog's own hidden VBS launcher (see the
      // header note): fire-and-forget so the op returns inside the 30 s
      // budget while run_server.ps1's ≤45 s bind-confirm + server.lock write
      // proceed undisturbed. The launcher's own liveness+staleness gate
      // (live-node check, stale-build force-stop) decides whether a launch is
      // needed — this command never pre-judges it. `restart` stops the
      // verified holder via stop_server.ps1 (the lifecycle module refuses
      // foreign pids itself) before relaunching.
      if (op !== 'stop') {
        // NO client-side liveness short-circuit (deep-recheck pass 2): the VBS
        // launcher's own gate is STRICTER than svcStatus — it verifies the
        // lock pid is a live NODE process (tasklist IMAGENAME) and force-stops
        // stale builds. svcStatus only checks pid liveness, so a foreign pid
        // reusing the lock pid would make an "already running" answer a lie
        // that suppresses the launcher's self-heal. Firing the launcher is
        // always safe: a live, current holder makes it Quit 0.
        if (op === 'restart') {
          const stopScript = scripts ? join(scripts, 'stop_server.ps1') : null;
          const stop = runPowerShellScript(stopScript, deps);
          if (!stop.ok) {
            return { svc: name, op, ok: false, detail: `pre-restart stop failed: ${stop.detail}` };
          }
        }
        const vbs = scripts ? join(scripts, 'run-server-hidden.vbs') : null;
        if (deps.platform !== 'win32') {
          return { svc: name, op, ok: false, detail: 'service ops are Windows-only (wscript launcher + Task Scheduler)' };
        }
        if (!vbs || !existsSync(vbs)) {
          return { svc: name, op, ok: false, detail: `launcher not found: ${vbs ?? '(repo root unresolved)'}` };
        }
        const r = runArgv(deps.execFn, 'wscript', [vbs]);
        return {
          svc: name, op, ok: r.ok,
          detail: r.ok
            ? `relaunch triggered via run-server-hidden.vbs — run_server.ps1 confirms the bind and writes server.lock (verify: pa svc status voice-inbox)`
            : `launcher failed: ${(r.stderr || r.stdout || 'unknown error').slice(0, 300)}`,
        };
      }
      const script = scripts ? join(scripts, 'stop_server.ps1') : null;
      const r = runPowerShellScript(script, deps);
      return {
        svc: name, op, ok: r.ok,
        detail: r.ok ? `${r.detail} (the watchdog re-raises it within ~1 min)` : r.detail,
      };
    }
    case 'relay': {
      if (op === 'stop') return relayStop(deps);
      const script = scripts ? join(scripts, 'relay_start.ps1') : null;
      const r = runPowerShellScript(script, deps);
      return { svc: name, op, ok: r.ok, detail: r.detail };
    }
    case 'catchup': {
      const tn = scheduledTaskName('PA-Catchup');
      if (op === 'start') {
        const r = runArgv(deps.execFn, 'schtasks', ['/run', '/tn', tn]);
        return { svc: name, op, ok: r.ok, detail: r.ok ? `${tn} triggered` : `schtasks /run failed: ${(r.stderr || r.stdout).slice(0, 300)}` };
      }
      if (op === 'stop') {
        const r = runArgv(deps.execFn, 'schtasks', ['/end', '/tn', tn]);
        return {
          svc: name, op, ok: r.ok,
          detail: r.ok ? `${tn} ended (the schedule still owns the next tick)` : `schtasks /end failed: ${(r.stderr || r.stdout).slice(0, 300)}`,
        };
      }
      // restart = /end then /run — both argv-verbatim.
      const end = runArgv(deps.execFn, 'schtasks', ['/end', '/tn', tn]);
      const run = runArgv(deps.execFn, 'schtasks', ['/run', '/tn', tn]);
      const ok = run.ok; // /end failing on an already-stopped task is not fatal
      return {
        svc: name, op, ok,
        detail: ok
          ? `${tn} re-triggered${end.ok ? '' : ' (task was not running)'}`
          : `schtasks /run failed: ${(run.stderr || run.stdout).slice(0, 300)}`,
      };
    }
  }
}

/** Fill a SvcDeps bag with production defaults — the ONE resolver every svc
 *  entry point shares (`svcCommand` and `voiceInboxServicePid`). */
function resolveSvcDeps(deps: SvcDeps = {}): ResolvedSvcDeps {
  return {
    execFn: deps.execFn ?? ((file, a, o) => execFileSync(file, a as string[], o)),
    paHomeDir: deps.paHomeDir ?? paHome(),
    scriptsDir: deps.scriptsDir === undefined ? (defaultScriptsDir() ?? '') : deps.scriptsDir,
    isAliveFn: deps.isAliveFn ?? defaultIsAlive,
    platform: deps.platform ?? platform(),
    spawnFn: deps.spawnFn ?? ((file, a, o) => spawn(file, a as string[], o)),
    killFn: deps.killFn ?? ((pid, signal) => { process.kill(pid, signal); }),
    userHomeDir: deps.userHomeDir ?? homedir(),
    viServerJsPath: deps.viServerJsPath,
    relayPollerJsPath: deps.relayPollerJsPath,
  };
}

/**
 * `pa svc status [name]` | `pa svc start|stop|restart <name>`.
 * Exit codes: 0 ok (status ALWAYS exits 0 — it reports reality, never fails
 * on it); 1 op failed; 2 usage error / unknown name.
 */
export async function svcCommand(args: string[] = process.argv.slice(2), deps: SvcDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const err = deps.err ?? ((l: string) => console.error(l));
  const resolved = resolveSvcDeps(deps);

  const [op, name] = args;
  const isOp = (v: string | undefined): v is Exclude<SvcOp, 'status'> => v === 'start' || v === 'stop' || v === 'restart';
  const isName = (v: string | undefined): v is SvcName => (SVC_NAMES as readonly string[]).includes(v ?? '');

  if (op === 'status' || (op === undefined && name === undefined) || op === '--help' || op === '-h') {
    if (op === '--help' || op === '-h') {
      out(USAGE);
      return 0;
    }
    const names = name === undefined ? [...SVC_NAMES] : isName(name) ? [name] : null;
    if (names === null || args.length > 2) {
      err(name !== undefined && !isName(name) ? `unknown service "${name}" — services: ${SVC_NAMES.join(', ')}` : USAGE);
      return 2;
    }
    out('SERVICE      STATUS');
    for (const n of names) {
      const r = svcStatus(n, resolved);
      out(`${r.svc.padEnd(12)} ${r.detail}`);
    }
    return 0;
  }

  if (!isOp(op) || !isName(name) || args.length > 2) {
    err(USAGE);
    return 2;
  }

  // D5 fires before dispatch — status of the refusal text is a contract.
  const result = await svcOp(name, op, resolved);
  if (result.ok) {
    out(result.detail);
    return 0;
  }
  err(result.detail);
  return 1;
}
