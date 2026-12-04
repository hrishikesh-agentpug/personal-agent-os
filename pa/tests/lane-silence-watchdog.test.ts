import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  runLaneSilenceWatchdog,
  laneSilenceWatchdogJob,
  LANE_SILENCE_LIMIT_MS,
  WAVE_STALL_LIMIT_MS,
  RUN_LOG_ALIVE_MS,
  MAX_RELAUNCH_COUNT,
  DEFAULT_STATUS_FILES,
  QUOTA_FRESHNESS_LIMITS_MS,
  CHECK_LAUNCH,
  CHECK_WAVE,
  CHECK_QUOTA,
  type LaneSilenceWatchdogDeps,
  type LaneLaunchRecord,
  type LaneRelaunchRequest,
  type LaneAlertOpts,
} from '../src/lib/maintenance/jobs/lane-silence-watchdog.js';
import type { QuotaStateFile } from '../src/lib/model-router/quota-headroom.js';
import { infraAlertsPath, readInfraAlerts } from '../src/lib/maintenance/jobs/async-escalation-router.js';
import { findJob } from '../src/lib/maintenance/registry.js';
import { walkUpToRepoRoot } from '../src/lib/git-root.js';
import type { MaintenanceJobResult } from '../src/lib/maintenance/types.js';

/** The System-surface alert store under the test's PA_HOME temp dir. */
function laneAlerts(): Record<string, { key: string; subject: string; body: string; taskId: string | null }> {
  return readInfraAlerts(infraAlertsPath()) as Record<
    string,
    { key: string; subject: string; body: string; taskId: string | null }
  >;
}

interface CheckLaunchDetail {
  pending: number;
  healthy: number;
  relaunched: number;
  exhausted: number;
  launchesFile: string;
  launchesCorrupt: boolean;
  launchesWritten: boolean;
}

interface CheckWaveDetail {
  statusFilesChecked: string[];
  alerts: number;
  silent: string[];
}

interface CheckQuotaDetail {
  filesChecked: number;
  stale: Array<{ worker: string; source: QuotaStateFile['source']; ageMs: number; limitMs: number }>;
  alerts: number;
}

const NOW = Date.parse('2026-10-25T12:00:00.000Z');
const MINUTE = 60_000;

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

interface NotifyRecord {
  subject: string;
  body: string;
  opts?: LaneAlertOpts;
}

interface Harness {
  now: number;
  launches: Record<string, LaneLaunchRecord>;
  launchesWritten: string | null;
  statusFiles: Record<string, string>;
  statusMtimes: Record<string, number>;
  runLogFiles: Record<string, string>;
  runLogMtimes: Record<string, number>;
  pidAlive: Record<number, boolean>;
  killedPids: number[];
  relaunches: LaneRelaunchRequest[];
  nextPid: number;
  notifications: NotifyRecord[];
  deps: LaneSilenceWatchdogDeps;
}

function makeHarness(opts?: {
  now?: number;
  launches?: Record<string, LaneLaunchRecord>;
  statusFiles?: Record<string, string>;
  statusMtimes?: Record<string, number>;
  runLogFiles?: Record<string, string>;
  runLogMtimes?: Record<string, number>;
  quotaStates?: Record<string, QuotaStateFile>;
  pidAlive?: Record<number, boolean>;
  pidStartMs?: Record<number, number | null>;
  /** Fake terminal-task seam; default = every task is live (empty set). */
  terminalTaskIds?: (taskIds: readonly string[]) => Set<string>;
}): Harness {
  const now = opts?.now ?? NOW;
  const launchesPath = '/fake/lane-launches.json';

  const h = {
    now,
    launches: opts?.launches ? { ...opts.launches } : {},
    launchesWritten: null as string | null,
    statusFiles: opts?.statusFiles ?? {},
    statusMtimes: opts?.statusMtimes ?? {},
    runLogFiles: opts?.runLogFiles ?? {},
    runLogMtimes: opts?.runLogMtimes ?? {},
    pidAlive: opts?.pidAlive ?? {},
    killedPids: [] as number[],
    relaunches: [] as LaneRelaunchRequest[],
    nextPid: 100001,
    notifications: [] as NotifyRecord[],
  } as Harness;

  h.deps = {
    now: () => h.now,
    launchesFile: () => launchesPath,
    statusFiles: () => [...DEFAULT_STATUS_FILES],
    exists: (path: string) => {
      if (path === launchesPath) return true;
      return path in h.statusFiles || path in h.statusMtimes || path in h.runLogFiles || path in h.runLogMtimes;
    },
    readText: (path: string) => {
      if (path === launchesPath) return JSON.stringify(h.launches) + '\n';
      if (path in h.runLogFiles) return h.runLogFiles[path];
      return h.statusFiles[path] ?? null;
    },
    mtimeMs: (path: string) => h.statusMtimes[path] ?? 0,
    writeText: (path: string, text: string) => {
      if (path === launchesPath) {
        h.launchesWritten = text;
        try {
          h.launches = JSON.parse(text) as Record<string, LaneLaunchRecord>;
        } catch {
          // corrupt write — left as-is for inspection
        }
      }
    },
    isPidAlive: (pid: number) => h.pidAlive[pid] ?? false,
    pidStartMs: (pid: number) => opts?.pidStartMs?.[pid] ?? null, // never spawn the real PowerShell probe in tests
    killPid: (pid: number) => {
      h.killedPids.push(pid);
      return true;
    },
    relaunch: async (req: LaneRelaunchRequest) => {
      h.relaunches.push(req);
      return h.nextPid++;
    },
    readQuotaStates: async () => opts?.quotaStates ?? {},
    notifyUser: async (subject: string, body: string, opts?: LaneAlertOpts) => {
      h.notifications.push({ subject, body, opts });
    },
    terminalTaskIds: opts?.terminalTaskIds ?? ((ids: readonly string[]) => new Set<string>()),
    log: () => {},
    statusFileLogDir: (statusFilePath: string) => '/fake/logs',
    runLogMtimeMs: (path: string) => h.runLogMtimes[path] ?? 0,
  };

  return h;
}

