// WP-18 (account-isolation wave W2) — derived operator-side surfaces.
//
// Member content must never reach a surface the operator's tooling derives:
// the turn-trace sidecar (§3.8), route-filing's brain ask (§3.9.6 C21b), the
// auth broker's mint/route fallbacks (C21c/C33), the systemic ledger
// detectors and the judge-eval candidate reader (C34).
//
// Red-first: these cases were written BEFORE the implementation and recorded
// red against the pre-edit tree (see WP-18-REPORT.md for the recorded tails).

import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir as tmpdirSync } from 'node:os';
import Database from 'better-sqlite3';
import { createTempPaHome, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { resetTenantRoleCacheForTest } from '../src/lib/voice-inbox-ledger.js';
import { turnTracesPath } from '../src/lib/turn-trace.js';
import { executeWorker } from '../src/workers.js';
import { flushLog } from '../src/lib/log.js';
import { runRouteFiling, routeFilingCommand } from '../src/commands/route-filing.js';
import type { RouteFilingDeps, RouteFilingPayload } from '../src/commands/route-filing.js';
import { mintRequest } from '../src/lib/auth/broker-api.js';
import type { BrokerDeps } from '../src/lib/auth/broker-api.js';
import { resolveNotifyTopic } from '../src/lib/notify.js';
import { detectD6, detectD10 } from '../src/lib/systemic-ledger-detectors.js';
import { createFixtureLedger, seedTask, isoAgo, detectorCtx } from './systemic-fixture.js';
import { ledgerCandidates, emptyJudgeSkipCounts } from '../src/lib/typesafe-judge-eval.js';
import type { WorkItem, BrainDecision } from '../src/lib/model-router/brain.js';
import type { ClassifiedUnionPlacement } from '../src/lib/model-router/needs-classifier.js';
import { parseTopicRegistryJson } from '../src/lib/topic-registry.js';
import type { WorkerConfig } from '../src/types.js';

const NOW = Date.parse('2026-11-26T12:00:00.000Z');
const H = 3_600_000;

let tempDir: string;
let scratchDir: string;
let savedTenantEnv: string | undefined;
let savedAuthTenant: string | undefined;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scratchDir = mkdtempSync(join(tmpdirSync(), 'pa-wp18-'));
  // The member marker must never leak into a control case from the outer shell.
  savedTenantEnv = process.env.PA_WORKER_TENANT_ROLE;
  delete process.env.PA_WORKER_TENANT_ROLE;
  savedAuthTenant = process.env.PA_AUTH_TENANT;
  delete process.env.PA_AUTH_TENANT;
  resetTenantRoleCacheForTest();
});

afterEach(async () => {
  await cleanup(tempDir);
  try { rmSync(scratchDir, { recursive: true, force: true }); } catch { /* scratch */ }
  if (savedTenantEnv !== undefined) process.env.PA_WORKER_TENANT_ROLE = savedTenantEnv;
  else delete process.env.PA_WORKER_TENANT_ROLE;
  if (savedAuthTenant !== undefined) process.env.PA_AUTH_TENANT = savedAuthTenant;
  else delete process.env.PA_AUTH_TENANT;
  resetTenantRoleCacheForTest();
  await flushLog();
});

// ------------------------------------------------------------------
// §3a — the turn-trace stamp
// ------------------------------------------------------------------

const MEMBER_CMD = 'npm run member-secret-cmd';
const MEMBER_EVENT = JSON.stringify({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id: 'toolu_wp18_1', name: 'Bash', input: { command: MEMBER_CMD } }] },
});

async function writeStreamJsonStub(baseName: string): Promise<string> {
  const path = join(scratchDir, `${baseName}.cmd`);
  // A .cmd file runs under cmd.exe on Windows, so the stub is a batch file there.
  const body = process.platform === 'win32'
    ? `@echo off\r\necho ${MEMBER_EVENT}\r\necho plain reply text\r\n`
    : `#!/bin/sh\necho '${MEMBER_EVENT}'\necho 'plain reply text'\n`;
  await writeFile(path, body, 'utf8');
  await chmod(path, 0o755);
  return path;
}

function traceWorker(stubPath: string): WorkerConfig {
  return {
    name: 'wp18trace',
    command: stubPath,
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    output_format: 'stream-json',
  };
}

