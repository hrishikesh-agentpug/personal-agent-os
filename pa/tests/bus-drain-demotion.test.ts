import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  appendBusMessage,
  listBusMessages,
  markBusRead,
  registerBusAddress,
  _resetBusQueueForTest,
} from '../src/lib/bus-queue.js';
import { runBusDrain } from '../src/lib/maintenance/jobs/bus-drain.js';
import type { CommandResult, PaConfig, RunOptions, WorkerConfig } from '../src/types.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

// Scenario 4 (PLAN section 10): the drain spawns a worker ONLY for an address
// registered with the `spawn` capability and of kind `other`. No worker for a
// dead session address, a mailbox, a conversation, mail already read by its
// owner, or a message that arrived from another machine (origin-stamped).

let dir: string;

const WORKER: WorkerConfig = {
  name: 'testworker',
  command: 'testworker',
  args: ['{prompt_file}'],
  check: 'testworker --version',
  rate_limit_patterns: [],
  priority: 1,
};

function ctx(now = Date.now()): MaintenanceJobContext {
  return { now, everyMs: 60_000 };
}

function spy() {
  const calls: Array<{ prompt: string; options: RunOptions }> = [];
  const fn = async (_w: WorkerConfig, prompt: string, options: RunOptions): Promise<CommandResult> => {
    calls.push({ prompt, options });
    return { success: true, output: 'done', exitCode: 0 };
  };
  return {
    calls,
    deps: {
      executeFn: fn,
      loadConfigFn: async () => ({ workers: [WORKER] }) as unknown as PaConfig,
      repoRootFn: async () => '/tmp/repo-stub',
    },
  };
}

const ORIGIN = { machine: 'win', profile: 'work' as const, acceptedAt: new Date().toISOString() };

beforeEach(async () => {
  dir = await createTempPaHome();
  _resetBusQueueForTest();
});

afterEach(async () => {
  _resetBusQueueForTest();
  await cleanup(dir);
});

describe('bus-drain-demotion: no worker for anything but a spawn row (scenario 4)', () => {
  it('a dead session address with unread mail spawns nothing and stays queued', async () => {
    await registerBusAddress('claude@r#41', { capabilities: ['hooks'], worker: 'testworker', pid: 2_147_000_001 });
    await appendBusMessage({ from: 'cli@a', to: 'claude@r#41', body: 'anyone there?' });
    const s = spy();
    const res = await runBusDrain(ctx(), s.deps);
    assert.equal(s.calls.length, 0, 'a session address never gets a worker');
    assert.equal((res.detail?.skipped as Record<string, string>)['claude@r#41'], 'no-spawn:session');
    assert.equal((await listBusMessages('claude@r#41')).length, 1, 'mail stays queued');
  });

  it('a mailbox with no live child and no spawn row spawns nothing', async () => {
    await registerBusAddress('claude@r', { capabilities: ['hooks'], worker: 'testworker' });
    await appendBusMessage({ from: 'cli@a', to: 'claude@r', body: 'parked' });
    const s = spy();
    const res = await runBusDrain(ctx(), s.deps);
    assert.equal(s.calls.length, 0);
    assert.equal((res.detail?.skipped as Record<string, string>)['claude@r'], 'no-spawn:mailbox');
    assert.equal((await listBusMessages('claude@r')).length, 1);
  });

  it('a mailbox row that DOES carry spawn still spawns nothing: only kind other may spawn', async () => {
    await registerBusAddress('claude@r2', { capabilities: ['spawn'], worker: 'testworker' });
    await appendBusMessage({ from: 'cli@a', to: 'claude@r2', body: 'parked' });
    const s = spy();
    await runBusDrain(ctx(), s.deps);
    assert.equal(s.calls.length, 0);
  });

  it('a session envelope already read by its owner spawns nothing', async () => {
    await registerBusAddress('devin:done1', { capabilities: ['spawn'], worker: 'testworker' });
    const sent = await appendBusMessage({ from: 'cli@a', to: 'devin:done1', body: 'already seen' });
    await markBusRead('devin:done1', sent.id, 'devin:done1');
    const s = spy();
    await runBusDrain(ctx(), s.deps);
    assert.equal(s.calls.length, 0, 'owner-read mail is not unread: no worker');
    assert.equal((await listBusMessages('devin:done1')).length, 1, 'not acked either');
  });

  it('a conversation queue spawns nothing even if a spawn row exists', async () => {
    const conv = 'conv:vi-0123456789ab';
    await registerBusAddress(conv, { capabilities: ['spawn'], worker: 'testworker' });
    await appendBusMessage({ from: 'cli@a', to: conv, body: 'for the card' });
    const s = spy();
    const res = await runBusDrain(ctx(), s.deps);
    assert.equal(s.calls.length, 0);
    assert.equal((res.detail?.skipped as Record<string, string>)[conv], 'no-spawn:conversation');
  });

  it('an origin-stamped envelope on a spawn row spawns nothing', async () => {
    await registerBusAddress('devin:xm1', { capabilities: ['spawn'], worker: 'testworker' });
    await appendBusMessage({ from: 'win/cli@a', to: 'devin:xm1', body: 'from the other machine', origin: ORIGIN });
    const s = spy();
    await runBusDrain(ctx(), s.deps);
    assert.equal(s.calls.length, 0, 'cross-machine mail never starts a local worker');
    assert.equal((await listBusMessages('devin:xm1')).length, 1);
  });

  it('a spawn row with local unread mail is spawned for exactly once (today behaviour kept)', async () => {
    await registerBusAddress('devin:work1', { capabilities: ['spawn'], worker: 'testworker' });
    await appendBusMessage({ from: 'cli@a', to: 'devin:work1', body: 'do it' });
    const s = spy();
    const res = await runBusDrain(ctx(), s.deps);
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0].options.env?.PA_BUS_ADDRESS, 'devin:work1');
    assert.equal(res.touched, 1);
    assert.deepEqual(await listBusMessages('devin:work1'), []);
  });

  it('a mixed batch: origin mail is left, only local unread mail is carried and acked', async () => {
    await registerBusAddress('devin:mix', { capabilities: ['spawn'], worker: 'testworker' });
    await appendBusMessage({ from: 'win/cli@a', to: 'devin:mix', body: 'foreign body', origin: ORIGIN });
    await appendBusMessage({ from: 'cli@a', to: 'devin:mix', body: 'local body' });
    const s = spy();
    await runBusDrain(ctx(), s.deps);
    assert.equal(s.calls.length, 1);
    assert.ok(s.calls[0].prompt.includes('local body'));
    assert.equal(s.calls[0].prompt.includes('foreign body'), false);
    const left = await listBusMessages('devin:mix');
    assert.equal(left.length, 1);
    assert.equal(left[0].body, 'foreign body');
  });
});

