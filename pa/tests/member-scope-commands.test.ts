/**
 * Member capabilities wave (2026-11-30), package WP-A.
 *
 * Pins the three member-scoped `pa` behaviours this package adds:
 *  MS1 `member-scope` helpers read only well-formed dispatch stamps.
 *  MS2 `pa run-tracked` refuses a task the member's dispatch does not serve
 *      (no registry row, no spawn) and still tracks her own task.
 *  MS3/MS6 `pa ping` sends a member's ping to HER devices only (no toast, no
 *      pwa card, the operator's audience untouched).
 *  MS4 `pa ping --payload-file` is refused BEFORE the file is read/deleted.
 *  MS5 a member env without a tenant stamp is refused.
 *  MS7 the real `fireWebPush` + real store reaches exactly her subscription.
 *
 * Can-fail proofs (in-test negative controls, no source mutation):
 *  NC-A1 `assertMemberPingOpts` throws for the operator opts.
 *  NC-A2 `assertOnlyHerEndpoint` throws for the hits of the same call made
 *        WITHOUT `pushTenantId` (that call reaches the legacy endpoint).
 */
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import crypto from 'node:crypto';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import {
  isInsideMemberSpace,
  memberTaskIds,
  memberTenantId,
} from '../src/lib/member-scope.js';
import { runTrackedCommand } from '../src/commands/run-tracked.js';
import { pingCommand } from '../src/commands/ping-cmd.js';
import type { AttentionOpts, AttentionResult } from '../src/lib/attention.js';
import { fireWebPush } from '../src/lib/attention.js';
import { readLiveAsyncWork } from '../src/lib/observations.js';
import { saveSubscription } from '../src/lib/web-push.js';

const MEMBER_TENANT = 't-1700000000009';
const HER_TASK = 'vi-9a9a9a9a9a9a';
const HER_OTHER_TASK = 'vi-9b9b9b9b9b9b';
const FOREIGN_TASK = 'vi-abababababab';

function memberEnvFor(dir: string): Record<string, string | undefined> {
  return {
    PA_WORKER_TENANT_ROLE: 'member',
    PA_VOICE_INBOX_TENANT: MEMBER_TENANT,
    PA_VOICE_INBOX_TASK_IDS: `${HER_TASK},${HER_OTHER_TASK}`,
    PA_MEMBER_SPACE_DIR: join(dir, 'spaces', 'members', MEMBER_TENANT),
  };
}

interface NotifyCall {
  title: string;
  body: string;
  opts?: AttentionOpts;
}

function makeNotifySpy(): {
  calls: NotifyCall[];
  notify: (title: string, body: string, opts?: AttentionOpts) => Promise<AttentionResult>;
} {
  const calls: NotifyCall[] = [];
  return {
    calls,
    notify: async (title, body, opts) => {
      calls.push({ title, body, opts });
      return {} as AttentionResult;
    },
  };
}

/** The member ping option bag (MS3 pins exactly this shape). */
function assertMemberPingOpts(opts: AttentionOpts | undefined): void {
  assert.deepEqual(opts, {
    toast: false,
    webPush: true,
    pwaCard: false,
    pushTenantId: MEMBER_TENANT,
  });
}

/** Only her endpoint may be reached (MS7 pins exactly this). */
function assertOnlyHerEndpoint(hits: string[]): void {
  assert.deepEqual(hits, ['https://push.example/her']);
}

/** Same subscription builder as pa/tests/web-push-tenant.test.ts. */
function sub(endpoint: string, extra: Record<string, unknown> = {}) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
    ...extra,
  } as any;
}

/** Mock child like run-tracked.test.ts's: an EventEmitter that emits exit 0. */
function makeMockSpawn(): {
  spawnFn: (command: string, args: string[], cwd?: string) => ChildProcess;
  calls: Array<{ command: string; args: string[] }>;
} {
  const calls: Array<{ command: string; args: string[] }> = [];
  const spawnFn = (command: string, args: string[]): ChildProcess => {
    calls.push({ command, args });
    const child = new EventEmitter() as unknown as ChildProcess;
    (child as any).pid = 998855;
    (child as any).kill = () => true;
    setTimeout(() => child.emit('exit', 0, null), 0);
    return child;
  };
  return { spawnFn, calls };
}

let tempDir: string;
let consoleLogOutput: string[];
let consoleErrorOutput: string[];
let originalConsoleLog: typeof console.log;
let originalConsoleError: typeof console.error;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  consoleLogOutput = [];
  consoleErrorOutput = [];
  originalConsoleLog = console.log;
  originalConsoleError = console.error;
  console.log = (...args: any[]) => {
    consoleLogOutput.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  console.error = (...args: any[]) => {
    consoleErrorOutput.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
});

