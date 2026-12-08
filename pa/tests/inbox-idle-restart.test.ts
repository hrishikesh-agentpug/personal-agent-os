/**
 * MAC-1 (2026-11-25): the inbox idle-restart job must find the voice-inbox
 * server on macOS. Before the fix its pid lookup read
 * `<PA_HOME>/voice-inbox/server.lock`, which only the Windows launcher
 * writes — under launchd the lock never exists, so `run()` returned at its
 * `pid === null` branch every tick and no restart ever fired (and
 * `performRestart()` could never confirm the new pid either).
 *
 * These tests drive the REAL `inboxIdleRestartJob.run()` through the job's
 * test seam (`setInboxIdleRestartDepsForTest`) with a darwin `svc` dep set
 * whose execFn answers `id -u` and `launchctl print gui/501/<label>`, exactly
 * the way `pa svc status voice-inbox` resolves the pid. Everything else is
 * deterministic: a fixed clock, a fixed process-start time and a fixed
 * newest-dist mtime.
 *
 * Modelled on pa/tests/lane-turn-ceiling-heartbeat.test.ts's style
 * (describe/it, real code over injected seams).
 *
 * Operator rule (2 Dec 2026): the restart waits only for running builds and
 * tests, never for running conversations. Cases (c), (i)-(v) and the
 * tracked-run block at the bottom pin that rule.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  inboxIdleRestartJob,
  isBuildOrTestCommand,
  isRunTrackedWrapper,
  resetInboxIdleRestartStateForTest,
  setInboxIdleRestartDepsForTest,
  type InboxIdleRestartDeps,
} from '../src/lib/maintenance/jobs/inbox-idle-restart.js';
import { runTracked } from '../src/commands/run-tracked.js';
import { observationFilePath, readLiveAsyncWork, writerForDispatch } from '../src/lib/observations.js';
import { APP_LOG_QUEUE_KEY } from '../src/lib/log.js';
import { waitForQueueDrain } from '../src/lib/stall.js';
import type { SvcExecFn } from '../src/commands/svc.js';
import { viLaunchdLabel } from '../src/lib/launchd.js';
import { addWorkerPid } from '../src/worker-pids.js';

const SERVER_PID = 4242;
const UID = '501';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// A fixed wall clock for every assertion: jobs MUST use ctx.now, never
// Date.now(), so the whole run is deterministic.
const NOW0 = Date.UTC(2026, 10, 25, 5, 0, 0);

/** The darwin exec fake: `id -u` and `launchctl print gui/501/<label>`, the
 *  exact argv shape `pa svc status voice-inbox` issues. */
function darwinExec(launchctlText: string): SvcExecFn {
  const label = viLaunchdLabel();
  return (file, args) => {
    if (file === 'id' && args[0] === '-u') return `${UID}\n`;
    if (file === 'launchctl' && args[0] === 'print' && args[1] === `gui/${UID}/${label}`) {
      return launchctlText;
    }
    throw new Error(`unexpected exec: ${file} ${args.join(' ')}`);
  };
}

function runningText(pid: number): string {
  return `gui/${UID}/${viLaunchdLabel()} = {\n\tstate = running\n\tpid = ${pid}\n}\n`;
}

/** One full dep set: darwin svc deps + fixed lookups + a no-op restart spy. */
function baseDeps(overrides: Partial<InboxIdleRestartDeps> = {}): InboxIdleRestartDeps {
  const serverStart = NOW0;
  return {
    svcDeps: {
      platform: 'darwin',
      execFn: darwinExec(runningText(SERVER_PID)),
      isAliveFn: (pid) => pid === SERVER_PID,
    },
    isEnabled: () => true,
    hasBuildOrTestLock: () => false,
    hasLiveBuildOrTestRun: () => false,
    processStartTime: () => serverStart,
    newestDistMtime: () => serverStart + MINUTE,
    restart: async () => 0,
    ...overrides,
  };
}

async function tick(now: number) {
  return inboxIdleRestartJob.run({ now, everyMs: MINUTE });
}