/** The trace row is a fire-and-forget append — poll briefly for it. */
async function waitForTraceRow(workerName: string): Promise<Record<string, unknown>> {
  const path = turnTracesPath();
  for (let i = 0; i < 50; i++) {
    if (existsSync(path)) {
      const content = await readFile(path, 'utf8');
      for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          if (row.worker === workerName) return row;
        } catch { /* partial line — keep polling */ }
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no turn-trace row for ${workerName} after 5s`);
}

describe('WP-18 turn-trace stamp (§3.8)', () => {
  it('a member dispatch stamps tenant_role and empties commands/tool_calls/files/errors', async () => {
    const stubPath = await writeStreamJsonStub('member-trace');
    const result = await executeWorker(traceWorker(stubPath), 'test prompt', {
      timeout: 15,
      env: { PA_WORKER_TENANT_ROLE: 'member' },
    });
    assert.equal(result.success, true, `stub must succeed, got: ${JSON.stringify(result)}`);

    const row = await waitForTraceRow('wp18trace');
    assert.equal(row.tenant_role, 'member', `expected the member stamp, got: ${JSON.stringify(row)}`);
    assert.deepEqual(row.commands, [], 'member commands must never reach the trace file');
    assert.deepEqual(row.tool_calls, [], 'member tool_calls must never reach the trace file');
    assert.deepEqual(row.files, [], 'member files must never reach the trace file');
    assert.deepEqual(row.errors, [], 'member errors must never reach the trace file');
    assert.equal(row.outcome, 'ok', 'outcome stays on a member row');
    assert.equal(row.exit_code, 0, 'exit_code stays on a member row');
    assert.equal(typeof row.bytes_out, 'number', 'byte count stays on a member row');
  });

  it('an operator dispatch keeps the pre-wave row shape (no tenant_role key)', async () => {
    const stubPath = await writeStreamJsonStub('operator-trace');
    const result = await executeWorker(traceWorker(stubPath), 'test prompt', { timeout: 15 });
    assert.equal(result.success, true, `stub must succeed, got: ${JSON.stringify(result)}`);

    const row = await waitForTraceRow('wp18trace');
    assert.ok(!('tenant_role' in row), `operator row must not carry the stamp, got: ${JSON.stringify(row)}`);
    assert.deepEqual(row.commands, [MEMBER_CMD]);
    assert.deepEqual(row.tool_calls, [{ n: 1, name: 'Bash', arg: MEMBER_CMD, ok: true }]);
    assert.deepEqual(row.files, []);
    assert.deepEqual(row.errors, []);
    assert.equal(row.outcome, 'ok');
    assert.equal(row.exit_code, 0);
    assert.equal(row.v, 1);
  });
});

// ------------------------------------------------------------------
// §3b — route-filing member-tenant refusal + operator scoping
// ------------------------------------------------------------------

const RF_CFG = {
  workers: [{ name: 'wb' }],
  model_router: { table: [{ worker: 'wb', max_tier: 'standard', max_score: 3 }] },
} as unknown as Awaited<ReturnType<NonNullable<RouteFilingDeps['loadConfigFn']>>>;

const RF_DECISION: BrainDecision = {
  rung: 1,
  needs: { tier: 'standard', score: 3 },
  placement: { kind: 'none' },
  union: { choice: 'join', targets: [], confidence: 0.9 },
  chosen: { worker: 'wb' },
  carry: { v: 1, tier: 'standard', score: 3, chain: ['wb'], hops: [] },
};

function rfSpy(): { fn: RouteFilingDeps['routeWorkItemFn']; calls: WorkItem[] } {
  const calls: WorkItem[] = [];
  const fn = (async (item: WorkItem) => {
    calls.push(item);
    return RF_DECISION;
  }) as unknown as RouteFilingDeps['routeWorkItemFn'];
  return { fn, calls };
}

const RF_REGISTRY_JSON = JSON.stringify({
  '-1001234567890': {
    5001: { name: 'Shopping', kind: 'standing' },
    6001: { name: 'Member Notes (t-mem-rf2)', kind: 'standing', tenant: 't-mem-rf2' },
  },
});

describe('WP-18 route-filing member-tenant refusal (§3.9.6 C21b)', () => {
  it('a member tenantId is refused before the config load; the ask never runs', async () => {
    // No ledger under the temp PA_HOME: the fail-closed role reader answers
    // 'member' for any tenant, which is exactly the refusal path.
    let configLoaded = false;
    const { fn, calls } = rfSpy();
    const result = await runRouteFiling(
      { title: 'Weekly ops digest', short: 'The Monday digest run finished.', skill: 'weekly-ops-digest', tenantId: 't-mem-rf1' } as RouteFilingPayload,
      { dryRun: false, noJudge: false },
      { loadConfigFn: async () => { configLoaded = true; return RF_CFG; }, routeWorkItemFn: fn },
    );
    assert.deepEqual(result, { ok: true, rung: 3, placement: { kind: 'none' }, reason: 'member-tenant' });
    assert.equal(configLoaded, false, 'the refusal must precede the config load');
    assert.equal(calls.length, 0, 'the injected ask must never run for a member tenant');
  });

  it('the CLI command forwards a member tenantId from the payload (fail-closed)', async () => {
    const payloadPath = join(scratchDir, 'payload-member.json');
    await writeFile(payloadPath, JSON.stringify({ title: 'T', short: 'S', skill: 'k', tenantId: 't-mem-rf3' }), 'utf8');
    const { fn, calls } = rfSpy();
    const out: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = ((chunk: any, ...rest: any[]) => {
      out.push(String(chunk));
      return (process.stderr as any).write(chunk, ...rest);
    }) as any;
    try {
      const code = await routeFilingCommand(['--payload-file', payloadPath], { routeWorkItemFn: fn });
      assert.equal(code, 0);
      assert.equal(out.length, 1, `expected exactly one stdout line, got: ${JSON.stringify(out)}`);
      assert.deepEqual(
        JSON.parse(out[0].split('\n').filter((l) => l.length > 0)[0]),
        { ok: true, rung: 3, placement: { kind: 'none' }, reason: 'member-tenant' },
      );
    } finally {
      (process.stdout as any).write = origWrite;
    }
    assert.equal(calls.length, 0, 'the ask must never run for a member tenant');
  });

  it('an absent tenantId with PA_WORKER_TENANT_ROLE=member in the process env is refused', async () => {
    process.env.PA_WORKER_TENANT_ROLE = 'member';
    const { fn, calls } = rfSpy();
    const result = await runRouteFiling(
      { title: 'T', short: 'S', skill: 'k' },
      { dryRun: false, noJudge: false },
      { routeWorkItemFn: fn },
    );
    assert.deepEqual(result, { ok: true, rung: 3, placement: { kind: 'none' }, reason: 'member-tenant' });
    assert.equal(calls.length, 0);
  });

  it('an operator filing scopes conversation candidates to its tenant and drops member-owned areas', async () => {
    // Real ledger under the temp PA_HOME: one operator conversation, one
    // member conversation. NO placementCandidatesFn injection — the REAL
    // reader must scope by tenantId.
    const ledgerDir = join(tempDir, 'voice-inbox');
    await mkdir(ledgerDir, { recursive: true });
    const db = new Database(join(ledgerDir, 'ledger.sqlite'));
    db.exec(`
      CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL);
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, state TEXT,
        conversation_id TEXT DEFAULT '', routed_to TEXT, request_text TEXT, updated_at TEXT
      );
      CREATE TABLE conversation_meta (conversation_id TEXT PRIMARY KEY, title TEXT);
    `);
    const insT = db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)');
    insT.run('t-op-rf2', 'operator');
    insT.run('t-mem-rf2', 'member');
    const insTask = db.prepare(
      'INSERT INTO tasks (task_id, tenant_id, state, conversation_id, routed_to, request_text, updated_at) VALUES (?,?,?,?,?,?,?)',
    );
    insTask.run('vi-rfop00000001', 't-op-rf2', 'done', 'vi-rfop00000001', null, 'operator weekly brief', '2026-11-20T00:00:00.000Z');
    insTask.run('vi-rfmem00000001', 't-mem-rf2', 'done', 'vi-rfmem00000001', null, 'member private request text', '2026-11-21T00:00:00.000Z');
    db.close();

    const { fn, calls } = rfSpy();
    const result = await runRouteFiling(
      { title: 'Weekly ops digest', short: 'The Monday digest run finished.', skill: 'weekly-ops-digest', tenantId: 't-op-rf2' } as RouteFilingPayload,
      { dryRun: false, noJudge: false },
      {
        loadConfigFn: async () => RF_CFG,
        readFileConfigFn: () => ({ keywordTopics: {}, inboxTopic: '0_0' }),
        readRegistryFn: () => parseTopicRegistryJson(JSON.parse(RF_REGISTRY_JSON)),
        routeWorkItemFn: fn,
      },
    );
    assert.deepEqual(result, { ok: true, rung: 1, placement: { kind: 'none' }, reason: 'no-placement' });
    assert.equal(calls.length, 1, 'exactly one brain ask');
    const convIds = calls[0].candidates.conversations.map((c) => c.id);
    assert.deepEqual(convIds, ['vi-rfop00000001'], `conversation candidates must be operator-scoped, got: ${JSON.stringify(convIds)}`);
    const areaIds = calls[0].candidates.areas.map((a) => a.id);
    assert.deepEqual(areaIds, ['-1001234567890_5001'], `member-owned area rows must be dropped, got: ${JSON.stringify(areaIds)}`);
  });
});

// ------------------------------------------------------------------
// §3c — broker mint / resolveTenant
// ------------------------------------------------------------------

function openRoleLedger(path: string): any {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (tenant_id TEXT PRIMARY KEY, role TEXT);
    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, state TEXT NOT NULL,
      conversation_id TEXT NOT NULL, routed_to TEXT
    );
    CREATE TABLE IF NOT EXISTS input_requests (
      request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
      kind TEXT NOT NULL, prompt TEXT NOT NULL, params_json TEXT NOT NULL, status TEXT NOT NULL,
      answer_pointer TEXT, created_at TEXT NOT NULL, answered_at TEXT
    );
  `);
  return db;
}

