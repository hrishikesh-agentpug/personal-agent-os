import './test-env-guard.js';
// P5 (bus-unify): the card arm. Mail for conversation and lane queues is
// delivered through the operator-output door (one pwa card per envelope) and
// stamped read by pa:card. R2: deps are passed as any; everything runs under a
// temp PA_HOME with a stubbed door, so no card or notification is ever sent.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  appendBusMessage,
  listBusMessages,
  _resetBusQueueForTest,
} from '../src/lib/bus-queue.js';

const CONV = 'conv:vi-0123456789ab';
const ROOT = 'vi-0123456789ab';
const LANE = 'lane:0_5';

let dir: string;

async function mod(): Promise<any> {
  return await import('../src/lib/bus-deliver.js');
}

interface DoorCall { subject: string; body: string; destination?: any; opts?: any }
function door(delivered = true): { calls: DoorCall[]; fn: any } {
  const calls: DoorCall[] = [];
  return {
    calls,
    fn: async (input: DoorCall) => {
      calls.push(input);
      return delivered
        ? { delivered: true, channel: 'pwa', requestedChannel: 'pwa', refId: 's-aaaaaaaaaaaa' }
        : { delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'send-failed', refId: 's-aaaaaaaaaaaa' };
    },
  };
}

function deps(d: { fn: any }, over: Record<string, unknown> = {}): any {
  return {
    loadConfigFn: async () => ({}),
    deliverOutputFn: d.fn,
    notifyFn: async () => ({ sent: true, suppressed: false }),
    ...over,
  };
}

const ctx = () => ({ now: Date.now(), everyMs: 30_000 });

beforeEach(async () => {
  dir = await createTempPaHome();
  _resetBusQueueForTest();
});
afterEach(async () => {
  _resetBusQueueForTest();
  await cleanup(dir);
});

describe('bus-deliver card arm', () => {
  it('lane queue: one card to the lane key, no originTask, stamped pa:card; second sweep sends nothing', async () => {
    const m = await mod();
    const env = await appendBusMessage({ from: 'claude@r#1', to: LANE, body: 'LANE-BODY' });
    const d = door();
    const result = await m.runBusDeliver(ctx(), deps(d));
    assert.equal(d.calls.length, 1);
    const c = d.calls[0];
    assert.equal(c.subject, 'Message from claude@r#1');
    assert.deepEqual(c.destination, { conversation: '0_5' });
    assert.equal(c.opts.skillName, 'pa-bus');
    assert.equal(c.opts.quiet, true);
    assert.equal(c.opts.dedupKey, `bus-card:${env.id}`);
    assert.equal('originTask' in c.opts, false);
    assert.ok(c.body.startsWith('LANE-BODY'));
    assert.ok(c.body.endsWith(`\n\n(Message ${env.id} from claude@r#1. Full text: pa bus inbox ${LANE})`), c.body);
    assert.equal(result.touched, 1);
    const after = await listBusMessages(LANE);
    assert.ok((after[0].readBy ?? []).includes('pa:card'));
    await m.runBusDeliver(ctx(), deps(d));
    assert.equal(d.calls.length, 1, 'a stamped envelope is never carded twice');
  });

  it('conversation queue: originTask is the root, destination undefined, origin label in the subject', async () => {
    const m = await mod();
    await appendBusMessage({
      from: 'mac/claude@r#1', to: CONV, body: 'CONV-BODY',
      origin: { machine: 'mac', profile: 'work', acceptedAt: new Date().toISOString() },
    });
    const d = door();
    await m.runBusDeliver(ctx(), deps(d));
    assert.equal(d.calls.length, 1);
    assert.equal(d.calls[0].subject, 'Message from mac/claude@r#1 on mac (work)');
    assert.equal(d.calls[0].destination, undefined);
    assert.equal(d.calls[0].opts.originTask, ROOT);
  });

  it('long body is cut at 2000 characters with the truncation marker', async () => {
    const m = await mod();
    await appendBusMessage({ from: 'claude@r#1', to: LANE, body: 'x'.repeat(5000) });
    const d = door();
    await m.runBusDeliver(ctx(), deps(d));
    assert.ok(d.calls[0].body.includes(`… [TRUNCATED — pa bus inbox ${LANE} prints the full body]`));
    assert.equal(d.calls[0].body.includes('x'.repeat(2001)), false);
    assert.ok(d.calls[0].body.includes('x'.repeat(2000)));
  });

  it('delivered:false stamps nothing and records the failure', async () => {
    const m = await mod();
    await appendBusMessage({ from: 'claude@r#1', to: LANE, body: 'a' });
    await appendBusMessage({ from: 'claude@r#1', to: LANE, body: 'b' });
    const d = door(false);
    const result = await m.runBusDeliver(ctx(), deps(d));
    assert.equal(d.calls.length, 1, 'the address stops at the first failure');
    assert.equal(result.touched, 0);
    assert.equal(result.detail?.failed?.[LANE], 'send-failed');
    const after = await listBusMessages(LANE);
    assert.equal(after.some((e) => (e.readBy ?? []).includes('pa:card')), false);
  });

  it('the daemon source never imports worker-exec nor names executeWorker', () => {
    const src = readFileSync(join(__dirname, '..', '..', '..', 'pa', 'src', 'lib', 'bus-deliver.ts'), 'utf8');
    assert.equal(src.includes('worker-exec'), false);
    assert.equal(src.includes('executeWorker'), false);
  });
});