describe('inbox idle-restart finds the darwin launchd server', () => {
  beforeEach(() => resetInboxIdleRestartStateForTest());

  it('(a) stale dist with no dispatches → exactly one restart across two ticks', async () => {
    let restarts = 0;
    setInboxIdleRestartDepsForTest(baseDeps({
      restart: async () => { restarts += 1; return 0; },
    }));

    await tick(NOW0);
    assert.equal(restarts, 0, 'first idle tick must not restart (2-tick rule)');

    await tick(NOW0 + MINUTE);
    assert.equal(restarts, 1, 'second consecutive idle tick restarts exactly once');
  });

  it('(b) launchctl pid = 0 (loaded, not running) → never restarts', async () => {
    let restarts = 0;
    setInboxIdleRestartDepsForTest(baseDeps({
      svcDeps: {
        platform: 'darwin',
        execFn: darwinExec(runningText(0)),
        isAliveFn: () => false,
      },
      restart: async () => { restarts += 1; return 0; },
    }));

    await tick(NOW0);
    await tick(NOW0 + MINUTE);
    assert.equal(restarts, 0, 'pid 0 is the loaded-not-running marker — no server to restart');
  });

  it('(d) dist older than the server start → never restarts', async () => {
    let restarts = 0;
    setInboxIdleRestartDepsForTest(baseDeps({
      newestDistMtime: () => NOW0 - MINUTE,
      restart: async () => { restarts += 1; return 0; },
    }));

    await tick(NOW0);
    await tick(NOW0 + MINUTE);
    assert.equal(restarts, 0, 'a dist built before the server started is not stale');
  });

  it('(e) a second stale window inside the 10-min cooldown does not restart again', async () => {
    let restarts = 0;
    let now = NOW0;
    let serverStart = NOW0;
    setInboxIdleRestartDepsForTest(baseDeps({
      // Confirmation needs a start time within 30 s of ctx.now; the restart
      // moves it so the first restart is CONFIRMED (lastRestartAt set).
      processStartTime: () => serverStart,
      newestDistMtime: () => NOW0 + 10 * HOUR,
      restart: async () => { restarts += 1; serverStart = now - 1_000; return 0; },
    }));

    now = NOW0;
    await tick(now);
    now = NOW0 + MINUTE;
    await tick(now);
    assert.equal(restarts, 1, 'second idle tick restarts');

    now = NOW0 + 2 * MINUTE;
    await tick(now);
    now = NOW0 + 3 * MINUTE;
    await tick(now);
    assert.equal(restarts, 1, 'the 10-min cooldown refuses a second restart');
  });
});

