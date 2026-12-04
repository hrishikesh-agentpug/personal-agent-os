/**
 * member-tenant leak fence WP-3 (2026-11-18, spec
 * plans/2026-11-18-member-tenant-leak-SPEC.md SS6 WP-3.2/3.4) - glance.ts
 * topic-key to cwd derivation and the widened PWA_LANE_RESOURCE_RE grammar.
 *
 * Pinned contract:
 *  - GK1 (can-fail, RED pre-fix): a member tenant's transcript-tail read
 *    resolves the cwd from HER suffixed lane-brain dir
 *    (topic-brains/0_0.t-<tenant>), not the operator's bare 0_0.
 *  - GK2/GK4 (operator byte pins): an operator-role tenant keeps the bare
 *    topic-brains/0_0 (and legacy topic) cwd - byte-identical to HEAD.
 *  - GK3: an explicit role='member' tenants row resolves member (not just
 *    the fail-closed absent-row path).
 *  - GK5: the widened PWA_LANE_RESOURCE_RE pins.
 */
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
process.env.PA_HOME = join(tmpdir(), `glance-tenantkey-test-${process.pid}-${Date.now()}`);

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { writeFile } from 'fs/promises';
import { mkdirSync, statSync } from 'fs';
import { paHome } from '../src/paths.js';
import { flushLog } from '../src/lib/log.js';
import { resetTenantRoleCacheForTest } from '../src/lib/voice-inbox-ledger.js';
import { readWorkerTranscriptTail } from '../src/lib/model-router/glance.js';
import { cwdToClaudeProjectDir } from '../src/lib/session-discovery.js';
import { PWA_LANE_RESOURCE_RE } from '../src/lib/voice-inbox-entries.js';

const CONV = 'vi-gktenantconv001';
const MEMBER_TENANT = 't-199900000002';
const OPERATOR_TENANT = 't-op888000001';

function ledgerPath(): string {
  return join(paHome(), 'voice-inbox', 'ledger.sqlite');
}

/** Seeds tasks (+ optional tenants rows with a role column). No tenants row
 *  for a tenant id resolves member (clean absent-row path). */
function setupLedger(tasks: Array<{
  id: string;
  tenant: string;
  routed_to?: string | null;
  worker_cli?: string | null;
  worker_resource?: string | null;
  created_at?: string;
}>, tenants: Array<{ id: string; role: 'operator' | 'member' }> = []): void {
  mkdirSync(dirname(ledgerPath()), { recursive: true });
  const db = new Database(ledgerPath());
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (tenant_id TEXT PRIMARY KEY, role TEXT);
    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      request_text TEXT NOT NULL,
      state TEXT NOT NULL,
      routed_to TEXT,
      worker_cli TEXT,
      worker_resource TEXT,
      created_at TEXT NOT NULL
    );
  `);
  for (const t of tenants) {
    db.prepare('INSERT OR REPLACE INTO tenants (tenant_id, role) VALUES (?, ?);').run(t.id, t.role);
  }
  for (const t of tasks) {
    db.prepare(
      `INSERT OR REPLACE INTO tasks (task_id, tenant_id, request_text, state, worker_cli, worker_resource, created_at, routed_to)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(t.id, t.tenant, 'work the plan', 'running', t.worker_cli ?? null, t.worker_resource ?? null, t.created_at ?? '2026-11-18T00:00:00Z', t.routed_to ?? null);
  }
  db.close();
}

/** Seeds a claude-family session transcript (assistant lines) under the
 *  claude project dir derived from cwd. */
async function seedTranscript(cwd: string, marker: string): Promise<void> {
  const projectDir = join(paHome(), 'fake-user-home', '.claude', 'projects', cwdToClaudeProjectDir(cwd));
  mkdirSync(projectDir, { recursive: true });
  const lines = [
    JSON.stringify({ type: 'user', message: { content: 'start work' } }),
    JSON.stringify({ type: 'assistant', message: { content: `Line 1: ${marker}` } }),
    JSON.stringify({ type: 'assistant', message: { content: `Line 2: ${marker} follow-up` } }),
  ];
  await writeFile(join(projectDir, 'session-gk.jsonl'), lines.join('\n') + '\n', 'utf8');
}

