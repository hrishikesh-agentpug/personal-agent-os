// Operational switch kept on purpose (operator 2026-12-01): PA_AUTH_AUTO_RELOGIN. Only rollout safety switches are retired.
/**
 * Evergreen sign-in card — tap-time link resolution
 * (`pa/src/lib/auth/link-refresh.ts`, 2026-09-28 spec).
 *
 * The card on the phone outlives the OAuth URL printed on it, and a
 * re-drive replaces the login child the URL's PKCE verifier is bound to.
 * These tests drive the REAL consumer — `refreshAuthLink` →
 * `broker-api.updateRequestAuthUrl` → the ledger row's `params_json` — over
 * a real sqlite ledger and real broker rows in a temp `PA_HOME`, with only
 * the run-state file and the spawn injected. No fixture stands in for the
 * ledger write, because the ledger write IS the product here: a producer
 * test asserting its own fields and a consumer test building its own
 * fixtures both stay green while this contract is broken.
 *
 * CAN-FAIL (2026-09-28 `projects/voice-inbox/CLAUDE.md` technique): a check
 * never seen to fail is a certificate, not a check. Two gates were proven
 * able to fail by neutering the condition in the CONSUMER with a runtime
 * `const NEUTER = true` toggle, re-running, and watching the named tests go
 * red before restoring. The test file itself never changes.
 *   - the `pending` flip (broker-api.ts, `status = NEUTER ? 'expired' : 'pending'`):
 *     15 tests → 13 pass / 2 fail — "a live run's https auth_url is rotated
 *     into the card" and "updateRequestAuthUrl flips an expired card back
 *     to pending".
 *   - the tenant check (link-refresh.ts, `if (!NEUTER && opts.tenantId !== …)`):
 *     15 tests → 14 pass / 1 fail — "another tenant's card is
 *     indistinguishable from a missing one".
 *   - the AI-396 store revive (`store.markPending`, called from
 *     `broker-api.updateRequestAuthUrl`): the two new tests were written
 *     first and FAILED on the unfixed build — 30 tests → 28 pass / 2 fail,
 *     both on the broker row's status (`got expired`, expected `pending`).
 *     The consequence arm of the first one was proved separately by forcing
 *     the store row back to `expired` at that point in the test: 30 → 29 pass
 *     / 1 fail with `a SECOND login spawned … {"spawned":true,"pid":4242}` —
 *     i.e. the real `maybeAutoRelogin` really does start a second sign-in run
 *     against a card the operator is re-linking. Reverted; the file is green.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { refreshAuthLink } from '../src/lib/auth/link-refresh.js';
import {
  closeRequest,
  updateRequestAuthUrl,
  waitRequest,
  mintRequest,
  type BrokerDeps,
} from '../src/lib/auth/broker-api.js';
import { runRelogin, type ReloginChild, type ReloginIO } from '../src/lib/auth/relogin-driver.js';
import { maybeAutoRelogin } from '../src/lib/auth/auto-relogin.js';
import {
  acquireRun,
  publishRunLink,
  readRunState,
  RUN_MAX_AGE_MS,
  type RunSnapshotFn,
  type RunState,
} from '../src/lib/auth/relogin-run-state.js';
import { readRow, writeRow, type AuthRequestRow } from '../src/lib/auth/store.js';

/* ------------------------- fake voice-inbox ledger ----------------------- */

