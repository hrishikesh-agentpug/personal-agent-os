/**
 * wp2-doctor-ui (2026-10-26): the doctor routes + completion watcher in
 * src/doctor.ts, driven through the REAL consumer chain — createRouter →
 * handleDoctorRun/handleDoctorStatus, and the watcher via its _checkDoctorRun
 * seam — over REAL producer output: the markdown report with VERDICT and
 * PLAIN SUMMARY that the pa engine's `--app-json` mode writes to the
 * scratch/doctor directory.
 *
 * The route and watcher tests never spawn a shell (RouteDeps.doctorSpawnFn /
 * DoctorDeps.spawnFn are always mocked). The "doctor run over a real process"
 * block at the bottom spawns a REAL bash: first on tiny throwaway engines, then
 * on the REAL producer text (pa/scripts/doctor/doctor.sh) with only its helper
 * line-up, live-probe or quota-screen functions replaced, so no real AI helper
 * is ever contacted. No test touches the real ~/.pa state (PA_HOME points at a
 * temp dir; lock/status/report live under $PA_HOME/voice-inbox/ + repoRoot/scratch/doctor).
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { openLedger, upsertTenant } from '../ledger.js';
import { resolvePythonCommand } from '../python-command.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';
import {
  _checkDoctorRun,
  __resetDoctorForTests,
  doctorScriptPath,
  doctorLockPath,
  doctorReportDir,
  doctorBashCommand,
  handleDoctorRun,
  handleDoctorStatus,
  stopDoctorWatcher,
  type DoctorDeps,
  type DoctorReport,
  type DoctorVerdict,
} from '../doctor.js';

// Session tokens are JWTs — pin the signing secret.
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-doctor-api';

const TEST_CONFIG: VoiceInboxConfig = {
  port: 8787,
  inboxTopic: '-1001234567890_1040',
  sessionTtlHours: 168,
  pairingTtlMinutes: 10,
};

interface SpawnCall {
  cmd: string;
  args: string[];
  opts: Record<string, unknown>;
}

type SpawnMock = (cmd: string, args: string[], opts: Record<string, unknown>) => {
  on: (_ev: string, _cb: (...a: unknown[]) => void) => void;
  unref: () => void;
};

function makeSpawnMock(throwSync = false): { calls: SpawnCall[]; fn: SpawnMock } {
  const calls: SpawnCall[] = [];
  const fn: SpawnMock = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (throwSync) throw new Error('spawn: engine could not be started');
    return { on: () => {}, unref: () => {} };
  };
  return { calls, fn };
}

interface Fixture {
  dir: string; // temp PA_HOME
  repoRoot: string;
  viDir: string; // $PA_HOME/voice-inbox — lock/status live here
  engineSh: string; // <repoRoot>/pa/scripts/doctor/doctor.sh
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  spawn: ReturnType<typeof makeSpawnMock>;
  cardSpawn: ReturnType<typeof makeSpawnMock>;
  cleanup: () => void;
}

/** Router fixture with the pa doctor engine PRESENT at the settled path.
 *  `withEngine: false` builds the cannot-start case (empty repo root). */