describe('inbox idle-restart stands down while @build is reserved', () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    resetInboxIdleRestartStateForTest();
    previousHome = process.env.PA_HOME;
    home = await mkdtemp(join(tmpdir(), 'pa-idle-restart-'));
    process.env.PA_HOME = home;
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = previousHome;
    // The job's restart log line lands asynchronously under this home.
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function row(resource: string, expiresAtMs: number) {
    return {
      id: 'r-00000001',
      paths: [resource],
      session: 'npm-pa-1',
      note: 'build/test gate',
      claimedAt: new Date(NOW0 - MINUTE).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /** Two idle ticks through the REAL lock lookup over a reservations.json. */
  async function restartsWith(store: object): Promise<number> {
    await writeFile(join(home, 'reservations.json'), JSON.stringify(store), 'utf8');
    let restarts = 0;
    setInboxIdleRestartDepsForTest(baseDeps({
      hasBuildOrTestLock: undefined,
      restart: async () => { restarts += 1; return 0; },
    }));
    await tick(NOW0);
    await tick(NOW0 + MINUTE);
    return restarts;
  }

  it('an active @build reservation blocks the restart', async () => {
    assert.equal(await restartsWith({ reservations: [row('@build', NOW0 + HOUR)] }), 0);
  });

  it('an expired @build reservation does not block', async () => {
    assert.equal(await restartsWith({ reservations: [row('@build', NOW0 - 1)] }), 1);
  });

  it('a released @build reservation does not block', async () => {
    const released = { ...row('@build', NOW0 + HOUR), releasedAt: new Date(NOW0).toISOString() };
    assert.equal(await restartsWith({ reservations: [], released: [released] }), 1);
  });

  it('an active file reservation does not block', async () => {
    assert.equal(await restartsWith({ reservations: [row('pa/src/a.ts', NOW0 + HOUR)] }), 1);
  });
});

// The AI-429 watchdog-pause marker (2026-12-07 cross-OS fix): vi builds
// create <PA_HOME>/voice-inbox/watchdog-pause before compiling; the job must
// read a FRESH marker (mtime within 30 min) as busy on every OS, not only
// where the .vbs launcher reads it.
describe('inbox idle-restart honours the watchdog-pause marker', () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    resetInboxIdleRestartStateForTest();
    previousHome = process.env.PA_HOME;
    home = await mkdtemp(join(tmpdir(), 'pa-idle-restart-'));
    process.env.PA_HOME = home;
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** Restarts over two idle ticks with a marker of the given age on disk
   *  (the REAL statSync path — the file, not a dep seam). */
  async function restartsWithMarker(markerAgeMs: number): Promise<number> {
    const marker = join(home, 'voice-inbox', 'watchdog-pause');
    await mkdir(dirname(marker), { recursive: true });
    await writeFile(marker, String(NOW0), 'utf8');
    const at = new Date(NOW0 - markerAgeMs);
    await utimes(marker, at, at);
    let restarts = 0;
    setInboxIdleRestartDepsForTest(baseDeps({
      restart: async () => { restarts += 1; return 0; },
    }));
    await tick(NOW0);
    await tick(NOW0 + MINUTE);
    return restarts;
  }

  it('a fresh marker (mtime now) blocks the restart', async () => {
    assert.equal(await restartsWithMarker(0), 0, 'a build-heavy wave must not restart the server per rebuild');
  });

  it('a 29-min-old marker still blocks (mtime self-expiry horizon)', async () => {
    assert.equal(await restartsWithMarker(29 * MINUTE), 0);
  });

  it('an expired marker (31 min) does not block', async () => {
    assert.equal(await restartsWithMarker(31 * MINUTE), 1, 'the marker must self-expire, not wedge the restart forever');
  });

  it('a missing marker does not block', async () => {
    let restarts = 0;
    setInboxIdleRestartDepsForTest(baseDeps({ restart: async () => { restarts += 1; return 0; } }));
    await tick(NOW0);
    await tick(NOW0 + MINUTE);
    assert.equal(restarts, 1);
  });
});

/** Register a live conversation dispatch in the REAL worker-pid registry. */
async function registerConversation(skill: string): Promise<void> {
  await addWorkerPid({
    pid: process.pid,
    spawnedBy: process.pid,
    worker: 'claude',
    skill,
    startedAt: new Date(NOW0).toISOString(),
  });
}

