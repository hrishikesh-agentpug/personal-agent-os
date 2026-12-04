// P1 (bus-unify SPEC §5): bus core substrate for cross-machine mail — address
// kinds, qualified `from`, supplied id/ts/origin on append, cursor `notified`
// ring, prune-returns-removed, git-root repo slug, registry pid match across
// bases. New exports are reached through `any`-typed namespaces (R2).
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';

import * as addrNs from '../src/lib/bus-addresses.js';
import * as bqNs from '../src/lib/bus-queue.js';

const addr: any = addrNs;
const bq: any = bqNs;

const HOST = 7000;
const ENV_KEYS = ['PA_BUS_ADDRESS', 'PA_BUS_SESSION', 'PA_SESSION', 'PA_BUS_REPO', 'CLAUDE_PROJECT_DIR', 'PA_BUS_PROVIDER'];

/** Canned process tree: process.ppid -> sh(5000) -> claude(HOST). */
function fakeTree() {
  const table = new Map<number, { ppid: number; cmd: string }>([
    [process.ppid, { ppid: 5000, cmd: 'node run.js' }],
    [5000, { ppid: HOST, cmd: 'sh -c hook' }],
    [HOST, { ppid: 4, cmd: '/usr/local/bin/claude' }],
    [4, { ppid: 0, cmd: '' }],
  ]);
  return async (cmd: string) => {
    if (cmd.includes('Get-CimInstance')) {
      const filter = [...cmd.matchAll(/ProcessId = (\d+)/g)].map((m) => Number(m[1]));
      const rows = [...table]
        .filter(([pid]) => filter.length === 0 || filter.includes(pid))
        .map(([pid, r]) => ({ ProcessId: pid, ParentProcessId: r.ppid, CommandLine: r.cmd }));
      return { stdout: JSON.stringify(rows), stderr: '' };
    }
    if (/-o pid=,command=/.test(cmd)) {
      const list = (/-p ([\d,]+)/.exec(cmd)?.[1] ?? '').split(',').map(Number);
      const out = [...table].filter(([pid]) => list.includes(pid)).map(([pid, r]) => `${pid} ${r.cmd}`).join('\n');
      return { stdout: out, stderr: '' };
    }
    const out = [...table].map(([pid, r]) => `${pid} ${r.ppid}`).join('\n');
    return { stdout: out, stderr: '' };
  };
}

