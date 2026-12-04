/**
 * W4 WP-4 hermetic E2E (telegram-optional-channel wave, spec §2 WP-4 arms a–e):
 * the commands endpoint proved end-to-end on REAL code — the real createRouter
 * (real session auth, dedup, rate window and audit file at an injected
 * commandAuditPath). The ONLY fakes are seams: a spawn stub emitting 'spawn'
 * via setImmediate (never a real `pa run` against the live tree) and temp dirs
 * for every path. The lane-claims log and the PA_ROUTING_* stamps are proved
 * in lane-executor-w4.test.ts (e, g, b).
 *
 *   a. POST {name:'commit'} → 200 started → audit line's ref_id IS the body's
 *      (the body↔audit join) → the fake spawn recorded ['run','commit'];
 *   b. a second POST with the same client_id → 409, spawn count still one;
 *   c. {'name':'rm'} → 404, spawn never called, audit 'unknown-command';
 *   d. the 7th distinct POST → 429, audit 'rate-limited';
 *   e. every audited line carries ref_id s-<12hex> and outcome ∈ the
 *      five-value enum — enumerate ALL lines across a–d;
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { openLedger, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';

// Same doctrine as routes.test.ts — pin the JWT secret so verifyJwt never
// touches the real ~/.pa/voice-inbox/jwt-secret.
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-commands-e2e';

const REF_ID_RE = /^s-[0-9a-f]{12}$/;
/** The closed audit vocabulary (spec §1.7 + the WP-1 deviation ruling). */
const AUDIT_OUTCOMES = new Set(['started', 'dedup-suppressed', 'rate-limited', 'unknown-command', 'spawn-failed']);

// --- router-side fixture (command-palette.test.ts idiom) ------------------------

interface SpawnCall {
  cmd: string;
  args: readonly string[];
  opts: SpawnOptions;
}

interface SpawnSpy {
  calls: SpawnCall[];
  fn: (cmd: string, args: readonly string[], opts: SpawnOptions) => ChildProcess;
}

function makeSpawnSpy(): SpawnSpy {
  const spy: SpawnSpy = {
    calls: [],
    fn: (cmd, args, opts) => {
      spy.calls.push({ cmd, args, opts });
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = () => {};
      setImmediate(() => child.emit('spawn'));
      return child as unknown as ChildProcess;
    },
  };
  return spy;
}

interface Fixture {
  dir: string;
  viDir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  spy: SpawnSpy;
  auditPath: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-e2e-'));
  const viDir = join(dir, 'voice-inbox');
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(join(dir, 'telegram-topic-names.json'), JSON.stringify({ '-1001234567890': { 1040: { name: 'Inbox' } } }), 'utf8');
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };
  const spy = makeSpawnSpy();
  const auditPath = join(viDir, 'logs', 'command-audit.jsonl');
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: dir,
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    pushStorageDir: join(dir, 'push-storage'),
    commandAuditPath: auditPath,
    commandSpawnFn: spy.fn as unknown as typeof nodeSpawn,
  };
  return {
    dir,
    viDir,
    db,
    deps,
    spy,
    auditPath,
    handle: createRouter(deps),
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Seed the spec-pinned tenant (telegramUserId 424242 ⇒ tenant_id 't-424242'). */
function seedSession(fx: Fixture): string {
  const tenant = upsertTenant(fx.db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const { token } = createSession(fx.db, tenant.tenant_id, 168);
  return `Bearer ${token}`;
}

function makeReq(method: string, path: string, opts: { auth?: string; json?: unknown; body?: Buffer } = {}): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (opts.auth) headers['authorization'] = opts.auth;
  let body = opts.body;
  if (opts.json !== undefined) {
    body = Buffer.from(JSON.stringify(opts.json), 'utf8');
    headers['content-type'] = 'application/json';
  }
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers,
    body: body ?? Buffer.alloc(0),
    remoteAddress: '203.0.113.9',
  };
}

