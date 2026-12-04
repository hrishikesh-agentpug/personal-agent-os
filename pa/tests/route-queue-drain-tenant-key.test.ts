/**
 * member-tenant leak fence WP-3 (2026-11-18, spec
 * plans/2026-11-18-member-tenant-leak-SPEC.md §6 WP-3) — pa-side derivation
 * consumers in the route-queue drain.
 *
 * Pinned contract:
 *  - TK1 (member probe key): the carrier self-heal proof-of-delivery probe is
 *    consulted with the SUFFIXED destination store key (`0_5.t-<tenant>`) when
 *    the task row's tenant resolves member — her thread record lives in HER
 *    store file; probing only the bare routing key reads the OPERATOR's
 *    `0_5.json`, finds nothing of hers, and the self-heal appends a duplicate
 *    route line. Can-fail: RED against the pre-WP-3 drain (bare key).
 *  - TK2 (operator byte pin): an operator-role tenant probes the BARE key —
 *    byte-identical to HEAD.
 *  - TK3 (member rescue intact): probe FALSE on her store → the rescue carrier
 *    is appended exactly as today (the genuine-strand arm never regresses).
 *  - TK4 (legacy/absent tenant): a row with no tenant id probes the bare key
 *    (the legacy/operator default).
 *  - TK5 (RK1 pin — :593 RESOLVED NO-CHANGE): the P0.5 own-channel guard's
 *    resolveConversationChannel fallback MUST keep the RAW routing key. Seeding
 *    the registry with an explicit `0_5` → telegram row and holding the entry
 *    proves the guard's lookup actually HITS the unsuffixed registry row; a
 *    widened suffixed lookup would miss it, fail open to chat-0 pwa, and
 *    inject. Spec §3.1: pin, never widen.
 *  - TK6 (control): with no registry row the same entry resolves pwa by the
 *    scope rule and is injected — the fallback path itself is alive.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import {
  createRouteQueueDrain,
  ROUTE_QUEUE_PWA_FILENAME,
  VOICE_INBOX_ENTRY_PREFIX,
  _resetHeldLogForTest,
  type DrainRouteQueueOpts,
  type RouteQueueEntry,
} from '../src/lib/route-queue-drain.js';
import { resetTenantRoleCacheForTest } from '../src/lib/voice-inbox-ledger.js';
import { flushLog } from '../src/lib/log.js';

const TASK_ID = 'vi-3c4d5e6f7a8b';
const MARKER_Q_ID = 'rq-dd01dd01dd01';
const MARKER_TEXT = `${VOICE_INBOX_ENTRY_PREFIX}${TASK_ID}] awaiting placement`;
const CARRIER_TEXT = 'CARRIER (self-heal composed text)';
const MEMBER_TENANT = 't-199900000001';
const OPERATOR_TENANT = 't-op777000001';

function markerEntry(chatId: number): RouteQueueEntry {
  return {
    q_id: MARKER_Q_ID,
    ts: new Date().toISOString(),
    task_id: TASK_ID,
    tenant_id: MEMBER_TENANT,
    chat_id: chatId,
    thread_id: 5,
    text: MARKER_TEXT,
    ref_id: 's-eeeeeeeeeeee',
  };
}

function taskRow(tenantId: string): NonNullable<Awaited<ReturnType<NonNullable<DrainRouteQueueOpts['readTaskRowFn']>>>> {
  return {
    routed_to: '0_5',
    tenant_id: tenantId,
    request_text: 'do the thing',
    conversation_id: 'conv-1',
    continuation_has_history: false,
    device_os: null,
    device_install: null,
    device_timezone: null,
    device_locale: null,
  };
}

function routedStates(ids: string[]): Map<string, { state: string }> {
  return new Map(ids.map((id) => [id, { state: 'routed' }]));
}

let dir: string;
let savedPaHome: string | undefined;
let destPath: string;

async function queuePath(name: string, lines: string[]): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, lines.map((l) => l + '\n').join(''), 'utf8');
  return p;
}

/** The pwa destination channel queue (chat 0 → route-queue-pwa.jsonl under
 *  PA_HOME/voice-inbox). Seeded so "bytes unchanged" is observable. */
async function seedDestQueue(): Promise<void> {
  destPath = join(dir, 'voice-inbox', ROUTE_QUEUE_PWA_FILENAME);
  await mkdir(join(dir, 'voice-inbox'), { recursive: true });
  await writeFile(destPath, 'SEED LINE\n', 'utf8');
}