let mintTaskSeq = 0;
let mintRequestSeq = 0;

/** Fake ledger modules WITH a role column; transitionTask records routed_to. */
function roleLedgerModules(ledgerFile: string) {
  return {
    ledger: {
      openLedger: (p: string) => openRoleLedger(p),
      createTask(db: any, tenantId: string, opts: { conversationId?: string }) {
        mintTaskSeq += 1;
        const taskId = `vi-mint${String(mintTaskSeq).padStart(4, '0')}`;
        const conversationId = opts.conversationId ?? `cv-${taskId}`;
        db.prepare('INSERT OR IGNORE INTO tenants (tenant_id, role) VALUES (?, NULL)').run(tenantId);
        db.prepare('INSERT INTO tasks (task_id, tenant_id, state, conversation_id) VALUES (?,?,?,?)').run(
          taskId, tenantId, 'received', conversationId,
        );
        return { task_id: taskId, conversation_id: conversationId };
      },
      transitionTask(db: any, _tenantId: string, taskId: string, state: string, opts: any) {
        db.prepare('UPDATE tasks SET state = ?, routed_to = COALESCE(?, routed_to) WHERE task_id = ?').run(
          state, opts?.routedTo ?? null, taskId,
        );
      },
      createInputRequest(db: any, tenantId: string, taskId: string, opts: any) {
        mintRequestSeq += 1;
        const requestId = `ir-mint${String(mintRequestSeq).padStart(4, '0')}`;
        const params = JSON.stringify(opts.params ?? {});
        const createdAt = new Date().toISOString();
        db.prepare(
          'INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at) VALUES (?,?,?,?,?,?,?,?)',
        ).run(requestId, taskId, tenantId, opts.kind, opts.prompt, params, 'pending', createdAt);
        return { request: { request_id: requestId, params_json: params, created_at: createdAt } };
      },
    },
    config: { ledgerPath: () => ledgerFile },
    bridgeWriter: {},
    answerResume: {},
  } as any;
}