function auditLines(fx: Fixture): Array<Record<string, unknown>> {
  if (!existsSync(fx.auditPath)) return [];
  return readFileSync(fx.auditPath, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

// --- arms a–e: the commands endpoint on the real router -------------------------

describe('W4 WP-4 e2e: /api/v1/commands on the real router (arms a–e)', () => {
  it('a–e: started/dedup/unknown/rate-limited round trip with body↔audit ref join and the outcome enum', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);

      // Arm a — full round trip: 200 started; the audit line carries the SAME
      // ref_id the body returned; the fake spawn recorded the verbatim shape.
      const a = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'commit', client_id: 'e2e-1' } }));
      assert.equal(a.status, 200);
      const aBody = a.body as Record<string, unknown>;
      assert.equal(aBody.ok, true);
      assert.equal(aBody.command, 'commit');
      assert.equal(aBody.status, 'started');
      assert.match(String(aBody.ref_id), REF_ID_RE);
      let lines = auditLines(fx);
      assert.equal(lines.length, 1, 'exactly one audit line after one accepted POST');
      const aLine = lines[0];
      assert.equal(aLine.outcome, 'started');
      assert.equal(aLine.ref_id, aBody.ref_id, 'body↔audit join: the file records the ref the client saw');
      assert.equal(aLine.command, 'commit');
      assert.equal(aLine.client_id, 'e2e-1');
      assert.equal(aLine.tenant, 't-424242');
      assert.equal(fx.spy.calls.length, 1);
      assert.equal(fx.spy.calls[0].cmd, 'pa');
      assert.deepEqual([...fx.spy.calls[0].args], ['run', 'commit']);
      assert.deepEqual(fx.spy.calls[0].opts, {
        cwd: fx.deps.repoRoot,
        detached: true,
        stdio: 'ignore',
        shell: true,
        windowsHide: true,
      });

      // Arm b — the relay-retry window: a second POST with the same client_id
      // is dedup-suppressed through the SAME router instance; spawn stays one.
      const b1 = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: 'e2e-2' } }));
      assert.equal(b1.status, 200);
      const b2 = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: 'e2e-2' } }));
      assert.equal(b2.status, 409);
      assert.deepEqual(b2.body, { ok: false, error: 'command already in flight' });
      assert.equal(fx.spy.calls.length, 2, 'the dedup-suppressed retry never spawns a second pa run');
      lines = auditLines(fx);
      const suppressed = lines.at(-1);
      assert.equal(suppressed?.outcome, 'dedup-suppressed');
      assert.match(String(suppressed?.ref_id), REF_ID_RE);

      // Arm c — an unallowlisted name: 404, spawn never called, audit records
      // the unknown-command decision (command-semantic log, not a success log).
      const c = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'rm', client_id: 'e2e-3' } }));
      assert.equal(c.status, 404);
      assert.deepEqual(c.body, { ok: false, error: 'unknown command' });
      assert.equal(fx.spy.calls.length, 2);
      lines = auditLines(fx);
      assert.equal(lines.at(-1)?.outcome, 'unknown-command');
      assert.equal(lines.at(-1)?.command, 'rm');

      // Arm d — the per-tenant window: 2 accepted so far (a, b1); four more
      // distinct ids reach the cap of 6; the 7th spender is 429 + audited.
      for (const cid of ['e2e-4', 'e2e-5', 'e2e-6', 'e2e-7']) {
        const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: cid } }));
        assert.equal(res.status, 200, cid);
      }
      const d = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: 'e2e-8' } }));
      assert.equal(d.status, 429);
      assert.deepEqual(d.body, { ok: false, error: 'rate limited' });
      assert.equal(fx.spy.calls.length, 6, 'exactly six accepted POSTs spawned');
      lines = auditLines(fx);
      assert.equal(lines.at(-1)?.outcome, 'rate-limited');
      assert.equal(lines.at(-1)?.client_id, 'e2e-8');

      // Arm e — the file at the injected commandAuditPath carries every audited
      // POST across a–d: 9 lines, each with a valid ref_id and an outcome inside
      // the closed five-value enum (subset assertion per spec).
      assert.ok(existsSync(fx.auditPath), 'the audit file exists at the injected path');
      assert.equal(lines.length, 9, JSON.stringify(lines));
      const outcomes = new Set<string>();
      for (const l of lines) {
        assert.match(String(l.ref_id), REF_ID_RE, `every audited line carries ref_id s-<12hex>: ${JSON.stringify(l)}`);
        assert.ok(AUDIT_OUTCOMES.has(String(l.outcome)), `outcome ⊆ the five-value enum: ${String(l.outcome)}`);
        assert.equal(l.tenant, 't-424242');
        assert.equal(typeof l.ts, 'string');
        assert.ok(!Number.isNaN(Date.parse(String(l.ts))));
        outcomes.add(String(l.outcome));
      }
      assert.deepEqual(
        [...outcomes].sort(),
        ['dedup-suppressed', 'rate-limited', 'started', 'unknown-command'],
        'all four exercised outcomes landed (spawn-failed needs no real fork here)',
      );
    } finally {
      fx.cleanup();
    }
  });
});
