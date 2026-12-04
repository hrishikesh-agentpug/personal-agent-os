import './test-env-guard.js';
import { parseBusDelivery } from '../src/config.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  listBusMessages,
  readBusCursor,
  registerBusAddress,
  sendBusMessage,
  unseenBusMessages,
  _resetBusQueueForTest,
} from '../src/lib/bus-queue.js';
import {
  buildAuthHeader,
  buildClaudeAuthFrame,
  buildClaudePipePayload,
  buildClaudeUserFrame,
  buildSshArgv,
  deliverToMachineSpool,
  isClaudePipePath,
  loopbackOnly,
  resolveOpencodeEndpoints,
  runBusDeliver,
  _defaultSshRunForTest,
  BUS_CLAUDE_PIPE_BODY_CHARS,
  BUS_DELIVER_BATCH_MAX,
  BUS_DELIVER_NOTIFY_DEDUP_MS,
  BUS_SSH_CONNECT_TIMEOUT_S,
  BUS_WATCH_GRACE_MS,
  BUS_WATCH_FALLBACK_SUBJECT,
  BUS_SSH_SEND_TIMEOUT_MS,
  CLAUDE_PIPE_PEER_PROTOCOL,
} from '../src/lib/bus-deliver.js';
import type { BusDeliverDeps, BusSshTarget, EndpointCandidate } from '../src/lib/bus-deliver.js';
import type { PaConfig } from '../src/types.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

let dir: string;

const ADDR = 'oc@r#1';
const SID = 'ses-123';
const PIN = 'http://127.0.0.1:4096/';

interface PostCall {
  url: string;
  body: unknown;
  auth?: string;
}

function postSpy(status = 204): { fn: BusDeliverDeps['postFn']; calls: PostCall[] } {
  const calls: PostCall[] = [];
  const fn = async (url: string, body: unknown, auth?: string) => {
    calls.push({ url, body, auth });
    return { status };
  };
  return { fn, calls };
}

interface NotifyCall {
  subject: string;
  body: string;
  opts: { dedupKey?: string; dedupWindowMs?: number };
}

function notifySpy(): { fn: BusDeliverDeps['notifyFn']; calls: NotifyCall[] } {
  const calls: NotifyCall[] = [];
  const fn = async (subject: string, body: string, opts?: { dedupKey?: string; dedupWindowMs?: number }) => {
    calls.push({ subject, body, opts: opts ?? {} });
    return { sent: true, suppressed: false };
  };
  return { fn, calls };
}

function cfgEnabled(pins: string[] = [PIN]): PaConfig {
  return {
    bus_delivery: { opencode: { endpoint_pins: pins } },
  } as unknown as PaConfig;
}

function ctx(): MaintenanceJobContext {
  return { now: Date.now(), everyMs: 30_000 };
}

// --- claude-pipe arm helpers (bus claude-pipe wave, 2026-09-28, WP-D) ---
// Every pipe test injects sessionsDirFn (a temp dir) + isAliveFn + pipeSendFn:
// no test touches a live pipe, a real home dir, or a real key file.

const CLAUDE_ADDR = 'claude@r#1';
const CLAUDE_PID = 42421;
const PIPE_A = '\\\\.\\pipe\\LOCAL\\cc-msg-aaa111';
const PIPE_B = '\\\\.\\pipe\\LOCAL\\cc-msg-bbb222';
/** Synthetic 32-hex fixture token — never a real key-file value. */
const PIPE_TOKEN = 'ab'.repeat(16);

interface PipeCall {
  pipePath: string;
  payload: string;
}

function pipeSendSpy(): { fn: BusDeliverDeps['pipeSendFn']; calls: PipeCall[] } {
  const calls: PipeCall[] = [];
  const fn = async (pipePath: string, payload: string) => {
    calls.push({ pipePath, payload });
  };
  return { fn, calls };
}

function pipeSendReject(err: unknown): { fn: BusDeliverDeps['pipeSendFn']; calls: PipeCall[] } {
  const calls: PipeCall[] = [];
  const fn = async (pipePath: string, payload: string) => {
    calls.push({ pipePath, payload });
    throw err;
  };
  return { fn, calls };
}