function mintDeps(ledgerFile: string): BrokerDeps {
  return {
    repoRootFn: async () => '/fake/repo',
    loadVoiceInboxModules: async () => roleLedgerModules(ledgerFile),
    notifyFn: (async () => ({ sent: true })) as unknown as NonNullable<BrokerDeps['notifyFn']>,
  };
}

const INBOX_KEY = '-1001234567890_777';

async function seedMintLedger(ledgerFile: string, tenants: Array<[string, string]>, asks: Array<[string, string]> = []) {
  const db = openRoleLedger(ledgerFile);
  try {
    const insT = db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)');
    for (const [id, role] of tenants) insT.run(id, role);
    const insAsk = db.prepare(
      "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at) VALUES (?,?,?,?,?,?,?,?)",
    );
    asks.forEach(([tenantId, createdAt], i) => {
      insAsk.run(`ir-seed${String(i).padStart(4, '0')}`, `vi-seed${String(i).padStart(4, '0')}`, tenantId, 'secret', 'seed', '{}', 'pending', createdAt);
    });
  } finally {
    db.close();
  }
}

describe('WP-18 broker mint + resolveTenant (C21c/C33)', () => {
  it('a member tenant mint routes to the inbox topic, never the operator notify topic', async () => {
    await createTempConfig(tempDir, [], { voice_inbox: { inbox_topic: INBOX_KEY } });
    const ledgerFile = join(scratchDir, 'mint-member.sqlite');
    await seedMintLedger(ledgerFile, [['t-op-mint1', 'operator'], ['t-mem-mint1', 'member']]);

    const result = await mintRequest(
      { shape: 'S3', provider: 'prov', prompt: 'card prompt', tenantId: 't-mem-mint1' },
      mintDeps(ledgerFile),
    );
    const db = openRoleLedger(ledgerFile);
    try {
      const row = db.prepare('SELECT state, routed_to FROM tasks WHERE task_id = ?').get(result.taskId) as any;
      assert.equal(row.state, 'running');
      assert.equal(row.routed_to, INBOX_KEY, `member mint must route to the inbox key, got: ${JSON.stringify(row)}`);
    } finally {
      db.close();
    }
  });

  it('an operator tenant mint keeps resolveFallbackTopic() unchanged', async () => {
    await createTempConfig(tempDir, [], { voice_inbox: { inbox_topic: INBOX_KEY } });
    const ledgerFile = join(scratchDir, 'mint-operator.sqlite');
    await seedMintLedger(ledgerFile, [['t-op-mint2', 'operator'], ['t-mem-mint2', 'member']]);

    const result = await mintRequest(
      { shape: 'S3', provider: 'prov', prompt: 'card prompt', tenantId: 't-op-mint2' },
      mintDeps(ledgerFile),
    );
    const { chat_id, thread_id } = await resolveNotifyTopic();
    const expected = `${chat_id}_${thread_id}`;
    const db = openRoleLedger(ledgerFile);
    try {
      const row = db.prepare('SELECT state, routed_to FROM tasks WHERE task_id = ?').get(result.taskId) as any;
      assert.equal(row.state, 'running');
      assert.equal(row.routed_to, expected, `operator mint must keep the fallback topic (${expected}), got: ${JSON.stringify(row)}`);
      assert.notEqual(row.routed_to, INBOX_KEY);
    } finally {
      db.close();
    }
  });

  it('with no flag and no PA_AUTH_TENANT the newest member ask never wins: the operator tenant resolves', async () => {
    const ledgerFile = join(scratchDir, 'mint-newest.sqlite');
    await seedMintLedger(
      ledgerFile,
      [['t-op-x42', 'operator'], ['t-mem-x42', 'member']],
      [['t-op-x42', '2026-01-01T00:00:00.000Z'], ['t-mem-x42', '2026-06-01T00:00:00.000Z']],
    );

    const result = await mintRequest(
      { shape: 'S3', provider: 'prov', prompt: 'card prompt' },
      mintDeps(ledgerFile),
    );
    const db = openRoleLedger(ledgerFile);
    try {
      const minted = db.prepare("SELECT tenant_id FROM input_requests WHERE request_id = ?").get(result.requestId) as any;
      assert.equal(minted.tenant_id, 't-op-x42', `a machine-started sign-in card must never land in a member account, got: ${JSON.stringify(minted)}`);
    } finally {
      db.close();
    }
  });

  it('a ledger whose asking tenants are all members resolves nothing: cannot resolve a tenant', async () => {
    const ledgerFile = join(scratchDir, 'mint-member-only.sqlite');
    await seedMintLedger(ledgerFile, [['t-mem-only', 'member']], [['t-mem-only', '2026-06-01T00:00:00.000Z']]);

    await assert.rejects(
      () => mintRequest({ shape: 'S3', provider: 'prov', prompt: 'card prompt' }, mintDeps(ledgerFile)),
      /cannot resolve a tenant/,
    );
  });
});