function pathExists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  resetTenantRoleCacheForTest();
  process.env.TEST_SESSION_HOME = join(paHome(), 'fake-user-home');
});

afterEach(async () => {
  await flushLog();
  delete process.env.TEST_SESSION_HOME;
});

describe('glance tenant-partitioned cwd derivation (WP-3, 2026-11-18)', () => {
  it('GK1 can-fail: member tenant - transcript tail read from HER suffixed brain dir', async () => {
    setupLedger([
      { id: 'vi-gkmember000001', tenant: MEMBER_TENANT, routed_to: '0_0', worker_cli: 'claude', worker_resource: 'pwa-0_0-th1' },
    ]);
    const herDir = join(paHome(), 'topic-brains', `0_0.${MEMBER_TENANT}`);
    await seedTranscript(herDir, 'her private lane progress line');
    const tail = await readWorkerTranscriptTail(ledgerPath(), CONV, MEMBER_TENANT, ['vi-gkmember000001']);
    assert.ok(tail, 'expected a transcript tail read from her suffixed brain dir');
    assert.match(tail![0], /her private lane progress line/);
    assert.equal(pathExists(join(paHome(), 'topic-brains', '0_0')), false,
      'the operator bare brain dir was never created');
  });

  it('GK2 operator byte pin: operator tenant keeps the bare topic-brains/0_0 cwd', async () => {
    setupLedger(
      [{ id: 'vi-gkoperator0001', tenant: OPERATOR_TENANT, routed_to: '0_0', worker_cli: 'claude', worker_resource: 'pwa-0_0-th1' }],
      [{ id: OPERATOR_TENANT, role: 'operator' }],
    );
    const opDir = join(paHome(), 'topic-brains', '0_0');
    await seedTranscript(opDir, 'operator lane progress line');
    const tail = await readWorkerTranscriptTail(ledgerPath(), CONV, OPERATOR_TENANT, ['vi-gkoperator0001']);
    assert.ok(tail, 'expected a tail read from the bare operator brain dir');
    assert.match(tail![0], /operator lane progress line/);
  });

  it('GK3: an explicit role=member tenants row resolves member (not only the fail-closed path)', async () => {
    setupLedger(
      [{ id: 'vi-gkmember000002', tenant: MEMBER_TENANT, routed_to: '0_0', worker_cli: 'claude', worker_resource: 'pwa-0_0-th1' }],
      [{ id: MEMBER_TENANT, role: 'member' }],
    );
    const herDir = join(paHome(), 'topic-brains', `0_0.${MEMBER_TENANT}`);
    await seedTranscript(herDir, 'her explicit-member-role line');
    const tail = await readWorkerTranscriptTail(ledgerPath(), CONV, MEMBER_TENANT, ['vi-gkmember000002']);
    assert.ok(tail, 'expected a tail read from her suffixed brain dir');
    assert.match(tail![0], /her explicit-member-role line/);
  });

  it('GK4 byte pin: a legacy topic- resource derivation stays UNSUFFIXED for an operator tenant', async () => {
    setupLedger(
      [{ id: 'vi-gklegacy000001', tenant: OPERATOR_TENANT, routed_to: null, worker_cli: 'claude', worker_resource: 'topic-mytopic-th1' }],
      [{ id: OPERATOR_TENANT, role: 'operator' }],
    );
    const opDir = join(paHome(), 'topic-brains', 'mytopic');
    await seedTranscript(opDir, 'mytopic progress line');
    const tail = await readWorkerTranscriptTail(ledgerPath(), CONV, OPERATOR_TENANT, ['vi-gklegacy000001']);
    assert.ok(tail, 'expected a tail read from the unsuffixed legacy topic dir');
    assert.match(tail![0], /mytopic progress line/);
  });
});