function writtenLaunches(h: Harness): Record<string, LaneLaunchRecord> {
  assert.ok(h.launchesWritten, 'expected the launches file to be written');
  return JSON.parse(h.launchesWritten) as Record<string, LaneLaunchRecord>;
}

function statusLines(n: number): string {
  return Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');
}

function makeQuotaState(
  worker: string,
  atMsAgo: number,
  source: QuotaStateFile['source'],
): QuotaStateFile {
  return {
    schemaVersion: 1,
    worker,
    at: iso(atMsAgo),
    source,
    windows: [],
    headroom: 'unknown',
    confidence: 'unknown',
  };
}

function makeLaunch(rec: Partial<LaneLaunchRecord> = {}): LaneLaunchRecord {
  return {
    briefs: 'launch.briefs',
    queue: 'plans/foo/queue.txt',
    pid: 12345,
    label: 'wp2-dispatch',
    statusFile: DEFAULT_STATUS_FILES[0]!,
    initialLines: 10,
    launchedAt: iso(5 * MINUTE),
    relaunchCount: 0,
    state: 'pending',
    ...rec,
  };
}

describe('lane-silence-watchdog runLaneSilenceWatchdog', () => {
  const STATUS_PATH = DEFAULT_STATUS_FILES[0]!;

  // ---- Check (a): launch silence ----

  it('1. Check (a): healthy launch — status file gained lines -> marked healthy, no relaunch, no ping', async () => {
    const h = makeHarness({
      launches: {
        'wp2-dispatch': makeLaunch({
          initialLines: 10,
          launchedAt: iso(5 * MINUTE),
        }),
      },
      statusFiles: { [STATUS_PATH]: statusLines(12) },
    });

    const result = await runLaneSilenceWatchdog(h.now, h.deps);

    const written = writtenLaunches(h);
    assert.equal(written['wp2-dispatch'].state, 'healthy');
    assert.equal(h.relaunches.length, 0);
    assert.equal(Object.keys(laneAlerts()).filter((k) => k.startsWith('lane-watchdog:')).length, 0);
    assert.equal(h.killedPids.length, 0);
    const launchDetail = result.detail?.[CHECK_LAUNCH] as CheckLaunchDetail | undefined;
    assert.ok(launchDetail);
    assert.equal(launchDetail.healthy, 1);
    assert.equal(launchDetail.relaunched, 0);
    assert.equal(launchDetail.exhausted, 0);
  });

  it('2. Check (a): silent launch under 10 minutes -> stays pending, no relaunch, no ping', async () => {
    const h = makeHarness({
      launches: {
        'wp2-dispatch': makeLaunch({
          initialLines: 10,
          launchedAt: iso(5 * MINUTE),
        }),
      },
      statusFiles: { [STATUS_PATH]: statusLines(10) },
    });

    await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.launchesWritten, null);
    assert.equal(h.relaunches.length, 0);
    assert.equal(Object.keys(laneAlerts()).filter((k) => k.startsWith('lane-watchdog:')).length, 0);
    assert.equal(h.killedPids.length, 0);
  });

  it('3. Check (a): silent launch >= 10 minutes -> kills pid, relaunches, increments count, writes the relaunch infra alert', async () => {
    const h = makeHarness({
      launches: {
        'wp2-dispatch': makeLaunch({
          pid: 12345,
          initialLines: 10,
          launchedAt: iso(11 * MINUTE),
          relaunchCount: 0,
        }),
      },
      statusFiles: { [STATUS_PATH]: statusLines(10) },
      pidAlive: { 12345: true },
    });

    await runLaneSilenceWatchdog(h.now, h.deps);

    assert.deepEqual(h.killedPids, [12345]);
    assert.equal(h.relaunches.length, 1);
    assert.deepEqual(h.relaunches[0]!, {
      briefs: 'launch.briefs',
      queue: 'plans/foo/queue.txt',
      label: 'wp2-dispatch',
    });
    const written = writtenLaunches(h);
    assert.equal(written['wp2-dispatch'].state, 'pending');
    assert.equal(written['wp2-dispatch'].relaunchCount, 1);
    assert.equal(written['wp2-dispatch'].pid, 100001);
    assert.equal(written['wp2-dispatch'].launchedAt, new Date(h.now).toISOString());
    // 2026-11-11: the relaunch notice is a System-surface infra alert (keyed
    // per launchedAt), never a minted inbox thread.
    const relaunchKey = `lane-watchdog:wp2-dispatch:relaunch:${written['wp2-dispatch'].launchedAt}`;
    const alert = laneAlerts()[relaunchKey];
    assert.ok(alert, `expected infra alert keyed ${relaunchKey}`);
    assert.match(alert.subject, /relaunching wp2-dispatch/);
    assert.match(alert.body, /Killed PID 12345/);
    assert.match(alert.body, /attempt 1\/3/);
  });

  it('4. Check (a): retry exhaustion — 3 relaunch attempts -> marks exhausted_retries, sends alert, no relaunch', async () => {
    const h = makeHarness({
      launches: {
        'wp2-dispatch': makeLaunch({
          pid: 12345,
          initialLines: 10,
          launchedAt: iso(11 * MINUTE),
          relaunchCount: 3,
        }),
      },
      statusFiles: { [STATUS_PATH]: statusLines(10) },
      pidAlive: { 12345: true },
    });

    await runLaneSilenceWatchdog(h.now, h.deps);

    assert.deepEqual(h.killedPids, [12345]);
    assert.equal(h.relaunches.length, 0);
    const written = writtenLaunches(h);
    assert.equal(written['wp2-dispatch'].state, 'exhausted_retries');
    const alert = laneAlerts()['lane-watchdog:wp2-dispatch:exhausted'];
    assert.ok(alert, 'expected the exhaustion infra alert on the System surface');
    assert.match(alert.subject, /Lane launch failed · wp2-dispatch/);
    assert.match(alert.body, /3 relaunch attempts/);
  });

  // ---- Check (b): incomplete wave ----

  it('5. Check (b): wave incomplete and silent 65 min, no run log -> alerts via notifyUser (fallback)', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: '16:30:51 START wp2-dispatch (zclaude glm-4.5)\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 65 * MINUTE },
      // No run log provided -> fallback to status file mtime
    });

    const result = await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.notifications.length, 1);
    assert.equal(
      h.notifications[0].subject,
      'Lane silent · 60+ min with wave incomplete',
    );
    assert.match(h.notifications[0].body, new RegExp(STATUS_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(h.notifications[0].body, /65 minutes/);
    assert.match(h.notifications[0].body, /wave incomplete/);
    assert.match(h.notifications[0].body, /16:30:51 START wp2-dispatch/);
    assert.deepEqual(h.notifications[0].opts, {
      dedupKey: 'lane-silence:incomplete-wave',
      dedupInstance: STATUS_PATH,
      severity: 'warn',
    });
    const waveDetail = result.detail?.[CHECK_WAVE] as CheckWaveDetail | undefined;
    assert.ok(waveDetail);
    assert.equal(waveDetail.alerts, 1);
  });

  it('6. Check (b): wave completed (QUEUE DONE) — silent 65 min but no alert', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: '22:29:16 QUEUE DONE plans/foo/queue.txt\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 65 * MINUTE },
    });

    await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.notifications.length, 0);
  });

  it('7. Check (b): wave active (5 min mtime) — not yet 60 min silent, no alert', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: '16:30:51 START wp2-dispatch (zclaude glm-4.5)\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 5 * MINUTE },
    });

    await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.notifications.length, 0);
  });

  // ---- New Check (b) cases for run-log and WAIT logic ----

  it('8a. Check (b): START 65-min-silent status file BUT run log mtime 2 min ago -> NO alert', async () => {
    const runLogPath = join('/fake/logs', 'run-wp2-dispatch-zclaude-glm-4.5.log');
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: '16:30:51 START wp2-dispatch (zclaude glm-4.5)\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 65 * MINUTE },
      runLogMtimes: { [runLogPath]: NOW - 2 * MINUTE },
    });

    await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.notifications.length, 0);
  });

  it('8b. Check (b): START 65-min-silent status file AND run log mtime 70 min -> alert (hung run)', async () => {
    const runLogPath = join('/fake/logs', 'run-wp2-dispatch-zclaude-glm-4.5.log');
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: '16:30:51 START wp2-dispatch (zclaude glm-4.5)\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 65 * MINUTE },
      runLogMtimes: { [runLogPath]: NOW - 70 * MINUTE },
    });

    const result = await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0].subject, 'Lane silent · run log stale 15+ min (hung run)');
    assert.match(h.notifications[0].body, /run-wp2-dispatch-zclaude-glm-4\.5\.log/);
    assert.match(h.notifications[0].body, /70 minutes/);
    assert.deepEqual(h.notifications[0].opts, {
      dedupKey: 'lane-silence:hung-run',
      dedupInstance: STATUS_PATH,
      severity: 'warn',
    });
    const waveDetail = result.detail?.[CHECK_WAVE] as CheckWaveDetail | undefined;
    assert.ok(waveDetail);
    assert.equal(waveDetail.alerts, 1);
  });

  it('8c. Check (b): WAIT last line + live pid -> NO alert', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: '16:30:51 WAIT wp2-dispatch holding for memory headroom\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 65 * MINUTE },
      launches: {
        'wp2-dispatch': makeLaunch({
          pid: 12345,
          statusFile: STATUS_PATH,
          initialLines: 10,
          launchedAt: iso(5 * MINUTE), // recent launch so check (a) doesn't relaunch
          state: 'healthy', // already healthy so check (a) skips
        }),
      },
      pidAlive: { 12345: true },
    });

    await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.notifications.length, 0);
  });

  it('8d. Check (b): WAIT last line + dead pid + 61-min silence -> alert', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: '16:30:51 WAIT wp2-dispatch holding for memory headroom\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 61 * MINUTE },
      launches: {
        'wp2-dispatch': makeLaunch({
          pid: 12345,
          statusFile: STATUS_PATH,
          initialLines: 10,
          launchedAt: iso(5 * MINUTE), // recent launch so check (a) doesn't relaunch
          state: 'healthy', // already healthy so check (a) skips
        }),
      },
      pidAlive: { 12345: false },
    });

    const result = await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0].subject, 'Lane silent · 60+ min with wave incomplete');
    assert.match(h.notifications[0].body, /61 minutes/);
    const waveDetail = result.detail?.[CHECK_WAVE] as CheckWaveDetail | undefined;
    assert.ok(waveDetail);
    assert.equal(waveDetail.alerts, 1);
  });

  // ---- Check (c): quota freshness ----

  it('9. Check (c): quota file stale (75 min > 60 min limit) -> alerts via notifyUser', async () => {
    const h = makeHarness({
      quotaStates: {
        zclaude: makeQuotaState('zclaude', 75 * MINUTE, 'provider-api'),
      },
    });

    const result = await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.notifications.length, 1);
    assert.match(h.notifications[0].subject, /Quota state stale/);
    assert.match(h.notifications[0].body, /zclaude/);
    assert.match(h.notifications[0].body, /provider-api/);
    assert.match(h.notifications[0].body, /75 min/);
    assert.match(h.notifications[0].body, /60 min/);
    assert.equal(h.notifications[0].opts?.dedupKey, 'quota-state-stale:zclaude');
    assert.equal(h.notifications[0].opts?.severity, 'warn');
    const quotaDetail = result.detail?.[CHECK_QUOTA] as CheckQuotaDetail | undefined;
    assert.ok(quotaDetail);
    assert.equal(quotaDetail.alerts, 1);
  });

  it('10. Check (c): quota file fresh (10 min < 60 min limit) -> no alert', async () => {
    const h = makeHarness({
      quotaStates: {
        zclaude: makeQuotaState('zclaude', 10 * MINUTE, 'provider-api'),
      },
    });

    await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.notifications.length, 0);
  });

  it('11. Check (c): stream quota file (2 days < 7 days limit) -> no alert', async () => {
    const h = makeHarness({
      quotaStates: {
        zclaude: makeQuotaState('zclaude', 2 * 24 * 60 * MINUTE, 'stream'),
      },
    });

    await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.notifications.length, 0);
  });
});