function openFakeLedger(path: string): any {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (tenant_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      state TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      routed_to TEXT,
      worker_resource TEXT
    );
    CREATE TABLE IF NOT EXISTS input_requests (
      request_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      prompt TEXT NOT NULL,
      params_json TEXT NOT NULL,
      status TEXT NOT NULL,
      answer_pointer TEXT,
      created_at TEXT NOT NULL,
      answered_at TEXT
    );
  `);
  return db;
}

function getInputRequest(db: any, tenantId: string, taskId: string, requestId: string): any {
  return db
    .prepare('SELECT * FROM input_requests WHERE request_id = ? AND task_id = ? AND tenant_id = ?')
    .get(requestId, taskId, tenantId);
}

/** File-backed ledger: every call opens and closes its OWN connection,
 *  exactly as production does (an in-memory db drops its data on the first
 *  close, and `openModulesAndDb` closes in a `finally`). */
let ledgerFile: string;

let mintTaskSeq = 0;
let mintRequestSeq = 0;

/** The `mintRequest` half of the fake ledger (2026-09-30, spec WP5) — real
 *  rows, real `createTask`/`createInputRequest` writes, so the broker's own
 *  mint path (and its notify gate) can be driven instead of only inferred
 *  from a fake io's recorded input. */
function fakeLedgerModules() {
  return {
    ledger: {
      openLedger: (p: string) => openFakeLedger(p),
      getInputRequest,
      createTask(db: any, tenantId: string, opts: { conversationId?: string }) {
        const taskId = `vi-mint${String(++mintTaskSeq).padStart(4, '0')}`;
        const conversationId = opts.conversationId ?? `cv-${taskId}`;
        db.prepare('INSERT OR IGNORE INTO tenants (tenant_id) VALUES (?)').run(tenantId);
        db.prepare('INSERT INTO tasks (task_id, tenant_id, state, conversation_id) VALUES (?,?,?,?)').run(
          taskId,
          tenantId,
          'running',
          conversationId
        );
        return { task_id: taskId, conversation_id: conversationId };
      },
      transitionTask() {},
      createInputRequest(db: any, tenantId: string, taskId: string, opts: any) {
        const requestId = `ir-mint${String(++mintRequestSeq).padStart(4, '0')}`;
        const params = JSON.stringify(opts.params ?? {});
        db.prepare(
          "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at) VALUES (?,?,?,?,?,?,?,?)"
        ).run(requestId, taskId, tenantId, opts.kind, opts.prompt, params, 'pending', new Date().toISOString());
        return { request: { request_id: requestId, params_json: params, created_at: new Date().toISOString() } };
      },
    },
    config: { ledgerPath: () => ledgerFile },
    bridgeWriter: {},
    answerResume: {},
  } as any;
}

function testDeps(): BrokerDeps {
  return {
    repoRootFn: async () => '/fake/repo',
    loadVoiceInboxModules: async () => fakeLedgerModules(),
  };
}

/** Direct read of the real ledger row — the artifact the phone renders. */
function readLedgerRow(requestId: string): any {
  const db = openFakeLedger(ledgerFile);
  try {
    return db.prepare('SELECT * FROM input_requests WHERE request_id = ?').get(requestId);
  } finally {
    db.close();
  }
}

let requestCounter = 0;

/** Mint a broker row AND its ledger row, both real, under the temp PA_HOME. */
function seedCard(opts: {
  tenantId?: string;
  provider?: string;
  status?: string;
  params?: Record<string, unknown>;
  expiresAt?: string;
} = {}): { requestId: string; taskId: string; tenantId: string } {
  const tenantId = opts.tenantId ?? 't-tenant01';
  const provider = opts.provider ?? 'agy';
  const taskId = `vi-task${String(++requestCounter).padStart(6, '0')}`;
  const requestId = `ir-link${String(requestCounter).padStart(6, '0')}`;
  const db = openFakeLedger(ledgerFile);
  try {
    db.prepare('INSERT OR IGNORE INTO tenants (tenant_id) VALUES (?)').run(tenantId);
    db.prepare('INSERT INTO tasks (task_id, tenant_id, state, conversation_id) VALUES (?,?,?,?)').run(
      taskId,
      tenantId,
      'awaiting_input',
      `cv-${taskId}`
    );
    db.prepare(
      "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at) VALUES (?,?,?,?,?,?,?,?)"
    ).run(
      requestId,
      taskId,
      tenantId,
      'secret',
      'Re-login needed for agy.',
      JSON.stringify(opts.params ?? {}),
      opts.status ?? 'pending',
      new Date().toISOString()
    );
  } finally {
    db.close();
  }
  const row: AuthRequestRow = {
    request_id: requestId,
    task_id: taskId,
    tenant_id: tenantId,
    shape: 'S3',
    provider,
    kind: 'secret',
    status: 'pending',
    created_at: new Date().toISOString(),
    expires_at: opts.expiresAt ?? new Date(Date.now() + 900_000).toISOString(),
    state: null,
    code_verifier: null,
    redirect_uri: null,
    auth_id: null,
    answer_pointer: null,
    delivered_at: null,
  };
  writeRow(row);
  return { requestId, taskId, tenantId };
}

/** Run-state reader reporting `active[provider]` exactly as given.
 *  `process.pid` keeps `isRunLive` true with no injected liveness seam. */
function fakeRunState(active: RunState['active']): () => Promise<RunState> {
  return async () => ({ active, runs: [] });
}

/** A self-reliving snapshot (2026-09-30, spec WP2/WP5): a record whose pid is
 *  THIS test process now goes through the REAL `verifyRunLive`, whose
 *  second stage cross-checks the process tree. `process.pid` in the real
 *  snapshot carries the `node --test …` cmdline, which is not a
 *  `pa auth relogin` child — so an un-injected `liveRun()` reads as a reused
 *  pid and every "live" case would fall to `starting`. This is the same
 *  pattern `auth-run-state.test.ts` uses. */
function selfReliveSnap(): RunSnapshotFn {
  return async () => new Map([[process.pid, { parentPid: 0, cmdline: 'node pa.js auth relogin --provider agy' }]]);
}

const LIVE_URL = 'https://accounts.google.com/o/oauth2/auth?state=ROTATED-1&client_id=1';
const ROTATED_AT = '2026-09-29T00:00:00.000Z';

function liveRun(overrides: Partial<RunState['active'][string]> = {}): RunState['active'][string] {
  return {
    provider: 'agy',
    pid: process.pid,
    source: 'manual',
    started_at: new Date().toISOString(),
    auth_url: LIVE_URL,
    link_rotated_at: ROTATED_AT,
    ...overrides,
  };
}

let dir: string;

describe('evergreen sign-in card — tap-time link refresh', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
    mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
    ledgerFile = join(dir, 'voice-inbox', 'ledger.sqlite');
    requestCounter = 0;
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it("a live run's https auth_url is rotated into the card and reported as refreshed", async () => {
    const { requestId, taskId } = seedCard({ provider: 'agy' });
    const res = await refreshAuthLink(
      requestId,
      {
        readRunState: fakeRunState({ agy: liveRun() }),
        snapshotFn: selfReliveSnap(),
        spawnAutoRelogin: async () => {
          throw new Error('a live run must never trigger a spawn');
        },
      },
      testDeps()
    );

    assert.deepEqual(res, { ok: true, status: 'refreshed', url: LIVE_URL, rotatedAt: ROTATED_AT });

    // The REAL consumer over the REAL producer: the ledger row the phone
    // renders must carry the exact URL and must still be pending.
    const row = readLedgerRow(requestId);
    assert.equal(row.task_id, taskId);
    assert.equal(JSON.parse(row.params_json).auth_url, LIVE_URL);
    assert.equal(JSON.parse(row.params_json).provider, 'agy', 'a provider-less card gets its button label filled');
    assert.equal(row.status, 'pending');

    // The broker row's window moved out — a re-linked card is not expired
    // on the phone seconds later (S3 default is 3600 s, seeded window 900 s).
    const broker = readRow(requestId);
    assert.ok(broker);
    assert.ok(
      Date.parse(broker.expires_at) > Date.now() + 3_000_000,
      `expires_at was extended, got ${broker.expires_at}`
    );
  });

  it("a live run whose auth_url is absent answers 'starting' without respawning", async () => {
    const { requestId } = seedCard({ provider: 'agy' });
    const spawns: string[] = [];
    const res = await refreshAuthLink(
      requestId,
      {
        readRunState: fakeRunState({ agy: liveRun({ auth_url: undefined, link_rotated_at: undefined }) }),
        snapshotFn: selfReliveSnap(),
        spawnAutoRelogin: async (p) => {
          spawns.push(p);
          return true;
        },
      },
      testDeps()
    );
    assert.deepEqual(res, { ok: true, status: 'starting' });
    // The re-drive gap (deviation D2): the driver un-published the previous
    // child's link and is mid-spawn. A SECOND run would fight the live one
    // for the credential-family slot and hand the operator two cards — so
    // this arm answers `starting` and never spawns.
    assert.deepEqual(spawns, [], "a live run's own next iteration is the only thing that may start anything");
    assert.equal(readLedgerRow(requestId).status, 'pending', 'a starting card is not touched');
  });

  it('a non-https auth_url is refused — the card is never handed a junk link', async () => {
    const { requestId } = seedCard({ provider: 'agy' });
    let spawns = 0;
    const res = await refreshAuthLink(
      requestId,
      {
        readRunState: fakeRunState({ agy: liveRun({ auth_url: 'javascript:alert(1)' }) }),
        snapshotFn: selfReliveSnap(),
        spawnAutoRelogin: async () => {
          spawns++;
          return true;
        },
      },
      testDeps()
    );
    assert.deepEqual(res, { ok: true, status: 'starting' });
    assert.equal(spawns, 0, 'a live run holding junk is still a live run — the re-drive publishes shortly');
    assert.equal(JSON.parse(readLedgerRow(requestId).params_json).auth_url, undefined, 'junk link never written');
  });

  it('a live run whose holder pid was REUSED never serves the URL and respawns', async () => {
    // AI-380: `isAlive` says the pid is up, the record is young — but the
    // process behind that pid is a `svchost.exe` that inherited the number.
    // Serving this record's URL would hand the operator a link nobody can
    // redeem; `verifyRunLive`'s cmdline arm is what turns that into a respawn.
    const { requestId } = seedCard({ provider: 'agy' });
    const spawns: string[] = [];
    const res = await refreshAuthLink(
      requestId,
      {
        readRunState: fakeRunState({ agy: liveRun({ pid: 7_000_001 }) }),
        isAlive: () => true,
        snapshotFn: async () => new Map([[7_000_001, { parentPid: 0, cmdline: 'svchost.exe' }]]),
        spawnAutoRelogin: async (p) => {
          spawns.push(p);
          return true;
        },
      },
      testDeps()
    );
    assert.deepEqual(res, { ok: true, status: 'starting' });
    assert.deepEqual(spawns, ['agy'], "a reused pid must not hold the slot — the card's own provider restarts");
    assert.equal(
      JSON.parse(readLedgerRow(requestId).params_json).auth_url,
      undefined,
      "the dead run's link never reaches the card"
    );
  });

  it("a DEAD run never hands over its URL — a dead child's link is unredeemable", async () => {
    for (const [label, rec] of [
      ['stale age', liveRun({ started_at: new Date(Date.now() - RUN_MAX_AGE_MS - 60_000).toISOString() })],
      ['dead pid', liveRun({ pid: 0x7ffffffe })],
    ] as const) {
      const { requestId } = seedCard({ provider: 'agy' });
      let spawns = 0;
      const res = await refreshAuthLink(
        requestId,
        {
          readRunState: fakeRunState({ agy: rec }),
          spawnAutoRelogin: async () => {
            spawns++;
            return true;
          },
        },
        testDeps()
      );
      assert.deepEqual(res, { ok: true, status: 'starting' }, `${label} run must not be tapped for its link`);
      assert.equal(spawns, 1);
      assert.equal(JSON.parse(readLedgerRow(requestId).params_json).auth_url, undefined, `${label}: nothing written`);
    }
  });

  it('a spawn that resolves false degrades to spawn-failed', async () => {
    const { requestId } = seedCard({ provider: 'agy' });
    const res = await refreshAuthLink(
      requestId,
      { readRunState: fakeRunState({}), spawnAutoRelogin: async () => false },
      testDeps()
    );
    assert.deepEqual(res, {
      ok: false,
      status: 'spawn-failed',
      detail: 'no live sign-in run and no way to start one',
    });
  });

  it('no spawnAutoRelogin at all is spawn-failed, not a throw', async () => {
    const { requestId } = seedCard({ provider: 'agy' });
    const res = await refreshAuthLink(requestId, { readRunState: fakeRunState({}) }, testDeps());
    assert.equal(res.ok, false);
    assert.equal(res.status, 'spawn-failed');
  });

  it('an unknown request id is unknown-request and never spawns', async () => {
    let spawns = 0;
    const res = await refreshAuthLink(
      'ir-nosuchcard',
      {
        readRunState: fakeRunState({}),
        spawnAutoRelogin: async () => {
          spawns++;
          return true;
        },
      },
      testDeps()
    );
    assert.deepEqual(res, { ok: false, status: 'unknown-request', detail: 'unknown request' });
    assert.equal(spawns, 0, 'an unknown card must not be able to start work');
  });

  it("another tenant's card is indistinguishable from a missing one, and never spawns", async () => {
    const { requestId } = seedCard({ tenantId: 't-tenant01', provider: 'agy' });
    let spawns = 0;
    const res = await refreshAuthLink(
      requestId,
      {
        tenantId: 't-tenant02',
        readRunState: fakeRunState({}),
        spawnAutoRelogin: async () => {
          spawns++;
          return true;
        },
      },
      testDeps()
    );
    assert.deepEqual(res, { ok: false, status: 'unknown-request', detail: 'unknown request' });
    assert.equal(spawns, 0);
    assert.equal(readLedgerRow(requestId).status, 'pending', 'another tenant cannot even re-link the card');
  });

  it('an already-answered card is reported answered and is never resurrected', async () => {
    const { requestId } = seedCard({ provider: 'agy', status: 'answered' });
    const res = await refreshAuthLink(
      requestId,
      {
        readRunState: fakeRunState({ agy: liveRun() }),
        snapshotFn: selfReliveSnap(),
        spawnAutoRelogin: async () => {
          throw new Error('a resolved card must not start a run');
        },
      },
      testDeps()
    );
    assert.deepEqual(res, { ok: true, status: 'answered' });
    const row = readLedgerRow(requestId);
    assert.equal(row.status, 'answered', 'an answered consent is history');
    assert.equal(JSON.parse(row.params_json).auth_url, undefined, 'and its params are left alone');
  });

  it('updateRequestAuthUrl flips an expired card back to pending and bumps expires_at', async () => {
    const { requestId } = seedCard({ provider: 'agy', status: 'expired' });
    const stale = new Date(Date.now() - 60_000).toISOString();
    writeRow({ ...(readRow(requestId) as AuthRequestRow), expires_at: stale });

    const res = await updateRequestAuthUrl(requestId, LIVE_URL, { expiresSeconds: 3600 }, testDeps());

    assert.deepEqual(res, { requestId, provider: 'agy', status: 'pending', changed: true });
    const row = readLedgerRow(requestId);
    assert.equal(row.status, 'pending', 'the dead link is replaced, so the card revives');
    assert.equal(JSON.parse(row.params_json).auth_url, LIVE_URL);
    const broker = readRow(requestId);
    assert.ok(broker);
    assert.ok(
      Date.parse(broker.expires_at) > Date.now() + 3_000_000,
      `the window moved out from the stale value ${stale}`
    );
  });

  it('updateRequestAuthUrl throws the waitRequest message shape for an unknown card', async () => {
    await assert.rejects(
      () => updateRequestAuthUrl('ir-nosuchcard', LIVE_URL, {}, testDeps()),
      /pa auth: unknown request ir-nosuchcard/
    );
  });

  /* ================= AI-396: the STORE row must revive too ================ */
  /**
   * `closeRequest` moves BOTH stores terminal (2026-09-30 relogin churn fix),
   * and `updateRequestAuthUrl` revives only the LEDGER row — the STORE row kept
   * saying `expired`. The auto-relogin live-request gate reads the STORE rows
   * (`pendingRequests` defaults to `listRows()`), so a card the operator is
   * actively re-linking was invisible to it and a SECOND login could spawn on
   * top of the live one. `refreshAuthLink` requiring `isRunLive(rec)` was the
   * only thing keeping the hole closed.
   *
   * The shape is the real one: the REAL `closeRequest` over a real ledger row,
   * then the REAL `refreshAuthLink` tap, then the REAL `maybeAutoRelogin` with
   * its OWN `listRows()` default — the gate reads the same store rows this
   * test writes, so the field assertion and the spawn decision cannot drift.
   */
  it('a tap-revived card is live in the STORE too — the auto-relogin dedup sees it', async () => {
    const { requestId } = seedCard({ provider: 'agy' });
    // The 2026-09-30 close: ledger AND store row go terminal together. This is
    // the state a card with a dead link is actually left in.
    await closeRequest(requestId, 'expired', testDeps());
    assert.equal(readLedgerRow(requestId).status, 'expired');
    assert.equal(readRow(requestId)?.status, 'expired', 'the close moved the store row too');

    const res = await refreshAuthLink(
      requestId,
      {
        readRunState: fakeRunState({ agy: liveRun() }),
        snapshotFn: selfReliveSnap(),
        spawnAutoRelogin: async () => {
          throw new Error('a live run must never trigger a spawn');
        },
      },
      testDeps()
    );
    assert.deepEqual(res, { ok: true, status: 'refreshed', url: LIVE_URL, rotatedAt: ROTATED_AT });

    assert.equal(readLedgerRow(requestId).status, 'pending', 'the card the phone renders is live again');
    assert.equal(JSON.parse(readLedgerRow(requestId).params_json).auth_url, LIVE_URL);
    const broker = readRow(requestId);
    assert.ok(broker);
    assert.equal(
      broker.status,
      'pending',
      `the STORE row must mirror the revived ledger row — it is what the dedup reads, got ${broker.status}`
    );
    assert.ok(
      Date.parse(broker.expires_at) > Date.now() + 3_000_000,
      `and the window moved out, got ${broker.expires_at}`
    );

    // The consequence, driven through the real spawner with its REAL row read:
    // a live card on the phone must decline a second auto-relogin.
    const spawns: string[][] = [];
    const verdict = await maybeAutoRelogin('agy', {
      env: { PA_AUTH_AUTO_RELOGIN: '1' },
      hour: () => 12, // outside the operator's quiet window
      now: () => Date.now(),
      credProbe: () => 'stale',
      readState: async () => ({ active: {}, runs: [] }),
      isAlive: () => false,
      spawnFn: (_argv0, argv) => {
        spawns.push(argv);
        return { pid: 4242, unref: () => {} };
      },
      repoRootFn: async () => '/fake/repo',
    });
    if (verdict.spawned) {
      throw new Error(`a SECOND login spawned onto a card the operator is using: ${JSON.stringify(verdict)}`);
    }
    assert.equal(verdict.reason, 'live-request', 'the dedup sees the revived card');
    assert.deepEqual(spawns, [], 'nothing spawned');
  });

  it('the store row revives with no window bump too — the flip is not the expiry', async () => {
    const { requestId } = seedCard({ provider: 'agy' });
    await closeRequest(requestId, 'expired', testDeps());
    const before = readRow(requestId);
    assert.equal(before?.status, 'expired');

    // No `expiresSeconds` at all: the ledger row still revives, so the store
    // row must too — coupling the flip to the window would leave the dedup
    // blind on every caller that omits the option.
    const res = await updateRequestAuthUrl(requestId, LIVE_URL, {}, testDeps());
    assert.equal(res.changed, true);
    assert.equal(readLedgerRow(requestId).status, 'pending');
    const after = readRow(requestId);
    assert.equal(after?.status, 'pending', 'store row revived without an expiry request');
    assert.equal(after?.expires_at, before?.expires_at, 'and the window is untouched — touchExpiry semantics kept');
  });

  it('publishRunLink is a no-op when the holder pid differs', async () => {
    await acquireRun('agy', { pid: 424242, source: 'manual' });
    await publishRunLink('agy', 515151, 'https://example.com/foreign');
    let state = await readRunState();
    assert.equal(state.active['agy']?.auth_url, undefined, 'a foreign pid never writes a link');
    assert.equal(state.active['agy']?.link_rotated_at, undefined);
    assert.equal(state.active['agy']?.pid, 424242, 'and never replaces the holder record');

    // The holder's own pid DOES publish — otherwise the no-op proves nothing.
    await publishRunLink('agy', 424242, 'https://example.com/mine');
    state = await readRunState();
    assert.equal(state.active['agy']?.auth_url, 'https://example.com/mine');
    assert.ok(typeof state.active['agy']?.link_rotated_at === 'string');
  });
});

/* ============== the broker's own mint, and its notify gate (D1) =========== */
/**
 * `mintRequest` has paged the operator per mint since it landed; the driver
 * now passes `notify: false` on every mint so its OWN once-per-run push is
 * the only one. The other half of that contract is proven here rather than
 * inferred: the REAL `broker-api.mintRequest`, over a real ledger row in a
 * temp `PA_HOME`, with the notify seam captured. Without this the gate is an
 * unread field on an input object.
 */
describe('mintRequest — the notify gate is the D1 suppression, not a no-op', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
    mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
    ledgerFile = join(dir, 'voice-inbox', 'ledger.sqlite');
    requestCounter = 0;
    mintTaskSeq = 0;
    mintRequestSeq = 0;
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it("notify:false mints the identical card and fires nothing, while an absent flag still pushes", async () => {
    const notified: { subject: string; body: string; opts?: Record<string, unknown> }[] = [];
    const deps: BrokerDeps = {
      ...testDeps(),
      notifyFn: async (subject, body, opts) => {
        notified.push({ subject, body, opts: opts as Record<string, unknown> });
        return { ok: true };
      },
    };
    const url = 'https://accounts.google.com/o/oauth2/auth?client_id=abc';

    const loud = await mintRequest(
      { shape: 'S3', provider: 'agy', prompt: 'Re-login needed for agy.', url, tenantId: 't-tenant01' },
      deps
    );
    assert.equal(notified.length, 1, 'an absent flag keeps today\u2019s per-mint push (pa auth request unchanged)');
    assert.equal(notified[0].subject, 'Authorization needed — agy');
    assert.equal(notified[0].opts?.quiet, true, 'the broker push is already stdout-safe');
    assert.equal(notified[0].opts?.pwaCard, false);
    assert.equal(notified[0].opts?.pushUrl, './#c=' + loud.conversationId, 'the tap deep-links the card\u2019s conversation');
    const loudParams = JSON.parse(readLedgerRow(loud.requestId).params_json);
    assert.equal(loudParams.auth_url, url);

    const quiet = await mintRequest(
      { shape: 'S3', provider: 'agy', prompt: 'Re-login needed for agy.', url, tenantId: 't-tenant01', notify: false },
      deps
    );
    assert.equal(notified.length, 1, 'notify:false must fire NO push — the driver owns that leg');
    // Not a suppressed mint: the card itself is identical, so the driver's
    // suppression cannot have cost the operator a card.
    const quietRow = readLedgerRow(quiet.requestId);
    const quietParams = JSON.parse(quietRow.params_json);
    assert.equal(quietParams.auth_url, url);
    assert.equal(quietParams.provider, 'agy');
    assert.equal(quietParams.signin, true);
    assert.equal(quietRow.status, 'pending');

    await mintRequest(
      { shape: 'S3', provider: 'agy', prompt: 'Re-login needed for agy.', tenantId: 't-tenant01', notify: true },
      deps
    );
    assert.equal(notified.length, 2, 'and only an explicit false suppresses — the gate is not inverted');
  });
});

/* ===================== the driver's evergreen re-drive ==================== */
/**
 * The other half of the incident: the driver's re-drive loop used to mint a
 * NEW card per iteration, which is how 29 of 30 agy cards ended up as bare
 * "This question expired." rows with their links stripped. These drive the
 * REAL driver over a REAL `refreshAuthLink`-compatible rotation — the fake
 * io's `updateRequestAuthUrl` is the one production method whose
 * implementation is proven above against a real ledger.
 *
 * `auth-relogin.test.ts`'s fake pins the OTHER arm (a card that refuses
 * rotation falls back to a fresh mint); this file pins the rotation itself.
 */

interface ScriptedChild extends ReloginChild {
  stdinWrites: string[];
}

function scriptedChild(opts: {
  lines: string[];
  exitCode?: number;
  exitOnWrite?: boolean;
}): ScriptedChild {
  const stdinWrites: string[] = [];
  let resolveWait: ((v: { code: number | null; signal: string | null }) => void) | undefined;
  const waitP = new Promise<{ code: number | null; signal: string | null }>((res) => {
    resolveWait = res;
  });
  return {
    stdinWrites,
    kill() {
      resolveWait?.({ code: null, signal: 'SIGTERM' });
    },
    writeStdin(text: string) {
      stdinWrites.push(text);
      if (opts.exitOnWrite) setImmediate(() => resolveWait?.({ code: opts.exitCode ?? 0, signal: null }));
    },
    wait: () => waitP,
    stdout: (async function* () {
      for (const l of opts.lines) {
        yield l;
        if (opts.exitOnWrite !== true) {
          setImmediate(() => resolveWait?.({ code: opts.exitCode ?? 0, signal: null }));
        }
      }
    })(),
  };
}

interface DriverIo extends ReloginIO {
  mints: any[];
  rotations: { requestId: string; url: string }[];
  closes: { requestId: string; mark: string }[];
  published: { provider: string; pid: number; url: string }[];
  /** Every `clearRunLink` the driver issued (2026-09-30, spec WP5) — the
   *  re-drive gap's un-publish, one per iteration. */
  clearedLinks: { provider: string; pid: number }[];
  /** Interleaving of the run's link lifecycle: `'publish'` per publishRunLink,
   *  `'clear'` per clearRunLink. The ORDER is the contract (a clear must land
   *  between the previous publish and the next one), which an array of
   *  separate counters cannot show. */
  events: string[];
  /** Every `signal` the driver handed to `waitRequest`, one per call. A
   *  re-drive must leave each of them ABORTED (2026-09-29 SHOULD-FIX-3: the
   *  losing poll was a live 2 s timer chain that held the process open for
   *  the rest of the wait timeout). */
  waitSignals: (AbortSignal | undefined)[];
  /** Per-requestId queue of scripted `waitRequest` replies. A QUEUE, not a
   *  map: the evergreen card is the SAME request id on every iteration, so
   *  "unanswered on iteration 1, answered on iteration 2" is expressible
   *  only as a sequence. Entries may be a value or a promise (an
   *  `auth-relogin.test.ts` idiom) — a deferred entry is how a test makes
   *  the CHILD's exit win the driver's Promise.race. */
  waitQueue: Record<string, any[]>;
}

const AGY_URL = 'https://accounts.google.com/o/oauth2/auth?client_id=abc';
const AGY_PROMPT = 'Or, paste the authorization code here and press Enter';

const AGY_PROFILE = {
  provider: 'agy',
  driver: 'stdin-answer' as const,
  shape: 'S3' as const,
  argv: ['agy'],
  url_re: 'https://[^\\s]+',
  prompt_re: 'paste the authorization code',
  redrive_max: 2,
};

function driverIo(opts: { rotate: boolean }): DriverIo {
  const io: DriverIo = {
    mints: [],
    rotations: [],
    closes: [],
    published: [],
    clearedLinks: [],
    events: [],
    waitSignals: [],
    waitQueue: {},
    now: () => Date.now(),
    notifyAttention: async () => ({ ok: true }),
    readSecretAnswer: () => '',
    setEnvSecret: () => {},
    deliverAnswer: async () => {},
    spawnInteractive: () => {
      throw new Error('spawnInteractive is replaced per-test');
    },
    async mintRequest(input: any) {
      io.mints.push(input);
      return {
        requestId: `ir-drv${String(io.mints.length).padStart(4, '0')}`,
        taskId: 'vi-task-drv',
        tenantId: 't-tenant01',
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        conversationId: 'cv-drv',
      };
    },
    async updateRequestAuthUrl(requestId: string, url: string) {
      io.rotations.push({ requestId, url });
      return { status: 'pending', changed: opts.rotate };
    },
    async publishRunLink(provider: string, pid: number, url: string) {
      io.published.push({ provider, pid, url });
      io.events.push('publish');
    },
    async clearRunLink(provider: string, pid: number) {
      io.clearedLinks.push({ provider, pid });
      io.events.push('clear');
    },
    async waitRequest(requestId: string, _timeoutSeconds?: number, opts?: { signal?: AbortSignal }) {
      io.waitSignals.push(opts?.signal);
      const queued = io.waitQueue[requestId];
      if (queued !== undefined && queued.length > 0) return queued.shift();
      // Unscripted: a SHORT ref'd timer, so a child that exits on its own
      // (setImmediate ≈ 0 ms) always wins the driver's Promise.race. Ref'd
      // so the pending wait holds the event loop while the driver awaits.
      return new Promise((res) => {
        setTimeout(() => res({ status: 'timeout' }), 15);
      });
    },
    async closeRequest(requestId: string, mark: 'answered' | 'expired') {
      io.closes.push({ requestId, mark });
    },
  } as unknown as DriverIo;
  return io;
}

let originalLog: typeof console.log;
let originalError: typeof console.error;
let driverLogs: string[];
let driverErrs: string[];

describe("relogin driver — evergreen re-drive rotates the run's ONE card", () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
    driverLogs = [];
    driverErrs = [];
    originalLog = console.log;
    originalError = console.error;
    console.log = (...a: unknown[]) => driverLogs.push(a.map(String).join(' '));
    console.error = (...a: unknown[]) => driverErrs.push(a.map(String).join(' '));
  });

  afterEach(async () => {
    console.log = originalLog;
    console.error = originalError;
    await cleanup(dir);
  });

  it("a second iteration ROTATES the first card instead of minting a pileup", async () => {
    const io = driverIo({ rotate: true });
    const child1 = scriptedChild({ lines: [AGY_URL, AGY_PROMPT, 'timed out'], exitCode: 1 });
    const child2 = scriptedChild({ lines: [AGY_URL + '&i=2', AGY_PROMPT], exitOnWrite: true, exitCode: 0 });
    const queue = [child1, child2];
    io.spawnInteractive = (() => queue.shift()) as ReloginIO['spawnInteractive'];
    // Same card every iteration, so the wait replies are a SEQUENCE:
    // iteration 1's reply is deferred past the dead child's exit (the
    // driver's race must be won by the child), iteration 2's is immediate
    // (the live child cannot exit until the paste lands). WP12 (AI-390):
    // between the two, the re-drive hold polls the card TWICE (code-window
    // remainder, then the backoff step) — those are the two immediate
    // 'timeout' entries; a driver that loses the hold (immediate respawn)
    // pulls them into a race slot and ends the run, going red here.
    io.waitQueue['ir-drv0001'] = [
      new Promise((res) => setTimeout(() => res({ status: 'expired' }), 40)),
      { status: 'timeout' },
      { status: 'timeout' },
      { status: 'answered', kind: 'secret', value: 'pasted-code' },
    ];

    const outcome = await runRelogin(AGY_PROFILE as any, io, {});

    assert.equal(outcome.status, 'completed', `errs: ${driverErrs.join('\n')}`);
    assert.equal(io.mints.length, 1, 'ONE card for the whole run — no per-iteration pileup');
    assert.equal(io.rotations.length, 1);
    assert.equal(io.rotations[0].requestId, 'ir-drv0001', "rotation targets the run's FIRST card");
    assert.equal(io.rotations[0].url, AGY_URL + '&i=2', "and carries the LIVE child's URL");
    assert.equal(io.closes.length, 0, "a completed run never expires the card the operator is using");
    assert.deepEqual(
      io.published.map((p) => p.url),
      [AGY_URL, AGY_URL + '&i=2'],
      "every iteration published its live URL for the phone's tap-time read"
    );
    assert.equal(io.published[1].provider, 'agy');
    assert.equal(io.published[1].pid, process.pid);
    // The re-drive gap (deviation D9): every iteration un-publishes before it
    // spawns, so a tap landing between the two children gets `starting` from
    // link-refresh rather than the dead child's URL. One clear per iteration,
    // and it must land strictly BETWEEN the two publishes.
    assert.deepEqual(
      io.clearedLinks,
      [
        { provider: 'agy', pid: process.pid },
        { provider: 'agy', pid: process.pid },
      ],
      'every iteration clears the previous link — iteration 0 included (a defined no-op)'
    );
    // Ordering, semantically: a clear must land AFTER the first publish and
    // BEFORE the second. (Not `indexOf('clear') > indexOf('publish')`: the
    // loop-top placement issues iteration 0's no-op clear too, so the first
    // clear in the stream is the one BEFORE any publish. See WP6 F10 — the
    // same shape applies to its copied fake.)
    const firstPublish = io.events.indexOf('publish');
    const clearAfterFirst = io.events.indexOf('clear', firstPublish);
    assert.ok(
      firstPublish !== -1 && clearAfterFirst !== -1 && clearAfterFirst < io.events.lastIndexOf('publish'),
      `a clear must land between publish 1 and publish 2 — got ${JSON.stringify(io.events)}`
    );
    assert.equal(child1.stdinWrites.length, 0, 'never write into the dead child');
    assert.equal(child2.stdinWrites[0], 'pasted-code\n');
  });

  it('a rotation the card refuses falls back to a fresh mint (the pre-wave arm)', async () => {
    const io = driverIo({ rotate: false });
    const child1 = scriptedChild({ lines: [AGY_URL, AGY_PROMPT], exitCode: 1 });
    const child2 = scriptedChild({ lines: [AGY_URL + '&i=2', AGY_PROMPT], exitOnWrite: true, exitCode: 0 });
    const queue = [child1, child2];
    io.spawnInteractive = (() => queue.shift()) as ReloginIO['spawnInteractive'];
    io.waitQueue['ir-drv0002'] = [{ status: 'answered', kind: 'secret', value: 'pasted-code' }];

    const outcome = await runRelogin(AGY_PROFILE as any, io, {});

    assert.equal(outcome.status, 'completed', `errs: ${driverErrs.join('\n')}`);
    assert.equal(io.rotations.length, 1, 'the driver still TRIES the rotation first');
    assert.equal(io.mints.length, 2, 'an unrotatable card falls back to a fresh mint');
    assert.equal(
      io.closes.length,
      0,
      'the superseded card is NOT expired either — no close happens on a re-drive in either arm'
    );
    assert.equal(io.rotations[0].requestId, 'ir-drv0001', 'rotation was attempted against the first card');
  });

  it('a run whose io omits publishRunLink still completes (the seam is optional)', async () => {
    const io = driverIo({ rotate: true });
    const child = scriptedChild({ lines: [AGY_URL, AGY_PROMPT], exitOnWrite: true, exitCode: 0 });
    (io as any).publishRunLink = undefined;
    io.spawnInteractive = (() => child) as ReloginIO['spawnInteractive'];
    io.waitQueue['ir-drv0001'] = [{ status: 'answered', kind: 'secret', value: 'pasted-code' }];

    const outcome = await runRelogin({ ...AGY_PROFILE, redrive_max: 0 } as any, io, {});
    assert.equal(outcome.status, 'completed', `errs: ${driverErrs.join('\n')}`);
    assert.equal(io.mints.length, 1);
  });
});

/* ================= the RUN's exit contract (2026-09-29 fix wave) ========== */
/**
 * BLOCKER-2: the evergreen card removed the close-before-re-drive rule
 * without replacing the guarantee it provided, so a run could END with a
 * `pending` card and no driver waiting. The verifier proved three leaks
 * against the real compiled driver (`mints: 1, closes: []`): the
 * silent-death `failed`, the budget-end `failed`, and `already_logged_in`.
 * Each case below is the same shape, so each is a leak detector.
 *
 * The mirror-image risk is just as bad and just as tested here: `closeRequest`
 * is a direct `UPDATE input_requests SET status = ?`, so the fix's own
 * `finally` would rewrite an ANSWERED card as `expired` if it were blind.
 * Hence the two "not clobbered" cases.
 */
describe("relogin driver — the run's card is closed on EVERY exit path", () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
    driverLogs = [];
    driverErrs = [];
    originalLog = console.log;
    originalError = console.error;
    console.log = (...a: unknown[]) => driverLogs.push(a.map(String).join(' '));
    console.error = (...a: unknown[]) => driverErrs.push(a.map(String).join(' '));
  });

  afterEach(async () => {
    console.log = originalLog;
    console.error = originalError;
    await cleanup(dir);
  });

  it('a silent-death run closes the card it minted (the proven leak)', async () => {
    const io = driverIo({ rotate: true });
    // iteration 1 captures the URL and dies; iterations 2 and 3 capture
    // nothing, so the second consecutive no-URL ends the run `failed`.
    const queue = [
      scriptedChild({ lines: [AGY_URL, AGY_PROMPT], exitCode: 1 }),
      scriptedChild({ lines: [], exitCode: 1 }),
      scriptedChild({ lines: [], exitCode: 1 }),
    ];
    io.spawnInteractive = (() => queue.shift()) as ReloginIO['spawnInteractive'];

    const outcome = await runRelogin(AGY_PROFILE as any, io, {});

    assert.equal(outcome.status, 'failed', `errs: ${driverErrs.join('\n')}`);
    assert.match(String(outcome.error), /without surfacing an OAuth URL/);
    assert.equal(io.mints.length, 1, 'the run minted exactly one card');
    assert.deepEqual(
      io.closes,
      [{ requestId: 'ir-drv0001', mark: 'expired' }],
      'the run ended with the card still pending and no driver waiting'
    );
  });

  it('a budget-end run closes the card it minted (the second proven leak)', async () => {
    const io = driverIo({ rotate: true });
    // The verifier's second shape: iteration 2 captures NOTHING, and the run
    // ends on the budget branch of the no-URL path — a return that has no
    // close of its own, so the exit contract is the only thing holding it.
    const queue = [
      scriptedChild({ lines: [AGY_URL, AGY_PROMPT], exitCode: 1 }),
      scriptedChild({ lines: [], exitCode: 1 }),
    ];
    io.spawnInteractive = (() => queue.shift()) as ReloginIO['spawnInteractive'];

    const outcome = await runRelogin({ ...AGY_PROFILE, redrive_max: 1 } as any, io, {});

    assert.equal(outcome.status, 'failed', `errs: ${driverErrs.join('\n')}`);
    assert.match(String(outcome.error), /after 2 attempt/);
    assert.equal(io.mints.length, 1);
    assert.deepEqual(io.closes, [{ requestId: 'ir-drv0001', mark: 'expired' }]);
  });

  it('already_logged_in after a minted iteration closes the card (the third proven leak)', async () => {
    const io = driverIo({ rotate: true });
    // A status_probe profile: each iteration is probe-then-login, so the
    // probe that finally reports "Logged in" is what ends the run.
    const queue = [
      scriptedChild({ lines: ['Logged out'], exitCode: 0 }),           // iteration 1 probe
      scriptedChild({ lines: [AGY_URL, AGY_PROMPT], exitCode: 1 }),    // iteration 1 login: mints, dies
      scriptedChild({ lines: ['Logged in'], exitCode: 0 }),            // iteration 2 probe
    ];
    io.spawnInteractive = (() => queue.shift()) as ReloginIO['spawnInteractive'];
    const profile = {
      ...AGY_PROFILE,
      status_probe: { argv: ['agy', 'auth', 'status'], ok_re: 'Logged in' },
      argv: ['agy', '-p', 'ok'],
    };

    const outcome = await runRelogin(profile as any, io, {});

    assert.equal(outcome.status, 'already_logged_in', `errs: ${driverErrs.join('\n')}`);
    assert.equal(io.mints.length, 1, 'a card really was minted before the early return');
    assert.deepEqual(io.closes, [{ requestId: 'ir-drv0001', mark: 'expired' }]);
  });

  it('the exit-0-without-a-capture path answers the card exactly once and never expires it', async () => {
    const io = driverIo({ rotate: true });
    // The "the operator finished in the browser" shape: a profile with no
    // capture patterns, so the driver mints the card and the child's own
    // exit-0 is the proof. (A profile WITH a capture that is never answered
    // is deliberately a re-drive class instead — §2i.)
    const child = scriptedChild({ lines: ['Logged in using Antigravity'], exitCode: 0 });
    io.spawnInteractive = (() => child) as ReloginIO['spawnInteractive'];

    const outcome = await runRelogin(
      { ...AGY_PROFILE, redrive_max: 0, url_re: undefined, prompt_re: undefined } as any,
      io,
      {}
    );

    assert.equal(outcome.status, 'completed', `errs: ${driverErrs.join('\n')}`);
    assert.equal(io.mints.length, 1, 'the card exists on this shape');
    assert.deepEqual(
      io.closes,
      [{ requestId: 'ir-drv0001', mark: 'answered' }],
      'answered exactly once — the exit finally must not rewrite it as expired'
    );
  });

  it('an answered-then-completed run closes nothing at all (the ledger already answered it)', async () => {
    const io = driverIo({ rotate: true });
    const child = scriptedChild({ lines: [AGY_URL, AGY_PROMPT], exitOnWrite: true, exitCode: 0 });
    io.spawnInteractive = (() => child) as ReloginIO['spawnInteractive'];
    io.waitQueue['ir-drv0001'] = [{ status: 'answered', kind: 'secret', value: 'pasted-code' }];

    const outcome = await runRelogin({ ...AGY_PROFILE, redrive_max: 0 } as any, io, {});

    assert.equal(outcome.status, 'completed', `errs: ${driverErrs.join('\n')}`);
    assert.deepEqual(
      io.closes,
      [],
      "the operator's answer already resolved the row — a close here would overwrite it"
    );
  });

  it('every broker poll the driver started is aborted when the run ends', async () => {
    const io = driverIo({ rotate: true });
    const queue = [
      scriptedChild({ lines: [AGY_URL, AGY_PROMPT], exitCode: 1 }),
      scriptedChild({ lines: [AGY_URL + '&i=2', AGY_PROMPT], exitOnWrite: true, exitCode: 0 }),
    ];
    io.spawnInteractive = (() => queue.shift()) as ReloginIO['spawnInteractive'];
    io.waitQueue['ir-drv0001'] = [
      // Iteration 1's wait is the one the dead child beats; the driver must
      // stop it when it re-drives. WP12 (AI-390): the re-drive hold then
      // polls the card TWICE (window remainder + backoff step) before
      // iteration 2's race — every one of the four polls must carry a signal
      // and be aborted by the time the run ends.
      new Promise((res) => setTimeout(() => res({ status: 'expired' }), 40)),
      { status: 'timeout' },
      { status: 'timeout' },
      { status: 'answered', kind: 'secret', value: 'pasted-code' },
    ];

    const outcome = await runRelogin(AGY_PROFILE as any, io, {});

    assert.equal(outcome.status, 'completed', `errs: ${driverErrs.join('\n')}`);
    assert.equal(
      io.waitSignals.length,
      4,
      'iteration 1 race + the two hold polls + iteration 2 race'
    );
    for (const [i, signal] of io.waitSignals.entries()) {
      assert.ok(signal, `poll ${i} got no signal`);
      assert.equal(
        signal!.aborted,
        true,
        `poll ${i} is still live after the run decided — it holds the process open for its deadline`
      );
    }
  });
});

/* ================ BLOCKER-1: the route's spawner adapter ================== */
/**
 * The phone's route supplies `spawnAutoRelogin` by adapting pa's REAL spawner
 * result (`{spawned:true,pid}` | `{spawned:false,reason}`) to the boolean
 * `link-refresh` asks for. That adapter is a cross-module shape, so it is
 * pinned against the real `maybeAutoRelogin` with its IO injected — a stubbed
 * result would pass whatever shape the stub had.
 */
describe('refreshAuthLink — the real auto-relogin spawner, adapted', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
    mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
    ledgerFile = join(dir, 'voice-inbox', 'ledger.sqlite');
    requestCounter = 0;
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  /** The route's exact adapter, over the real spawner. `credFresh` flips the
   *  one gate this test cares about; the rest pass by construction. */
  function routeSpawner(credFresh: boolean) {
    return (provider: string) =>
      maybeAutoRelogin(provider, {
        env: { PA_AUTH_AUTO_RELOGIN: '1' },
        hour: () => 12, // outside the operator's quiet window
        now: () => Date.now(),
        pendingRequests: () => [],
        credProbe: () => (credFresh ? 'fresh' : 'stale'),
        readState: async () => ({ active: {}, runs: [] }),
        isAlive: () => false,
        spawnFn: () => ({ pid: 4242, unref: () => {} }),
        repoRootFn: async () => '/fake/repo',
      }).then((r) => r.spawned === true);
  }

  it('a dead run with fresh-ish creds still answers `starting` — the restart path is reachable', async () => {
    const { requestId } = seedCard({ provider: 'agy' });
    const res = await refreshAuthLink(
      requestId,
      {
        readRunState: fakeRunState({ agy: liveRun({ pid: 0x7ffffffe }) }), // DEAD run
        spawnAutoRelogin: routeSpawner(false),
      },
      testDeps()
    );
    assert.deepEqual(res, { ok: true, status: 'starting' });
    assert.equal(
      readLedgerRow(requestId).status,
      'pending',
      'a starting card is left exactly as it was — the new run mints its own'
    );
  });

  it("a spawner refusal is `spawn-failed`, and a resolved card's spawner is never called", async () => {    const { requestId } = seedCard({ provider: 'agy' });
    // Fresh creds on disk veto the spawn — the gate the real operator hits
    // when the CLI is already signed in.
    const refused = await refreshAuthLink(
      requestId,
      {
        readRunState: fakeRunState({}),
        spawnAutoRelogin: routeSpawner(true),
      },
      testDeps()
    );
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 'spawn-failed');

    let calls = 0;
    const resolved = await refreshAuthLink(
      requestId,
      {
        readRunState: fakeRunState({ agy: liveRun() }),
        snapshotFn: selfReliveSnap(),
        spawnAutoRelogin: async () => {
          calls++;
          return true;
        },
      },
      testDeps()
    );
    assert.equal(resolved.status, 'refreshed');
    assert.equal(calls, 0, 'a live run is re-linked, never restarted');
  });
});

/* ============= SHOULD-FIX-3: the wait itself is cancellable =============== */
/**
 * The driver's half (aborting the signal) is only half the fix: the OTHER half
 * is that the real poll STOPS when it is aborted. A fake that ignores the
 * signal cannot show that, so these drive `broker-api.waitRequest` itself
 * over a real ledger row — the code that actually owns the 2 s timer chain
 * that used to hold `pa auth relogin` open for the whole 300 s timeout after
 * the driver had already decided.
 */
describe('waitRequest — an aborted poll stops instead of running to its deadline', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
    mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
    ledgerFile = join(dir, 'voice-inbox', 'ledger.sqlite');
    requestCounter = 0;
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('resolves `aborted` promptly and leaves the row untouched', async () => {
    const { requestId } = seedCard({ provider: 'agy' });
    const controller = new AbortController();
    // 300 s is the production default: if the abort were ignored this test
    // would hang for five minutes, so the wall clock IS the assertion.
    const pending = waitRequest(requestId, 300, testDeps(), { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);

    const t0 = Date.now();
    const res = await pending;
    const elapsed = Date.now() - t0;

    assert.deepEqual(res, { status: 'aborted' });
    assert.ok(elapsed < 1_000, `the poll stopped promptly (took ${elapsed}ms)`);
    assert.equal(readLedgerRow(requestId).status, 'pending', 'an abort is the caller\'s cancel, not a card outcome');

    // A control that proves the test is the thing that failed: an UNSIGNALLED
    // poll for the same row runs to its own deadline, so "stopped promptly"
    // is a property of the abort and not of the fixture.
    const control = await waitRequest(requestId, 1.2, testDeps());
    assert.deepEqual(control, { status: 'timeout' });
  });

  it('a signal already aborted before the first poll still resolves `aborted`', async () => {
    const { requestId } = seedCard({ provider: 'agy' });
    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(await waitRequest(requestId, 300, testDeps(), { signal: controller.signal }), {
      status: 'aborted',
    });
  });

  it('an unaborted poll is unchanged — resolution and expiry still win', async () => {
    const { requestId } = seedCard({ provider: 'agy' });
    const controller = new AbortController();
    const pending = waitRequest(requestId, 5, testDeps(), { signal: controller.signal });
    const res = await pending;
    assert.deepEqual(res, { status: 'timeout' }, 'the deadline still ends the wait');
    assert.equal(controller.signal.aborted, false);

    const expired = seedCard({ provider: 'agy', expiresAt: new Date(Date.now() - 1_000).toISOString() });
    assert.deepEqual(await waitRequest(expired.requestId, 300, testDeps()), { status: 'expired' });
  });
});
