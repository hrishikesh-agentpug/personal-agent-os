import './test-env-guard.js';
// P5 (bus-unify): the Claude-family fallback ladder. Mail that was neither
// notified (cursor.notified) nor surfaced within BUS_WATCH_GRACE_MS gets the
// pipe injection, else one operator page with a non-demoted subject. R2: the
// new exports are reached through an any-typed namespace; every test uses a
// temp PA_HOME and stubs for notify / pipe / liveness.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  appendBusMessage,
  listBusMessages,
  markBusNotified,
  readBusCursor,
  registerBusAddress,
  _resetBusQueueForTest,
} from '../src/lib/bus-queue.js';
import { isLogOnlyAlertFamily } from '../src/lib/alert-demotion.js';

const SUBJECT = 'Unread messages are waiting in a session that could not be woken';
const ADDR = 'claude@r#1';
const PID = 42431;
const PIPE = '\\\\.\\pipe\\LOCAL\\cc-msg-ladder1';
const TOKEN = 'ef'.repeat(16);
const GRACE = 120_000;

let dir: string;

async function mod(): Promise<any> {
  return await import('../src/lib/bus-deliver.js');
}

async function seedRow(claudePipe?: string): Promise<void> {
  await registerBusAddress(ADDR, {
    capabilities: ['hooks', 'inject-claude-pipe'],
    worker: 'claude',
    pid: PID,
    ...(claudePipe ? { claudePipe } : {}),
  });
}

async function sessionsWithKey(): Promise<string> {
  const sessionsDir = join(dir, 'claude-sessions');
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(join(sessionsDir, `${PID}.json`), JSON.stringify({ messagingSocketPath: PIPE, peerProtocol: 1 }), 'utf8');
  await writeFile(join(sessionsDir, `${PID}.abc123.key`), JSON.stringify({ peerToken: TOKEN, procStartFt: '1', pidDomain: 'x' }), 'utf8');
  return sessionsDir;
}

async function emptySessionsDir(): Promise<string> {
  const sessionsDir = join(dir, 'claude-sessions');
  await mkdir(sessionsDir, { recursive: true });
  return sessionsDir;
}

function put(ageMs: number, now: number, body = 'LADDER-BODY-MARKER'): Promise<{ id: string }> {
  return appendBusMessage({ from: 'cli@a', to: ADDR, body, ts: new Date(now - ageMs).toISOString() });
}