describe('lane-silence-watchdog: registered runner whose process died (reboot case, 2026-11-09)', () => {
  const STATUS_PATH = DEFAULT_STATUS_FILES[0]!;
  const TASK = 'vi-0123456789ab';

  it('R1. healthy record, pid dead, status mid-wave (NOT queue done) -> relaunched with the recorded LANE_TASK_ID', async () => {
    // The 2026-11-09 shape: a direct lane.sh run self-registered 'healthy', the machine rebooted, the pid is gone.
    // The status file kept growing PAST initialLines long ago, so line-count heuristics say nothing.
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n16:30:51 START wp3 (opencode m)\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 30 * MINUTE },
      launches: {
        'wp3-run': makeLaunch({
          label: 'wp3-run',
          pid: 4242,
          statusFile: STATUS_PATH,
          initialLines: 3,
          launchedAt: iso(3 * 60 * MINUTE),
          state: 'healthy',
          relaunchCount: 0,
          laneTaskId: TASK,
        }),
      },
      pidAlive: { 4242: false },
    });

    const result = await runLaneSilenceWatchdog(h.now, h.deps);

    assert.equal(h.relaunches.length, 1, 'a registered run whose pid died must be relaunched');
    assert.equal(h.relaunches[0]!.label, 'wp3-run');
    assert.equal(h.relaunches[0]!.laneTaskId, TASK, 'the relaunch must reuse LANE_TASK_ID (same operator turn)');
    const written = writtenLaunches(h);
    assert.equal(written['wp3-run']!.relaunchCount, 1);
    assert.equal(written['wp3-run']!.pid, 100001);
    assert.equal(written['wp3-run']!.state, 'pending', 'a relaunched run is judged afresh (silence check)');
    const relaunchAlert = laneAlerts()[`lane-watchdog:wp3-run:relaunch:${written['wp3-run']!.launchedAt}`];
    assert.ok(relaunchAlert, 'expected the relaunch infra alert on the System surface');
    assert.match(relaunchAlert.subject, /relaunching wp3-run/);
    const d = result.detail?.[CHECK_LAUNCH] as CheckLaunchDetail & { died?: number };
    assert.equal(d.relaunched, 1);
    assert.equal(d.died, 1);
  });

  it('R2. healthy record, pid ALIVE -> untouched (no relaunch, no write)', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 2 * MINUTE },
      launches: { 'wp3-run': makeLaunch({ label: 'wp3-run', pid: 4242, statusFile: STATUS_PATH, launchedAt: iso(3 * 60 * MINUTE), state: 'healthy' }) },
      pidAlive: { 4242: true },
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 0);
    assert.equal(h.launchesWritten, null);
  });

  it('R3. terminal record (state done) with a dead pid -> never relaunched', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n' },
      launches: { 'wp3-run': makeLaunch({ label: 'wp3-run', pid: 4242, statusFile: STATUS_PATH, launchedAt: iso(3 * 60 * MINUTE), state: 'done' }) },
      pidAlive: { 4242: false },
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 0);
    assert.equal(h.launchesWritten, null);
  });

  it('R4. healthy record, pid dead, but the status file ends in QUEUE DONE (runner died before marking terminal) -> marked done, not relaunched', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n17:02:11 QUEUE DONE plans/x/queue.txt\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 5 * MINUTE },
      launches: { 'wp3-run': makeLaunch({ label: 'wp3-run', pid: 4242, statusFile: STATUS_PATH, initialLines: 3, launchedAt: iso(3 * 60 * MINUTE), state: 'healthy' }) },
      pidAlive: { 4242: false },
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 0);
    assert.equal(writtenLaunches(h)['wp3-run']!.state, 'done');
  });

  it('R5. dead pid inside the 2-min grace after launchedAt -> not yet relaunched (launcher record race)', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n' },
      launches: { 'wp3-run': makeLaunch({ label: 'wp3-run', pid: 4242, statusFile: STATUS_PATH, initialLines: 3, launchedAt: iso(30_000), state: 'healthy' }) },
      pidAlive: { 4242: false },
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 0);
  });

  it('R6. dead pid after 3 relaunches -> exhausted_retries + one attention ping, no relaunch', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n' },
      launches: { 'wp3-run': makeLaunch({ label: 'wp3-run', pid: 4242, statusFile: STATUS_PATH, initialLines: 3, launchedAt: iso(3 * 60 * MINUTE), state: 'healthy', relaunchCount: 3 }) },
      pidAlive: { 4242: false },
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 0);
    assert.equal(writtenLaunches(h)['wp3-run']!.state, 'exhausted_retries');
    assert.ok(laneAlerts()['lane-watchdog:wp3-run:exhausted'], 'expected the exhaustion infra alert');
  });

  it('R7. a record whose status file lives outside the launcher default log dir relaunches INTO that dir', async () => {
    const custom = 'C:/example repo/scratch/lane-logs/lane.status';
    const h = makeHarness({
      statusFiles: { [custom]: statusLines(40) + '\n' },
      launches: { 'wp3-run': makeLaunch({ label: 'wp3-run', pid: 4242, statusFile: custom, initialLines: 3, launchedAt: iso(3 * 60 * MINUTE), state: 'healthy' }) },
      pidAlive: { 4242: false },
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches[0]!.logDir, 'C:/example repo/scratch/lane-logs');
  });

  it('R8. the write merges onto a FRESH read: a record the runner marked done meanwhile is not clobbered', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n' },
      launches: {
        'wp3-run': makeLaunch({ label: 'wp3-run', pid: 4242, statusFile: STATUS_PATH, initialLines: 3, launchedAt: iso(3 * 60 * MINUTE), state: 'healthy' }),
        'other-run': makeLaunch({ label: 'other-run', pid: 1, statusFile: STATUS_PATH, state: 'healthy', launchedAt: iso(3 * 60 * MINUTE) }),
      },
      pidAlive: { 4242: false, 1: true },
    });
    // During the (async) relaunch the runner of ANOTHER label finishes and marks itself done on disk.
    const realRelaunch = h.deps.relaunch!;
    h.deps.relaunch = async (req) => {
      h.launches['other-run'] = { ...h.launches['other-run']!, state: 'done' };
      return realRelaunch(req);
    };
    await runLaneSilenceWatchdog(h.now, h.deps);
    const written = writtenLaunches(h);
    assert.equal(written['wp3-run']!.relaunchCount, 1);
    assert.equal(written['other-run']!.state, 'done', 'a concurrent writer\'s change to an untouched record must survive');
  });
});