function makeFixture(withEngine = true, spawnThrows = false): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-doctor-api-'));
  // PA_HOME override → the doctor lock/status files land in this temp
  // tree, never the real ~/.pa state.
  process.env.PA_HOME = dir;
  const repoRoot = join(dir, 'repo');
  const engineSh = doctorScriptPath(repoRoot);
  if (withEngine) {
    mkdirSync(join(repoRoot, 'pa', 'scripts', 'doctor'), { recursive: true });
    writeFileSync(engineSh, '#!/usr/bin/env bash\nexit 0\n', 'utf8');
  }
  const viDir = join(dir, 'voice-inbox');
  const db = openLedger(join(dir, 'ledger.sqlite'));
  upsertTenant(db, { telegramUserId: 4242, telegramChatId: -1004242, displayName: 'Op' });
  const spawn = makeSpawnMock(spawnThrows);
  const cardSpawn = makeSpawnMock();
  const deps: RouteDeps = {
    db,
    config: TEST_CONFIG,
    repoRoot,
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    doctorSpawnFn: spawn.fn as unknown as RouteDeps['doctorSpawnFn'],
    doctorCardSpawnFn: cardSpawn.fn as unknown as RouteDeps['doctorCardSpawnFn'],
  };
  return {
    dir,
    repoRoot,
    viDir,
    engineSh,
    db,
    handle: createRouter(deps),
    spawn,
    cardSpawn,
    cleanup: () => {
      stopDoctorWatcher(); // never leak an armed watcher from any assert path
      __resetDoctorForTests();
      try {
        db.close();
      } catch {
        /* already closed */
      }
      delete process.env.PA_HOME;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function routeDepsOf(fx: Fixture): DoctorDeps {
  return {
    config: TEST_CONFIG,
    repoRoot: fx.repoRoot,
    pushStorageDir: fx.viDir,
    cardSpawnFn: fx.cardSpawn.fn as unknown as DoctorDeps['cardSpawnFn'],
  };
}

function writeLock(fx: Fixture, startedAt: string): void {
  mkdirSync(fx.viDir, { recursive: true });
  // the real lock shape carries reportDir — readLockRaw rejects a row without it
  writeFileSync(
    doctorLockPath(routeDepsOf(fx)),
    JSON.stringify({ startedAt, reportDir: doctorReportDir(fx.repoRoot) }),
    'utf8'
  );
}

/** Write a markdown report in the EXACT format the engine produces
 *  (run_app_json_battery): a title, a "## PLAIN SUMMARY" section, a
 *  "## FINDINGS" table, then the final "VERDICT: <WORD> — <tail>" line. */
function writeProducerReport(fx: Fixture, plainSummary: string, verdict: DoctorVerdict, mtimeMs?: number): string {
  const reportDir = doctorReportDir(fx.repoRoot);
  mkdirSync(reportDir, { recursive: true });
  // Reports are named report-<timestamp>.md, sorted lexicographically
  const reportName = 'report-' + new Date(mtimeMs ?? Date.now()).toISOString().replace(/[:.]/g, '-') + '-battery.md';
  const path = join(reportDir, reportName);
  const content =
    '# Doctor battery report\n\n## PLAIN SUMMARY\n\n' + plainSummary +
    '\n\n## FINDINGS\n\n| Check | Result | Detail |\n|---|---|---|\n\nVERDICT: ' + verdict + ' — fixture tail\n';
  writeFileSync(path, content, 'utf8');
  if (mtimeMs !== undefined) utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
  return path;
}

const HEALTHY_REPORT = {
  plainSummary: 'Everything is working normally. Nothing needs your attention.',
  verdict: 'HEALTHY' as DoctorVerdict,
};

const FIXED_REPORT = {
  plainSummary: 'The assistant was not running. It has been restarted and is now healthy.',
  verdict: 'FIXED' as DoctorVerdict,
};

const DEGRADED_REPORT = {
  plainSummary: 'One of the AI workers is not responding. You may need to check your API keys or restart the service.',
  verdict: 'DEGRADED' as DoctorVerdict,
};

const BLOCKED_REPORT = {
  plainSummary: 'The doctor check ran for longer than 45 minutes without finishing. Please try again.',
  verdict: 'BLOCKED' as DoctorVerdict,
};

function seedSession(fx: Fixture): string {
  const tenant = upsertTenant(fx.db, { telegramUserId: 4242, telegramChatId: -1004242, displayName: 'Op' });
  const { token } = createSession(fx.db, tenant.tenant_id, 168);
  return `Bearer ${token}`;
}

function makeReq(method: string, path: string, auth?: string): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth) headers['authorization'] = auth;
  return { method, pathname: url.pathname, query: url.searchParams, headers, body: Buffer.alloc(0) };
}

interface StatusBody {
  ok: boolean;
  running: boolean;
  startedAt: string | null;
  lastRun: { finishedAt: string; verdict: string; key: DoctorVerdict; plainSummary: string } | null;
}

async function getStatus(fx: Fixture, auth: string): Promise<StatusBody> {
  const res = await fx.handle(makeReq('GET', '/api/v1/doctor/status', auth));
  assert.equal(res.status, 200);
  return res.body as StatusBody;
}

afterEach(() => {
  // Belt and braces: a failed assert above must not leak the armed watcher.
  stopDoctorWatcher();
  __resetDoctorForTests();
});

