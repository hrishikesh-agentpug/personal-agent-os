/**
 * Member gates (2026-11-23, item 3): POST /tasks/:id/reroute never files a
 * member's task into an operator topic. The REAL router over a real temp
 * ledger and registry; operator behavior is the byte-identical control.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createTask, getTask, openLedger, upsertTenant, __resetTenantRoleCacheForTests } from '../ledger.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-member-reroute';

const INBOX = '-1001234567890_1040';
const OPERATOR_AREA = '-1001234567890_2002';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'vi-member-reroute-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({ '-1001234567890': { 0: { name: 'General', description: '' }, 1040: { name: 'Inbox', description: '' }, 2002: { name: 'Errands', description: '' } } }),
    'utf8',
  );
  const config: VoiceInboxConfig = { port: 8787, inboxTopic: INBOX, sessionTtlHours: 168, pairingTtlMinutes: 10, minAudioBytes: 8192 };
  const deps: RouteDeps = {
    db, config, repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'), filesDir: join(dir, 'files'), pushStorageDir: join(dir, 'push-storage'),
  };
  const handle = createRouter(deps);
  const seed = (userId: number, name: string, role: 'operator' | 'member') => {
    const tenant = upsertTenant(db, { telegramUserId: userId, telegramChatId: userId, displayName: name });
    db.prepare(`UPDATE tenants SET role = ? WHERE tenant_id = ?`).run(role, tenant.tenant_id);
    __resetTenantRoleCacheForTests();
    const { token } = createSession(db, tenant.tenant_id, 168);
    const task = createTask(db, tenant.tenant_id, { source: 'text', requestText: 'a request' });
    return { auth: `Bearer ${token}`, tenantId: tenant.tenant_id, taskId: task.task_id };
  };
  const reroute = (auth: string, taskId: string, topic: string) => {
    const body = Buffer.from(JSON.stringify({ topic }), 'utf8');
    const req: ApiRequest = {
      method: 'POST', pathname: `/api/v1/tasks/${taskId}/reroute`, query: new URLSearchParams(),
      headers: { authorization: auth, 'content-type': 'application/json' }, body, remoteAddress: '203.0.113.9',
    };
    return handle(req);
  };
  return { dir, db, deps, seed, reroute, cleanup: () => { try { db.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); } };
}

describe('member gates item 3 - reroute never files a member into an operator topic', () => {
  it('RR1: a MEMBER reroute to an operator area is refused (403), the task is untouched and nothing is queued', async () => {
    const f = setup();
    try {
      const op = f.seed(1000000000, 'Operator', 'operator');
      const m = f.seed(1700000000001, 'Asha', 'member');
      void op;
      const res = await f.reroute(m.auth, m.taskId, OPERATOR_AREA);
      assert.equal(res.status, 403);
      // Re-anchored 2026-11-26 (WP-11 §3.9.6): a member's reroute targets are
      // her inbox lane AND her own registry rows — the 403 text follows.
      assert.deepEqual(res.body, { ok: false, error: 'this account can only move a request to its own topics' });
      assert.equal(getTask(f.db, m.tenantId, m.taskId)?.routed_to ?? null, null, 'her task was not routed anywhere');
      assert.equal(existsSync(f.deps.routeQueuePath), false, 'no route entry was written');
    } finally { f.cleanup(); }
  });

  it('member reroute into her OWN registry row lands (200) — X21 red-first', async () => {
    const f = setup();
    try {
      f.seed(1000000000, 'Operator', 'operator');
      const m = f.seed(1700000000001, 'Asha', 'member');
      writeFileSync(
        join(f.dir, 'telegram-topic-names.json'),
        JSON.stringify({
          '-1001234567890': { 1040: { name: 'Inbox', description: '' } },
          0: { 3001: { name: `Asha notes (${m.tenantId})`, description: 'her own area', tenant: m.tenantId } },
        }),
        'utf8',
      );
      const res = await f.reroute(m.auth, m.taskId, '0_3001');
      assert.equal(res.status, 200, 'her own row is a legal reroute target');
      assert.equal(getTask(f.db, m.tenantId, m.taskId)?.routed_to, '0_3001');
    } finally { f.cleanup(); }
  });

  it('member A cannot reroute into ANOTHER MEMBER\'s tenant-keyed row (403) — X21 mutant target', async () => {
    const f = setup();
    try {
      f.seed(1000000000, 'Operator', 'operator');
      const a = f.seed(1700000000001, 'Asha', 'member');
      const b = f.seed(1700000000002, 'Bao', 'member');
      writeFileSync(
        join(f.dir, 'telegram-topic-names.json'),
        JSON.stringify({
          '-1001234567890': { 1040: { name: 'Inbox', description: '' } },
          0: { 3002: { name: `Bao notes (${b.tenantId})`, tenant: b.tenantId } },
        }),
        'utf8',
      );
      const res = await f.reroute(a.auth, a.taskId, '0_3002');
      assert.equal(res.status, 403, 'a tenant-keyed row that is not hers is refused');
      assert.deepEqual(res.body, { ok: false, error: 'this account can only move a request to its own topics' });
      assert.equal(getTask(f.db, a.tenantId, a.taskId)?.routed_to ?? null, null);
    } finally { f.cleanup(); }
  });

  it('operator reroute into a member row is 400 unknown topic (§3.9.6) — X21 red-first', async () => {
    const f = setup();
    try {
      const op = f.seed(1000000000, 'Operator', 'operator');
      const m = f.seed(1700000000001, 'Asha', 'member');
      writeFileSync(
        join(f.dir, 'telegram-topic-names.json'),
        JSON.stringify({
          '-1001234567890': { 1040: { name: 'Inbox', description: '' } },
          0: { 3001: { name: `Asha notes (${m.tenantId})`, tenant: m.tenantId } },
        }),
        'utf8',
      );
      const res = await f.reroute(op.auth, op.taskId, '0_3001');
      assert.equal(res.status, 400, 'member rows are outside the operator validation set');
      assert.deepEqual(res.body, { ok: false, error: 'unknown topic: 0_3001' });
    } finally { f.cleanup(); }
  });

  it('RR2: a MEMBER may reroute to her own inbox lane', async () => {
    const f = setup();
    try {
      f.seed(1000000000, 'Operator', 'operator');
      const m = f.seed(1700000000001, 'Asha', 'member');
      const res = await f.reroute(m.auth, m.taskId, INBOX);
      assert.equal(res.status, 200);
      assert.equal(getTask(f.db, m.tenantId, m.taskId)?.routed_to, INBOX);
      const lines = readFileSync(f.deps.routeQueuePath, 'utf8').split('\n').filter(Boolean);
      assert.equal(lines.length, 1);
    } finally { f.cleanup(); }
  });

  it('RR3 control: the OPERATOR reroute to an area is unchanged', async () => {
    const f = setup();
    try {
      const op = f.seed(1000000000, 'Operator', 'operator');
      const res = await f.reroute(op.auth, op.taskId, OPERATOR_AREA);
      assert.equal(res.status, 200);
      assert.equal(getTask(f.db, op.tenantId, op.taskId)?.routed_to, OPERATOR_AREA);
    } finally { f.cleanup(); }
  });
});
