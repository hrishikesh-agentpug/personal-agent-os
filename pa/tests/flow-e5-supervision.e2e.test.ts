// E5 (build-spec section 6, WP-10): supervision, detectors, crash recovery. Red until WP-13a..WP-17 land.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createWorld, World, waitFor, localIso, localDate } from './helpers/flow-world.js';

const T = { timeout: 600_000 };
const MSG = 'Add a file\n\nAdds one file.\n';

async function world(fn: (w: World) => Promise<void>): Promise<void> {
  const w = await createWorld();
  try { await fn(w); } finally { await w.destroy(); }
}

function journals(w: World): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else if (e.name.endsWith('.json')) out.push(join(d, e.name));
    }
  };
  walk(join(w.mac.home, 'push-flow-journal'));
  return out;
}

async function setStatus(w: World, m: 'mac' | 'win', at: string, phase: string, night: string): Promise<void> {
  const r = await w.pa(m === 'mac' ? w.mac : w.win, ['flow', 'status', 'set', '--phase', phase, '--night', night], { env: { PA_FLOW_NOW: at } });
  assert.match(r.last, /^FLOW STATUS SET /, r.stdout + r.stderr);
}

test('runner killed mid-gate resumes', T, () => world(async (w) => {
  w.outsiderMerge({ 'contrib.txt': 'change\n' }, 31);
  w.setGateSleepOnce(120_000);
  const run = w.runRelease({ detached: true });
  const pid = run.child.pid!;
  assert.ok(await waitFor(() => existsSync(join(w.root, 'gate-started')), 90_000), 'the fake gate never started');
  assert.ok(journals(w).length > 0, 'no journal file while the runner is in the gate');
  try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  await run.done;
  for (const j of journals(w)) {
    const doc = JSON.parse(readFileSync(j, 'utf8'));
    assert.notEqual(doc.steps?.gate?.status, 'done', 'the runner was killed mid-gate, so the gate step is not done');
    doc.heartbeatAtMs = Date.now() - 11 * 60_000;
    writeFileSync(j, JSON.stringify(doc, null, 2));
  }
  const r = await w.pa(w.mac, ['maintenance', 'run', 'push-flow-resume'], { timeoutMs: 120_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const log = join(w.mac.home, 'push-cadence-last-run.framework.release.log');
  const lastLine = (): string => {
    if (!existsSync(log)) return '';
    const ls = readFileSync(log, 'utf8').split('\n').filter((l) => l.trim());
    return ls[ls.length - 1] ?? '';
  };
  assert.ok(await waitFor(() => lastLine().startsWith('RELEASE PROMOTED'), 180_000), `resumed run last line: ${lastLine()}`);
  assert.match(readFileSync(log, 'utf8'), /resuming/);
}));

test('run never started is detected off-host', T, () => world(async (w) => {
  await setStatus(w, 'mac', localIso(-1, 23, 50), 'release-done:PROMOTED', localDate(-1));
  const first = await w.pa(w.win, ['flow', 'detect', 'off-host', '--as-of', localIso(0, 23, 14)]);
  assert.equal(first.last, 'FLOW DETECT off-host OK');
  const second = await w.pa(w.win, ['flow', 'detect', 'off-host', '--as-of', localIso(0, 23, 16)]);
  assert.equal(second.last, 'FLOW DETECT off-host ALARM not-started');
  assert.equal(first.status, 0);
  assert.equal(second.status, 8);
}));

test('stale heartbeat pages at the second check', T, () => world(async (w) => {
  await setStatus(w, 'mac', localIso(0, 23, 15), 'release-running:gate', localDate(0));
  const c1 = await w.pa(w.win, ['flow', 'peer'], { env: { PA_FLOW_NOW: localIso(0, 23, 40) } });
  assert.ok(c1.lines.some((l) => l.startsWith('FLOW PEER off-host ALARM heartbeat-stale')), c1.stdout + c1.stderr);
  assert.equal(w.pages().length, 0, `first cycle must not page: ${JSON.stringify(w.pages())}`);
  await w.pa(w.win, ['flow', 'peer'], { env: { PA_FLOW_NOW: localIso(1, 0, 10) } });
  assert.equal(w.pagesWithSubject('Release flow alarm: off-host heartbeat-stale'), 1, JSON.stringify(w.pages()));
}));

test('stale peer status is detected', T, () => world(async (w) => {
  const at = new Date(Date.now() - 27 * 3_600_000).toISOString();
  await setStatus(w, 'win', at, 'peer-alive', localDate(0));
  const r = await w.pa(w.mac, ['flow', 'detect', 'freshness']);
  assert.equal(r.last, 'FLOW DETECT freshness ALARM stale:windows');
  assert.equal(r.status, 8);
}));

test('publisher killed between push and ledger is recovered', T, async () => {
  for (const [crash, expect] of [['push', 'FLOW RECOVER done=1 void=0 unexplained=0'], ['ledger', 'FLOW RECOVER done=0 void=1 unexplained=0']] as const) {
    await world(async (w) => {
      w.commit(w.mac, { 'lib/x.txt': 'x\n' }, 'mac change');
      const h = await w.handover(w.mac, w.writeMessage(w.mac, MSG));
      assert.match(h.run.last, /^FLOW HANDOVER OK /, h.run.stdout + h.run.stderr);
      const v = w.verdictRef('windows', h.tag);
      assert.ok(await w.peerUntil(() => w.hasTag(v), 60_000), 'Windows verdict did not appear');
      const p = await w.publish(h.tag, 2, { PA_FLOW_CRASH_AFTER: crash });
      assert.equal(p.status, 137, `crash=${crash}: ${p.stdout}${p.stderr}`);
      const r = await w.pa(w.mac, ['flow', 'recover']);
      assert.equal(r.last, expect, `crash=${crash}`);
      // push: the public push happened before the crash; ledger: the crash came before it.
      if (crash === 'push') assert.notEqual(w.publicTip(), w.S0, 'the push must have reached public merge');
      else assert.equal(w.publicTip(), w.S0, 'the push must not have happened');
    });
  }
});

test('public write outside the flow pages', T, () => world(async (w) => {
  w.rawPublicPush();
  await w.pa(w.mac, ['flow', 'watch']);
  assert.equal(w.pagesWithSubject('Public branch moved outside the flow: refs/heads/merge'), 1, JSON.stringify(w.pages()));
}));

test('unreachable public repo is an alarm, not silence', T, () => world(async (w) => {
  const times: Array<[string, string]> = [[localIso(0, 23, 39), localIso(0, 23, 40)], [localIso(1, 0, 9), localIso(1, 0, 10)]];
  renameSync(w.pub, `${w.pub}.gone`);
  let last = { lines: [] as string[], stdout: '', stderr: '' };
  const cycles: Array<typeof last> = [];
  for (const [seedAt, nowAt] of times) {
    await setStatus(w, 'mac', seedAt, 'release-running:gate', localDate(0));
    last = await w.pa(w.win, ['flow', 'peer'], { env: { PA_FLOW_NOW: nowAt } });
    cycles.push(last);
  }
  // 10.2: cannot-check needs two failed fetches in a row, so the first cycle must not raise it.
  assert.ok(!cycles[0].lines.some((l) => l.startsWith('FLOW PEER off-host ALARM cannot-check')), cycles[0].stdout);
  assert.ok(last.lines.some((l) => l.startsWith('FLOW PEER off-host ALARM cannot-check')), last.stdout + last.stderr);
}));

test('disk below the floor skips and pages', T, () => world(async (w) => {
  w.outsiderMerge({ 'contrib.txt': 'change\n' }, 41);
  const r = await w.runRelease({ env: { PA_FLOW_DISK_FREE_GB: '2' } }).done;
  assert.equal(r.last, 'RELEASE STOPPED reason=disk-floor', r.stdout + r.stderr);
  assert.equal(w.pagesWithSubject('Release flow alarm: disk below 8 GiB on mac'), 1, JSON.stringify(w.pages()));
}));