afterEach(async () => {
  console.log = originalConsoleLog;
  console.error = originalConsoleError;
  process.exitCode = undefined;
  flushLog();
  await cleanup(tempDir);
});

function joinedError(): string {
  return consoleErrorOutput.join('\n');
}

describe('MS1 member-scope helpers fail closed on the dispatch stamps', () => {
  it('reads her tenant id only from a well-formed stamp', () => {
    assert.equal(memberTenantId(memberEnvFor('C:/tmp/x')), MEMBER_TENANT);
    assert.equal(memberTenantId({ PA_VOICE_INBOX_TENANT: '' }), undefined);
    assert.equal(memberTenantId({ PA_VOICE_INBOX_TENANT: 't-../x' }), undefined);
    assert.equal(memberTenantId({ PA_VOICE_INBOX_TENANT: 'operator' }), undefined);
  });

  it('keeps only well-formed task ids from the comma list', () => {
    assert.deepEqual(
      memberTaskIds({ PA_VOICE_INBOX_TASK_IDS: ' vi-9a9a9a9a9a9a ,junk,,vi-XYZ' }),
      [HER_TASK],
    );
  });

  it('accepts only absolute paths strictly inside her own notes folder', () => {
    const env = memberEnvFor(tempDir);
    const space = join(tempDir, 'spaces', 'members', MEMBER_TENANT);
    assert.equal(isInsideMemberSpace(join(space, 'report.txt'), env), true);
    assert.equal(isInsideMemberSpace(space, env), false);
    assert.equal(isInsideMemberSpace(`${space}-x/f.txt`, env), false);
    assert.equal(isInsideMemberSpace(join(space, '..', 't-other', 'f.txt'), env), false);
    assert.equal(isInsideMemberSpace('report.txt', env), false);
    assert.equal(isInsideMemberSpace(join(tempDir, 'spaces', 'members', MEMBER_TENANT, 'r.txt'), {}), false);
  });

  it('resolves real paths: a link out of her folder is outside, a new file inside is inside', () => {
    const env = memberEnvFor(tempDir);
    const space = join(tempDir, 'spaces', 'members', MEMBER_TENANT);
    const outside = join(tempDir, 'outside-target');
    mkdirSync(space, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'x');
    writeFileSync(join(space, 'real.txt'), 'x');
    symlinkSync(outside, join(space, 'link'), 'junction');
    assert.equal(isInsideMemberSpace(join(space, 'link', 'secret.txt'), env), false, 'existing file through the link');
    assert.equal(isInsideMemberSpace(join(space, 'link', 'new.txt'), env), false, 'missing file through the link');
    assert.equal(isInsideMemberSpace(join(space, 'real.txt'), env), true);
    assert.equal(isInsideMemberSpace(join(space, 'sub', 'not-yet.txt'), env), true, 'not-yet-existing file inside');
    // Case folds only where the filesystem itself is case-insensitive (win32 and default macOS volumes);
    // probe the real FS rather than assuming a platform.
    const upper = join(space, 'real.txt').toUpperCase();
    const fsFoldsCase = process.platform === 'win32' || existsSync(upper);
    assert.equal(isInsideMemberSpace(upper, env), fsFoldsCase, 'case folds exactly where the filesystem does');
  });
});