interface Spies { notifyCalls: Array<{ subject: string; body: string; opts: any }>; pipeCalls: Array<{ path: string; payload: string }>; deps: any }
function spies(sessionsDir: string, now: number, over: Record<string, unknown> = {}): Spies {
  const notifyCalls: Spies['notifyCalls'] = [];
  const pipeCalls: Spies['pipeCalls'] = [];
  const deps = {
    nowFn: () => now,
    loadConfigFn: async () => ({}),
    isAliveFn: async () => true,
    sessionsDirFn: () => sessionsDir,
    notifyFn: async (subject: string, body: string, opts?: any) => {
      notifyCalls.push({ subject, body, opts: opts ?? {} });
      return { sent: true, suppressed: false };
    },
    pipeSendFn: async (path: string, payload: string) => { pipeCalls.push({ path, payload }); },
    ...over,
  };
  return { notifyCalls, pipeCalls, deps };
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

describe('bus-deliver fallback ladder', () => {
  it('exports the grace and the non-demoted subject', async () => {
    const m = await mod();
    assert.equal(m.BUS_WATCH_GRACE_MS, GRACE);
    assert.equal(m.BUS_WATCH_FALLBACK_SUBJECT, SUBJECT);
    assert.equal(m.BUS_CARD_BODY_CHARS, 2000);
    assert.equal(isLogOnlyAlertFamily(SUBJECT), false);
  });

  it('un-notified envelope older than the grace with no pipe: one page, exact subject, no body', async () => {
    const m = await mod();
    const now = Date.now();
    await seedRow();
    const env = await put(GRACE + 5_000, now);
    const s = spies(await emptySessionsDir(), now);
    await m.runBusDeliver(ctx(), s.deps);
    assert.equal(s.notifyCalls.length, 1);
    const call = s.notifyCalls[0];
    assert.equal(call.subject, SUBJECT);
    assert.equal(isLogOnlyAlertFamily(call.subject), false);
    assert.equal(call.opts.dedupKey, `bus-watch-fallback:${ADDR}`);
    assert.equal(call.opts.dedupWindowMs, 21_600_000);
    assert.equal(call.opts.severity, 'warn');
    assert.ok(call.body.includes(`Session: ${ADDR}`), call.body);
    assert.ok(call.body.includes(`Waiting: 1 message(s); oldest ${env.id} from cli@a at `), call.body);
    assert.ok(call.body.includes('Reason: no-claude-pipe'), call.body);
    assert.ok(call.body.includes(`Read them in that session with: pa bus inbox ${ADDR}`), call.body);
    assert.match(call.body, /_Ref: s-[0-9a-f]{12}_/);
    assert.equal(call.body.includes('LADDER-BODY-MARKER'), false);
    assert.equal(s.pipeCalls.length, 0);
  });

  it('an envelope younger than the grace gives no call', async () => {
    const m = await mod();
    const now = Date.now();
    await seedRow();
    await put(GRACE - 30_000, now);
    const s = spies(await emptySessionsDir(), now);
    await m.runBusDeliver(ctx(), s.deps);
    assert.equal(s.notifyCalls.length, 0);
    assert.equal(s.pipeCalls.length, 0);
  });

  it('grace is measured from origin.acceptedAt when present', async () => {
    const m = await mod();
    const now = Date.now();
    await seedRow();
    await appendBusMessage({
      from: 'mac/cli@a', to: ADDR, body: 'x',
      ts: new Date(now - 10 * GRACE).toISOString(),
      origin: { machine: 'mac', profile: 'work', acceptedAt: new Date(now - 10_000).toISOString() },
    });
    const s = spies(await emptySessionsDir(), now);
    await m.runBusDeliver(ctx(), s.deps);
    assert.equal(s.notifyCalls.length, 0, 'accepted 10 s ago: still inside the grace');
  });

  it('a notified envelope gives no call', async () => {
    const m = await mod();
    const now = Date.now();
    await seedRow();
    const env = await put(GRACE + 5_000, now);
    await markBusNotified(ADDR, [env.id]);
    const s = spies(await emptySessionsDir(), now);
    await m.runBusDeliver(ctx(), s.deps);
    assert.equal(s.notifyCalls.length, 0);
    assert.equal(s.pipeCalls.length, 0);
  });

  it('a dead pid gives no call and records skipped dead-session', async () => {
    const m = await mod();
    const now = Date.now();
    await seedRow(PIPE);
    await put(GRACE + 5_000, now);
    const s = spies(await sessionsWithKey(), now, { isAliveFn: async () => false });
    const result = await m.runBusDeliver(ctx(), s.deps);
    assert.equal(s.notifyCalls.length, 0);
    assert.equal(s.pipeCalls.length, 0);
    assert.equal(result.detail?.skipped?.[ADDR], 'dead-session');
  });

  it('a pipe path plus a key after the grace: one pipe send, id stamped notified, no page', async () => {
    const m = await mod();
    const now = Date.now();
    await seedRow(PIPE);
    const env = await put(GRACE + 5_000, now);
    const s = spies(await sessionsWithKey(), now);
    const result = await m.runBusDeliver(ctx(), s.deps);
    assert.equal(result.touched, 1);
    assert.equal(s.pipeCalls.length, 1);
    assert.equal(s.notifyCalls.length, 0);
    const cursor = await readBusCursor(ADDR);
    assert.ok((cursor?.notified ?? []).includes(env.id), 'notified ring holds the injected id');
    assert.ok((cursor?.delivered ?? []).includes(env.id));
    const after = await listBusMessages(ADDR);
    assert.ok((after[0].readBy ?? []).includes(ADDR));
  });

  it('a missing key gives the page with the claude-key-missing reason', async () => {
    const m = await mod();
    const now = Date.now();
    await seedRow(PIPE);
    await put(GRACE + 5_000, now);
    const sessionsDir = await emptySessionsDir();
    await writeFile(join(sessionsDir, `${PID}.json`), JSON.stringify({ messagingSocketPath: PIPE, peerProtocol: 1 }), 'utf8');
    const s = spies(sessionsDir, now);
    await m.runBusDeliver(ctx(), s.deps);
    assert.equal(s.notifyCalls.length, 1);
    assert.equal(s.notifyCalls[0].subject, SUBJECT);
    assert.ok(s.notifyCalls[0].body.includes('Reason: claude-key-missing'));
  });

  it('a pipe timeout gives the page with the claude-pipe-timeout reason', async () => {
    const m = await mod();
    const now = Date.now();
    await seedRow(PIPE);
    await put(GRACE + 5_000, now);
    const err: NodeJS.ErrnoException = Object.assign(new Error('t'), { code: 'ETIMEOUT' });
    const s = spies(await sessionsWithKey(), now, { pipeSendFn: async () => { throw err; } });
    await m.runBusDeliver(ctx(), s.deps);
    assert.equal(s.notifyCalls.length, 1);
    assert.equal(s.notifyCalls[0].subject, SUBJECT);
    assert.ok(s.notifyCalls[0].body.includes('Reason: claude-pipe-timeout'));
  });
});