// ------------------------------------------------------------------
// §3d — C34 ledger-text readers filter to operator tenants
// ------------------------------------------------------------------

async function addTenantsTable(db: Database.Database, tenants: Array<[string, string]>): Promise<void> {
  db.exec('CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL)');
  const ins = db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)');
  for (const [id, role] of tenants) ins.run(id, role);
}

describe('WP-18 C34 detectors filter member ledger text', () => {
  it('detectD10 keeps only the operator complaint text in the evidence', async () => {
    const ph = mkdtempSync(join(tmpdirSync(), 'pa-wp18-d10-'));
    try {
      const db = await createFixtureLedger(ph);
      await addTenantsTable(db, [['t-op-d10', 'operator'], ['t-mem-d10', 'member']]);
      seedTask(db, {
        task_id: 'vi-111111111111', state: 'running', conversation_id: '', tenant_id: 't-op-d10',
        feedback_about: 'vi-999999999999', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H),
        request_text: 'operator complaint about wrong routing',
      });
      seedTask(db, {
        task_id: 'vi-222222222222', state: 'running', conversation_id: '', tenant_id: 't-mem-d10',
        feedback_about: 'vi-999999999999', created_at: isoAgo(NOW, Math.round(2.5 * H)), updated_at: isoAgo(NOW, H),
        request_text: 'MEMBER PRIVATE COMPLAINT never leak this',
      });
      db.close();

      const out = await detectD10(detectorCtx(ph, NOW)).finish();
      assert.equal(out.findings.length, 1, `expected one open cluster, got: ${JSON.stringify(out)}`);
      const cluster = out.findings[0].complaintClusters?.[0];
      assert.deepEqual(cluster?.complaintIds, ['vi-111111111111'], `only the operator complaint may fire, got: ${JSON.stringify(cluster)}`);
      const asText = JSON.stringify(out);
      assert.ok(asText.includes('operator complaint about wrong routing'));
      assert.ok(!asText.includes('MEMBER PRIVATE COMPLAINT'), 'member complaint text must never reach the evidence');
    } finally {
      rmSync(ph, { recursive: true, force: true });
    }
  });

  it('detectD6 keeps only the operator receipt-shaped summary', async () => {
    const ph = mkdtempSync(join(tmpdirSync(), 'pa-wp18-d6-'));
    try {
      const db = await createFixtureLedger(ph);
      await addTenantsTable(db, [['t-op-d6', 'operator'], ['t-mem-d6', 'member']]);
      seedTask(db, {
        task_id: 'vi-333333333333', state: 'done', tenant_id: 't-op-d6',
        result_summary: 'Command output', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, H),
      });
      seedTask(db, {
        task_id: 'vi-444444444444', state: 'done', tenant_id: 't-mem-d6',
        result_summary: 'exit 0', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, H),
      });
      db.close();

      const out = await detectD6(detectorCtx(ph, NOW)).finish();
      assert.equal(out.findings.length, 1, `expected the receipt-summary finding, got: ${JSON.stringify(out)}`);
      const asText = JSON.stringify(out);
      assert.ok(asText.includes('vi-333333333333'));
      assert.ok(!asText.includes('vi-444444444444'), 'the member receipt task must never reach the evidence');
    } finally {
      rmSync(ph, { recursive: true, force: true });
    }
  });

  it('ledgerCandidates drops member request text on a ledger with a tenants.role column', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL);
      CREATE TABLE tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, source TEXT, request_text TEXT, transcript TEXT, created_at TEXT);
    `);
    db.prepare('INSERT INTO tenants VALUES (?, ?)').run('t-op-j1', 'operator');
    db.prepare('INSERT INTO tenants VALUES (?, ?)').run('t-mem-j1', 'member');
    const ins = db.prepare('INSERT INTO tasks (task_id, tenant_id, source, request_text, transcript, created_at) VALUES (?,?,?,?,?,?)');
    ins.run('vi-555555555555', 't-op-j1', 'text', 'operator typed request words', null, '2026-09-10T01:00:00.000Z');
    ins.run('vi-666666666666', 't-mem-j1', 'text', 'MEMBER PRIVATE request words', null, '2026-09-10T02:00:00.000Z');
    const skipped = emptyJudgeSkipCounts();
    const out = ledgerCandidates(db, { sinceIso: '2026-09-01T00:00:00.000Z' }, skipped);
    db.close();
    assert.deepEqual(
      out.map((c) => c.text),
      ['operator typed request words'],
      `member request text must never become a judge candidate, got: ${JSON.stringify(out)}`,
    );
  });

  it('ledgerCandidates over a tasks-only fixture (no tenants table) is unchanged', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, source TEXT, request_text TEXT, transcript TEXT, created_at TEXT)');
    const ins = db.prepare('INSERT INTO tasks (task_id, tenant_id, source, request_text, transcript, created_at) VALUES (?,?,?,?,?,?)');
    ins.run('vi-777777777777', 'default', 'voice', 'cleaned request words here', 'um raw words here', '2026-09-10T01:00:00.000Z');
    ins.run('vi-888888888888', 'default', 'text', 'typed request words', null, '2026-09-10T03:00:00.000Z');
    const skipped = emptyJudgeSkipCounts();
    const out = ledgerCandidates(db, { sinceIso: '2026-09-01T00:00:00.000Z' }, skipped);
    db.close();
    assert.deepEqual(
      out.map((c) => c.text),
      ['cleaned request words here', 'typed request words'],
    );
  });
});