describe('inbox idle-restart waits only for builds and tests', () => {
  let home: string;
  let previousHome: string | undefined;
  let restarts: number;
  const restartSpy = async () => { restarts += 1; return 0; };

  beforeEach(async () => {
    resetInboxIdleRestartStateForTest();
    restarts = 0;
    previousHome = process.env.PA_HOME;
    home = await mkdtemp(join(tmpdir(), 'pa-idle-restart-'));
    process.env.PA_HOME = home;
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // Forms from laneResourceFor (lane-liveness.ts), the bot's bare topic
  // resource, and non-conversation skills.
  for (const skill of [
    'topic-0_2-th1',
    'topic--100123_5',
    'topic--100123_5.t-3-th1',
    'pwa-0_0-th1',
    'lane-run-x',
  ]) {
    it(`(c) a live ${skill} dispatch does not block the restart`, async () => {
      await registerConversation(skill);
      setInboxIdleRestartDepsForTest(baseDeps({ restart: restartSpy }));
      await tick(NOW0);
      assert.equal(restarts, 0, 'still the 2-tick rule');
      await tick(NOW0 + MINUTE);
      assert.equal(restarts, 1);
    });
  }

  it('(i) @build held for many ticks → no restart', async () => {
    setInboxIdleRestartDepsForTest(baseDeps({ hasBuildOrTestLock: () => true, restart: restartSpy }));
    for (let i = 0; i <= 30; i++) await tick(NOW0 + i * MINUTE);
    assert.equal(restarts, 0);
  });

  it('(ii) a live build/test tracked run → no restart', async () => {
    setInboxIdleRestartDepsForTest(baseDeps({
      hasLiveBuildOrTestRun: () => true,
      restart: restartSpy,
    }));
    for (let i = 0; i < 5; i++) await tick(NOW0 + i * MINUTE);
    assert.equal(restarts, 0);
  });

  it('(iii) pending more than 15 min with a build/test run live → still no restart', async () => {
    setInboxIdleRestartDepsForTest(baseDeps({
      hasLiveBuildOrTestRun: () => true,
      restart: restartSpy,
    }));
    for (let i = 0; i <= 40; i++) await tick(NOW0 + i * MINUTE);
    assert.equal(restarts, 0);
  });

  for (const blocker of ['hasBuildOrTestLock', 'hasLiveBuildOrTestRun']) {
    it(`(iv) pending more than 15 min behind ${blocker} → restart on the first idle tick`, async () => {
      let busy = true;
      setInboxIdleRestartDepsForTest(baseDeps({
        [blocker]: () => busy,
        restart: restartSpy,
      }));
      await tick(NOW0);
      await tick(NOW0 + 14 * MINUTE);
      busy = false;
      await tick(NOW0 + 15 * MINUTE);
      assert.equal(restarts, 1, 'cap reached: no second idle tick needed');
    });
  }

  it('under 15 min pending, the 2-tick rule still applies after a build', async () => {
    let busy = true;
    setInboxIdleRestartDepsForTest(baseDeps({ hasBuildOrTestLock: () => busy, restart: restartSpy }));
    await tick(NOW0);
    busy = false;
    await tick(NOW0 + 14 * MINUTE);
    assert.equal(restarts, 0);
    await tick(NOW0 + 14 * MINUTE + 1000);
    assert.equal(restarts, 1);
  });

  it('the 15-min clock restarts once the server is no longer stale', async () => {
    let distMtime = NOW0 + MINUTE;
    let busy = true;
    setInboxIdleRestartDepsForTest(baseDeps({
      hasBuildOrTestLock: () => busy,
      newestDistMtime: () => distMtime,
      restart: restartSpy,
    }));
    await tick(NOW0);
    busy = false;
    distMtime = NOW0 - MINUTE; // restarted by hand: nothing pending any more
    await tick(NOW0 + MINUTE);
    distMtime = NOW0 + 20 * MINUTE; // a new build, a new pending restart
    await tick(NOW0 + 20 * MINUTE);
    assert.equal(restarts, 0, 'the old pending time must not waive the 2-tick rule');
  });

  it('a restart by someone else clears the pending clock, even with no non-stale tick', async () => {
    let serverStart = NOW0;
    let distMtime = NOW0 + MINUTE;
    let busy = true;
    setInboxIdleRestartDepsForTest(baseDeps({
      hasBuildOrTestLock: () => busy,
      processStartTime: () => serverStart,
      newestDistMtime: () => distMtime,
      restart: restartSpy,
    }));
    await tick(NOW0);
    busy = false;
    serverStart = NOW0 + 5 * MINUTE; // restarted by hand
    distMtime = NOW0 + 19 * MINUTE; // and rebuilt before the next tick
    await tick(NOW0 + 20 * MINUTE);
    assert.equal(restarts, 0, 'the old pending time must not waive the 2-tick rule');
    serverStart += 1000; // start-time jitter is not a restart
    await tick(NOW0 + 21 * MINUTE);
    assert.equal(restarts, 1);
  });

  it('warns after 6 h when restarts keep failing while idle', async () => {
    const logHome = process.env.PA_HOME!;
    setInboxIdleRestartDepsForTest(baseDeps({ restart: async () => 1 }));
    await tick(NOW0);
    await tick(NOW0 + 7 * HOUR);
    await waitForQueueDrain(APP_LOG_QUEUE_KEY);
    const rows = await readFile(join(logHome, 'app.log.jsonl'), 'utf8');
    assert.match(rows, /STALE > 6h/);
  });

  it('(v) busy conversation and no build → restarts after two ticks', async () => {
    await registerConversation('pwa-0_2-th1');
    await registerConversation('topic-0_2-th1');
    setInboxIdleRestartDepsForTest(baseDeps({ restart: restartSpy }));
    await tick(NOW0);
    assert.equal(restarts, 0);
    await tick(NOW0 + MINUTE);
    assert.equal(restarts, 1);
  });
});

// Real registry, real `pa run-tracked` wrapper, real child processes and the
// real process snapshot: nothing about "is a build running" is stubbed.
describe('inbox idle-restart reads live tracked runs', { skip: process.platform === 'win32' }, () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    resetInboxIdleRestartStateForTest();
    previousHome = process.env.PA_HOME;
    home = await mkdtemp(join(tmpdir(), 'pa-idle-restart-'));
    process.env.PA_HOME = home;
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** Restarts seen over two ticks while `bash chain.sh` runs as a tracked run. */
  async function restartsDuring(chain: string, files: Record<string, string> = {}): Promise<number> {
    for (const [name, body] of Object.entries(files)) await writeFile(join(home, name), body, 'utf8');
    await writeFile(join(home, 'chain.sh'), chain, 'utf8');
    let child: ChildProcess | undefined;
    const done = runTracked('vi-000000000000', 'bash', [join(home, 'chain.sh')], home, {
      postProgress: async () => {},
      spawnFn: (command, args, cwd) => {
        child = spawn(command, args, { cwd, stdio: 'ignore', detached: true });
        return child;
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 1500));
      assert.ok((await readLiveAsyncWork()).some((row) => row.live), 'the tracked run must be live');
      let restarts = 0;
      const now = Date.now();
      setInboxIdleRestartDepsForTest(baseDeps({
        hasLiveBuildOrTestRun: undefined,
        // Other tracked runs on this machine must not decide the result.
        isTrackedWrapper: () => false,
        processStartTime: () => now - HOUR,
        newestDistMtime: () => now - MINUTE,
        restart: async () => { restarts += 1; return 0; },
      }));
      await tick(now);
      await tick(now + 1000);
      return restarts;
    } finally {
      process.kill(-child!.pid!, 'SIGKILL');
      await done;
    }
  }

  for (const script of ['run-build.sh', 'run-verify.sh', 'gate_scoped.sh']) {
    it(`a tracked chain running ${script} blocks the restart`, async () => {
      assert.equal(await restartsDuring('bash ./' + script + '\n:\n', { [script]: 'sleep 30\n:\n' }), 0);
    });
  }

  it('a tracked extensionless program whose prompt names a build script does not block', async () => {
    const chain = '/bin/bash "$PWD/mycli" -p fix the bug then run bash run-build.sh\n:\n';
    assert.equal(await restartsDuring(chain, { mycli: 'sleep 30\n:\n' }), 1);
  });

  it('a tracked python3 -m unittest run blocks the restart', async () => {
    const test = 'import time, unittest\nclass T(unittest.TestCase):\n    def test_x(self):\n        time.sleep(30)\n';
    assert.equal(await restartsDuring('python3 -m unittest test_x\n:\n', { 'test_x.py': test }), 0);
  });

  it('a tracked run that only mentions build commands in an argument does not block', async () => {
    const chain = "bash -c 'sleep 30; :' prompt 'then npm run build, npm test and run-build.sh'\n:\n";
    assert.equal(await restartsDuring(chain), 1);
  });
});

// Real registry files; the process table is supplied, so the fail-safe branches
// and the age limits are deterministic.
describe('inbox idle-restart tracked-run fail-safes', () => {
  const WRAPPER = 900_001;
  const CHILD = 900_002;
  let home: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    resetInboxIdleRestartStateForTest();
    previousHome = process.env.PA_HOME;
    home = await mkdtemp(join(tmpdir(), 'pa-idle-restart-'));
    process.env.PA_HOME = home;
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** A registry row of the given state and age, owned by WRAPPER. */
  async function registryRow(state: string, ageMs: number): Promise<void> {
    const dispatchId = 'lane-run-test';
    const file = observationFilePath(writerForDispatch(dispatchId));
    const at = new Date(Date.now() - ageMs);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({
      ts: at.toISOString(), kind: 'observed', source: 'window', provider: 'lane',
      session: 'lane:run-test', dispatchId, pid: WRAPPER,
      note: `${state}:vi-000000000000`, paths: [`@dispatch:${dispatchId}`],
    }) + '\n', 'utf8');
    await utimes(file, at, at);
  }

  const table = async () => new Map([
    [WRAPPER, { parentPid: 1, cmdline: '' }],
    [CHILD, { parentPid: WRAPPER, cmdline: '' }],
  ]);
  const lines = (child: string) => async () => new Map([[WRAPPER, 'bash chain.sh'], [CHILD, child]]);

  async function restartsWith(overrides: Partial<InboxIdleRestartDeps>): Promise<number> {
    let restarts = 0;
    setInboxIdleRestartDepsForTest(baseDeps({
      hasLiveBuildOrTestRun: undefined,
      processSnapshot: table,
      commandLines: lines('bash gate_x.sh'),
      restart: async () => { restarts += 1; return 0; },
      ...overrides,
    }));
    await tick(NOW0);
    await tick(NOW0 + 20 * MINUTE);
    return restarts;
  }

  for (const hours of [0, 3, 7, 72]) {
    it(`a build under a run started ${hours} h ago blocks`, async () => {
      await registryRow('started', hours * HOUR);
      assert.equal(await restartsWith({}), 0);
    });
  }

  it('control: a tracked run with no build under it does not block', async () => {
    await registryRow('started', 0);
    assert.equal(await restartsWith({ commandLines: lines('sleep 30') }), 1);
  });

  it('a finished row does not block, even with its pid still running a build', async () => {
    await registryRow('done', 0);
    assert.equal(await restartsWith({}), 1);
  });

  it('an unreadable process table reads as busy', async () => {
    await registryRow('started', 0);
    assert.equal(await restartsWith({ processSnapshot: async () => new Map() }), 0);
  });

  it('unreadable command lines read as busy', async () => {
    await registryRow('started', 0);
    assert.equal(await restartsWith({ commandLines: async () => new Map() }), 0);
  });

  it('one unreadable descendant beside a readable one reads as busy', async () => {
    await registryRow('started', 0);
    const three = async () => new Map([...(await table()), [CHILD + 1, { parentPid: WRAPPER, cmdline: '' }]]);
    assert.equal(await restartsWith({ processSnapshot: three, commandLines: lines('sleep 30') }), 0);
  });

  it('blank command lines under a tracked run read as busy', async () => {
    await registryRow('started', 0);
    assert.equal(await restartsWith({ commandLines: lines('') }), 0);
  });
});