describe('lane-silence-watchdog: verifier hazards (2026-11-09)', () => {
  const STATUS_PATH = DEFAULT_STATUS_FILES[0]!;
  const healthy = (over: Partial<LaneLaunchRecord> = {}) =>
    makeLaunch({ label: 'wp3-run', pid: 4242, statusFile: STATUS_PATH, initialLines: 3, launchedAt: iso(3 * 60 * MINUTE), state: 'healthy', ...over });

  it('V1. a reboot relaunch asks the launcher to RESUME (skip the briefs already completed)', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n16:30:51 START wp3 (opencode m)\n' },
      launches: { 'wp3-run': healthy() },
      pidAlive: { 4242: false },
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 1);
    assert.equal(h.relaunches[0]!.resume, true, 'a died-run relaunch must not redo already-completed briefs');
  });

  it('V2. a LIVE run is not marked done because a lane sharing the status file wrote QUEUE DONE last', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n17:02:11 QUEUE DONE plans/other/queue-other.txt\n' },
      launches: { 'wp3-run': healthy() },
      pidAlive: { 4242: true },
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 0);
    assert.equal(h.launchesWritten, null, 'a live healthy run must stay healthy (a reboot would otherwise skip its relaunch)');
  });

  it("V3. a DEAD run is not marked done by ANOTHER queue's QUEUE DONE line -> relaunched", async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n17:02:11 QUEUE DONE plans/other/queue-other.txt\n' },
      launches: { 'wp3-run': healthy() },
      pidAlive: { 4242: false },
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 1, 'another lane finishing says nothing about this run');
  });

  it('V4. pid reuse: an ALIVE pid that started long AFTER launchedAt is an unrelated process -> relaunched, never killed', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n16:30:51 START wp3 (opencode m)\n' },
      launches: { 'wp3-run': healthy() },
      pidAlive: { 4242: true },
      pidStartMs: { 4242: NOW - 20 * MINUTE }, // launchedAt is 3 h ago: this holder started 20 min ago (post-reboot)
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 1);
    assert.deepEqual(h.killedPids, [], 'a recycled pid must never be killed');
  });

  it('V5. an alive pid that started BEFORE launchedAt is the run itself -> untouched; an unknown start time is trusted', async () => {
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n' },
      launches: { 'wp3-run': healthy(), 'other-run': healthy({ label: 'other-run', pid: 4243 }) },
      pidAlive: { 4242: true, 4243: true },
      pidStartMs: { 4242: NOW - 3 * 60 * MINUTE - 5_000, 4243: null },
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 0);
    assert.equal(h.launchesWritten, null);
  });
});