describe('member glance never follows a brain project pointer (leak-fence code recheck, 2026-11-23)', () => {
  // A lane BRAIN.md may carry a `## Project pointers` CLAUDE.md path; glance
  // then reads the NEWEST claude session in that project dir. For a member
  // that dir is an operator project (its sessions are the operator's own
  // terminal transcripts) — her glance must stay in her own brain dir.
  async function seedPointerBrain(dir: string, projectDir: string): Promise<void> {
    mkdirSync(dir, { recursive: true });
    await writeFile(join(dir, 'BRAIN.md'),
      `# Brain\n\n## Project pointers\n- ${projectDir.replace(/\\/g, '/')}/CLAUDE.md\n`, 'utf8');
  }

  it('GK6 can-fail: a member brain pointer is ignored - the tail comes from HER dir', async () => {
    setupLedger(
      [{ id: 'vi-gkmember000003', tenant: MEMBER_TENANT, routed_to: '0_0', worker_cli: 'claude', worker_resource: 'pwa-0_0-th1' }],
      [{ id: MEMBER_TENANT, role: 'member' }],
    );
    const herDir = join(paHome(), 'topic-brains', `0_0.${MEMBER_TENANT}`);
    const opProject = join(paHome(), 'operator-project');
    await seedPointerBrain(herDir, opProject);
    await seedTranscript(opProject, 'OPERATOR REPO SESSION line');
    await seedTranscript(herDir, 'her own lane line');
    const tail = await readWorkerTranscriptTail(ledgerPath(), CONV, MEMBER_TENANT, ['vi-gkmember000003']);
    assert.ok(tail, 'expected a tail');
    assert.ok(tail!.every((l) => !l.includes('OPERATOR REPO SESSION')), `operator project session leaked: ${tail!.join(' | ')}`);
    assert.match(tail![0], /her own lane line/);
  });

  it('GK7 operator byte pin: an operator brain pointer is still followed', async () => {
    setupLedger(
      [{ id: 'vi-gkoperator0003', tenant: OPERATOR_TENANT, routed_to: '0_0', worker_cli: 'claude', worker_resource: 'pwa-0_0-th1' }],
      [{ id: OPERATOR_TENANT, role: 'operator' }],
    );
    const opDir = join(paHome(), 'topic-brains', '0_0');
    const opProject = join(paHome(), 'operator-project-2');
    await seedPointerBrain(opDir, opProject);
    await seedTranscript(opProject, 'operator project session line');
    const tail = await readWorkerTranscriptTail(ledgerPath(), CONV, OPERATOR_TENANT, ['vi-gkoperator0003']);
    assert.ok(tail, 'expected a tail');
    assert.match(tail![0], /operator project session line/);
  });
});

describe('widened PWA_LANE_RESOURCE_RE (WP-3 spec section 3.6, capture arity unchanged)', () => {
  it('GK5: a suffixed member resource parses; existing shapes and negatives unchanged', () => {
    const m = PWA_LANE_RESOURCE_RE.exec('pwa-0_5.t-199900000002-th3');
    assert.ok(m, 'a suffixed member resource must parse');
    assert.deepEqual(m?.slice(1), ['0', '5.t-199900000002', '3'], 'capture arity must stay 3; m[1]_m[2] = the store key');
    assert.deepEqual(PWA_LANE_RESOURCE_RE.exec('pwa-0_5-th3')?.slice(1), ['0', '5', '3']);
    assert.deepEqual(PWA_LANE_RESOURCE_RE.exec('pwa--100_0-th12')?.slice(1), ['-100', '0', '12']);
    assert.equal(PWA_LANE_RESOURCE_RE.test('pwa-0_5'), false);
    assert.equal(PWA_LANE_RESOURCE_RE.test('pwa-0_5-th'), false);
    assert.equal(PWA_LANE_RESOURCE_RE.test('pwa-0_5-th3x'), false);
    assert.equal(PWA_LANE_RESOURCE_RE.test('topic-0_5-th3'), false);
    assert.equal(PWA_LANE_RESOURCE_RE.test('xpwa-0_5-th3'), false);
  });
});