describe('POST /api/v1/doctor/run', () => {
  it('spawns the pa engine detached with --app-json --report-dir, answers 202 with a lock; a second POST inside the window 409s', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      const first = await fx.handle(makeReq('POST', '/api/v1/doctor/run', auth));
      assert.equal(first.status, 202);
      const body = first.body as { ok: boolean; startedAt: string };
      assert.equal(body.ok, true);
      assert.ok(typeof body.startedAt === 'string' && body.startedAt.length > 0);

      // exactly one spawn: bash + the pa engine path + --app-json --report-dir,
      // detached, stdio ignore, windowsHide. cmd is 'bash' (never the bare .sh —
      // cmd.exe cannot exec a bash script, the run would die async).
      assert.equal(fx.spawn.calls.length, 1);
      const call = fx.spawn.calls[0];
      assert.equal(call.cmd, doctorBashCommand());
      assert.match(call.cmd, /bash(\.exe)?$/);
      // NOT shell:true: node joins argv with bare spaces under a shell, which
      // split the repo path "Personal Assistant" and killed every run (2026-11-07).
      assert.equal(call.opts.shell, false);
      assert.deepEqual(call.args, [fx.engineSh, '--app-json', '--report-dir', doctorReportDir(fx.repoRoot)]);
      assert.equal(call.opts.detached, true);
      assert.equal(call.opts.windowsHide, true);
      assert.equal((call.opts.stdio as unknown[])[0], 'ignore');
      assert.equal((call.opts.stdio as unknown[])[1], 'ignore');

      // the single-flight lock carries the run's start stamp (the handler
      // reads its clock once for the lock and once for the body — same run,
      // sub-ms apart)
      const lockPath = doctorLockPath(routeDepsOf(fx));
      assert.ok(existsSync(lockPath), 'lock written');
      const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as { startedAt: string; reportDir: string };
      assert.ok(Math.abs(Date.parse(lock.startedAt) - Date.parse(body.startedAt)) < 1000);
      assert.equal(lock.reportDir, doctorReportDir(fx.repoRoot));

      // the status endpoint reflects the run as in-flight right away
      const status = await getStatus(fx, auth);
      assert.equal(status.running, true);
      assert.ok(Math.abs(Date.parse(status.startedAt as string) - Date.parse(body.startedAt)) < 1000);

      const second = await fx.handle(makeReq('POST', '/api/v1/doctor/run', auth));
      assert.equal(second.status, 409);
      // the handler reads its clock twice (lock stamp, body stamp) — sub-ms
      // drift is real; the conflict echoes the LOCK's stamp, not the body's
      const conflict = second.body as { running: boolean; startedAt: string };
      assert.equal(conflict.running, true);
      assert.equal(conflict.startedAt, lock.startedAt);
      assert.equal(fx.spawn.calls.length, 1, 'no second spawn while the lock is fresh');
    } finally {
      fx.cleanup();
    }
  });

  it('answers 503 and leaves nothing running when doctor.sh does not exist', async () => {
    const fx = makeFixture(false);
    try {
      const auth = seedSession(fx);
      const res = await fx.handle(makeReq('POST', '/api/v1/doctor/run', auth));
      assert.equal(res.status, 503);
      assert.deepEqual(res.body, { error: 'doctor-not-installed' });

      const lockPath = doctorLockPath(routeDepsOf(fx));
      assert.ok(!existsSync(lockPath), 'lock not written on missing engine');
      const status = await getStatus(fx, auth);
      assert.equal(status.running, false);
      assert.equal(status.lastRun, null);
    } finally {
      fx.cleanup();
    }
  });

  it('answers 503 and clears the lock when the spawn throws synchronously', async () => {
    const fx = makeFixture(true, true);
    try {
      const auth = seedSession(fx);
      const res = await fx.handle(makeReq('POST', '/api/v1/doctor/run', auth));
      assert.equal(res.status, 503);
      assert.ok(!existsSync(doctorLockPath(routeDepsOf(fx))), 'lock cleared on the failure path');
      const status = await getStatus(fx, auth);
      assert.equal(status.running, false);
    } finally {
      fx.cleanup();
    }
  });

  it('allows a new run once the lock is past the 45-minute staleness window', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      const first = await fx.handle(makeReq('POST', '/api/v1/doctor/run', auth));
      assert.equal(first.status, 202);
      // age the lock past 45 min by rewriting its stamp
      const lockPath = doctorLockPath(routeDepsOf(fx));
      const stale = new Date(Date.parse((first.body as { startedAt: string }).startedAt) - 46 * 60 * 1000).toISOString();
      writeFileSync(lockPath, JSON.stringify({ startedAt: stale, reportDir: doctorReportDir(fx.repoRoot) }), 'utf8');
      const second = await fx.handle(makeReq('POST', '/api/v1/doctor/run', auth));
      assert.equal(second.status, 202, 'stale lock does not single-flight');
      assert.equal(fx.spawn.calls.length, 2);
    } finally {
      fx.cleanup();
    }
  });
});