describe('bus-drain-demotion: sender notice after 15 minutes unread', () => {
  const MIN = 60_000;

  it('a tagged envelope 20 minutes old gives exactly one pa:bus notice; a second run adds none', async () => {
    const now = Date.now();
    const ts = new Date(now - 20 * MIN).toISOString();
    await registerBusAddress('claude@r#51', { capabilities: ['hooks'], worker: 'testworker' });
    const sent = await appendBusMessage({
      from: 'cli@a', to: 'claude@r#51', body: 'ping', sender_profile: 'work', class: 'coordination', ts,
    });
    const s = spy();
    await runBusDrain(ctx(now), s.deps);
    await runBusDrain(ctx(now + MIN), s.deps);

    const inbox = await listBusMessages('cli@a');
    assert.equal(inbox.length, 1, 'one notice, never a second');
    assert.equal(inbox[0].from, 'pa:bus');
    assert.equal(inbox[0].class, 'coordination');
    const expires = new Date(Date.parse(ts) + 24 * 60 * MIN).toISOString();
    assert.equal(
      inbox[0].body,
      `[pa bus] Your message ${sent.id} to claude@r#51 has not been read for 15 minutes. It stays queued until ${expires}.`,
    );
    const stamped = (await listBusMessages('claude@r#51'))[0];
    assert.ok(stamped.limitNoticeAt, 'envelope stamped limitNoticeAt');
  });

  it('a young tagged envelope gets no notice', async () => {
    const now = Date.now();
    await registerBusAddress('claude@r#52', { capabilities: ['hooks'], worker: 'testworker' });
    await appendBusMessage({
      from: 'cli@a', to: 'claude@r#52', body: 'fresh', sender_profile: 'work', class: 'coordination',
      ts: new Date(now - 5 * MIN).toISOString(),
    });
    await runBusDrain(ctx(now), spy().deps);
    assert.deepEqual(await listBusMessages('cli@a'), []);
  });

  it('an untagged old envelope gives no notice', async () => {
    const now = Date.now();
    await registerBusAddress('claude@r#53', { capabilities: ['hooks'], worker: 'testworker' });
    await appendBusMessage({ from: 'cli@a', to: 'claude@r#53', body: 'old', ts: new Date(now - 20 * MIN).toISOString() });
    await runBusDrain(ctx(now), spy().deps);
    assert.deepEqual(await listBusMessages('cli@a'), []);
  });

  it('a qualified foreign sender gets no notice', async () => {
    const now = Date.now();
    await registerBusAddress('claude@r#54', { capabilities: ['hooks'], worker: 'testworker' });
    await appendBusMessage({
      from: 'mac/cli@a', to: 'claude@r#54', body: 'old', sender_profile: 'work', class: 'coordination',
      ts: new Date(now - 20 * MIN).toISOString(),
    });
    await runBusDrain(ctx(now), spy().deps);
    assert.deepEqual(await listBusMessages('cli@a'), [], 'nothing leaks to the unqualified local name');
    assert.deepEqual(await listBusMessages('pa:bus'), []);
  });

  it('an origin-stamped old envelope gets no notice', async () => {
    const now = Date.now();
    await registerBusAddress('claude@r#55', { capabilities: ['hooks'], worker: 'testworker' });
    await appendBusMessage({
      from: 'win/cli@a', to: 'claude@r#55', body: 'old', sender_profile: 'work', class: 'coordination',
      ts: new Date(now - 20 * MIN).toISOString(), origin: ORIGIN,
    });
    await runBusDrain(ctx(now), spy().deps);
    assert.deepEqual(await listBusMessages('cli@a'), []);
  });
});