describe('lane-silence-watchdog terminal-task guard + System-surface alerts (2026-11-11)', () => {
  const STATUS_PATH = DEFAULT_STATUS_FILES[0]!;
  const CANCELLED = 'vi-cancelled';
  const boundHealthy = (laneTaskId: string) =>
    makeLaunch({
      label: 'wp3-run',
      pid: 4242,
      statusFile: STATUS_PATH,
      initialLines: 3,
      launchedAt: iso(3 * 60 * MINUTE),
      state: 'healthy',
      laneTaskId,
    });

  function boundHarness(terminalTaskIds?: (ids: readonly string[]) => Set<string>) {
    // The infra-alerts store sits under the process-wide temp PA_HOME
    // (test-env-guard) — ONE file shared by every test in this process. Reset
    // it per harness: T2/T3 assert a stopped alert is ABSENT, and without this
    // reset T1's stopped alert (same key, same fixed clock) leaks in and fails
    // them no matter what the pass itself wrote.
    try {
      rmSync(infraAlertsPath(), { force: true });
    } catch {
      // best-effort: an unwritable store fails the presence assertions anyway
    }
    return makeHarness({
      statusFiles: { [STATUS_PATH]: statusLines(40) + '\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 30 * MINUTE },
      launches: { 'wp3-run': boundHealthy(CANCELLED) },
      pidAlive: { 4242: false },
      ...(terminalTaskIds ? { terminalTaskIds } : {}),
    });
  }

  it('T1. healthy record, dead pid, bound task CANCELLED -> marked done, NO relaunch, ONE stopped infra alert', async () => {
    const h = boundHarness((ids) => new Set(ids));
    const result = await runLaneSilenceWatchdog(h.now, h.deps);
    const written = writtenLaunches(h);
    assert.equal(written['wp3-run']!.state, 'done', 'a lane whose task is ended is terminal');
    assert.equal(h.relaunches.length, 0, 'the operator stopped the task — the lane is never resurrected');
    assert.deepEqual(h.killedPids, [], 'the guard fires before the kill/relaunch judgment');
    const alert = laneAlerts()['lane-watchdog:wp3-run:stopped'];
    assert.ok(alert, 'expected ONE infra alert keyed lane-watchdog:wp3-run:stopped');
    assert.equal(
      alert.subject,
      'Background lane stopped: its task was ended by the operator'
    );
    assert.equal(
      alert.body,
      'The lane for task ' + CANCELLED + ' was not relaunched — the task it served is finished. No action needed.'
    );
    assert.equal(alert.taskId, CANCELLED);
    const d = result.detail?.[CHECK_LAUNCH] as CheckLaunchDetail & { stoppedByTask?: number };
    assert.equal(d.stoppedByTask, 1, 'the new stoppedByTask counter counts the stopped lane');
  });

  it('T2. same shape but the bound task is LIVE -> relaunch still happens (reboot-case regression guard)', async () => {
    const h = boundHarness(); // default seam: empty set (task live)
    const result = await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 1, 'a live task must not suppress the reboot relaunch');
    assert.equal(
      laneAlerts()['lane-watchdog:wp3-run:stopped'],
      undefined,
      'no stopped alert for a live task'
    );
    const written = writtenLaunches(h);
    const relaunchAlert = laneAlerts()[`lane-watchdog:wp3-run:relaunch:${written['wp3-run']!.launchedAt}`];
    assert.ok(relaunchAlert, 'expected the relaunch infra alert');
    const d = result.detail?.[CHECK_LAUNCH] as CheckLaunchDetail & { stoppedByTask?: number };
    assert.equal(d.stoppedByTask, 0);
  });

  it('T3. terminalTaskIds throws -> fail OPEN: the relaunch path is preserved', async () => {
    const h = boundHarness(() => {
      throw new Error('ledger unavailable');
    });
    const result = await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.relaunches.length, 1, 'a throwing seam must never suppress a relaunch');
    assert.equal(laneAlerts()['lane-watchdog:wp3-run:stopped'], undefined);
    const d = result.detail?.[CHECK_LAUNCH] as CheckLaunchDetail & { stoppedByTask?: number };
    assert.equal(d.stoppedByTask, 0);
  });

  it('T4. relaunch alert key is idempotent: a second relaunch at the same clock overwrites, never duplicates', async () => {
    const h = boundHarness();
    await runLaneSilenceWatchdog(h.now, h.deps);
    // Force a SECOND relaunch in the same pass clock: the relaunched run "died" again
    // before proving itself, so the next sweep relaunches at the same `now` stamp.
    h.launches['wp3-run'] = {
      ...h.launches['wp3-run']!,
      pid: 4243,
      state: 'healthy',
      relaunchCount: 1,
      launchedAt: iso(3 * 60 * MINUTE),
    };
    h.pidAlive[4243] = false;
    await runLaneSilenceWatchdog(h.now, h.deps);
    const relaunchKeys = Object.keys(laneAlerts()).filter((k) => /^lane-watchdog:wp3-run:relaunch:/.test(k));
    assert.equal(relaunchKeys.length, 1, 'same launchedAt => same key => one record');
  });
});