describe('GET /api/v1/doctor/status', () => {
  it('answers the idle default when nothing has ever run', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      assert.deepEqual(await getStatus(fx, auth), {
        ok: true,
        running: false,
        startedAt: null,
        lastRun: null,
        failure: null,
      });
    } finally {
      fx.cleanup();
    }
  });

  it('the watcher turns the markdown report into the status — real consumer over the real producer shape', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      const startedAt = new Date().toISOString();
      writeLock(fx, startedAt);
      writeProducerReport(fx, HEALTHY_REPORT.plainSummary, HEALTHY_REPORT.verdict);

      _checkDoctorRun(routeDepsOf(fx), () => new Date());

      const lockPath = doctorLockPath(routeDepsOf(fx));
      assert.ok(!existsSync(lockPath), 'lock cleared on completion');

      // one inbox card through task_complete.py — the ONE skill door
      assert.equal(fx.cardSpawn.calls.length, 1);
      const card = fx.cardSpawn.calls[0];
      // interpreter mirrors spawnDoctorCard: the shared resolver
      assert.equal(card.cmd, resolvePythonCommand());
      assert.equal(card.args[0], join(fx.repoRoot, 'projects', 'voice-inbox', 'scripts', 'task_complete.py'));
      const argStr = card.args.join('\n');
      assert.ok(argStr.includes('--create'));
      assert.ok(argStr.includes('--skill\ndoctor'));
      assert.ok(argStr.includes('--title\nDoctor finished — what it found'));
      assert.ok(argStr.includes('--short\nAll clear'));
      assert.ok(argStr.includes('--long\n' + HEALTHY_REPORT.plainSummary));
      assert.ok(argStr.includes(`--home-topic\n${TEST_CONFIG.inboxTopic}`));
      assert.ok(argStr.includes('--quiet'));

      const status = await getStatus(fx, auth);
      assert.equal(status.ok, true);
      assert.equal(status.running, false);
      assert.equal(status.startedAt, null, 'no live run once the lock is cleared');
      assert.ok(status.lastRun !== null);
      assert.equal(status.lastRun!.key, 'HEALTHY');
      // the PWA re-extracts the word from the VERDICT line — the wire value is verbatim
      assert.equal(status.lastRun!.verdict, 'VERDICT: HEALTHY — fixture tail');
      assert.equal(status.lastRun!.plainSummary, HEALTHY_REPORT.plainSummary);
      assert.ok(!Number.isNaN(Date.parse(status.lastRun!.finishedAt)));
    } finally {
      fx.cleanup();
    }
  });

  it('an unparsable NEWER report never shadows an older finished one — and a corrupt-only dir keeps the run waiting', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      writeLock(fx, new Date().toISOString());
      const reportDir = doctorReportDir(fx.repoRoot);
      mkdirSync(reportDir, { recursive: true });
      // the only report has no VERDICT line — a mid-write or crashed output;
      // the watcher must NOT complete on it (it would nuke a still-writing
      // engine's report). It waits; the 45-min timeout is the backstop.
      writeFileSync(join(reportDir, 'report-2026-01-01T00-00-00.md'), '## PLAIN SUMMARY\nSomething\n', 'utf8');

      _checkDoctorRun(routeDepsOf(fx), () => new Date());

      assert.ok(existsSync(doctorLockPath(routeDepsOf(fx))), 'lock kept — unparsable report is not a result');
      assert.equal(fx.cardSpawn.calls.length, 0);
      const status = await getStatus(fx, auth);
      assert.equal(status.running, true);
      assert.equal(status.lastRun, null);
    } finally {
      fx.cleanup();
    }
  });

  it('keeps the run in progress while no report file exists yet', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      // start the run through the REAL handler (writes the running status + lock)
      const runRes = await fx.handle(makeReq('POST', '/api/v1/doctor/run', auth));
      assert.equal(runRes.status, 202);

      _checkDoctorRun(routeDepsOf(fx), () => new Date());

      const status = await getStatus(fx, auth);
      assert.equal(status.running, true);
      assert.ok(existsSync(doctorLockPath(routeDepsOf(fx))), 'lock kept');
    } finally {
      fx.cleanup();
    }
  });

  it('ignores a PREVIOUS run report (mtime older than the run start) and keeps waiting', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      const runRes = await fx.handle(makeReq('POST', '/api/v1/doctor/run', auth));
      assert.equal(runRes.status, 202);
      // backdate the run start 10 minutes; the report predates even that
      const startedMs = Date.now() - 10 * 60 * 1000;
      writeFileSync(
        doctorLockPath(routeDepsOf(fx)),
        JSON.stringify({ startedAt: new Date(startedMs).toISOString(), reportDir: doctorReportDir(fx.repoRoot) }),
        'utf8'
      );
      writeProducerReport(fx, HEALTHY_REPORT.plainSummary, HEALTHY_REPORT.verdict, startedMs - 10 * 60 * 1000);

      _checkDoctorRun(routeDepsOf(fx), () => new Date());

      const status = await getStatus(fx, auth);
      assert.equal(status.running, true, 'a previous run report never completes this run');
      assert.ok(existsSync(doctorLockPath(routeDepsOf(fx))), 'lock kept');
      // The stale report should still exist (not consumed)
      const reportDir = doctorReportDir(fx.repoRoot);
      const entries = readdirSync(reportDir);
      assert.ok(entries.length > 0, 'stale report not consumed');
    } finally {
      fx.cleanup();
    }
  });

  it('parses FIXED verdict and plainSummary correctly', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      const startedAt = new Date().toISOString();
      writeLock(fx, startedAt);
      writeProducerReport(fx, FIXED_REPORT.plainSummary, FIXED_REPORT.verdict);

      _checkDoctorRun(routeDepsOf(fx), () => new Date());

      const status = await getStatus(fx, auth);
      assert.equal(status.lastRun!.key, 'FIXED');
      assert.equal(status.lastRun!.plainSummary, FIXED_REPORT.plainSummary);
    } finally {
      fx.cleanup();
    }
  });

  it('parses DEGRADED verdict and plainSummary correctly', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      const startedAt = new Date().toISOString();
      writeLock(fx, startedAt);
      writeProducerReport(fx, DEGRADED_REPORT.plainSummary, DEGRADED_REPORT.verdict);

      _checkDoctorRun(routeDepsOf(fx), () => new Date());

      const status = await getStatus(fx, auth);
      assert.equal(status.lastRun!.key, 'DEGRADED');
      assert.equal(status.lastRun!.plainSummary, DEGRADED_REPORT.plainSummary);
    } finally {
      fx.cleanup();
    }
  });

  it('parses BLOCKED verdict and plainSummary correctly', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      const startedAt = new Date().toISOString();
      writeLock(fx, startedAt);
      writeProducerReport(fx, BLOCKED_REPORT.plainSummary, BLOCKED_REPORT.verdict);

      _checkDoctorRun(routeDepsOf(fx), () => new Date());

      const status = await getStatus(fx, auth);
      assert.equal(status.lastRun!.key, 'BLOCKED');
      assert.equal(status.lastRun!.plainSummary, BLOCKED_REPORT.plainSummary);
    } finally {
      fx.cleanup();
    }
  });
});

