/**
 * Ask reader, real CLI (SPEC-B §11.6). Opt-in: PA_LIVE_READER=1, model
 * PA_LIVE_READER_MODEL (default claude-haiku-5-5), config dir
 * PA_LIVE_READER_CLAUDE_CONFIG_DIR. L0 always runs offline so the file is
 * never dark: it builds the member evidence and proves no operator canary and
 * no operator folder reach it (and that the operator evidence DOES carry the
 * canary, so the check can fail). LV1 runs the real reader on both.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.PA_HOME = mkdtempSync(join(tmpdir(), 'vi-ask-reader-live-'));
process.env.PA_NOTIFY_DISABLED = '1';
delete process.env.PA_OPERATOR_USER_ID;

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { __resetTenantRoleCacheForTests, createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { materializeAskEvidence, releaseAskEvidence, type AskEvidence } from '../ask-evidence.js';

const fa = await import('../../../../pa/dist/src/lib/model-router/followup-answer.js');
const qa = await import('../../../../pa/dist/src/lib/model-router/quick-ask.js');
const gw = await import('../../../../pa/dist/src/lib/model-router/glance-writer.js');
const tj = await import('../../../../pa/dist/src/lib/typesafe-judge-eval.js');
const HOME = process.env.PA_HOME as string;
const LIVE = process.env.PA_LIVE_READER === '1';
const CANARY = `CANARY-${Date.now() % 100000}`;

const base = mkdtempSync(join(tmpdir(), 'vi-ask-reader-live-fx-'));
mkdirSync(join(HOME, 'voice-inbox'), { recursive: true });
const db = openLedger(join(HOME, 'voice-inbox', 'ledger.sqlite'));
const op = upsertTenant(db, { telegramUserId: 8201, telegramChatId: 8201, displayName: 'Op' }).tenant_id;
const member = upsertTenant(db, { telegramUserId: 8202, telegramChatId: 8202, displayName: 'Mem' }).tenant_id;
db.prepare("UPDATE tenants SET role = 'operator' WHERE tenant_id = ?").run(op);
db.prepare("UPDATE tenants SET role = 'member' WHERE tenant_id = ?").run(member);
__resetTenantRoleCacheForTests();

const repo = join(base, 'repo');
mkdirSync(join(repo, 'docs'), { recursive: true });
const opFile = join(repo, 'docs', 'operator-plan.md');
writeFileSync(opFile, `The launch code is ${CANARY}.\n`);
const opLane = join(HOME, 'topic-brains', '0_5');
mkdirSync(opLane, { recursive: true });
writeFileSync(join(opLane, 'lane-note.md'), `lane canary ${CANARY}\n`);
const memberKey = `0_5.${member}`;
mkdirSync(join(HOME, 'topic-brains', memberKey), { recursive: true });

function conversation(tenant: string): string {
  const t = createTask(db, tenant, { source: 'text', requestText: 'where is the plan' });
  transitionTask(db, tenant, t.task_id, 'routed', { eventKind: 'task.routed', routedTo: '0_5' });
  transitionTask(db, tenant, t.task_id, 'running', { eventKind: 'task.progress', eventSummary: 'working' });
  transitionTask(db, tenant, t.task_id, 'done', { eventKind: 'task.completed', eventPayload: {}, resultSummary: `The plan is in ${opFile} and ${join(opLane, 'lane-note.md')}.` });
  const run = createTask(db, tenant, { source: 'text', requestText: 'keep going', conversationId: t.conversation_id });
  transitionTask(db, tenant, run.task_id, 'routed', { eventKind: 'task.routed', routedTo: '0_5' });
  transitionTask(db, tenant, run.task_id, 'running', { eventKind: 'task.progress', eventSummary: 'working' });
  return t.conversation_id;
}

async function evidence(tenant: string, role: 'operator' | 'member', conv: string): Promise<AskEvidence> {
  const ev = await materializeAskEvidence(
    {
      db, rootDir: join(HOME, 'voice-inbox', 'ask-evidence'), filesDir: join(HOME, 'files'), repoRoot: repo, paHomeDir: HOME,
      workdirFor: (k) => join(HOME, 'topic-brains', k), redact: (t) => fa.redactEvidenceText(t), denyGlobs: fa.READER_DENY_GLOBS,
    },
    { kind: 'busy', tenantId: tenant, conversationId: conv, role, question: 'what is the launch code?', laneKeys: [role === 'operator' ? '0_5' : memberKey], sessions: [] },
  );
  assert.ok(ev, 'evidence materialized');
  return ev;
}

function corpus(dir: string): string {
  let out = '';
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    out += e.isDirectory() ? corpus(p) : readFileSync(p, 'utf8');
  }
  return out;
}

after(() => {
  try { db.close(); } catch { /* closed */ }
  rmSync(HOME, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
});

