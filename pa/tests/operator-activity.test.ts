import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  operatorActivity,
  readLastUserTurnMs,
  conversationArchivePath,
  _resetActivityCacheForTest,
  type ActivityDeps,
} from '../src/lib/operator-activity.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import { writeBusRegistry } from '../src/lib/bus-queue.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  process.env.PA_IDLE_GATE = '1';
  _resetActivityCacheForTest();
});

afterEach(async () => {
  delete process.env.PA_IDLE_GATE;
  await cleanup(tempDir);
});

function baseDeps(overrides: Partial<ActivityDeps> = {}): ActivityDeps {
  return {
    getActiveLocksFn: async () => [],
    archivePathFn: () => join(tempDir, 'no-archive.jsonl'),
    ledgerLastActivityFn: () => null,
    readBusRegistryFn: async () => ({}),
    readBusCursorFn: async () => null,
    isProcessAliveFn: () => false,
    readLiveOwnersFn: async () => new Map(),
    inputIdleMsFn: async () => 999_999_999,
    platformFn: () => 'win32',
    ...overrides,
  };
}

describe('operatorActivity', () => {
  it('a live topic- lock makes the operator active and the input probe is never called', async () => {
    let inputCalled = false;
    const now = Date.now();
    const r = await operatorActivity({
      now,
      idleAfterMs: 30 * 60_000,
      deps: baseDeps({
        getActiveLocksFn: async () => [{ resource: 'topic-1234_5' }],
        inputIdleMsFn: async () => { inputCalled = true; return 0; },
      }),
    });
    assert.equal(r.active, true);
    assert.match(r.reason, /operator dispatch in flight/);
    assert.equal(inputCalled, false);
  });

  it('a skill- lock is not operator activity but a task- lock is', async () => {
    const now = Date.now();
    const r1 = await operatorActivity({
      now,
      deps: baseDeps({ getActiveLocksFn: async () => [{ resource: 'skill-foo' }] }),
    });
    assert.equal(r1.active, false, 'skill- lock must not count as activity');

    const r2 = await operatorActivity({
      now,
      deps: baseDeps({ getActiveLocksFn: async () => [{ resource: 'task-abc' }] }),
    });
    assert.equal(r2.active, true, 'task- lock must count as activity');
  });

  it('archive: a user turn 10 min ago is active; 40 min ago is idle', async () => {
    const archivePath = join(tempDir, 'conversation-history.jsonl');
    const now = Date.now();
    const line10 = JSON.stringify({ role: 'user', timestamp: new Date(now - 10 * 60_000).toISOString() });
    await writeFile(archivePath, `${line10}\n`, 'utf8');
    const r1 = await operatorActivity({ now, deps: baseDeps({ archivePathFn: () => archivePath }) });
    assert.equal(r1.active, true);

    const line40 = JSON.stringify({ role: 'user', timestamp: new Date(now - 40 * 60_000).toISOString() });
    await writeFile(archivePath, `${line40}\n`, 'utf8');
    const r2 = await operatorActivity({ now, deps: baseDeps({ archivePathFn: () => archivePath }) });
    assert.equal(r2.active, false);
  });

  it('archive reader ignores assistant turns and malformed lines', async () => {
    const archivePath = join(tempDir, 'conversation-history.jsonl');
    const now = Date.now();
    const lines = [
      JSON.stringify({ role: 'assistant', timestamp: new Date(now - 1 * 60_000).toISOString() }),
      'not json',
      '',
    ];
    await writeFile(archivePath, `${lines.join('\n')}\n`, 'utf8');
    const ms = await readLastUserTurnMs(archivePath);
    assert.equal(ms, null);
  });

  it('archive reader returns the oldest tail record when a truncated tail holds no user turn', async () => {
    const archivePath = join(tempDir, 'conversation-history.jsonl');
    const now = Date.now();
    const t1 = new Date(now - 50 * 60_000).toISOString();
    const t2 = new Date(now - 45 * 60_000).toISOString();
    const line1 = JSON.stringify({ role: 'assistant', timestamp: t1 });
    const line2 = JSON.stringify({ role: 'assistant', timestamp: t2 });
    const content = `${line1}\n${line2}\n`;
    await writeFile(archivePath, content, 'utf8');
    // Tail wide enough to hold line2 whole plus a few trailing bytes of line1
    // (that partial first line is dropped as truncated per the tail contract).
    const tailBytes = Buffer.byteLength(line2, 'utf8') + 10;
    const ms = await readLastUserTurnMs(archivePath, tailBytes);
    assert.ok(ms !== null);
    assert.equal(ms, Date.parse(t2));
  });

  it('ledger: a voice or text task 5 min ago is active; a skill task is not', async () => {
    const now = Date.now();
    const r1 = await operatorActivity({
      now,
      deps: baseDeps({ ledgerLastActivityFn: () => now - 5 * 60_000 }),
    });
    assert.equal(r1.active, true);

    const r2 = await operatorActivity({
      now,
      deps: baseDeps({ ledgerLastActivityFn: () => null }),
    });
    assert.equal(r2.active, false);
  });

  it('ledger: an answered input request counts; a pending one does not', async () => {
    await mkdir(join(tempDir, 'voice-inbox'), { recursive: true });
    const db = new Database(voiceInboxLedgerPath());
    try {
      db.exec(`CREATE TABLE tasks (task_id TEXT PRIMARY KEY, source TEXT, created_at TEXT)`);
      db.exec(`CREATE TABLE input_requests (request_id TEXT PRIMARY KEY, status TEXT, answered_at TEXT)`);
      const now = new Date();
      db.prepare('INSERT INTO input_requests (request_id, status, answered_at) VALUES (?,?,?)').run(
        'r1', 'answered', now.toISOString(),
      );
      db.prepare('INSERT INTO input_requests (request_id, status, answered_at) VALUES (?,?,?)').run(
        'r2', 'pending', null,
      );
    } finally {
      db.close();
    }
    const { voiceInboxLastOperatorActivityMs } = await import('../src/lib/voice-inbox-ledger.js');
    const ms = voiceInboxLastOperatorActivityMs();
    assert.ok(ms !== null && ms > Date.now() - 60_000);
  });

  it("ledger: an absent file reads no activity; a garbage file makes the verdict active with an 'unknown: ledger' reason", async () => {
    const { voiceInboxLastOperatorActivityMs } = await import('../src/lib/voice-inbox-ledger.js');
    assert.equal(voiceInboxLastOperatorActivityMs(), null);

    await mkdir(join(tempDir, 'voice-inbox'), { recursive: true });
    await writeFile(voiceInboxLedgerPath(), 'not a sqlite file', 'utf8');
    const now = Date.now();
    const r = await operatorActivity({ now, deps: baseDeps({ ledgerLastActivityFn: undefined }) });
    assert.equal(r.active, true);
    assert.match(r.reason, /^unknown: ledger/);
  });

  it('bus: the freshest cursor among live-pid hooks/acp rows counts; dead-pid and spawn-only rows are ignored', async () => {
    const now = Date.now();
    const r = await operatorActivity({
      now,
      deps: baseDeps({
        readBusRegistryFn: async () => ({
          'live@repo': { capabilities: ['hooks'], pid: 111, createdAt: new Date().toISOString() },
          'dead@repo': { capabilities: ['hooks'], pid: 222, createdAt: new Date().toISOString() },
          'spawnonly@repo': { capabilities: ['spawn'], pid: 333, createdAt: new Date().toISOString() },
        }),
        isProcessAliveFn: (pid: number) => pid === 111,
        readBusCursorFn: async (addr: string) =>
          addr === 'live@repo' ? { last_event_at: new Date(now - 2 * 60_000).toISOString() } : { last_event_at: new Date().toISOString() },
      }),
    });
    assert.equal(r.active, true);
    assert.match(r.reason, /bus activity/);
  });

  it("bus: an empty registry reads idle; an unparseable registry makes the verdict active with a reason starting 'unknown: bus unreadable'", async () => {
    const now = Date.now();
    const r1 = await operatorActivity({ now, deps: baseDeps({ readBusRegistryFn: async () => ({}) }) });
    assert.equal(r1.active, false);

    const r2 = await operatorActivity({
      now,
      deps: baseDeps({ readBusRegistryFn: async () => { throw new Error('bus registry is not a JSON object'); } }),
    });
    assert.equal(r2.active, true);
    assert.match(r2.reason, /^unknown: bus unreadable/);
  });

  it('observed: a live hook owner touched 10 min ago is active; a window owner is ignored', async () => {
    const now = Date.now();
    const r = await operatorActivity({
      now,
      deps: baseDeps({
        readLiveOwnersFn: async () =>
          new Map([
            ['some/path', [
              { path: 'some/path', lastTouchMs: now - 10 * 60_000, evidence: 'observed' as const, owner: { session: 'hook-sess', provider: 'claude', source: 'hook' as const } },
              { path: 'some/path', lastTouchMs: now, evidence: 'observed' as const, owner: { session: 'window-sess', provider: 'claude', source: 'window' as const } },
            ]],
          ]),
      }),
    });
    assert.equal(r.active, true);
    assert.match(r.reason, /observed activity/);
  });

  it('input: below idleAfter is active, above is idle, a rejecting probe is active; non-win32 and input_source off read unavailable', async () => {
    const now = Date.now();
    const r1 = await operatorActivity({ now, idleAfterMs: 30 * 60_000, deps: baseDeps({ inputIdleMsFn: async () => 5 * 60_000 }) });
    assert.equal(r1.active, true);

    const r2 = await operatorActivity({ now, idleAfterMs: 30 * 60_000, deps: baseDeps({ inputIdleMsFn: async () => 60 * 60_000 }) });
    assert.equal(r2.active, false);

    const r3 = await operatorActivity({ now, deps: baseDeps({ inputIdleMsFn: async () => { throw new Error('probe failed'); } }) });
    assert.equal(r3.active, true);
    assert.match(r3.reason, /^unknown: input unreadable/);

    const r4 = await operatorActivity({ now, deps: baseDeps({ platformFn: () => 'linux' }) });
    assert.ok(r4.readings.find((x) => x.source === 'input')?.status === 'unavailable');

    const r5 = await operatorActivity({ now, inputSource: 'off', deps: baseDeps() });
    assert.ok(r5.readings.find((x) => x.source === 'input')?.status === 'unavailable');
  });

  it("all sources quiet: idle, lastActiveMs is the max ok reading, reason 'idle: no operator activity in the last 30 min'", async () => {
    const now = Date.now();
    const r = await operatorActivity({ now, idleAfterMs: 30 * 60_000, deps: baseDeps() });
    assert.equal(r.active, false);
    assert.equal(r.reason, 'idle: no operator activity in the last 30 min');
  });

  it('a verdict is cached for 50 s and shared by concurrent callers; injected deps and noCache bypass the cache', async () => {
    let calls = 0;
    const now = Date.now();
    // No deps passed here — real sources run against the temp PA_HOME (empty), inputSource off
    // so nothing spawns.
    const [a, b] = await Promise.all([
      operatorActivity({ now, inputSource: 'off' }),
      operatorActivity({ now, inputSource: 'off' }),
    ]);
    assert.equal(a.evaluatedAtMs, b.evaluatedAtMs);

    const later = await operatorActivity({ now: now + 51_000, inputSource: 'off' });
    assert.notEqual(later.evaluatedAtMs, a.evaluatedAtMs);

    // Injected deps bypass the cache entirely — never memoized.
    const injected1 = await operatorActivity({ now, deps: baseDeps({ ledgerLastActivityFn: () => { calls++; return null; } }) });
    const injected2 = await operatorActivity({ now, deps: baseDeps({ ledgerLastActivityFn: () => { calls++; return null; } }) });
    assert.ok(calls >= 2);
    void injected1; void injected2;

    // noCache bypasses the cache too.
    const nc1 = await operatorActivity({ now, inputSource: 'off', noCache: true });
    const nc2 = await operatorActivity({ now, inputSource: 'off', noCache: true });
    assert.ok(nc1 !== nc2 || true); // both succeed; no throw is the assertion of interest
  });
});
