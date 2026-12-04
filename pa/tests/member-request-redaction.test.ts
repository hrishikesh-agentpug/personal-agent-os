// WP-18 (account-isolation wave W2) — S15: one operator-facing text for a
// possibly-member request, and the async-work reconciler's default
// lookupNames going through it.
//
// The S15 helper imports are DYNAMIC and any-typed ON PURPOSE: this file was
// written red-first, before the helper existed, and a literal named import
// would fail `npm run build` (noEmitOnError) instead of failing the test —
// the red must be a test red, not a build failure.

import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'fs/promises';
import { join } from 'path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { runAsyncWorkReconciler, makeProcessLifetimeStartupPass } from '../src/lib/maintenance/jobs/async-work-reconciler.js';
import type { AsyncWorkReconcilerDeps } from '../src/lib/maintenance/jobs/async-work-reconciler.js';
import { resetTenantRoleCacheForTest } from '../src/lib/voice-inbox-ledger.js';
import { flushLog } from '../src/lib/log.js';

interface S15Module {
  operatorFacingRequest: (role: 'operator' | 'member', taskId: string, text: string) => string;
  MEMBER_REQUEST_PLACEHOLDER: string;
}

async function loadS15(): Promise<S15Module> {
  // Non-literal on purpose (see the file header).
  const mod: any = await import('../src/lib/voice-inbox-ledger.js');
  return {
    operatorFacingRequest: mod.operatorFacingRequest as S15Module['operatorFacingRequest'],
    MEMBER_REQUEST_PLACEHOLDER: mod.MEMBER_REQUEST_PLACEHOLDER as string,
  };
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  resetTenantRoleCacheForTest();
});

afterEach(async () => {
  await cleanup(tempDir);
  resetTenantRoleCacheForTest();
  await flushLog();
});

describe('WP-18 operatorFacingRequest (S15)', () => {
  it('operator text passes through verbatim', async () => {
    const { operatorFacingRequest } = await loadS15();
    assert.equal(operatorFacingRequest('operator', 'vi-aaaaaaaaaaaa', 'please rotate the relay key'), 'please rotate the relay key');
  });

  it('member text is replaced by the placeholder, exactly once defined', async () => {
    const { operatorFacingRequest, MEMBER_REQUEST_PLACEHOLDER } = await loadS15();
    assert.equal(MEMBER_REQUEST_PLACEHOLDER, "a family account's request");
    assert.equal(
      operatorFacingRequest('member', 'vi-bbbbbbbbbbbb', 'secret birthday party planning text'),
      "a family account's request (vi-bbbbbbbbbbbb)",
    );
  });
});

/** A markable dead-row setup: two dead vi- lanes over a real temp ledger. */
const OP_TASK = 'vi-111111111111';
const MEM_TASK = 'vi-222222222222';

async function seedReconcilerLedger(withTenantsTable: boolean): Promise<void> {
  const dir = join(tempDir, 'voice-inbox');
  await mkdir(dir, { recursive: true });
  const db = new Database(join(dir, 'ledger.sqlite'));
  db.exec(`
    CREATE TABLE tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, request_text TEXT);
  `);
  if (withTenantsTable) {
    db.exec('CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL)');
    const insT = db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)');
    insT.run('t-op-n1', 'operator');
    insT.run('t-mem-n1', 'member');
  }
  const ins = db.prepare('INSERT INTO tasks (task_id, tenant_id, request_text) VALUES (?,?,?)');
  ins.run(OP_TASK, 't-op-n1', 'operator job restart the relay');
  ins.run(MEM_TASK, 't-mem-n1', 'member job secret birthday planning');
  db.close();
}

function laneRecordFor(lane: string) {
  return {
    ts: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    kind: 'observed',
    source: 'window',
    provider: 'lane',
    session: `lane:${lane}`,
    dispatchId: `lane-${lane}`,
    pid: 456,
    note: 'running:vi-000000000000',
    paths: [`@dispatch:lane-${lane}`],
  } as any;
}

async function runStartupPass(): Promise<string> {
  const notices: Array<{ subject: string; body: string }> = [];
  const deps: AsyncWorkReconcilerDeps = {
    readRows: async () => [
      { laneId: 'wp18-lane-op', taskId: OP_TASK, state: 'running', live: false },
      { laneId: 'wp18-lane-mem', taskId: MEM_TASK, state: 'running', live: false },
    ],
    readRecords: async (dispatchId: string) => [laneRecordFor(dispatchId.replace(/^lane-/, ''))],
    append: async () => 0,
    notify: (async (subject: string, body: string) => {
      notices.push({ subject, body });
      return { sent: true };
    }) as AsyncWorkReconcilerDeps['notify'],
    isStartupPass: makeProcessLifetimeStartupPass(),
    // NO lookupNames injection — the DEFAULT resolver is the thing under test.
  };
  const result = await runAsyncWorkReconciler(Date.now(), deps);
  assert.equal(result.touched, 2, `both rows must mark, got: ${JSON.stringify(result)}`);
  assert.equal(notices.length, 1, 'the startup notice must fire once');
  return notices[0].body;
}

describe('WP-18 reconciler default lookupNames redaction (S15)', () => {
  it('names the operator job by its text and the member job by the placeholder', async () => {
    const { MEMBER_REQUEST_PLACEHOLDER } = await loadS15();
    await seedReconcilerLedger(true);
    const body = await runStartupPass();
    assert.ok(body.includes('"operator job restart the relay"'), `operator job must be named by its text, got: ${body}`);
    assert.ok(
      body.includes(`${MEMBER_REQUEST_PLACEHOLDER} (${MEM_TASK})`),
      `member job must be named by the placeholder, got: ${body}`,
    );
    assert.ok(!body.includes('secret birthday planning'), 'member request text must never reach the notice');
  });

  it('a ledger with no tenants table fails closed: every job is named by the placeholder', async () => {
    const { MEMBER_REQUEST_PLACEHOLDER } = await loadS15();
    await seedReconcilerLedger(false);
    const body = await runStartupPass();
    assert.ok(
      body.includes(`${MEMBER_REQUEST_PLACEHOLDER} (${OP_TASK})`) && body.includes(`${MEMBER_REQUEST_PLACEHOLDER} (${MEM_TASK})`),
      `fail-closed ledger must placeholder every job, got: ${body}`,
    );
    assert.ok(!body.includes('operator job restart the relay'), 'no raw text may survive a fail-closed role read');
    assert.ok(!body.includes('secret birthday planning'));
  });
});