/** Seeds a minimal ledger so `voiceInboxTenantRole` resolves a clean role for
 *  `tenantId`. Absent call = no ledger file = fail-closed member. */
async function seedTenantRole(tenantId: string, role: 'operator' | 'member'): Promise<void> {
  await mkdir(join(dir, 'voice-inbox'), { recursive: true });
  const db = new Database(join(dir, 'voice-inbox', 'ledger.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS tenants (tenant_id TEXT PRIMARY KEY, role TEXT);');
  db.prepare('INSERT OR REPLACE INTO tenants (tenant_id, role) VALUES (?, ?);').run(tenantId, role);
  db.close();
}

/** Seeds the topic-names registry with one explicit channel row (RK1's
 *  discriminator: the guard's lookup must HIT this unsuffixed key). */
async function seedRegistryChannel(key: { chat: string; thread: string }, channel: 'telegram' | 'pwa'): Promise<void> {
  await writeFile(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({ [key.chat]: { [key.thread]: { name: 'rk1-channel-probe', channel } } }),
    'utf8',
  );
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pa-route-drain-tenantkey-'));
  savedPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  resetTenantRoleCacheForTest();
  _resetHeldLogForTest();
  await seedDestQueue();
});

afterEach(async () => {
  await flushLog(); // never drain queued appends into a removed PA_HOME
  if (savedPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = savedPaHome;
  // maxRetries: Windows occasionally ENOTEMPTYs a recursive rm on fresh files.
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('route-queue drain tenant-partitioned store keys (WP-3, 2026-11-18)', () => {
  it('TK1 can-fail: member tenant → the self-heal probe is consulted with HER suffixed store key', async () => {
    // No ledger seeded → the pa-side role read fails CLOSED to member.
    const p = await queuePath('q-tk1.jsonl', [JSON.stringify(markerEntry(0))]);
    const probeCalls: Array<[string, string]> = [];
    const drain = createRouteQueueDrain({
      injectFn: () => {},
      channelPolicy: { own: 'pwa' },
      taskStatesFn: (ids) => routedStates(ids),
      typedRouteFn: () => 'hold',
      routedMarkerHoldMaxMs: 0,
      readTaskRowFn: async () => taskRow(MEMBER_TENANT),
      composeCarrierEntryFn: () => CARRIER_TEXT,
      destinationThreadProbeFn: async (destKey: string, taskId: string) => {
        probeCalls.push([destKey, taskId]);
        return true; // her store proves delivery → marker drops, no rescue
      },
    } as DrainRouteQueueOpts);
    const before = await readFile(destPath, 'utf8');
    const n = await drain(p);
    assert.equal(n, 0);
    // THE FIX: her store key, not the operator's bare routing key.
    assert.deepEqual(probeCalls, [[`0_5.${MEMBER_TENANT}`, TASK_ID]]);
    // Delivery proven against HER store: the pwa queue is byte-identical —
    // no duplicate rescue carrier was appended.
    assert.equal(await readFile(destPath, 'utf8'), before, 'a duplicate rescue carrier was appended although her store proved delivery');
    assert.doesNotMatch(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
  });

  it('TK2 operator byte pin: operator tenant → the probe still gets the BARE routing key', async () => {
    await seedTenantRole(OPERATOR_TENANT, 'operator');
    const p = await queuePath('q-tk2.jsonl', [JSON.stringify({ ...markerEntry(0), tenant_id: OPERATOR_TENANT })]);
    const probeCalls: Array<[string, string]> = [];
    const drain = createRouteQueueDrain({
      injectFn: () => {},
      channelPolicy: { own: 'pwa' },
      taskStatesFn: (ids) => routedStates(ids),
      typedRouteFn: () => 'hold',
      routedMarkerHoldMaxMs: 0,
      readTaskRowFn: async () => taskRow(OPERATOR_TENANT),
      composeCarrierEntryFn: () => CARRIER_TEXT,
      destinationThreadProbeFn: async (destKey: string, taskId: string) => {
        probeCalls.push([destKey, taskId]);
        return true;
      },
    } as DrainRouteQueueOpts);
    const n = await drain(p);
    assert.equal(n, 0);
    assert.deepEqual(probeCalls, [['0_5', TASK_ID]], 'operator probe key must stay byte-identical');
  });

  it('TK3 member probe FALSE → the rescue carrier is still appended (genuine-strand arm intact)', async () => {
    const p = await queuePath('q-tk3.jsonl', [JSON.stringify(markerEntry(0))]);
    const drain = createRouteQueueDrain({
      injectFn: () => {},
      channelPolicy: { own: 'pwa' },
      taskStatesFn: (ids) => routedStates(ids),
      typedRouteFn: () => 'hold',
      routedMarkerHoldMaxMs: 0,
      readTaskRowFn: async () => taskRow(MEMBER_TENANT),
      composeCarrierEntryFn: () => CARRIER_TEXT,
      destinationThreadProbeFn: async () => false,
    } as DrainRouteQueueOpts);
    const n = await drain(p);
    assert.equal(n, 0);
    const dest = await readFile(destPath, 'utf8');
    assert.match(dest, new RegExp(TASK_ID));
    assert.match(dest, new RegExp(CARRIER_TEXT.replace(/[()]/g, '\\$&')));
    assert.doesNotMatch(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
  });

  it('TK4 legacy pin: a row with NO tenant id probes the bare routing key', async () => {
    const p = await queuePath('q-tk4.jsonl', [JSON.stringify({ ...markerEntry(0), tenant_id: '' })]);
    const probeCalls: Array<[string, string]> = [];
    const drain = createRouteQueueDrain({
      injectFn: () => {},
      channelPolicy: { own: 'pwa' },
      taskStatesFn: (ids) => routedStates(ids),
      typedRouteFn: () => 'hold',
      routedMarkerHoldMaxMs: 0,
      readTaskRowFn: async () => taskRow(''),
      composeCarrierEntryFn: () => CARRIER_TEXT,
      destinationThreadProbeFn: async (destKey: string, taskId: string) => {
        probeCalls.push([destKey, taskId]);
        return true;
      },
    } as DrainRouteQueueOpts);
    const n = await drain(p);
    assert.equal(n, 0);
    assert.deepEqual(probeCalls, [['0_5', TASK_ID]]);
  });

  it('TK5 RK1 pin (:593 NO-CHANGE): the own-channel guard fallback resolves the RAW routing key against the registry', async () => {
    // Registry row says `0_5` is a TELEGRAM conversation; the drain drains the
    // pwa queue (own 'pwa'). The bare-key lookup HITS the row → foreign → the
    // entry is held (line stays, no injection). A widened suffixed lookup
    // (`0_5.t-<tenant>`) would MISS, fail open to chat-0 pwa, and inject.
    await seedRegistryChannel({ chat: '0', thread: '5' }, 'telegram');
    const p = await queuePath('q-tk5.jsonl', [JSON.stringify({
      q_id: 'rq-tk500000001',
      ts: new Date().toISOString(),
      task_id: TASK_ID,
      tenant_id: MEMBER_TENANT,
      chat_id: 0,
      thread_id: 5,
      text: 'plain route entry for the guard pin',
      ref_id: 's-t5k000000001',
    })]);
    const injected: RouteQueueEntry[] = [];
    const drain = createRouteQueueDrain({
      injectFn: (entry) => { injected.push(entry); },
      channelPolicy: { own: 'pwa' },
    } as DrainRouteQueueOpts);
    await drain(p);
    assert.deepEqual(injected, [], 'a registry-marked foreign entry was injected — the guard stopped resolving the raw routing key');
    assert.match(await readFile(p, 'utf8'), /rk1-channel-probe|plain route entry/, 'a held (foreign) entry must stay in the queue file');
  });

  it('TK6 control: no registry row → the same entry resolves pwa by the scope rule and is injected', async () => {
    const entry: RouteQueueEntry = {
      q_id: 'rq-tk600000001',
      ts: new Date().toISOString(),
      task_id: TASK_ID,
      tenant_id: MEMBER_TENANT,
      chat_id: 0,
      thread_id: 5,
      text: 'plain route entry, no registry row',
      ref_id: 's-t6k000000001',
    };
    const p = await queuePath('q-tk6.jsonl', [JSON.stringify(entry)]);
    const injected: RouteQueueEntry[] = [];
    const drain = createRouteQueueDrain({
      injectFn: (e) => { injected.push(e); },
      channelPolicy: { own: 'pwa' },
    } as DrainRouteQueueOpts);
    await drain(p);
    assert.equal(injected.length, 1, 'the chat-0 scope fallback must stay alive');
    assert.equal(injected[0].q_id, entry.q_id);
  });
});