describe('the settled reader wiring', () => {
  it('doctorScriptPath points at the pa doctor engine (the ONE producer)', async () => {
    assert.equal(doctorScriptPath('D:/repo'), join('D:/repo', 'pa', 'scripts', 'doctor', 'doctor.sh'));
  });

  it('doctorReportDir points at the scratch/doctor directory', async () => {
    assert.equal(doctorReportDir('D:/repo'), join('D:/repo', 'scratch', 'doctor'));
  });

  it('a report with an unknown verdict word is not a result — the run keeps waiting', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      writeLock(fx, new Date().toISOString());
      const reportDir = doctorReportDir(fx.repoRoot);
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(join(reportDir, 'report-2026-01-01T00-00-00.md'), '## PLAIN SUMMARY\nAll fixed\n\nVERDICT: WAT — not a real word\n', 'utf8');

      _checkDoctorRun(routeDepsOf(fx), () => new Date());

      assert.ok(existsSync(doctorLockPath(routeDepsOf(fx))), 'lock kept — unknown verdict is not a result');
      assert.equal(fx.cardSpawn.calls.length, 0);
      const status = await getStatus(fx, auth);
      assert.equal(status.running, true);
      assert.equal(status.lastRun, null);
    } finally {
      fx.cleanup();
    }
  });

  it('a corrupt lock file is a crashed run — lock cleared, blocked card delivered once', async () => {
    const fx = makeFixture(true);
    try {
      mkdirSync(fx.viDir, { recursive: true });
      writeFileSync(doctorLockPath(routeDepsOf(fx)), '{not json', 'utf8');

      _checkDoctorRun(routeDepsOf(fx), () => new Date());

      assert.ok(!existsSync(doctorLockPath(routeDepsOf(fx))), 'corrupt lock cleared');
      assert.equal(fx.cardSpawn.calls.length, 1);
      const argStr = fx.cardSpawn.calls[0].args.join('\n');
      assert.ok(argStr.includes('--short\nCould not finish'));

      // a second tick finds nothing — the card must not re-fire
      _checkDoctorRun(routeDepsOf(fx), () => new Date());
      assert.equal(fx.cardSpawn.calls.length, 1);
    } finally {
      fx.cleanup();
    }
  });
});

/** REAL process, REAL consumer: handleDoctorRun spawns an actual bash on an
 *  engine script living under a path WITH A SPACE (as the live repo does).
 *  Regression for the 2026-11-07 outage: shell:true split the path, bash died
 *  silently, and Doctor never produced or reported anything. */
