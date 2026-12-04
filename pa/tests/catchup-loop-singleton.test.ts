/**
 * One live `pa catchup --loop` per PA_HOME (2026-10-06 stacking incident).
 *
 * E2E over REAL child processes sharing one temp PA_HOME: the harness drives the real
 * `catchupCommand({ loop: true })` from pa/dist (the same entry `pa catchup --loop`
 * takes) with a no-op tick body, and a preload that leaks a ref'd timer — standing in
 * for whatever open handle kept real loops alive after their 6 h lifetime cap, so a
 * loop that "shut down" lingered as a stale-code process beside its successor.
 *
 * Dynamic imports are not needed: nothing here resolves PA_HOME in-process.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import { writeFileSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';

let dir: string;
const children: ChildProcess[] = [];

const distCatchup = () => join(__dirname, '..', 'src', 'commands', 'catchup.js').split('\\').join('/');

function startLoopChild(env: Record<string, string>): { child: ChildProcess; out: () => string; exited: Promise<number | null> } {
  const harness = join(dir, 'harness.cjs');
  const leak = join(dir, 'leak.cjs');
  writeFileSync(leak, 'setInterval(() => {}, 1 << 30);\n');
  writeFileSync(harness, [
    `const { catchupCommand } = require(${JSON.stringify(distCatchup())});`,
    // A no-op tick body: the maintenance lane would otherwise run real jobs.
    'catchupCommand({ loop: true, loopDeps: { tickFn: async () => {} } })',
    '  .then(() => console.log("catchupCommand-returned"));',
  ].join('\n'));
  const child = spawn(process.execPath, ['--require', leak, harness], {
    env: { ...process.env, PA_HOME: dir, PA_CATCHUP_LOOP_INTERVAL_MS: '60000', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(child);
  let buf = '';
  child.stdout!.on('data', (d) => { buf += d; });
  child.stderr!.on('data', (d) => { buf += d; });
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, out: () => buf, exited };
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> =>
  Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms))]);

async function waitFor(pred: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return pred();
}

describe('catchup loop singleton per PA_HOME', () => {
  before(async () => { dir = await createTempPaHome(); });
  after(async () => {
    for (const c of children) { try { if (c.pid && c.exitCode === null) c.kill(); } catch { /* gone */ } }
    await cleanup(dir);
  });

  it('a second loop start finds the live loop and exits 0; the first survives', async () => {
    const first = startLoopChild({});
    const pidFile = join(dir, 'catchup-loop.lock');
    assert.ok(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') === String(first.child.pid), 20_000),
      `first loop never wrote its PID file\n${first.out()}`);

    try {
      const second = startLoopChild({});
      const code = await within(second.exited, 20_000);
      if (code === 'timeout') second.child.kill();
      assert.equal(code, 0, `second loop must exit 0 quietly, got ${String(code)}\n${second.out()}`);
      assert.match(second.out(), /Another catchup loop is already running/);

      assert.equal(first.child.exitCode, null, 'first loop must still be alive');
      assert.equal(readFileSync(pidFile, 'utf8'), String(first.child.pid), 'PID file must still name the first loop');
    } finally {
      first.child.kill();
      await first.exited;
    }
  });

  it('a loop that reaches its lifetime cap really exits, so its successor never stacks beside it', async () => {
    const capped = startLoopChild({ PA_CATCHUP_LOOP_MAX_MS: '1500', PA_LOCK_RENEW_INTERVAL_MS: '300' });
    const code = await within(capped.exited, 20_000);
    if (code === 'timeout') capped.child.kill();
    assert.notEqual(code, 'timeout', `loop passed its lifetime cap but the process stayed alive\n${capped.out()}`);
    assert.equal(code, 0, capped.out());
    assert.equal(existsSync(join(dir, 'catchup-loop.lock')), false, 'a capped loop leaves no PID file');
  });

  // The exit-code table in docs/catchup-watchdog.md ("One loop per PA_HOME"): the child-process
  // cases above only see code 0, so a mapping regression (a purged lock exiting 0, or a refused
  // start exiting 1) would pass them. In-process, with the exit function spied.
  it('maps each loop outcome to its documented exit code', async () => {
    const { catchupCommand, _setExitForTest } = await import('../src/commands/catchup.js');
    const NOOP_SIGNALS = { on: () => {}, off: () => {} };
    const lockPath = join(dir, 'inproc-exit-codes.lock');
    const run = async (client: Record<string, unknown>, signals: any = NOOP_SIGNALS): Promise<number[]> => {
      const codes: number[] = [];
      _setExitForTest((code) => { codes.push(code ?? 0); });
      try {
        await catchupCommand({
          loop: true,
          loopDeps: { tickFn: async () => {}, intervalMs: 60_000, lockPath, blackboardClient: client as any, signals },
        });
      } finally {
        _setExitForTest(null);
      }
      return codes;
    };
    const base = { acquireLock: async () => true, releaseLock: async () => {}, peekLockRow: async () => null };

    assert.deepEqual(await run({ ...base, acquireLock: async () => false, renewHeartbeat: async () => 'updated' as const }), [0], 'refused start exits 0');

    const savedRenew = process.env.PA_LOCK_RENEW_INTERVAL_MS;
    process.env.PA_LOCK_RENEW_INTERVAL_MS = '20';
    try {
      assert.deepEqual(await run({ ...base, renewHeartbeat: async () => 'row-absent' }), [1], 'a purged lock exits 1');
    } finally {
      if (savedRenew === undefined) delete process.env.PA_LOCK_RENEW_INTERVAL_MS;
      else process.env.PA_LOCK_RENEW_INTERVAL_MS = savedRenew;
    }

    let sigterm: (() => void) | null = null;
    const signals = { on: (sig: string, h: () => void) => { if (sig === 'SIGTERM') sigterm = h; }, off: () => {} };
    const pending = run({ ...base, renewHeartbeat: async () => 'updated' as const }, signals);
    await waitFor(() => sigterm !== null, 10_000);
    (sigterm as unknown as () => void)();
    assert.deepEqual(await pending, [0], 'a signal exits 0');
  });
});