// A real wrapper-shaped process with an EMPTY registry: the state after the
// prune has deleted a long run's row.
describe('inbox idle-restart finds a run-tracked wrapper without a registry row', { skip: process.platform === 'win32' }, () => {
  let home: string;
  let previousHome: string | undefined;
  let child: ChildProcess;

  beforeEach(async () => {
    resetInboxIdleRestartStateForTest();
    previousHome = process.env.PA_HOME;
    home = await mkdtemp(join(tmpdir(), 'pa-idle-restart-'));
    process.env.PA_HOME = home;
    await writeFile(join(home, 'gate_x.sh'), 'sleep 30\n:\n', 'utf8');
    await writeFile(join(home, 'pa.js'), "require('node:child_process').spawnSync('bash', [__dirname + '/gate_x.sh']);\n", 'utf8');
    child = spawn(process.execPath, [join(home, 'pa.js'), 'run-tracked', '--task', 'vi-000000000000'], { stdio: 'ignore', detached: true });
    await new Promise((r) => setTimeout(r, 1500));
  });

  afterEach(async () => {
    const exited = new Promise((r) => child.once('exit', r));
    process.kill(-child.pid!, 'SIGKILL');
    await exited;
    if (previousHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = previousHome;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('its running gate blocks the restart', async () => {
    let restarts = 0;
    const now = Date.now();
    setInboxIdleRestartDepsForTest(baseDeps({
      hasLiveBuildOrTestRun: undefined,
      isTrackedWrapper: (pid, cmd) => pid === child.pid && isRunTrackedWrapper(cmd),
      processStartTime: () => now - HOUR,
      newestDistMtime: () => now - MINUTE,
      restart: async () => { restarts += 1; return 0; },
    }));
    await tick(now);
    await tick(now + 1000);
    assert.equal(restarts, 0);
  });
});

describe('inbox idle-restart build/test command matcher', () => {
  for (const cmd of [
    'npm run build',
    'npm test -- inbox-idle-restart',
    'npm --prefix pa run test',
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js" run build',
    '/usr/local/bin/node /a/sp ace/npm/bin/npm-cli.js run build',
    '/bin/bash /x/plans/run-build.sh',
    'bash /a/sp ace/run-build.sh',
    '/bin/bash /a/sp ace/gate_x.sh --fast',
    'bash -x run-verify.sh',
    'bash run-build.sh -c',
    'bash gate_x.sh -xc',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\\x\\gate_w1.ps1',
    'powershell -File "C:\\my dir\\gate_a.ps1"',
    'powershell -File gate_a.ps1',
    'powershell -f gate_a.ps1',
    'pwsh gate_a.ps1',
    'powershell -Command "& .\\gate_a.ps1"',
    'powershell -NoProfile -Command & .\\gate_a.ps1; exit $LASTEXITCODE',
    '/x/gate_all.sh --fast',
    'node scripts/run-tests.mjs',
    'node --import tsx scripts/run-tests.mjs',
    'node --test dist/tests/a.test.js',
    'node --import tsx --test tests/a.test.ts',
    '/bin/bash /a/My Repo/sub dir/run-verify.sh --fast',
    'cmd.exe /d /c C:\\my dir\\gate_a.ps1',
    'python -m pytest tests',
    'python3 -m unittest test_x',
    '/Library/x/Python.app/Contents/MacOS/Python -m unittest test_x',
    'pytest tests',
    '/usr/bin/python3 /usr/local/bin/pytest tests',
    'python3 tests/test_x.py',
    'python3 /a/sp ace/x_test.py -v',
    'npx tsc -p .',
    'npm exec tsc -p .',
    'tsc -b',
    'node /a/sp ace/node_modules/.bin/tsc -p tsconfig.json',
    'npx vitest run',
    'npx --yes jest',
    'node /x/node_modules/.bin/vitest run',
  ]) {
    it(`matches: ${cmd}`, () => assert.equal(isBuildOrTestCommand(cmd), true));
  }

  for (const cmd of [
    'bash /x/plans/chain.sh',
    'bash /a/sp ace/chain.sh',
    'bash chain.sh run-build.sh',
    'claude -p run npm test then bash run-build.sh',
    "/bin/zsh -c eval 'npm run build'",
    'npm run dev',
    'npm install',
    'vim run-build.sh',
    'node server.js --test',
    'node server.js build.mjs',
    'node pa.js run-tracked --task vi-000000000000 -- bash chain.sh',
    'powershell -Command "Start-Sleep 5"',
    '/bin/bash /d/mycli -p fix the bug then run bash run-build.sh',
    'node /usr/local/bin/codex exec update gate_w1.ps1',
    'node /x/bin/codex exec update /repo/gate_w1.ps1',
    '/usr/local/bin/zclaude -p read /repo/run-build.sh',
    'codex exec fix /repo/gate_w1.ps1',
    'bash /d/repo/mycli /repo/run-build.sh',
    'python3 -m pip install pytest',
    'python3 server.py test_x.py',
    'npx prettier tsc',
    'tsc --watch',
  ]) {
    it(`does not match: ${cmd}`, () => assert.equal(isBuildOrTestCommand(cmd), false));
  }

  it('recognises run-tracked wrapper command lines only', () => {
    assert.equal(isRunTrackedWrapper('/x/node /a/sp ace/pa/dist/bin/pa.js run-tracked --task vi-000000000000 -- bash c.sh'), true);
    assert.equal(isRunTrackedWrapper('"C:\\n\\node.exe" "C:\\r\\pa.js" run-tracked --task vi-000000000000'), true);
    assert.equal(isRunTrackedWrapper('claude -p use pa run-tracked --task vi-000000000000'), false);
    assert.equal(isRunTrackedWrapper('/x/node /x/pa.js run build'), false);
    assert.equal(isRunTrackedWrapper('pa run-tracked --task vi-000000000000'), true);
    assert.equal(isRunTrackedWrapper('claude -p then use node dist/bin/pa.js run-tracked --task vi-000000000000'), false);
    assert.equal(isRunTrackedWrapper('node /x/codex exec node /x/pa.js run-tracked --task vi-000000000000'), false);
  });
});