describe('doctor run over a real process', () => {
  const realDirs: string[] = [];
  afterEach(() => {
    stopDoctorWatcher();
    __resetDoctorForTests();
    delete process.env.PA_HOME;
    // Best effort: a real child (bash, the card writer) starts with its working
    // directory inside the fixture and can still be exiting here, and Windows
    // keeps that folder locked meanwhile (observed for well over 5 s under
    // load). A leftover temp folder is harmless; a failed cleanup must never
    // turn a passing test red.
    for (const d of realDirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
      } catch {
        /* fixture folder left behind in the temp dir */
      }
    }
    rmSync(probeFlagPath, { force: true }); // the probe stubs' marker (defined below)
  });

  function realDeps(engineBody: string): { deps: DoctorDeps; cards: SpawnCall[] } {
    const dir = mkdtempSync(join(tmpdir(), 'vi doctor real-'));
    realDirs.push(dir);
    process.env.PA_HOME = dir;
    const repoRoot = join(dir, 'Personal Assistant');
    mkdirSync(join(repoRoot, 'pa', 'scripts', 'doctor'), { recursive: true });
    writeFileSync(doctorScriptPath(repoRoot), engineBody, 'utf8');
    const cards = makeSpawnMock();
    return {
      deps: {
        config: TEST_CONFIG,
        repoRoot,
        pushStorageDir: join(dir, 'voice-inbox'),
        cardSpawnFn: cards.fn as unknown as DoctorDeps['cardSpawnFn'],
      },
      cards: cards.calls,
    };
  }

  async function until(pred: () => boolean, ms = 15000): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const statusOf = (deps: DoctorDeps) =>
    handleDoctorStatus(deps).body as {
      running: boolean;
      lastRun: { key: string; verdict: string; plainSummary: string } | null;
      failure: { message: string } | null;
    };

  const GOOD_ENGINE = [
    '#!/usr/bin/env bash',
    'dir="$3"',
    'mkdir -p "$dir"',
    'printf "# r\\n\\n## PLAIN SUMMARY\\n\\nAll fine.\\n\\nVERDICT: HEALTHY - ok\\n" > "$dir/report-20261107T000000Z-battery.md"',
    '',
  ].join('\n');

  it('a space-containing path runs the engine and the report reaches the status', async () => {
    const { deps, cards } = realDeps(GOOD_ENGINE);
    const res = await handleDoctorRun(deps, { tenant_id: 't' });
    assert.equal(res.status, 202);
    await until(() => statusOf(deps).lastRun !== null);
    const st = statusOf(deps);
    assert.ok(st.lastRun, 'report written by the real engine run');
    assert.equal(st.lastRun!.key, 'HEALTHY');
    assert.equal(st.lastRun!.plainSummary, 'All fine.');
    await until(() => cards.length > 0);
    assert.equal(cards.length, 1);
    assert.ok(cards[0].args.join('\n').includes('--short\nAll clear'));
    assert.equal(st.failure, null);
  });

  it('an engine that exits without a report is a plain failure, not a perpetual running state', async () => {
    const { deps, cards } = realDeps('#!/usr/bin/env bash\nexit 3\n');
    const res = await handleDoctorRun(deps, { tenant_id: 't' });
    assert.equal(res.status, 202);
    await until(() => statusOf(deps).failure !== null);
    const st = statusOf(deps);
    assert.equal(st.running, false, 'lock released');
    assert.equal(st.lastRun, null);
    assert.ok(st.failure, 'failure surfaced');
    assert.match(st.failure!.message, /^Doctor couldn't run: /);
    assert.doesNotMatch(st.failure!.message, /exit|code|bash|stderr|\b3\b/i, 'plain register');
    assert.equal(cards.length, 1, 'operator told once through the inbox card');
    assert.ok(cards[0].args.join('\n').includes("Doctor couldn't run:"));
    assert.ok(!existsSync(doctorLockPath(deps)));
  });

  it('the REAL card spawn runs the writer from a path with a space and passes the exact argv', async () => {
    const { deps } = realDeps(GOOD_ENGINE);
    delete (deps as { cardSpawnFn?: unknown }).cardSpawnFn; // real spawn
    const scriptDir = join(deps.repoRoot, 'projects', 'voice-inbox', 'scripts');
    mkdirSync(scriptDir, { recursive: true });
    writeFileSync(
      join(scriptDir, 'task_complete.py'),
      ['import sys, json', 'open(sys.argv[0] + ".out", "w", encoding="utf8").write(json.dumps(sys.argv[1:]))', ''].join(String.fromCharCode(10)),
      'utf8',
    );
    const savedPy = process.env.PA_PYTHON;
    // _checkDoctorRun with a corrupt lock => blocked card via the real spawn
    mkdirSync(join(process.env.PA_HOME!, 'voice-inbox'), { recursive: true });
    writeFileSync(doctorLockPath(deps), '{not json', 'utf8');
    try {
      _checkDoctorRun(deps, () => new Date());
      const outFile = join(scriptDir, 'task_complete.py.out');
      // The writer creates the file before its JSON is flushed: wait for
      // content that parses, not merely for the file to exist.
      const readArgv = (): string[] | null => {
        try {
          const parsed = JSON.parse(readFileSync(outFile, 'utf8')) as unknown;
          return Array.isArray(parsed) ? (parsed as string[]) : null;
        } catch {
          return null;
        }
      };
      await until(() => readArgv() !== null, 20000);
      const argv = readArgv();
      assert.ok(argv, 'card writer actually ran');
      assert.deepEqual(argv!.slice(0, 5), ['--create', '--skill', 'doctor', '--title', "Doctor couldn't run"]);
      assert.ok(argv!.includes('--quiet'));
    } finally {
      if (savedPy === undefined) delete process.env.PA_PYTHON; else process.env.PA_PYTHON = savedPy;
    }
  });

  it('a clean exit that leaves no report is also a failure', async () => {
    const { deps } = realDeps('#!/usr/bin/env bash\nexit 0\n');
    await handleDoctorRun(deps, { tenant_id: 't' });
    await until(() => statusOf(deps).failure !== null);
    assert.match(statusOf(deps).failure!.message, /did not leave a result/);
  });

  it('a later successful run clears the earlier failure', async () => {
    const { deps } = realDeps('#!/usr/bin/env bash\nexit 3\n');
    await handleDoctorRun(deps, { tenant_id: 't' });
    await until(() => statusOf(deps).failure !== null);
    assert.ok(statusOf(deps).failure);
    writeFileSync(doctorScriptPath(deps.repoRoot), GOOD_ENGINE, 'utf8');
    await handleDoctorRun(deps, { tenant_id: 't' });
    await until(() => statusOf(deps).lastRun !== null);
    assert.equal(statusOf(deps).failure, null);
    assert.equal(statusOf(deps).lastRun!.key, 'HEALTHY');
  });

  // --- the REAL producer's verdict mapping ----------------------------------
  // The tests below run the REAL pa/scripts/doctor/doctor.sh text. Only its
  // helper line-up (build_ladder), live-probe or quota-screen function is
  // replaced by a stub, so no real AI helper is ever contacted; the screens'
  // counters, the verdict mapping and the JSON/report writers are the real
  // script's own code. Each stub is defined right before the --app-json
  // dispatch, so it overrides the function the script defined earlier.

  /** Path of the real engine in this checkout (tests run from the package root). */
  const realEnginePath = (): string =>
    resolve(process.cwd(), '..', '..', 'pa', 'scripts', 'doctor', 'doctor.sh');

  /** The real engine needs bash 4+ (associative arrays, mapfile) and says so up front: where only bash 3.2
   *  exists (stock macOS, no newer bash installed) the REAL-battery arms cannot run at all. */
  const DOCTOR_ENGINE_SKIP: string | false =
    process.platform !== 'win32' && spawnSync('bash', [realEnginePath(), '--help'], { encoding: 'utf8' }).status !== 0
      ? 'doctor.sh needs bash 4+, which this machine does not provide'
      : false;

  /** The real engine text with `injected` placed right before its --app-json dispatch. */
  function realEngineWith(injected: string): string {
    const realScript = realEnginePath();
    assert.ok(existsSync(realScript), 'real doctor.sh found at ' + realScript);
    const norm = readFileSync(realScript, 'utf8').replace(/\r\n/g, '\n');
    const anchor = 'if [ $APP_JSON -eq 1 ]; then\n  run_app_json_battery';
    assert.ok(norm.includes(anchor), 'dispatch anchor present in real doctor.sh');
    return norm.replace(anchor, injected.trimEnd() + '\n' + anchor);
  }

  /** Run the real battery once (the stubs return at once) and wait until its
   *  report has reached the status handler AND its inbox card was delivered.
   *  The report lands on disk first; the card goes out when the engine's exit
   *  event (or the next watcher tick) runs the check, so a test must never
   *  assert on the card before this resolves. */
  async function runRealBattery(injected: string): Promise<{ deps: DoctorDeps; cards: SpawnCall[] }> {
    const { deps, cards } = realDeps(realEngineWith(injected));
    const res = await handleDoctorRun(deps, { tenant_id: 't' });
    assert.equal(res.status, 202);
    await until(() => statusOf(deps).lastRun !== null && cards.length > 0, 30000);
    assert.ok(
      statusOf(deps).lastRun,
      'battery report reached the status handler; failure: ' + statusOf(deps).failure?.message
    );
    assert.equal(cards.length, 1, 'exactly one inbox card after the run');
    return { deps, cards };
  }

  /** A stub writes this file when it is asked for a live probe. One path per
   *  test process; a test that relies on it clears the file first. */
  const probeFlagPath = join(tmpdir(), `vi-doctor-probe-${process.pid}.flag`);
  const probeFlagInBash = probeFlagPath.replace(/\\/g, '/');

  /** Every probed helper fails. */
  const ALL_FAIL = 'probe_candidate() { echo skip; }';
  /** Every probed helper answers. */
  const ALL_ALIVE = 'probe_candidate() { echo alive; }';
  /** The engine cannot build its helper line-up at all. */
  const NO_LINE_UP = 'build_ladder() { :; }';
  /** The first probed helper answers, every later one fails. */
  const ONE_ALIVE_THEN_FAIL = [
    `PROBE_FLAG='${probeFlagInBash}'`,
    'probe_candidate() { if [ -e "$PROBE_FLAG" ]; then echo skip; else : > "$PROBE_FLAG"; echo alive; fi; }',
  ].join('\n');
  /** Every helper is low on quota: the battery screens them all out and sends no live probe. */
  const ALL_LOW_ON_QUOTA = [
    `PROBE_FLAG='${probeFlagInBash}'`,
    'check_quota_file() { echo low; }',
    'probe_candidate() { : > "$PROBE_FLAG"; echo skip; }',
  ].join('\n');
  /** First probed helper answers; the rest fail except dclaude, which is low on quota. */
  const MIXED = [
    `PROBE_FLAG='${probeFlagInBash}'`,
    'check_quota_file() { case "$1" in *dclaude.json) echo low;; *) echo none;; esac; }',
    'probe_candidate() { if [ ! -e "$PROBE_FLAG" ]; then : > "$PROBE_FLAG"; echo alive; else echo skip; fi; }',
  ].join('\n');

  it('REAL battery: the helper line-up could not be built, so the check says it could not run its probes — never that helpers are down', { skip: DOCTOR_ENGINE_SKIP }, async () => {
    const { deps, cards } = await runRealBattery(NO_LINE_UP);
    const st = statusOf(deps);
    assert.equal(st.lastRun!.key, 'BLOCKED');
    assert.equal(st.lastRun!.verdict, 'VERDICT: BLOCKED — could not investigate');
    assert.equal(
      st.lastRun!.plainSummary,
      'The check could not run its helper probes, so this is not a helper outage. Running the check again is the best next step.'
    );
    const resultFile = join(deps.pushStorageDir!, 'doctor-result.json');
    assert.ok(existsSync(resultFile), 'the engine wrote doctor-result.json');
    const result = JSON.parse(readFileSync(resultFile, 'utf8')) as { verdict: string; summary: string; checks: unknown[] };
    assert.equal(result.verdict, 'BLOCKED');
    assert.deepEqual(result.checks, [], 'no helper was checked');
    assert.equal(st.failure, null, 'a run that reports BLOCKED is a finished check, not a crash');
    assert.equal(cards.length, 1, 'one inbox card');
    assert.ok(cards[0].args.join('\n').includes('--short\nCould not finish'));
  });

  it('REAL battery: live probes ran and every helper failed — "None of the AI helpers responded", BLOCKED', { skip: DOCTOR_ENGINE_SKIP }, async () => {
    const { deps, cards } = await runRealBattery(ALL_FAIL);
    const st = statusOf(deps);
    assert.equal(st.lastRun!.key, 'BLOCKED');
    assert.equal(st.lastRun!.verdict, 'VERDICT: BLOCKED — could not investigate');
    assert.ok(
      st.lastRun!.plainSummary.startsWith(
        'None of the AI helpers responded to a routine check, so requests may not go through'
      ),
      st.lastRun!.plainSummary
    );
    assert.equal(cards.length, 1);
    assert.ok(cards[0].args.join('\n').includes('--short\nCould not finish'));
  });

  it('REAL battery: one helper answered, the rest failed — Warnings about the failures, never "working normally"', { skip: DOCTOR_ENGINE_SKIP }, async () => {
    rmSync(probeFlagPath, { force: true });
    const { deps, cards } = await runRealBattery(ONE_ALIVE_THEN_FAIL);
    assert.ok(existsSync(probeFlagPath), 'the stub sent exactly one live probe');
    const st = statusOf(deps);
    assert.equal(st.lastRun!.key, 'DEGRADED');
    assert.equal(st.lastRun!.verdict, 'VERDICT: DEGRADED — problems remain that need the operator');
    assert.ok(
      st.lastRun!.plainSummary.startsWith('Some AI helpers did not respond, but others are working'),
      st.lastRun!.plainSummary
    );
    assert.equal(cards.length, 1);
    assert.ok(cards[0].args.join('\n').includes('--short\nNeeds your decision'));
  });

  it('REAL battery: one answered, one is low on quota, two failed — still Warnings, never "Fixed"', { skip: DOCTOR_ENGINE_SKIP }, async () => {
    rmSync(probeFlagPath, { force: true });
    const { deps } = await runRealBattery(MIXED);
    const st = statusOf(deps);
    assert.equal(st.lastRun!.key, 'DEGRADED');
    assert.ok(
      st.lastRun!.plainSummary.startsWith('Some AI helpers did not respond, but others are working'),
      st.lastRun!.plainSummary
    );
  });

  it('REAL battery: every helper is resting or low on quota, so none could be tested — no "responded" claim, no reassurance, BLOCKED', { skip: DOCTOR_ENGINE_SKIP }, async () => {
    rmSync(probeFlagPath, { force: true });
    const { deps } = await runRealBattery(ALL_LOW_ON_QUOTA);
    assert.ok(!existsSync(probeFlagPath), 'no live probe was sent');
    const st = statusOf(deps);
    assert.equal(st.lastRun!.key, 'BLOCKED');
    assert.ok(!st.lastRun!.plainSummary.includes('None of the AI helpers responded'), st.lastRun!.plainSummary);
    assert.ok(!st.lastRun!.plainSummary.includes('others are working'), st.lastRun!.plainSummary);
    assert.ok(
      st.lastRun!.plainSummary.startsWith('None of the helpers this check looks at could be tested just now'),
      st.lastRun!.plainSummary
    );
  });

  it('REAL battery: every probed helper answered — Healthy', { skip: DOCTOR_ENGINE_SKIP }, async () => {
    const { deps, cards } = await runRealBattery(ALL_ALIVE);
    const st = statusOf(deps);
    assert.equal(st.lastRun!.key, 'HEALTHY');
    assert.equal(st.lastRun!.plainSummary, 'Everything is working normally. Nothing needs your attention.');
    assert.equal(cards.length, 1);
    assert.ok(cards[0].args.join('\n').includes('--short\nAll clear'));
  });
});