function errWithCode(code: string): NodeJS.ErrnoException {
  const err = new Error(`pipe ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function cfgClaudeEnabled(): PaConfig {
  return {
    bus_delivery: {},
  } as unknown as PaConfig;
}

async function makeSessionsDir(): Promise<string> {
  const { mkdir } = await import('fs/promises');
  const sessionsDir = join(dir, 'claude-sessions');
  await mkdir(sessionsDir, { recursive: true });
  return sessionsDir;
}

async function writeSessionsFile(sessionsDir: string, name: string, data: unknown): Promise<void> {
  const { writeFile } = await import('fs/promises');
  await writeFile(join(sessionsDir, name), typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
}

async function seedClaudeRow(opts?: { worker?: string; pid?: number; claudePipe?: string }): Promise<void> {
  await registerBusAddress(CLAUDE_ADDR, {
    capabilities: ['hooks', 'inject-claude-pipe'],
    worker: opts?.worker ?? 'claude',
    pid: opts?.pid ?? CLAUDE_PID,
    ...(opts?.claudePipe !== undefined ? { claudePipe: opts.claudePipe } : {}),
  });
}

/** The valid session-JSON + key pair for CLAUDE_PID (protocol 1, parsed 32-hex token). */
async function seedValidClaudeSession(sessionsDir: string, pipe: string = PIPE_A): Promise<{ rawKeyText: string }> {
  await writeSessionsFile(sessionsDir, `${CLAUDE_PID}.json`, {
    messagingSocketPath: pipe,
    peerProtocol: 1,
  });
  const rawKeyText = JSON.stringify({
    peerToken: PIPE_TOKEN,
    procStartFt: '133000000000000000',
    pidDomain: '0123456789abcdef',
  });
  await writeSessionsFile(sessionsDir, `${CLAUDE_PID}.abc123.key`, rawKeyText);
  return { rawKeyText };
}

function claudeDeps(sessionsDir: string, overrides?: Partial<BusDeliverDeps>): BusDeliverDeps {
  return {
    // Mail is sent "now"; the ladder acts only past BUS_WATCH_GRACE_MS, so the
    // sweep clock runs ahead of it.
    nowFn: () => Date.now() + BUS_WATCH_GRACE_MS + 60_000,
    loadConfigFn: async () => cfgClaudeEnabled(),
    isAliveFn: async () => true,
    sessionsDirFn: () => sessionsDir,
    ...overrides,
  };
}

async function seedInjectableRow(endpoint?: string): Promise<void> {
  await registerBusAddress(ADDR, {
    capabilities: ['hooks', 'inject'],
    worker: 'opencode',
    nativeSessionId: SID,
    ...(endpoint ? { endpoint } : {}),
  });
}

beforeEach(async () => {
  dir = await createTempPaHome();
  _resetBusQueueForTest();
});

afterEach(async () => {
  _resetBusQueueForTest();
  await cleanup(dir);
});

describe('bus-deliver', () => {
  it('injects the oldest unseen envelope via prompt_async with the pinned preamble and stamps readBy + delivered on 204', async () => {
    await seedInjectableRow();
    const older = await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'BODY-ONE' });
    const newer = await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'BODY-TWO' });
    const posts = postSpy(204);
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled(),
      healthFn: async () => true,
      postFn: posts.fn,
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(result.touched, 2);
    assert.equal(posts.calls.length, 2);
    const first = posts.calls[0];
    assert.ok(first.url.endsWith(`/session/${encodeURIComponent(SID)}/prompt_async`), first.url);
    assert.ok(first.url.startsWith('http://127.0.0.1:4096/'), `pin trailing slash must be stripped: ${first.url}`);
    const parsed = first.body as { parts: Array<{ type: string; text: string }> };
    assert.equal(parsed.parts.length, 1);
    assert.equal(parsed.parts[0].type, 'text');
    assert.ok(
      parsed.parts[0].text.startsWith(`[pa bus] Message ${older.id} from cli@a — delivered, NOT consumed`),
      'text must start with the pinned preamble',
    );
    assert.ok(parsed.parts[0].text.includes('BODY-ONE'));
    // Oldest first: the second POST carries the newer envelope.
    const second = posts.calls[1].body as { parts: Array<{ type: string; text: string }> };
    assert.ok(second.parts[0].text.includes('BODY-TWO'));
    // Stamps AFTER success: readBy on the queue lines, delivered ring on the cursor.
    const envelopes = await listBusMessages(ADDR);
    for (const env of envelopes) {
      assert.ok((env.readBy ?? []).includes(ADDR), `readBy must gain ${ADDR}`);
    }
    const cursor = await readBusCursor(ADDR);
    assert.ok((cursor?.delivered ?? []).includes(older.id));
    assert.ok((cursor?.delivered ?? []).includes(newer.id));
  });

  it('skips addresses without the inject capability and POSTs nothing', async () => {
    await registerBusAddress('x@r#1', { capabilities: ['hooks'], worker: 'claude' });
    await sendBusMessage({ from: 'cli@a', to: 'x@r#1', body: 'drain territory' });
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled(),
      healthFn: async () => true,
      postFn: posts.fn,
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(result.touched, 0);
    const detail = result.detail as { skipped?: Record<string, string> } | undefined;
    assert.equal(detail?.skipped?.['x@r#1'], 'not-injectable');
    assert.equal(posts.calls.length, 0);
  });

  it('skips inject rows without nativeSessionId', async () => {
    await registerBusAddress('oc@r#2', { capabilities: ['hooks', 'inject'], worker: 'opencode' });
    await sendBusMessage({ from: 'cli@a', to: 'oc@r#2', body: 'no session id' });
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled(),
      healthFn: async () => true,
      postFn: posts.fn,
    };
    const result = await runBusDeliver(ctx(), deps);
    const detail = result.detail as { skipped?: Record<string, string> } | undefined;
    assert.equal(detail?.skipped?.['oc@r#2'], 'no-native-session-id');
    assert.equal(posts.calls.length, 0);
  });

  it('skips inject rows whose worker is not opencode', async () => {
    await registerBusAddress('cl@r#1', {
      capabilities: ['hooks', 'inject'],
      worker: 'claude',
      nativeSessionId: 'abc',
    });
    await sendBusMessage({ from: 'cli@a', to: 'cl@r#1', body: 'unsupported injector' });
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled(),
      healthFn: async () => true,
      postFn: posts.fn,
    };
    const result = await runBusDeliver(ctx(), deps);
    const detail = result.detail as { skipped?: Record<string, string> } | undefined;
    assert.equal(detail?.skipped?.['cl@r#1'], 'unsupported-injector');
    assert.equal(posts.calls.length, 0);
  });

  it('refuses a non-loopback endpoint pin and POSTs nothing', async () => {
    await seedInjectableRow();
    await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'LOOPBACK-REFUSAL-MARKER' });
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled(['http://192.168.1.5:4096']),
      healthFn: async () => true,
      postFn: posts.fn,
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(result.touched, 0);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed?.[ADDR], 'no-endpoint');
    assert.equal(posts.calls.length, 0, 'a non-loopback pin must never be POSTed');
    // Nothing stamped: the envelope stays fully unseen.
    const unseen = await unseenBusMessages(ADDR);
    assert.equal(unseen.length, 1);
  });

  it('endpoint resolution keeps loopback pins (trailing slash stripped) and drops non-loopback ones', async () => {
    const candidates = await resolveOpencodeEndpoints(undefined, {
      opencode: {
        endpoint_pins: [PIN, 'http://192.168.1.5:4096', 'http://localhost:47611'],
      },
    });
    assert.deepEqual(
      candidates.map((c: EndpointCandidate) => c.base),
      ['http://127.0.0.1:4096', 'http://localhost:47611'],
    );
  });

  it('uses a registry-published loopback endpoint when no pid probe is needed', async () => {
    await registerBusAddress(ADDR, {
      capabilities: ['hooks', 'inject'],
      worker: 'opencode',
      nativeSessionId: SID,
      endpoint: 'http://127.0.0.1:47611/',
    });
    await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'registry endpoint' });
    const posts = postSpy();
    const listeningPortsFn = async () => {
      throw new Error('pid probe must not run when the registry endpoint already health-checks');
    };
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled([]),
      healthFn: async (base) => base === 'http://127.0.0.1:47611',
      postFn: posts.fn,
      listeningPortsFn,
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(result.touched, 1);
    assert.equal(posts.calls.length, 1);
    assert.ok(posts.calls[0].url.startsWith('http://127.0.0.1:47611/session/'), posts.calls[0].url);
  });

  it('refuses a non-loopback registry-published endpoint and POSTs nothing', async () => {
    await registerBusAddress(ADDR, {
      capabilities: ['hooks', 'inject'],
      worker: 'opencode',
      nativeSessionId: SID,
      endpoint: 'http://10.0.0.5:4096',
    });
    await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'foreign endpoint' });
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled([]),
      healthFn: async () => true,
      postFn: posts.fn,
      listeningPortsFn: async () => [],
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(result.touched, 0);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed?.[ADDR], 'no-endpoint');
    assert.equal(posts.calls.length, 0, 'a non-loopback registry endpoint must never be POSTed');
  });

  it('falls back to the pid probe when no endpoint is published (regression pin)', async () => {
    await registerBusAddress(ADDR, {
      capabilities: ['hooks', 'inject'],
      worker: 'opencode',
      nativeSessionId: SID,
      pid: 4343,
    });
    await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'probe fallback' });
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled([]),
      healthFn: async (base) => base === 'http://127.0.0.1:47612',
      postFn: posts.fn,
      listeningPortsFn: async () => [47612],
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(result.touched, 1);
    assert.equal(posts.calls.length, 1);
    assert.ok(posts.calls[0].url.startsWith('http://127.0.0.1:47612/session/'), posts.calls[0].url);
  });

  it('endpoint probe finds the port via listeningPortsFn and health-verifies before POSTing', async () => {
    await registerBusAddress(ADDR, {
      capabilities: ['hooks', 'inject'],
      worker: 'opencode',
      nativeSessionId: SID,
      pid: 4242,
    });
    await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'probe port' });
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled([]),
      healthFn: async (base) => base === 'http://127.0.0.1:47611',
      postFn: posts.fn,
      listeningPortsFn: async () => [47611],
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(result.touched, 1);
    assert.equal(posts.calls.length, 1);
    assert.ok(posts.calls[0].url.startsWith('http://127.0.0.1:47611/session/'), posts.calls[0].url);
  });

  it('a candidate that fails the health probe yields no-endpoint and no POST', async () => {
    await registerBusAddress(ADDR, {
      capabilities: ['hooks', 'inject'],
      worker: 'opencode',
      nativeSessionId: SID,
      pid: 4242,
    });
    await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'unhealthy port' });
    const posts = postSpy();
    const notify = notifySpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled([]),
      healthFn: async () => false,
      postFn: posts.fn,
      notifyFn: notify.fn,
      listeningPortsFn: async () => [47611],
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(result.touched, 0);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed?.[ADDR], 'no-endpoint');
    assert.equal(posts.calls.length, 0);
    assert.equal(notify.calls.length, 1);
  });

  it('buildAuthHeader: password produces Basic auth, username defaults to opencode, OPENCODE_SERVER_USERNAME overrides', () => {
    assert.equal(buildAuthHeader({}), undefined);
    assert.equal(
      buildAuthHeader({ OPENCODE_SERVER_PASSWORD: 'pw' }),
      `Basic ${Buffer.from('opencode:pw').toString('base64')}`,
    );
    assert.equal(
      buildAuthHeader({ OPENCODE_SERVER_PASSWORD: 'pw', OPENCODE_SERVER_USERNAME: 'me' }),
      `Basic ${Buffer.from('me:pw').toString('base64')}`,
    );
  });

  it('a poison address (corrupt cursor) records failed and the sweep still delivers healthy siblings', async () => {
    await seedInjectableRow();
    await registerBusAddress('oc@r#2', {
      capabilities: ['hooks', 'inject'],
      worker: 'opencode',
      nativeSessionId: 'ses-456',
    });
    await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'poisoned address mail' });
    await sendBusMessage({ from: 'cli@a', to: 'oc@r#2', body: 'healthy sibling mail' });
    // Poison ADDR's cursor: passes readBusCursor validation (last_event fields
    // are strings) but blows up the unseen selection — delivered is no array.
    const { writeFile, mkdir } = await import('fs/promises');
    await mkdir(join(dir, 'queues'), { recursive: true });
    await writeFile(
      join(dir, 'queues', 'oc@r#1.cursor.json'),
      JSON.stringify({ last_event: 'wait', last_event_at: new Date().toISOString(), pid: 1, delivered: 5 }),
      'utf8',
    );
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled(),
      healthFn: async () => true,
      postFn: posts.fn,
    };
    const result = await runBusDeliver(ctx(), deps);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.ok(detail?.failed?.[ADDR], `poison address must record failed, got: ${JSON.stringify(detail)}`);
    assert.equal(result.touched, 1, 'the healthy sibling is still delivered');
    assert.equal(posts.calls.length, 1);
    assert.ok(posts.calls[0].url.includes('ses-456'), 'the delivered one is the healthy sibling');
  });

  it('a 404 POST failure leaves the envelope queued and unstamped and records failed', async () => {
    await seedInjectableRow();
    const env = await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'stays queued' });
    const posts = postSpy(404);
    const notify = notifySpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled(),
      healthFn: async () => true,
      postFn: posts.fn,
      notifyFn: notify.fn,
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(result.touched, 0);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed?.[ADDR], '404');
    const after = await listBusMessages(ADDR);
    assert.equal(after.length, 1);
    assert.equal((after[0].readBy ?? []).includes(ADDR), false, 'readBy must NOT be stamped on failure');
    const cursor = await readBusCursor(ADDR);
    assert.equal((cursor?.delivered ?? []).includes(env.id), false, 'delivered ring must NOT gain the id on failure');
    assert.equal(notify.calls.length, 1);
  });

  it('injects at most BUS_DELIVER_BATCH_MAX envelopes per address per sweep', async () => {
    await seedInjectableRow();
    for (let i = 0; i < 4; i++) {
      await sendBusMessage({ from: 'cli@a', to: ADDR, body: `batch-${i}` });
    }
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled(),
      healthFn: async () => true,
      postFn: posts.fn,
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(posts.calls.length, BUS_DELIVER_BATCH_MAX);
    assert.equal(result.touched, BUS_DELIVER_BATCH_MAX);
    const unseen = await unseenBusMessages(ADDR);
    assert.equal(unseen.length, 1, 'exactly one envelope must remain unseen');
  });

  it('notifyUser pages on failure with dedupKey bus-deliver-failed:<address>, the 6h window, a _Ref line and never the body', async () => {
    await seedInjectableRow();
    await sendBusMessage({
      from: 'cli@a',
      to: ADDR,
      body: 'NOTIFY-LEAK-MARKER payload must not page',
    });
    const notify = notifySpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled(['http://192.168.1.5:4096']),
      healthFn: async () => true,
      postFn: postSpy().fn,
      notifyFn: notify.fn,
    };
    await runBusDeliver(ctx(), deps);
    assert.equal(notify.calls.length, 1);
    const call = notify.calls[0];
    assert.equal(call.opts.dedupKey, `bus-deliver-failed:${ADDR}`);
    assert.equal(call.opts.dedupWindowMs, BUS_DELIVER_NOTIFY_DEDUP_MS);
    assert.equal(call.opts.dedupWindowMs, 21_600_000);
    assert.match(call.body, /_Ref: s-[0-9a-f]{12}_/);
    assert.equal(call.body.includes('NOTIFY-LEAK-MARKER'), false, 'the page must never carry the payload');
    assert.equal(call.body.includes(ADDR), true, 'the page names the address');
  });

  it('an opaque object body is JSON-stringified into the text part', async () => {
    await seedInjectableRow();
    // sendBusMessage validates bodies as strings, so seed the object body
    // directly as a queue line (the JSONL envelope shape appendBusMessage writes).
    const { mkdir, appendFile } = await import('fs/promises');
    const queueFile = join(dir, 'queues', 'oc@r#1.jsonl');
    await mkdir(join(dir, 'queues'), { recursive: true });
    const envelope = {
      id: 'bus-aaaaaaaaaaaa',
      from: 'cli@a',
      to: ADDR,
      ts: new Date().toISOString(),
      hops: 0,
      reply_to: null,
      body: { a: 1 },
      hash: '0123456789abcdef',
    };
    await appendFile(queueFile, `${JSON.stringify(envelope)}\n`, 'utf8');
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => cfgEnabled(),
      healthFn: async () => true,
      postFn: posts.fn,
    };
    await runBusDeliver(ctx(), deps);
    assert.equal(posts.calls.length, 1);
    const parsed = posts.calls[0].body as { parts: Array<{ type: string; text: string }> };
    assert.ok(parsed.parts[0].text.includes('{"a":1}'), parsed.parts[0].text);
  });

  it('a config with NO bus_delivery block still delivers (always on)', async () => {
    await seedInjectableRow(PIN);
    await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'always on' });
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => ({}) as PaConfig,
      healthFn: async () => true,
      postFn: posts.fn,
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.ok(result.touched > 0, 'delivery proceeds past what used to be the enabled gate');
    assert.equal(posts.calls.length, 1);
  });

  it('an old config carrying enabled: false is ignored and delivery still runs', async () => {
    await seedInjectableRow(PIN);
    await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'legacy switch' });
    const posts = postSpy();
    const deps: BusDeliverDeps = {
      loadConfigFn: async () => ({ bus_delivery: parseBusDelivery({ enabled: false, claude: { enabled: false } }) }) as PaConfig,
      healthFn: async () => true,
      postFn: posts.fn,
    };
    const result = await runBusDeliver(ctx(), deps);
    assert.ok(result.touched > 0);
    assert.equal(posts.calls.length, 1);
  });

  it('the daemon source never imports worker-exec and never names executeWorker', () => {
    const src = readFileSync(
      join(__dirname, '..', '..', '..', 'pa', 'src', 'lib', 'bus-deliver.ts'),
      'utf8',
    );
    assert.equal(src.includes('worker-exec'), false);
    assert.equal(src.includes('executeWorker'), false);
    // The pipe arm lives in this same file, so the pin covers it too. The
    // seam assertions below prove this test runs against the armed tree —
    // never a stale copy — while execution stays out.
    assert.equal(src.includes('pipeSendFn'), true);
    assert.equal(src.includes('inject-claude-pipe'), true);
  });

  it('loopbackOnly accepts only loopback host literals', () => {
    assert.equal(loopbackOnly('http://127.0.0.1:4096'), true);
    assert.equal(loopbackOnly('http://localhost:4096'), true);
    assert.equal(loopbackOnly('http://[::1]:4096'), true);
    assert.equal(loopbackOnly('http://192.168.1.5:4096'), false);
    assert.equal(loopbackOnly('http://example.com'), false);
    assert.equal(loopbackOnly('http://127.0.0.1.evil.com'), false);
    assert.equal(loopbackOnly('not a url'), false);
  });

  it('buildClaudePipePayload emits the verbatim wire shape: auth line + user line + trailing newlines', () => {
    const payload = buildClaudePipePayload(PIPE_TOKEN, 'hello pipe');
    const lines = payload.split('\n');
    assert.equal(lines.length, 3, 'exactly two lines each terminated by a newline');
    assert.equal(lines[2], '');
    const auth = JSON.parse(lines[0]) as { type: string; token: string };
    assert.deepEqual(auth, { type: 'auth', token: PIPE_TOKEN });
    assert.match(auth.token, /^[0-9a-f]{32}$/, 'the token is the parsed 32-hex peerToken');
    const user = JSON.parse(lines[1]) as { type: string; message: { role: string; content: string } };
    assert.equal(user.type, 'user');
    assert.deepEqual(user.message, { role: 'user', content: 'hello pipe' });
    assert.equal('session_id' in user, false, 'a session_id member is forbidden');
    assert.equal(payload, `${buildClaudeAuthFrame(PIPE_TOKEN)}\n${buildClaudeUserFrame('hello pipe')}\n`);
  });

  it('a single pipeSendFn call carries the whole payload with the parsed token and never the raw key text', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    const env = await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'PIPE-SINGLE-WRITE-MARKER' });
    const sessionsDir = await makeSessionsDir();
    const { rawKeyText } = await seedValidClaudeSession(sessionsDir);
    const pipes = pipeSendSpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn }));
    assert.equal(result.touched, 1);
    assert.equal(pipes.calls.length, 1, 'the wire law is exactly one write, never two');
    const sent = pipes.calls[0];
    assert.equal(sent.pipePath, PIPE_A);
    assert.ok(sent.payload.includes(PIPE_TOKEN), 'the payload carries the parsed peerToken');
    assert.equal(sent.payload.includes(rawKeyText), false, 'the raw 119-char key text must never be the token (WP-0 bad-auth pin)');
    const userLine = sent.payload.split('\n')[1];
    const user = JSON.parse(userLine) as { message: { content: string } };
    assert.ok(
      user.message.content.startsWith(`[pa bus] Message ${env.id} from cli@a — delivered, NOT consumed`),
      'the user frame carries the header-only text',
    );
    assert.ok(user.message.content.includes('PIPE-SINGLE-WRITE-MARKER'));
  });

  it('dead pid is a silent dead-session skip: no page, no send', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    const env = await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'dead pid' });
    const sessionsDir = await makeSessionsDir();
    await seedValidClaudeSession(sessionsDir);
    const pipes = pipeSendSpy();
    const notify = notifySpy();
    const result = await runBusDeliver(
      ctx(),
      claudeDeps(sessionsDir, { pipeSendFn: pipes.fn, notifyFn: notify.fn, isAliveFn: async () => false }),
    );
    assert.equal(result.touched, 0);
    const detail = result.detail as { skipped?: Record<string, string> } | undefined;
    assert.equal(detail?.skipped?.[CLAUDE_ADDR], 'dead-session');
    assert.equal(pipes.calls.length, 0);
    assert.equal(notify.calls.length, 0);
    const after = await listBusMessages(CLAUDE_ADDR);
    assert.equal((after[0].readBy ?? []).includes(CLAUDE_ADDR), false, 'readBy must NOT be stamped on failure');
    const cursor = await readBusCursor(CLAUDE_ADDR);
    assert.equal((cursor?.delivered ?? []).includes(env.id), false, 'delivered ring must NOT gain the id on failure');
  });

  it('missing session JSON fails stale-claude-session', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'no session file' });
    const sessionsDir = await makeSessionsDir();
    const pipes = pipeSendSpy();
    const notify = notifySpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn, notifyFn: notify.fn }));
    assert.equal(result.touched, 0);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed?.[CLAUDE_ADDR], 'stale-claude-session');
    assert.equal(pipes.calls.length, 0);
    assert.equal(notify.calls.length, 1);
  });

  it('missing key file fails claude-key-missing', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'no key file' });
    const sessionsDir = await makeSessionsDir();
    await writeSessionsFile(sessionsDir, `${CLAUDE_PID}.json`, { messagingSocketPath: PIPE_A, peerProtocol: 1 });
    const pipes = pipeSendSpy();
    const notify = notifySpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn, notifyFn: notify.fn }));
    assert.equal(result.touched, 0);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed?.[CLAUDE_ADDR], 'claude-key-missing');
    assert.equal(pipes.calls.length, 0);
    assert.equal(notify.calls.length, 1);
  });

  it('non-32-hex peerToken fails claude-key-missing', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'bad token' });
    const sessionsDir = await makeSessionsDir();
    await writeSessionsFile(sessionsDir, `${CLAUDE_PID}.json`, { messagingSocketPath: PIPE_A, peerProtocol: 1 });
    await writeSessionsFile(sessionsDir, `${CLAUDE_PID}.abc123.key`, { peerToken: 'THIS-IS-NOT-32-HEX', procStartFt: 1 });
    const pipes = pipeSendSpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn }));
    assert.equal(result.touched, 0);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed?.[CLAUDE_ADDR], 'claude-key-missing');
    assert.equal(pipes.calls.length, 0, 'raw-text-shaped content is never a token fallback');
  });

  it('peerProtocol 2 skips unsupported-peer-protocol with NO page', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'future protocol' });
    const sessionsDir = await makeSessionsDir();
    await writeSessionsFile(sessionsDir, `${CLAUDE_PID}.json`, { messagingSocketPath: PIPE_A, peerProtocol: 2 });
    await writeSessionsFile(sessionsDir, `${CLAUDE_PID}.abc123.key`, { peerToken: PIPE_TOKEN });
    const pipes = pipeSendSpy();
    const notify = notifySpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn, notifyFn: notify.fn }));
    assert.equal(result.touched, 0);
    const detail = result.detail as { skipped?: Record<string, string> } | undefined;
    assert.equal(detail?.skipped?.[CLAUDE_ADDR], 'unsupported-peer-protocol');
    assert.equal(pipes.calls.length, 0);
    assert.equal(notify.calls.length, 0, 'a protocol mismatch logs-and-skips, never pages');
  });

  it('absent peerProtocol skips unsupported-peer-protocol with NO page', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'no protocol field' });
    const sessionsDir = await makeSessionsDir();
    await writeSessionsFile(sessionsDir, `${CLAUDE_PID}.json`, { messagingSocketPath: PIPE_A });
    await writeSessionsFile(sessionsDir, `${CLAUDE_PID}.abc123.key`, { peerToken: PIPE_TOKEN });
    const pipes = pipeSendSpy();
    const notify = notifySpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn, notifyFn: notify.fn }));
    assert.equal(result.touched, 0);
    const detail = result.detail as { skipped?: Record<string, string> } | undefined;
    assert.equal(detail?.skipped?.[CLAUDE_ADDR], 'unsupported-peer-protocol');
    assert.equal(pipes.calls.length, 0);
    assert.equal(notify.calls.length, 0);
  });

  it('ENOENT retries once on the re-resolved path then succeeds', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'enoent retry' });
    const sessionsDir = await makeSessionsDir();
    await seedValidClaudeSession(sessionsDir, PIPE_A);
    const calls: PipeCall[] = [];
    let n = 0;
    const fn = async (pipePath: string, payload: string) => {
      calls.push({ pipePath, payload });
      n++;
      if (n === 1) {
        // The fresh path appears between the first attempt and the retry.
        writeFileSync(
          join(sessionsDir, `${CLAUDE_PID}.json`),
          JSON.stringify({ messagingSocketPath: PIPE_B, peerProtocol: 1 }),
          'utf8',
        );
        throw errWithCode('ENOENT');
      }
    };
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: fn }));
    assert.equal(result.touched, 1);
    assert.equal(calls.length, 2, 'exactly one retry on the re-resolved path');
    assert.equal(calls[0].pipePath, PIPE_A);
    assert.equal(calls[1].pipePath, PIPE_B);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed, undefined);
  });

  it('persistent ENOENT fails claude-pipe-enoent with a page', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'stale pipe' });
    const sessionsDir = await makeSessionsDir();
    await seedValidClaudeSession(sessionsDir, PIPE_A);
    const pipes = pipeSendReject(errWithCode('ENOENT'));
    const notify = notifySpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn, notifyFn: notify.fn }));
    assert.equal(result.touched, 0);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed?.[CLAUDE_ADDR], 'claude-pipe-enoent');
    assert.equal(pipes.calls.length, 1, 'no fresh path means no retry');
    assert.equal(notify.calls.length, 1);
    const unseen = await unseenBusMessages(CLAUDE_ADDR);
    assert.equal(unseen.length, 1, 'the envelope stays queued');
  });

  it('send timeout fails claude-pipe-timeout', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'slow pipe' });
    const sessionsDir = await makeSessionsDir();
    await seedValidClaudeSession(sessionsDir);
    const pipes = pipeSendReject(errWithCode('ETIMEOUT'));
    const notify = notifySpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn, notifyFn: notify.fn }));
    assert.equal(result.touched, 0);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed?.[CLAUDE_ADDR], 'claude-pipe-timeout');
    assert.equal(notify.calls.length, 1);
  });

  it('EPIPE fails claude-pipe-error', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'broken pipe' });
    const sessionsDir = await makeSessionsDir();
    await seedValidClaudeSession(sessionsDir);
    const pipes = pipeSendReject(errWithCode('EPIPE'));
    const notify = notifySpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn, notifyFn: notify.fn }));
    assert.equal(result.touched, 0);
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed?.[CLAUDE_ADDR], 'claude-pipe-error');
    assert.equal(notify.calls.length, 1);
  });

  it('zero-byte success stamps readBy + delivered', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    const env = await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'no-ack delivery' });
    const sessionsDir = await makeSessionsDir();
    await seedValidClaudeSession(sessionsDir);
    // Resolving with zero bytes received is the NORMAL server behavior (B2:
    // the server sends no ack) — success is clean flush + clean close.
    const pipes = pipeSendSpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn }));
    assert.equal(result.touched, 1);
    const envelopes = await listBusMessages(CLAUDE_ADDR);
    assert.ok((envelopes[0].readBy ?? []).includes(CLAUDE_ADDR), 'readBy must gain the address');
    const cursor = await readBusCursor(CLAUDE_ADDR);
    assert.ok((cursor?.delivered ?? []).includes(env.id), 'delivered ring must gain the id');
  });

  it('bodies truncate at 2000 chars with the exact drain marker', async () => {
    assert.equal(BUS_CLAUDE_PIPE_BODY_CHARS, 2000);
    await seedClaudeRow({ claudePipe: PIPE_A });
    await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: `${'A'.repeat(2000)}${'B'.repeat(3000)}` });
    const sessionsDir = await makeSessionsDir();
    await seedValidClaudeSession(sessionsDir);
    const pipes = pipeSendSpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn }));
    assert.equal(result.touched, 1);
    assert.equal(pipes.calls.length, 1, 'count 1 so the assertions below cannot pass vacuously');
    const user = JSON.parse(pipes.calls[0].payload.split('\n')[1]) as { message: { content: string } };
    const content = user.message.content;
    assert.ok(content.includes('A'.repeat(2000)), 'the head survives');
    assert.equal(content.includes('B'), false, 'the tail must not reach the pipe');
    assert.ok(
      content.endsWith(`\n… [TRUNCATED — pa bus inbox ${CLAUDE_ADDR} prints the full body]`),
      'the exact drain marker closes the truncated text',
    );
  });

  it('at most BUS_DELIVER_BATCH_MAX pipe sends per address per sweep', async () => {
    await seedClaudeRow({ claudePipe: PIPE_A });
    for (let i = 0; i < 4; i++) {
      await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: `pipe-batch-${i}` });
    }
    const sessionsDir = await makeSessionsDir();
    await seedValidClaudeSession(sessionsDir);
    const pipes = pipeSendSpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn }));
    assert.equal(pipes.calls.length, BUS_DELIVER_BATCH_MAX);
    assert.equal(result.touched, BUS_DELIVER_BATCH_MAX);
    const unseen = await unseenBusMessages(CLAUDE_ADDR);
    assert.equal(unseen.length, 1, 'exactly one envelope must remain unseen');
  });

  it('pipe cap with a non-family worker skips unsupported-injector', async () => {
    await seedClaudeRow({ worker: 'opencode', claudePipe: PIPE_A });
    await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: 'wrong family' });
    const sessionsDir = await makeSessionsDir();
    await seedValidClaudeSession(sessionsDir);
    const pipes = pipeSendSpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn }));
    assert.equal(result.touched, 0);
    const detail = result.detail as { skipped?: Record<string, string> } | undefined;
    assert.equal(detail?.skipped?.[CLAUDE_ADDR], 'unsupported-injector');
    assert.equal(pipes.calls.length, 0);
  });

  for (const worker of ['kgzclaude', 'kgqclaude']) {
    it(`a ${worker} pipe row is claude-family and delivers`, async () => {
      // CLAUDE_PIPE_WORKERS must name every Kaggle wrapper: the family workers
      // are the same claude.exe and the same messaging-pipe protocol, so a
      // row registered under kgzclaude@/kgqclaude@ is deliverable.
      await seedClaudeRow({ worker, claudePipe: PIPE_A });
      await sendBusMessage({ from: 'cli@a', to: CLAUDE_ADDR, body: `hello ${worker}` });
      const sessionsDir = await makeSessionsDir();
      await seedValidClaudeSession(sessionsDir);
      const pipes = pipeSendSpy();
      const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn }));
      assert.equal(result.touched, 1, `${worker} must be delivered, not skipped as an unsupported injector`);
      assert.equal(pipes.calls.length, 1);
    });
  }

  it('pipe failure pages carry the fallback subject, dedupKey bus-watch-fallback:<address>, the 6h window, a _Ref line and never the body', async () => {
    await seedClaudeRow();
    await sendBusMessage({
      from: 'cli@a',
      to: CLAUDE_ADDR,
      body: 'PIPE-PAGE-LEAK-MARKER payload must not page',
    });
    const sessionsDir = await makeSessionsDir();
    const notify = notifySpy();
    const pipes = pipeSendSpy();
    const result = await runBusDeliver(ctx(), claudeDeps(sessionsDir, { pipeSendFn: pipes.fn, notifyFn: notify.fn }));
    const detail = result.detail as { failed?: Record<string, string> } | undefined;
    assert.equal(detail?.failed?.[CLAUDE_ADDR], 'no-claude-pipe');
    assert.equal(notify.calls.length, 1);
    const call = notify.calls[0];
    assert.equal(call.subject, BUS_WATCH_FALLBACK_SUBJECT);
    assert.equal(call.opts.dedupKey, `bus-watch-fallback:${CLAUDE_ADDR}`);
    assert.equal(call.opts.dedupWindowMs, BUS_DELIVER_NOTIFY_DEDUP_MS);
    assert.equal(call.opts.dedupWindowMs, 21_600_000);
    assert.match(call.body, /_Ref: s-[0-9a-f]{12}_/);
    assert.equal(call.body.includes('PIPE-PAGE-LEAK-MARKER'), false, 'the page must never carry the payload');
    assert.equal(call.body.includes(CLAUDE_ADDR), true, 'the page names the address');
  });

  it('isClaudePipePath gates prefix/length/newline/parent-ref', () => {
    assert.equal(isClaudePipePath(PIPE_A), true);
    assert.equal(isClaudePipePath(`\\\\.\\pipe\\${'x'.repeat(503)}`), true, '512 chars is the boundary');
    assert.equal(isClaudePipePath('http://127.0.0.1:4096'), false);
    assert.equal(isClaudePipePath(''), false);
    assert.equal(isClaudePipePath(`\\\\.\\pipe\\${'x'.repeat(504)}`), false, '513 chars exceeds the boundary');
    assert.equal(isClaudePipePath('\\\\.\\pipe\\has\nnewline'), false);
    assert.equal(isClaudePipePath('\\\\.\\pipe\\..\\escape'), false);
    assert.equal(isClaudePipePath(undefined), false);
    assert.equal(isClaudePipePath(42), false);
    assert.equal(CLAUDE_PIPE_PEER_PROTOCOL, 1);
  });
});

// --- U-B2 ssh spool transport (SPEC §11.4 row 2) -----------------------------
// Everything here is self-contained: the receiver-script tests run `/bin/sh`
// against the repo's own bus-receiver.sh with a temp spool; the transport
// tests inject the sshRunFn seam so no test ever opens a real connection.

/** Locate scripts/bus-receiver.sh whether the suite runs from pa/tests (tsx)
 *  or pa/dist/tests (compiled). */
function receiverScriptPath(): string {
  const candidates = [
    join(__dirname, '..', '..', 'scripts', 'bus-receiver.sh'),
    join(__dirname, '..', 'scripts', 'bus-receiver.sh'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(`bus-receiver.sh not found under ${candidates.join(' or ')}`);
}

/** The receiver-script tests drive `/bin/sh` directly; on Windows that path
 *  does not resolve (spawnSync maps it to `<cwd-drive>:\bin\sh` — ENOENT, the
 *  child never runs and `status` reads -1), so the expects-0/5/6 pins would
 *  false-red and the refusal pins would vacuously pass on a Windows leg
 *  (verify13). Skipped there; the receiver itself still runs on Windows in
 *  production through Git-for-Windows `sh`. */
const RECEIVER_SCRIPT_SKIP: { skip: string | boolean } = {
  skip: process.platform === 'win32'
    ? 'receiver-script tests drive /bin/sh, which does not exist on Windows'
    : false,
};

/** Run the receiver the way sshd would: forced command, stdin = message,
 *  the spool dir as argument 1 + SSH_ORIGINAL_COMMAND in the environment. */
function runReceiver(opts: {
  spoolDir: string;
  msgId?: string;
  /** Declared message byte count. When set, SSH_ORIGINAL_COMMAND is
   *  "<msgId> <declaredSize>" — the U-B2 verifier wire format: the receiver
   *  refuses any stdin whose byte count differs from the declaration. */
  declaredSize?: number;
  input?: string;
}): { status: number; stderr: string } {
  const command = opts.declaredSize !== undefined && opts.msgId !== undefined
    ? `${opts.msgId} ${opts.declaredSize}`
    : opts.msgId;
  const res = spawnSync('/bin/sh', [receiverScriptPath(), opts.spoolDir], {
    input: opts.input ?? '',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      ...(command !== undefined ? { SSH_ORIGINAL_COMMAND: command } : {}),
    },
    encoding: 'utf8',
  });
  return { status: res.status ?? -1, stderr: res.stderr ?? '' };
}

const VALID_ID = 'bus-abcd01234567';

describe('bus-deliver ssh spool transport (U-B2)', () => {
  it('buildSshArgv emits the expected forced-command invocation: key, BatchMode, IdentitiesOnly, connect timeout, port, user@host, "<msg id> <declared byte count>"', () => {
    const target: BusSshTarget = { host: '127.0.0.1', user: 'agent', port: 22222, keyPath: '/tmp/bus_key' };
    const argv = buildSshArgv(target, VALID_ID, 5);
    assert.deepEqual(argv, [
      'ssh',
      '-i', '/tmp/bus_key',
      '-o', 'BatchMode=yes',
      '-o', 'IdentitiesOnly=yes',
      '-o', `ConnectTimeout=${BUS_SSH_CONNECT_TIMEOUT_S}`,
      '-p', '22222',
      'agent@127.0.0.1',
      'bus-abcd01234567 5',
    ]);
  });

  it('buildSshArgv declares the UTF-8 BYTE count (not the JS string length) and refuses a non-integer byteLength', () => {
    // π is 2 bytes in utf8: 'πππ' is 3 chars but 6 bytes on the wire.
    const argv = buildSshArgv({ host: 'h', keyPath: '/k' }, VALID_ID, Buffer.byteLength('πππ', 'utf8'));
    assert.equal(argv[argv.length - 1], 'bus-abcd01234567 6', 'the declared count must be utf8 bytes');
    for (const bad of [-1, 1.5, Number.NaN]) {
      assert.throws(() => buildSshArgv({ host: 'h', keyPath: '/k' }, VALID_ID, bad), `byteLength ${bad} must refuse`);
    }
  });

  it('buildSshArgv pins a provided knownHosts file with StrictHostKeyChecking=yes and omits it otherwise', () => {
    const pinned = buildSshArgv({ host: 'h', keyPath: '/k', knownHosts: '/tmp/known_hosts' }, VALID_ID, 1);
    assert.ok(pinned.includes('UserKnownHostsFile=/tmp/known_hosts'), pinned.join(' '));
    const idx = pinned.indexOf('UserKnownHostsFile=/tmp/known_hosts');
    assert.equal(pinned[idx + 2], 'StrictHostKeyChecking=yes', 'the pin must be fail-closed');
    const unpinned = buildSshArgv({ host: 'h', keyPath: '/k' }, VALID_ID, 1);
    assert.equal(unpinned.some((a: string) => a.startsWith('UserKnownHostsFile=')), false);
    assert.throws(() => buildSshArgv({ host: 'h', keyPath: '/k', knownHosts: '/k\nx' }, VALID_ID, 1));
  });

  it('buildSshArgv omits the parts the target leaves unset and throws on a non bus-<12hex> msg id', () => {
    const argv = buildSshArgv({ host: 'm1.example', keyPath: '/k' }, VALID_ID, 3);
    assert.equal(argv.includes('-p'), false, 'no port pin, no -p');
    assert.equal(argv[argv.length - 2], 'm1.example', 'bare host when no user');
    assert.equal(argv.some((a: string) => /SetEnv|PA_BUS_SPOOL/.test(a)), false, 'no spool, no SetEnv');
    for (const bad of ['rm -rf /', 'bus-ZZZ', 'bus-abcd0123456', 'bus-abcd012345678', '', '../escape']) {
      assert.throws(
        () => buildSshArgv({ host: 'h', keyPath: '/k' }, bad, 3),
        `msg id "${bad}" must refuse`,
      );
    }
    // The receiver is the only remote surface: the argv builder must also
    // refuse control characters in host/user/keyPath (argv-array form never
    // reaches a shell, but a newline in an ssh field is never legitimate).
    assert.throws(() => buildSshArgv({ host: 'h\nx', keyPath: '/k' }, VALID_ID, 3));
    assert.throws(() => buildSshArgv({ host: 'h', user: 'u\nx', keyPath: '/k' }, VALID_ID, 3));
    assert.throws(() => buildSshArgv({ host: 'h', keyPath: '/k\nx' }, VALID_ID, 3));
  });

  it('receiver script: atomic spool write — exact bytes at the final name, no .tmp residue', RECEIVER_SCRIPT_SKIP, () => {
    const spool = join(dir, `spool-atomic-${Date.now()}`);
    const { status, stderr } = runReceiver({ spoolDir: spool, msgId: VALID_ID, declaredSize: 28, input: 'PAYLOAD-BYTES-EXACT\nline two' });
    assert.equal(status, 0, `receiver must exit 0, got ${status}: ${stderr}`);
    const final = join(spool, VALID_ID);
    assert.equal(readFileSync(final, 'utf8'), 'PAYLOAD-BYTES-EXACT\nline two', 'final file must carry the exact message bytes');
    assert.deepEqual(readdirSync(spool), [VALID_ID], 'no .tmp residue may remain in the spool');
  });

  it('receiver script: empty stdin exits non-zero and writes nothing', RECEIVER_SCRIPT_SKIP, () => {
    const spool = join(dir, `spool-empty-${Date.now()}`);
    const { status } = runReceiver({ spoolDir: spool, msgId: VALID_ID, declaredSize: 0, input: '' });
    assert.notEqual(status, 0, 'empty stdin must exit non-zero');
    assert.equal(existsSync(spool) ? readdirSync(spool).length : 0, 0, 'the spool must stay empty');
  });

  it('receiver script: a short delivery (fewer bytes than declared) is refused with exit 6 — nothing lands at the final name', RECEIVER_SCRIPT_SKIP, () => {
    const spoolShort = join(dir, `spool-short-${Date.now()}`);
    const short = runReceiver({ spoolDir: spoolShort, msgId: VALID_ID, declaredSize: 20, input: 'SHORT' });
    assert.equal(short.status, 6, `a short read must exit 6, got ${short.status}: ${short.stderr}`);
    assert.equal(existsSync(spoolShort) ? readdirSync(spoolShort).length : 0, 0, 'a truncated delivery must never land at the final name');
  });

  it('receiver script: an over-long stream is TRUNCATED at the declared count and delivered (fix12 re-anchor — the read is bounded at DECLARED, so over-length is undetectable)', RECEIVER_SCRIPT_SKIP, () => {
    // fix12 re-anchor: the receiver used to read to EOF (`cat`) and refuse any
    // count mismatch, including over-long (exit 6). Windows OpenSSH never
    // propagates a client-side EOF as a channel EOF, so the EOF-bound read
    // hung forever on W->M sends; the read is now bounded at the declared
    // count (`head -c`), which makes an over-long stream undetectable — it is
    // truncated at DECLARED and delivered. The declaration is authoritative:
    // the only real sender (buildSshArgv) declares the exact Buffer.byteLength.
    // The OLD pin asserted exit 6 + empty spool here.
    const spoolLong = join(dir, `spool-long-${Date.now()}`);
    const long = runReceiver({ spoolDir: spoolLong, msgId: VALID_ID, declaredSize: 3, input: 'TOO-LONG-FOR-THREE' });
    assert.equal(long.status, 0, `an over-long delivery is truncated at the declared count, got ${long.status}: ${long.stderr}`);
    assert.equal(readFileSync(join(spoolLong, VALID_ID), 'utf8'), 'TOO', 'the final file must carry exactly the declared byte count');
    assert.deepEqual(readdirSync(spoolLong), [VALID_ID], 'no .tmp residue may remain in the spool');
  });

  it('receiver script: DECLARED=0 refuses with the documented empty-message code 5 before any write (fix12 — BSD head rejects `head -c 0` outright, GNU head does not)', RECEIVER_SCRIPT_SKIP, () => {
    const spool = join(dir, `spool-declared0-${Date.now()}`);
    const empty = runReceiver({ spoolDir: spool, msgId: VALID_ID, declaredSize: 0, input: '' });
    assert.equal(empty.status, 5, `DECLARED=0 must exit 5, got ${empty.status}: ${empty.stderr}`);
    const withBytes = runReceiver({ spoolDir: spool, msgId: VALID_ID, declaredSize: 0, input: 'x' });
    assert.equal(withBytes.status, 5, `DECLARED=0 with bytes on stdin must still exit 5, got ${withBytes.status}`);
    assert.equal(existsSync(spool) ? readdirSync(spool).length : 0, 0, 'nothing may land for a zero declaration');
  });

  it('receiver script: exactly-DECLARED bytes with stdin still OPEN delivers — Windows OpenSSH never sends channel EOF (fix12); short write + close still exits 6', RECEIVER_SCRIPT_SKIP, async () => {
    // Arm 1 — the W->M transport shape: sshd hands the receiver a channel whose
    // stdin is never half-closed, so the receiver must stop reading at the
    // declared count instead of waiting for EOF. The old `cat`-based read
    // blocked until the sender's 30 s timeout killed the session.
    const payload = 'NO-EOF-PAYLOAD-EXACT';
    const declared = Buffer.byteLength(payload, 'utf8');
    const spool = join(dir, `spool-noeof-${Date.now()}`);
    const child = spawn('/bin/sh', [receiverScriptPath(), spool], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        SSH_ORIGINAL_COMMAND: `${VALID_ID} ${declared}`,
      },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    let deadline: NodeJS.Timeout | undefined;
    try {
      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      const hung = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error(
          `receiver never exited with stdin held open (no EOF) — the read is EOF-bound and the Windows OpenSSH shape hangs (stderr: ${stderr || '(none)'})`,
        )), 8000);
      });
      child.stdin?.write(payload);
      const code = await Promise.race([exited, hung]);
      assert.equal(code, 0, `receiver must deliver with stdin still open (declared ${declared}), got ${code}: ${stderr}`);
      assert.equal(readFileSync(join(spool, VALID_ID), 'utf8'), payload, 'final file must carry the exact declared bytes');
      assert.deepEqual(readdirSync(spool), [VALID_ID], 'no .tmp residue may remain in the spool');
    } finally {
      // Never leave a stray receiver (or the 8 s deadline) behind.
      if (deadline !== undefined) clearTimeout(deadline);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      child.stdin?.destroy();
    }

    // Arm 2 — a short write that then CLOSES stdin must still refuse with 6.
    const spoolShort = join(dir, `spool-short-close-${Date.now()}`);
    const short = runReceiver({ spoolDir: spoolShort, msgId: VALID_ID, declaredSize: 20, input: 'SHORT' });
    assert.equal(short.status, 6, `a short write + close must still exit 6, got ${short.status}: ${short.stderr}`);
    assert.equal(existsSync(spoolShort) ? readdirSync(spoolShort).length : 0, 0, 'a short delivery must never land at the final name');
  });

  it('receiver script: refuses a non bus-<12hex> id and writes nothing', RECEIVER_SCRIPT_SKIP, () => {
    const spool = join(dir, `spool-badid-${Date.now()}`);
    for (const bad of ['rm -rf /', 'bus-ZZ', '../escape', '', 'bus-abcd01234567 abc', 'bus-abcd01234567 99999999999', 'bus-abcd01234567 ']) {
      const { status } = runReceiver({ spoolDir: spool, msgId: bad, input: 'should never land' });
      assert.notEqual(status, 0, `command "${bad}" must refuse`);
    }
    assert.equal(existsSync(spool) ? readdirSync(spool).length : 0, 0);
  });

  it('receiver script: missing spool directory argument refuses with exit 3 without writing', RECEIVER_SCRIPT_SKIP, () => {
    const res = spawnSync('/bin/sh', [receiverScriptPath()], {
      input: 'body',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', SSH_ORIGINAL_COMMAND: 'bus-abcd01234567 5' },
      encoding: 'utf8',
    });
    assert.equal(res.status, 3);
    assert.match(res.stderr ?? '', /no spool directory argument/);
  });

  it('deliverToMachineSpool: one ssh invocation carrying the exact message on stdin, ok on success', async () => {
    const target: BusSshTarget = { host: '127.0.0.1', user: 'agent', port: 22222, keyPath: '/tmp/bus_key' };
    const calls: Array<{ argv: string[]; stdin: string; timeoutMs: number }> = [];
    const result = await deliverToMachineSpool(target, VALID_ID, 'SSH-STDIN-EXACT-BYTES', {
      deps: {
        sshRunFn: async (argv: string[], stdin: string, timeoutMs: number) => {
          calls.push({ argv, stdin, timeoutMs });
        },
      },
    });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1, 'exactly ONE ssh invocation — never an interactive shell');
    assert.deepEqual(calls[0].argv, buildSshArgv(target, VALID_ID, 21));
    assert.equal(calls[0].argv[calls[0].argv.length - 1], 'bus-abcd01234567 21', 'the command must declare the message byte count');
    assert.equal(calls[0].stdin, 'SSH-STDIN-EXACT-BYTES');
    assert.equal(calls[0].timeoutMs, BUS_SSH_SEND_TIMEOUT_MS);
  });

  it('deliverToMachineSpool: failure maps to ok:false with a reason that never carries the key path', async () => {
    const target: BusSshTarget = { host: '127.0.0.1', user: 'agent', port: 22222, keyPath: '/tmp/secret_bus_key' };
    const result = await deliverToMachineSpool(target, VALID_ID, 'body', {
      deps: {
        sshRunFn: async () => {
          const err = new Error('Permission denied (publickey)') as NodeJS.ErrnoException;
          err.code = '255';
          throw err;
        },
      },
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.reason, /Permission denied/);
      assert.equal(result.reason.includes('/tmp/secret_bus_key'), false, 'the key path must never appear in a failure reason');
    }
  });

  it('deliverToMachineSpool: the sender supplies no spool — no SetEnv, no PA_BUS_SPOOL, even with the env set', async () => {
    const target: BusSshTarget = { host: 'h', keyPath: '/k' };
    const calls: string[][] = [];
    const prev = process.env.PA_BUS_SPOOL;
    process.env.PA_BUS_SPOOL = '/env/spool';
    try {
      const result = await deliverToMachineSpool(target, VALID_ID, 'a', {
        deps: { sshRunFn: async (argv: string[]) => { calls.push(argv); } },
      });
      assert.equal(result.ok, true);
    } finally {
      if (prev === undefined) delete process.env.PA_BUS_SPOOL; else process.env.PA_BUS_SPOOL = prev;
    }
    assert.equal(calls.length, 1, 'ssh runs with no spool configured anywhere');
    assert.equal(calls[0].some((a) => /SetEnv|PA_BUS_SPOOL|\/env\/spool/.test(a)), false, calls[0].join(' '));
  });

  it('defaultSshRun feeds the ssh client from a regular FILE, never a pipe (fix13 — Windows OpenSSH forwards no pipe stdin), and removes the staging dir on success AND timeout', async () => {
    // fix13: the W OpenSSH client (9.5p1 System32) forwards ZERO bytes when
    // its stdin is a pipe — found live on W->M (FIX12-REPORT §3b): the send
    // hung to the full 30 s budget with nothing transiting, while the same
    // bytes through a file redirect landed byte-exact in ~0.7 s. The real
    // invocation must stage the message in a private temp file and hand ssh
    // an open fd as stdio[0]. The stub below REFUSES any stdin that is not a
    // regular file, so the old pipe-feeding code cannot pass this pin.
    const tmpBefore = readdirSync(tmpdir()).filter((n) => n.startsWith('pa-bus-ssh-'));
    // verify13: on Windows the killed child's duplicate staging-dir handle can
    // outlive the kill by a tick, and the removal retries ASYNC (50 ms × 20 —
    // cleanupStaging in bus-deliver.ts), so a single immediate tmpdir read
    // could see the dir still present and false-red. The cleanup assertion
    // therefore POLLS, bounded; on POSIX the first read already sees clean.
    const stagingDirs = (): string[] => readdirSync(tmpdir()).filter((n) => n.startsWith('pa-bus-ssh-'));
    const assertStagingRemoved = async (when: string): Promise<void> => {
      const deadline = Date.now() + 2000;
      let seen = stagingDirs();
      while (seen.some((n) => !tmpBefore.includes(n)) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        seen = stagingDirs();
      }
      assert.deepEqual(seen, tmpBefore, `the staging temp dir must be removed ${when}`);
    };
    const fileStub = [
      "const fs = require('fs');",
      "if (!fs.fstatSync(0).isFile()) { console.error('STDIN-NOT-A-FILE'); process.exit(3); }",
      "fs.writeFileSync(process.argv[1], fs.readFileSync(0));",
    ].join('\n');
    const out = join(dir, `fix13-stdin-${Date.now()}.out`);
    await _defaultSshRunForTest([process.execPath, '-e', fileStub, out], 'FILE-STDIN-EXACT-BYTES', 15000);
    assert.equal(readFileSync(out, 'utf8'), 'FILE-STDIN-EXACT-BYTES', 'the ssh client must receive the exact message bytes');
    await assertStagingRemoved('after a successful send');

    // Timeout arm: a client that hangs after consuming stdin is killed on
    // budget, and the staging dir must STILL be removed (no tmpdir residue).
    const hangStub = [
      "const fs = require('fs');",
      "if (!fs.fstatSync(0).isFile()) { process.exit(3); }",
      "setInterval(() => {}, 10000);",
    ].join('\n');
    await assert.rejects(
      _defaultSshRunForTest([process.execPath, '-e', hangStub], 'HANGING-BYTES', 900),
      /timed out after 900ms/,
    );
    await assertStagingRemoved('after a timeout too');
  });
});