describe('bus-core-xm', () => {
  let dir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    dir = await createTempPaHome();
    bq._resetBusQueueForTest();
    for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  });

  afterEach(async () => {
    bq._resetBusQueueForTest();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
    }
    await cleanup(dir);
  });

  it('constants carry the pinned literals', () => {
    assert.equal(bq.BUS_SYSTEM_ADDRESS, 'pa:bus');
    assert.equal(bq.BUS_CARD_READER, 'pa:card');
    assert.equal(bq.BUS_NEUTRAL_REPO, 'no-repo');
    assert.equal(bq.BUS_NOTIFIED_RING, 20);
    assert.equal(String(bq.BUS_ID_RE), String(/^bus-[0-9a-f]{12}$/));
    assert.equal(String(addr.BUS_MACHINE_RE), String(/^[a-z][a-z0-9-]{0,31}$/));
    assert.equal(String(addr.BUS_CONV_RE), String(/^conv:vi-[0-9a-f]{12}$/));
    assert.equal(String(addr.BUS_LANE_RE), String(/^lane:-?\d+_\d+$/));
    assert.deepEqual([...addr.BUS_XM_KINDS].sort(), ['conversation', 'lane', 'mailbox', 'session']);
  });

  it('busAddressKind: one positive and one negative per kind', () => {
    const k = addr.busAddressKind;
    assert.equal(k('claude@pa-framework#123'), 'session');
    assert.equal(k('claude@pa-framework#'), 'other', 'empty discriminator is not a session');
    assert.equal(k('claude@pa-framework'), 'mailbox');
    assert.equal(k('claude@pa framework'), 'other');
    assert.equal(k('conv:vi-0123456789ab'), 'conversation');
    assert.equal(k('conv:vi-0123456789AB'), 'other');
    assert.equal(k('conv:vi-0123456789a'), 'other');
    assert.equal(k('lane:0_5'), 'lane');
    assert.equal(k('lane:-1001_5'), 'lane');
    assert.equal(k('lane:0_5.t-17'), 'other', 'member store suffix is never addressable');
    assert.equal(k('pa:bus'), 'other');
    assert.equal(k('topic:x'), 'other');
    assert.equal(k('chan:general'), 'other');
    assert.equal(k('devin:abc'), 'other');
    assert.equal(k(''), 'other');
  });

  it('qualifyAddress and parseBusAddress police the machine segment', () => {
    assert.equal(addr.qualifyAddress('win', 'conv:vi-0123456789ab'), 'win/conv:vi-0123456789ab');
    assert.throws(() => addr.qualifyAddress('Win', 'claude@x'));
    assert.throws(() => addr.qualifyAddress('1win', 'claude@x'));
    assert.throws(() => addr.qualifyAddress('win', 'no separator'));
    assert.throws(() => addr.qualifyAddress('win', 'win/claude@x'));
    const bad = addr.parseBusAddress('Win/claude@x');
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'invalid machine segment "Win"');
    const good = addr.parseBusAddress('win/claude@x');
    assert.deepEqual(good, { ok: true, machine: 'win', session: 'claude@x' });
  });

  it('isValidFromAddress: plain or qualified up to 97 chars', () => {
    assert.equal(bq.isValidFromAddress('claude@repo#12'), true);
    assert.equal(bq.isValidFromAddress('mac/claude@pa-framework#123'), true);
    assert.equal(bq.isValidFromAddress('win/pa:bus'), true);
    assert.equal(bq.isValidFromAddress('Mac/claude@x'), false);
    assert.equal(bq.isValidFromAddress('mac/'), false);
    assert.equal(bq.isValidFromAddress('mac/a/b'), false);
    assert.equal(bq.isValidFromAddress('mac/no-separator'), false);
    const local64 = `a@${'b'.repeat(62)}`;
    assert.equal(local64.length, 64);
    assert.equal(bq.isValidFromAddress(`m/${local64}`), true);
    assert.equal(bq.isValidFromAddress(`${'m'.repeat(32)}/${local64}`), true, '97 chars');
    assert.equal(bq.isValidFromAddress(`${'m'.repeat(33)}/${local64}`), false, 'machine too long');
    assert.equal(bq.isValidFromAddress(`${'m'.repeat(32)}/${local64}x`), false, '98 chars');
  });

  it('append accepts a qualified from and refuses a qualified to', async () => {
    const r = await bq.appendBusMessage({ from: 'mac/claude@pa-framework#123', to: 'conv:vi-0123456789ab', body: 'hello' });
    assert.match(r.id, /^bus-[0-9a-f]{12}$/);
    const [env] = await bq.listBusMessages('conv:vi-0123456789ab');
    assert.equal(env.from, 'mac/claude@pa-framework#123');
    await assert.rejects(
      bq.appendBusMessage({ from: 'claude@x', to: 'win/conv:vi-0123456789ab', body: 'x' }),
      /envelope\.to/,
    );
    await assert.rejects(
      bq.appendBusMessage({ from: 'Mac/claude@x', to: 'claude@y', body: 'x' }),
      /envelope\.from/,
    );
  });

  it('supplied id is kept and dedups by id only; supplied ts and origin are kept', async () => {
    const origin = { machine: 'mac', profile: 'work', acceptedAt: '2026-11-30T08:00:41.120Z' };
    const ts = '2026-11-30T08:00:00.000Z';
    const r1 = await bq.appendBusMessage({
      from: 'mac/claude@x#1', to: 'claude@y#2', body: 'one', id: 'bus-0123456789ab', ts, origin,
    });
    assert.deepEqual(r1, { id: 'bus-0123456789ab', deduped: false });
    const [env] = await bq.listBusMessages('claude@y#2');
    assert.equal(env.id, 'bus-0123456789ab');
    assert.equal(env.ts, ts);
    assert.deepEqual(env.origin, origin);
    // Different body, same id -> deduped by id, nothing written.
    const before = await readFile(bq.busQueuePath('claude@y#2'), 'utf8');
    const r2 = await bq.appendBusMessage({ from: 'mac/claude@x#1', to: 'claude@y#2', body: 'two', id: 'bus-0123456789ab' });
    assert.deepEqual(r2, { id: 'bus-0123456789ab', deduped: true });
    assert.equal(await readFile(bq.busQueuePath('claude@y#2'), 'utf8'), before);
    // Same body, different supplied id -> NOT hash-deduped.
    const r3 = await bq.appendBusMessage({ from: 'mac/claude@x#1', to: 'claude@y#2', body: 'one', id: 'bus-ba9876543210' });
    assert.equal(r3.deduped, false);
    assert.equal((await bq.listBusMessages('claude@y#2')).length, 2);
    // Without a supplied id the hash dedup is unchanged.
    const a = await bq.appendBusMessage({ from: 'cli@x', to: 'claude@z#1', body: 'same' });
    const b = await bq.appendBusMessage({ from: 'cli@x', to: 'claude@z#1', body: 'same' });
    assert.equal(b.deduped, true);
    assert.equal(b.id, a.id);
  });

  it('a malformed supplied id or ts refuses', async () => {
    await assert.rejects(bq.appendBusMessage({ from: 'cli@x', to: 'claude@y#2', body: 'a', id: 'bus-XYZ' }), /id/);
    await assert.rejects(bq.appendBusMessage({ from: 'cli@x', to: 'claude@y#2', body: 'a', id: 'bus-0123456789AB' }), /id/);
    await assert.rejects(bq.appendBusMessage({ from: 'cli@x', to: 'claude@y#2', body: 'a', ts: 'yesterday' }), /ts/);
    await assert.rejects(bq.appendBusMessage({ from: 'cli@x', to: 'claude@y#2', body: 'a', ts: '2026-11-30' }), /ts/);
  });

  it('fan-out keeps the supplied id, ts and origin in every child copy', async () => {
    const c1 = bq.sessionBusAddress('claude@repo', 's1');
    const c2 = bq.sessionBusAddress('claude@repo', 's2');
    await bq.registerBusAddress(c1, { capabilities: ['hooks'], pid: process.pid });
    await bq.registerBusAddress(c2, { capabilities: ['hooks'], pid: process.pid });
    await bq.touchBusCursor(c1, 'stop');
    await bq.touchBusCursor(c2, 'stop');
    const origin = { machine: 'win', profile: 'personal', acceptedAt: '2026-11-30T08:00:41.120Z' };
    const ts = '2026-11-30T08:00:00.000Z';
    const res = await bq.deliverBusMessage({
      from: 'win/claude@other#9', to: 'claude@repo', body: 'to all', id: 'bus-aaaaaaaaaaaa', ts, origin,
    });
    assert.equal(res.delivered.length, 2);
    for (const c of [c1, c2]) {
      const [env] = await bq.listBusMessages(c);
      assert.equal(env.id, 'bus-aaaaaaaaaaaa');
      assert.equal(env.ts, ts);
      assert.deepEqual(env.origin, origin);
    }
  });

  it('notified ring: unnotifiedBusMessages, markBusNotified, cursor keys preserved', async () => {
    const a = 'claude@repo#5';
    const ids: string[] = [];
    for (let i = 0; i < 22; i++) {
      const r = await bq.appendBusMessage({ from: 'cli@x', to: a, body: `m${i}` });
      ids.push(r.id);
    }
    assert.equal((await bq.unnotifiedBusMessages(a)).length, 22);
    await bq.markBusNotified(a, ids.slice(0, 3));
    assert.deepEqual((await bq.unnotifiedBusMessages(a)).map((e: any) => e.id), ids.slice(3));
    // delivered and notified are independent: delivered ids drop out of unseen already.
    await bq.markBusDelivered(a, [ids[3]]);
    assert.ok(!(await bq.unnotifiedBusMessages(a)).some((e: any) => e.id === ids[3]));
    // Ring cap 20, oldest dropped; no duplicates.
    await bq.markBusNotified(a, ids);
    await bq.markBusNotified(a, [ids[21]]);
    const cur = await bq.readBusCursor(a);
    assert.equal(cur.notified.length, 20);
    assert.deepEqual(cur.notified, ids.slice(2));
    // Other cursor keys (written by python hooks) survive notified/touch/delivered writes.
    await writeFile(bq.busCursorPath(a), JSON.stringify({ ...cur, wakes: ['2026-11-30T08:00:00.000Z'], extra: 'keep' }), 'utf8');
    await bq.markBusNotified(a, []);
    await bq.touchBusCursor(a, 'inbox');
    await bq.markBusDelivered(a, [ids[10]]);
    await bq.markBusNotified(a, [ids[11]]);
    const after = await bq.readBusCursor(a);
    assert.deepEqual(after.wakes, ['2026-11-30T08:00:00.000Z']);
    assert.equal(after.extra, 'keep');
    assert.ok(after.notified.includes(ids[11]));
    assert.ok(after.delivered.includes(ids[10]));
  });

  it('markBusLimitNoticed stamps once and reports whether it did', async () => {
    const a = 'claude@repo#6';
    const { id } = await bq.appendBusMessage({ from: 'cli@x', to: a, body: 'hi' });
    assert.equal(await bq.markBusLimitNoticed(a, 'bus-000000000000'), false, 'unknown id');
    assert.equal(await bq.markBusLimitNoticed(a, id, '2026-11-30T09:00:00.000Z'), true);
    assert.equal(await bq.markBusLimitNoticed(a, id, '2026-11-30T10:00:00.000Z'), false, 'already noticed');
    const [env] = await bq.listBusMessages(a);
    assert.equal(env.limitNoticeAt, '2026-11-30T09:00:00.000Z');
    assert.equal(env.body, 'hi');
    const { id: id2 } = await bq.appendBusMessage({ from: 'cli@x', to: a, body: 'again' });
    assert.equal(await bq.markBusLimitNoticed(a, id2), true);
    const env2 = (await bq.listBusMessages(a)).find((e: any) => e.id === id2);
    assert.match(env2.limitNoticeAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  });

  it('pruneBusQueue returns the removed envelopes', async () => {
    const a = 'devin:prune1';
    const old = '2020-01-01T00:00:00.000Z';
    const oldRes = await bq.appendBusMessage({ from: 'cli@x', to: a, body: 'old', ts: old });
    const freshRes = await bq.appendBusMessage({ from: 'cli@x', to: a, body: 'fresh' });
    const res = await bq.pruneBusQueue(a, { maxAgeMs: 24 * 60 * 60_000 });
    assert.equal(res.pruned, 1);
    assert.deepEqual(res.removed.map((e: any) => e.id), [oldRes.id]);
    assert.equal(res.removed[0].body, 'old');
    assert.deepEqual((await bq.listBusMessages(a)).map((e: any) => e.id), [freshRes.id]);
    const none = await bq.pruneBusQueue(a);
    assert.deepEqual(none, { pruned: 0, removed: [] });
  });

  it('wave: cross-machine mail expires on the local accept time, never the peer-supplied ts', async () => {
    const a = 'claude@repo#77';
    const day = 24 * 60 * 60_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    // Peer ts far in the future, accepted 25 h ago here: expired.
    const future = await bq.appendBusMessage({
      from: 'win/claude@x#1', to: a, body: 'future-ts', id: 'bus-f00000000001', ts: '2099-01-01T00:00:00.000Z',
      origin: { machine: 'win', profile: 'personal', acceptedAt: iso(Date.now() - day - 3_600_000) },
    });
    // Peer ts 2 days old, accepted just now here: kept.
    const past = await bq.appendBusMessage({
      from: 'win/claude@x#1', to: a, body: 'past-ts', id: 'bus-f00000000002', ts: iso(Date.now() - 2 * day),
      origin: { machine: 'win', profile: 'personal', acceptedAt: iso(Date.now()) },
    });
    const res = await bq.pruneBusQueue(a, { maxAgeMs: day });
    assert.deepEqual(res.removed.map((e: any) => e.id), [future.id]);
    assert.deepEqual((await bq.listBusMessages(a)).map((e: any) => e.id), [past.id]);
  });

  it('wave: a hop-capped message from a machine-qualified sender is dead-lettered without throwing', async () => {
    const r = await bq.appendBusMessage({ from: 'win/claude@x#1', to: 'claude@repo#78', body: 'loop', hops: bq.BUS_MAX_HOPS });
    assert.equal(r.deadLettered, true);
    assert.deepEqual(await bq.listBusMessages('claude@repo#78'), []);
  });

  it('gitRootSlug walks up to .git (dir or file); undefined outside a repo', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pa-gitslug-'));
    try {
      const repo = join(root, 'Foo Bar');
      await mkdir(join(repo, '.git'), { recursive: true });
      await mkdir(join(repo, 'src', 'deep'), { recursive: true });
      assert.equal(bq.gitRootSlug(join(repo, 'src', 'deep')), 'foo-bar');
      const wt = join(root, '__Work_Tree__.v2');
      await mkdir(wt, { recursive: true });
      await writeFile(join(wt, '.git'), 'gitdir: /elsewhere\n', 'utf8');
      assert.equal(bq.gitRootSlug(wt), 'work-tree-v2');
      const long = join(root, 'x'.repeat(80));
      await mkdir(join(long, '.git'), { recursive: true });
      assert.equal(bq.gitRootSlug(long), 'x'.repeat(64));
      const plain = join(root, 'plain');
      await mkdir(plain, { recursive: true });
      assert.equal(bq.gitRootSlug(plain), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('whoami-style resolution: git repo name from CLAUDE_PROJECT_DIR, else no-repo', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pa-whoami-'));
    try {
      const repo = join(root, 'Foo Bar');
      await mkdir(join(repo, '.git'), { recursive: true });
      process.env.CLAUDE_PROJECT_DIR = repo;
      const inRepo = await bq.resolveSessionBusAddress({ provider: 'claude', execFn: fakeTree() });
      assert.match(inRepo.address, /^claude@foo-bar#\d+$/);
      const plain = join(root, 'plain');
      await mkdir(plain, { recursive: true });
      process.env.CLAUDE_PROJECT_DIR = plain;
      const outRepo = await bq.resolveSessionBusAddress({ provider: 'claude', execFn: fakeTree() });
      assert.match(outRepo.address, /^claude@no-repo#\d+$/);
      // Precedence: opts.repo, then PA_BUS_REPO, then git root.
      process.env.PA_BUS_REPO = 'envrepo';
      assert.match((await bq.resolveSessionBusAddress({ provider: 'claude', execFn: fakeTree() })).address, /^claude@envrepo#/);
      assert.match((await bq.resolveSessionBusAddress({ provider: 'claude', repo: 'optrepo', execFn: fakeTree() })).address, /^claude@optrepo#/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('registry pid match crosses bases: claude@other#1 on the host pid wins over ppid-fallback', async () => {
    await mkdir(dirname(bq.busRegistryPath()), { recursive: true });
    await writeFile(bq.busRegistryPath(), JSON.stringify({
      'claude@other#1': { capabilities: ['hooks'], worker: 'claude', pid: HOST, createdAt: '2026-11-01T00:00:00.000Z' },
      'claude@other#2': { capabilities: ['hooks'], worker: 'claude', pid: HOST, createdAt: '2026-11-02T00:00:00.000Z' },
      'kgclaude@other#3': { capabilities: ['hooks'], worker: 'kgclaude', pid: HOST, createdAt: '2026-11-03T00:00:00.000Z' },
      'claude@other': { capabilities: ['hooks'], pid: HOST, createdAt: '2026-11-04T00:00:00.000Z' },
    }), 'utf8');
    const ident = await bq.resolveSessionBusAddress({ provider: 'claude', repo: 'repo', execFn: fakeTree() });
    assert.equal(ident.via, 'registry-match');
    assert.equal(ident.address, 'claude@other#2', 'freshest same-pid row of the provider, any repo, with a discriminator');
    assert.equal(ident.pid, HOST);
  });
});