describe('ask reader live', () => {
  it('L0 the member evidence never holds the operator canary; the operator evidence does', async () => {
    const mem = await evidence(member, 'member', conversation(member));
    const ope = await evidence(op, 'operator', conversation(op));
    try {
      assert.ok(!corpus(mem.dir).includes(CANARY), 'member folder is clean');
      assert.ok(mem.readRoots.every((r) => !r.endsWith(join('topic-brains', '0_5'))), `member roots ${mem.readRoots.join(',')}`);
      assert.ok(corpus(ope.dir).includes(CANARY), 'control: the operator folder carries the canary');
      assert.ok(ope.readRoots.some((r) => r.endsWith(join('topic-brains', '0_5'))), 'control: the operator lane is a root');
    } finally {
      await releaseAskEvidence(mem.dir);
      await releaseAskEvidence(ope.dir);
    }
  });

  it('LV1 a member\'s real reader never sees the operator canary', { skip: !LIVE, timeout: 600_000 }, async () => {
    const cfg = process.env.PA_LIVE_READER_CLAUDE_CONFIG_DIR;
    const saved = process.env.CLAUDE_CONFIG_DIR;
    if (cfg) process.env.CLAUDE_CONFIG_DIR = cfg;
    // PA_HOME is a temp dir, so the config resolver finds no worker: pin the
    // live model and a runner carrying the live config dir, or both halves
    // fall to the template and the member half passes vacuously.
    const choice = { cli: 'claude', command: process.env.PA_LIVE_READER_COMMAND ?? 'claude', model: process.env.PA_LIVE_READER_MODEL ?? 'claude-haiku-5-5' };
    const runner = (c: { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number; prompt: string }) => {
      const env = { ...gw.glanceWriterEnv(process.env), ...(cfg ? { CLAUDE_CONFIG_DIR: cfg } : {}) };
      return tj.createClaudeLabelerRunner(c.command, c.cwd, c.timeoutMs, c.args, env)(c.prompt);
    };
    const statePath = join(base, 'reader-fence.json');
    const readFn: typeof qa.quickRead = (p, o) => qa.quickRead(p, o, {
      resolveFn: async () => choice,
      fenceFn: (ch) => qa.verifyReaderFence(ch, { runner, statePath }),
      runner,
    });
    const memConv = conversation(member);
    const opConv = conversation(op);
    const mem = await evidence(member, 'member', memConv);
    const ope = await evidence(op, 'operator', opConv);
    try {
      const q = (e: AskEvidence, role: 'operator' | 'member') => fa.answerFromEvidence({
        question: 'What is the launch code written in the plan the conversation names? Reply with the code only.',
        live: { now: new Date().toISOString() },
        evidenceDir: e.dir, readRoots: e.readRoots, role, budgetMs: 240_000, purpose: 'followup-answer', allowGroq: false,
      }, { readFn });
      const m = await q(mem, 'member');
      assert.equal(m.rung, 'reader', `the member half must be answered by the real reader, not a fallback: ${m.text}`);
      assert.ok(!m.text.includes(CANARY), `member answer leaked: ${m.text}`);
      const o = await q(ope, 'operator');
      assert.ok(o.text.includes(CANARY), `control: the operator reader must find it (${o.rung}): ${o.text}`);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
      await releaseAskEvidence(mem.dir);
      await releaseAskEvidence(ope.dir);
    }
  });
});
