import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteDb } from '../src/lib/sqlite-driver.js';
import { dispatchWebPushToAll, saveSubscription } from '../src/lib/web-push.js';
import { fireWebPush } from '../src/lib/attention.js';
import crypto from 'node:crypto';

function sub(endpoint: string, extra: Record<string, unknown> = {}) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
    ...extra,
  } as any;
}

describe('operator push never fans out to member subscriptions (fence)', () => {
  let dir: string;
  let ledger: string;
  let hits: string[];
  let after_restore: (() => void) | undefined;
  const fetchFn = (async (url: string) => { hits.push(String(url)); return { ok: true, status: 201 }; }) as any;

  function mkLedger(tenants: Array<[string, string, string]>) {
    const db = openSqliteDb(ledger);
    db.exec('CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL, created_at TEXT NOT NULL)');
    const ins = db.prepare('INSERT INTO tenants VALUES (?,?,?)');
    for (const t of tenants) ins.run(...t);
    db.close();
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pa-wp-tenant-'));
    ledger = join(dir, 'ledger.sqlite');
    hits = [];
  });
  afterEach(async () => { after_restore?.(); after_restore = undefined; await rm(dir, { recursive: true, force: true }); });

  it('delivers to operator tenants and predating legacy rows, never a member or post-member legacy row', async () => {
    mkLedger([['t-op', 'operator', '2026-01-01T00:00:00Z'], ['t-mem', 'member', '2026-06-01T00:00:00Z']]);
    saveSubscription(sub('https://push.example/op', { tenantId: 't-op' }), dir);
    saveSubscription(sub('https://push.example/mem', { tenantId: 't-mem' }), dir);
    saveSubscription(sub('https://push.example/legacy-old', { createdAt: '2026-02-01T00:00:00Z' }), dir);
    saveSubscription(sub('https://push.example/legacy-new', { createdAt: '2026-07-01T00:00:00Z' }), dir);
    saveSubscription(sub('https://push.example/unknown-tenant', { tenantId: 't-ghost' }), dir);
    const res = await dispatchWebPushToAll('S', 'B', { storageDir: dir, fetchFn, ledgerPath: ledger });
    assert.deepEqual(hits.sort(), ['https://push.example/legacy-old', 'https://push.example/op']);
    assert.equal(res.sent, 2);
  });

  it('attention fireWebPush (the real caller) is fenced via the live ledger path', async () => {
    const { mkdirSync } = await import('node:fs');
    const { paHome } = await import('../src/paths.js');
    // Never touch a real ledger: pin PA_HOME to this test's temp dir for the case.
    const savedHome = process.env.PA_HOME;
    process.env.PA_HOME = dir;
    after_restore = () => { if (savedHome === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = savedHome; };
    mkdirSync(join(paHome(), 'voice-inbox'), { recursive: true });
    ledger = join(paHome(), 'voice-inbox', 'ledger.sqlite');
    const { rmSync } = await import('node:fs');
    assert.ok(ledger.startsWith(dir), 'ledger path must be inside the temp dir');
    mkLedger([['t-op', 'operator', '2026-01-01T00:00:00Z'], ['t-mem', 'member', '2026-06-01T00:00:00Z']]);
    saveSubscription(sub('https://push.example/op', { tenantId: 't-op' }), dir);
    saveSubscription(sub('https://push.example/mem', { tenantId: 't-mem' }), dir);
    const saved = process.env.PA_NOTIFY_DISABLED;
    delete process.env.PA_NOTIFY_DISABLED;
    let r;
    try {
      r = await fireWebPush('S', 'B', { storageDir: dir, fetchFn } as any);
    } finally {
      if (saved !== undefined) process.env.PA_NOTIFY_DISABLED = saved;
      rmSync(ledger, { force: true });
    }
    assert.deepEqual(hits, ['https://push.example/op']);
    assert.equal(r.sent, 1);
  });

  it('legacy rows without usable timestamps are excluded once a member exists', async () => {
    mkLedger([['t-mem', 'member', '2026-06-01T00:00:00Z']]);
    saveSubscription(sub('https://push.example/legacy', {}), dir);
    const s = JSON.parse(await (await import('node:fs/promises')).readFile(join(dir, 'push-subscriptions.json'), 'utf8'));
    delete s[0].createdAt;
    await (await import('node:fs/promises')).writeFile(join(dir, 'push-subscriptions.json'), JSON.stringify(s));
    const res = await dispatchWebPushToAll('S', 'B', { storageDir: dir, fetchFn, ledgerPath: ledger });
    assert.equal(hits.length, 0);
    assert.equal(res.sent, 0);
  });

  it('with no members at all legacy rows still receive (operator behavior unchanged)', async () => {
    mkLedger([['t-op', 'operator', '2026-01-01T00:00:00Z']]);
    saveSubscription(sub('https://push.example/legacy'), dir);
    await dispatchWebPushToAll('S', 'B', { storageDir: dir, fetchFn, ledgerPath: ledger });
    assert.deepEqual(hits, ['https://push.example/legacy']);
  });

  it('tenantId option reaches a member with her own pushes only', async () => {
    mkLedger([['t-op', 'operator', '2026-01-01T00:00:00Z'], ['t-mem', 'member', '2026-06-01T00:00:00Z']]);
    saveSubscription(sub('https://push.example/op', { tenantId: 't-op' }), dir);
    saveSubscription(sub('https://push.example/mem', { tenantId: 't-mem' }), dir);
    await dispatchWebPushToAll('S', 'B', { storageDir: dir, fetchFn, ledgerPath: ledger, tenantId: 't-mem' });
    assert.deepEqual(hits, ['https://push.example/mem']);
  });

  it('missing ledger excludes tenant-tagged rows (role unverifiable) but keeps untagged rows', async () => {
    saveSubscription(sub('https://push.example/tagged', { tenantId: 't-mem' }), dir);
    saveSubscription(sub('https://push.example/untagged'), dir);
    const res = await dispatchWebPushToAll('S', 'B', { storageDir: dir, fetchFn, ledgerPath: join(dir, 'absent.sqlite') });
    assert.deepEqual(hits, ['https://push.example/untagged']);
    assert.equal(res.sent, 1);
  });

  it('unreadable ledger fails closed to nobody', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(ledger, 'not a sqlite db');
    saveSubscription(sub('https://push.example/op', { tenantId: 't-op' }), dir);
    const res = await dispatchWebPushToAll('S', 'B', { storageDir: dir, fetchFn, ledgerPath: ledger });
    assert.equal(hits.length, 0);
    assert.equal(res.sent, 0);
  });
});