describe('doctor spawn env', () => {
  it('passes every process.env key, prefixes the bash dir onto the PATH key, adds no second PATH key', async () => {
    const fx = makeFixture(true);
    try {
      const auth = seedSession(fx);
      const res = await fx.handle(makeReq('POST', '/api/v1/doctor/run', auth));
      assert.equal(res.status, 202);
      assert.equal(fx.spawn.calls.length, 1);
      const env = fx.spawn.calls[0].opts.env as Record<string, string | undefined> | undefined;
      assert.ok(env, 'spawn opts carry an explicit env');
      for (const key of Object.keys(process.env)) {
        assert.ok(key in env!, 'env keeps ' + key);
      }
      const pathKeys = Object.keys(env!).filter((k) => k.toLowerCase() === 'path');
      assert.equal(pathKeys.length, 1, 'exactly one PATH-like key, got ' + pathKeys.join(','));
      const bashCmd = doctorBashCommand();
      if (process.platform === 'win32' && bashCmd !== 'bash') {
        const value = env![pathKeys[0]]!;
        assert.ok(value.startsWith(dirname(bashCmd) + ';'), 'PATH starts with ' + dirname(bashCmd) + ', got ' + value.slice(0, 120));
      }
    } finally {
      fx.cleanup();
    }
  });
});