describe('lane-silence-watchdog can-fail proofs', () => {
  it('proof (a): threshold is 10 min — breaking to 999 min would let test 3 fail', () => {
    assert.equal(LANE_SILENCE_LIMIT_MS, 10 * MINUTE);
  });

  it('proof (b): WAVE_STALL_LIMIT_MS is 60 min — and QUEUE DONE guard lives', async () => {
    const STATUS_PATH = DEFAULT_STATUS_FILES[0]!;
    const h = makeHarness({
      statusFiles: { [STATUS_PATH]: '22:29:16 QUEUE DONE plans/foo/queue.txt\n' },
      statusMtimes: { [STATUS_PATH]: NOW - 65 * MINUTE },
    });
    await runLaneSilenceWatchdog(h.now, h.deps);
    assert.equal(h.notifications.length, 0);
    assert.equal(WAVE_STALL_LIMIT_MS, 60 * MINUTE);
  });

  it('proof (c): RUN_LOG_ALIVE_MS is 15 min — breaking to 999 min would let test 8a fail', () => {
    assert.equal(RUN_LOG_ALIVE_MS, 15 * MINUTE);
  });

  it('proof (d): QUOTA_FRESHNESS_LIMITS provider-api/estimate is 60 min, stream is 7d — comparison is `>`', () => {
    assert.equal(QUOTA_FRESHNESS_LIMITS_MS['provider-api'], 60 * MINUTE);
    assert.equal(QUOTA_FRESHNESS_LIMITS_MS['estimate'], 60 * MINUTE);
    assert.equal(QUOTA_FRESHNESS_LIMITS_MS['stream'], 7 * 24 * 60 * MINUTE);
    assert.equal(QUOTA_FRESHNESS_LIMITS_MS['none'], 0);
  });

  it('proof (e): DEFAULT_STATUS_FILES derive from the repo-root walk-up — no machine literal in code or compiled output', () => {
    // Two resolved entries, each under <repo>/scratch/<dir>/lane.status.
    assert.equal(DEFAULT_STATUS_FILES.length, 2);
    for (const p of DEFAULT_STATUS_FILES) {
      assert.match(p, /\/scratch\/(urb-logs|lane-logs)\/lane\.status$/);
    }
    // The first entry is the walk-up root + the launcher's default log dir.
    const expectedRoot = walkUpToRepoRoot(__dirname).replace(/\\/g, '/');
    assert.equal(DEFAULT_STATUS_FILES[0], `${expectedRoot}/scratch/urb-logs/lane.status`);
    // Tests run from dist/tests/ — the compiled module's own source must
    // carry no 'Personal Assistant' machine literal (pre-fix dist: RED).
    const compiled = readFileSync(
      join(__dirname, '..', 'src', 'lib', 'maintenance', 'jobs', 'lane-silence-watchdog.js'),
      'utf8',
    );
    assert.equal(compiled.includes('Personal Assistant'), false);
  });
});

describe('lane-silence-watchdog registry', () => {
  it('job is registered for host pa with 2m cadence, non-destructive, sheddable', () => {
    const job = findJob('lane-silence-watchdog');
    assert.ok(job, 'lane-silence-watchdog should be registered');
    assert.equal(job!.name, 'lane-silence-watchdog');
    assert.equal(job!.host, 'pa');
    assert.equal(job!.everyMs, 2 * 60_000);
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
    assert.deepEqual(job!.targets, []);
  });

  it('job is the same object as laneSilenceWatchdogJob', () => {
    assert.equal(laneSilenceWatchdogJob, findJob('lane-silence-watchdog'));
  });
});