describe('MS2 run-tracked tracks only a task her dispatch serves', () => {
  it('refuses a foreign task: no spawn, no registry row, the plain refusal', async () => {
    const { spawnFn, calls } = makeMockSpawn();
    const rc = await runTrackedCommand(
      ['--task', FOREIGN_TASK, '--', 'node', '-e', '0'],
      { spawnFn, postProgress: async () => {}, env: memberEnvFor(tempDir) },
    );
    assert.equal(rc, 2);
    assert.equal(calls.length, 0, 'the spawn seam is never called for a foreign task');
    assert.match(joinedError(), /That isn't available from this account\./);
    const rows = await readLiveAsyncWork(Date.now());
    assert.equal(rows.find((r) => r.taskId === FOREIGN_TASK), undefined);
  });

  it('tracks her own task and the registry holds its row', async () => {
    const { spawnFn, calls } = makeMockSpawn();
    const rc = await runTrackedCommand(
      ['--task', HER_TASK, '--', 'node', '-e', '0'],
      { spawnFn, postProgress: async () => {}, env: memberEnvFor(tempDir) },
    );
    assert.equal(rc, 0);
    assert.equal(calls.length, 1, 'her own task spawns');
    const rows = await readLiveAsyncWork(Date.now());
    assert.ok(rows.find((r) => r.taskId === HER_TASK), 'the registry holds a row for her task');
  });

  it('operator behaviour is unchanged: any task id spawns and returns 0', async () => {
    const { spawnFn, calls } = makeMockSpawn();
    const rc = await runTrackedCommand(
      ['--task', FOREIGN_TASK, '--', 'node', '-e', '0'],
      { spawnFn, postProgress: async () => {}, env: {} },
    );
    assert.equal(rc, 0);
    assert.equal(calls.length, 1);
  });
});

describe('MS3/MS6 pa ping audience follows the caller role', () => {
  it('a member ping reaches only her devices', async () => {
    const spy = makeNotifySpy();
    await pingCommand(
      ['--title', 'Report ready', '--body', 'Your export finished.'],
      { env: memberEnvFor(tempDir), notify: spy.notify },
    );
    assert.equal(spy.calls.length, 1);
    assertMemberPingOpts(spy.calls[0]!.opts);
  });

  it('an operator ping keeps every leg', async () => {
    const spy = makeNotifySpy();
    await pingCommand(
      ['--title', 'Report ready', '--body', 'Your export finished.'],
      { env: {}, notify: spy.notify },
    );
    assert.equal(spy.calls.length, 1);
    assert.deepEqual(spy.calls[0]!.opts, { toast: true, ping: true, webPush: true, pwaCard: true });
  });

  it('NC-A1: the member-opt helper throws on the operator opts', () => {
    assert.throws(() => assertMemberPingOpts({ toast: true, ping: true, webPush: true, pwaCard: true }));
  });
});

describe('MS4/MS5 pa ping refuses --payload-file and an untenant member env', () => {
  it('refuses --payload-file before reading it, so --cleanup deletes nothing', async () => {
    const payloadPath = join(tempDir, 'p.json');
    writeFileSync(payloadPath, '{"title":"x","body":"y"}', 'utf8');
    const spy = makeNotifySpy();
    await pingCommand(
      ['--payload-file', payloadPath, '--cleanup'],
      { env: memberEnvFor(tempDir), notify: spy.notify },
    );
    assert.equal(process.exitCode, 2);
    assert.equal(spy.calls.length, 0);
    assert.equal(existsSync(payloadPath), true, 'the file must still exist');
  });

  it('refuses a member env without a tenant stamp', async () => {
    const spy = makeNotifySpy();
    await pingCommand(
      ['--title', 'Report ready', '--body', 'Your export finished.'],
      { env: { PA_WORKER_TENANT_ROLE: 'member' }, notify: spy.notify },
    );
    assert.equal(process.exitCode, 2);
    assert.equal(spy.calls.length, 0);
  });
});

describe('MS7 the real fireWebPush can target exactly one tenant', () => {
  it('pushTenantId reaches her subscription only, and NC-A2 proves the fence', async () => {
    const storageDir = join(tempDir, 'push-store');
    const hits: string[] = [];
    const fetchFn = (async (url: string) => {
      hits.push(String(url));
      return { ok: true, status: 201 };
    }) as any;
    saveSubscription(sub('https://push.example/op', { tenantId: 't-op' }), storageDir);
    saveSubscription(sub('https://push.example/her', { tenantId: MEMBER_TENANT }), storageDir);
    saveSubscription(sub('https://push.example/legacy'), storageDir);

    const savedNotify = process.env.PA_NOTIFY_DISABLED;
    const savedWebPush = process.env.PA_WEBPUSH_DISABLED;
    process.env.PA_NOTIFY_DISABLED = '0';
    delete process.env.PA_WEBPUSH_DISABLED;
    try {
      const res = await fireWebPush('S', 'B', { storageDir, fetchFn, pushTenantId: MEMBER_TENANT });
      assert.deepEqual(hits, ['https://push.example/her']);
      assert.equal(res.sent, 1);
      assertOnlyHerEndpoint(hits);

      // Negative control: the same call with no audience override reaches the
      // legacy (untagged) subscription, never hers — the helper must reject it.
      hits.length = 0;
      await fireWebPush('S', 'B', { storageDir, fetchFn });
      assert.throws(() => assertOnlyHerEndpoint(hits));
    } finally {
      if (savedNotify === undefined) delete process.env.PA_NOTIFY_DISABLED;
      else process.env.PA_NOTIFY_DISABLED = savedNotify;
      if (savedWebPush === undefined) delete process.env.PA_WEBPUSH_DISABLED;
      else process.env.PA_WEBPUSH_DISABLED = savedWebPush;
    }
  });
});
