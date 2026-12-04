/**
 * WP-B2: the per-ask evidence folder. Real ledger in a temp dir, real pa
 * redactSecrets; READER_DENY_GLOBS comes from pa/dist when slice B1 is built
 * and from a verbatim copy of the SPEC-B §3.1 list before that.
 */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync as realpathSyncLocal, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { appendEvent, createTask, openLedger, transitionTask, upsertTenant, __resetTenantRoleCacheForTests } from '../ledger.js';
import { closedTurns } from '../conversation-context.js';
import {
  ASK_EVIDENCE_DEFAULT_LIMITS,
  askEvidenceInUse,
  extractNamedPaths,
  laneRootAllowed,
  matchesDenyGlob,
  materializeAskEvidence,
  namedPathAllowed,
  releaseAskEvidence,
  sweepAskEvidence,
  type AskEvidenceDeps,
  type AskEvidenceInput,
} from '../ask-evidence.js';

const FALLBACK_DENY: readonly string[] = [
  '**/.env*', '**/*.env', '**/*secret*', '**/*token*.json', '**/.*token*', '**/*credential*',
  '**/*.pem', '**/*.key', '**/id_rsa*', '**/id_ed25519*', '**/*.p12', '**/*.sqlite*', '**/*.db', '**/*.db-*',
  '**/service-env*', '**/config.yaml*', '**/.git/**', '**/.ssh/**', '**/node_modules/**',
];

let redact: (s: string) => string = (s) => s;
let denyGlobs: readonly string[] = FALLBACK_DENY;

before(async () => {
  const red = (await import('../../../../pa/dist/src/lib/redact.js')) as { redactSecrets: (s: string) => string };
  redact = (s) => red.redactSecrets(s) as string;
  for (const m of ['followup-answer', 'quick-ask']) {
    try {
      const mod = (await import(`../../../../pa/dist/src/lib/model-router/${m}.js`)) as { READER_DENY_GLOBS?: readonly string[] };
      if (Array.isArray(mod.READER_DENY_GLOBS)) {
        denyGlobs = mod.READER_DENY_GLOBS;
        break;
      }
    } catch {
      /* not built yet */
    }
  }
});

interface Fx {
  db: ReturnType<typeof openLedger>;
  base: string;
  repo: string;
  paHome: string;
  filesDir: string;
  rootDir: string;
  outside: string;
  op: string;
  member: string;
  deps: AskEvidenceDeps;
  cleanup: () => void;
}

function fx(limits?: AskEvidenceDeps['limits']): Fx {
  const base = mkdtempSync(join(tmpdir(), 'vi-ask-evidence-'));
  const db = openLedger(join(base, 'ledger.sqlite'));
  const op = upsertTenant(db, { telegramUserId: 7101, telegramChatId: 7101, displayName: 'Op' }).tenant_id;
  const member = upsertTenant(db, { telegramUserId: 7102, telegramChatId: 7102, displayName: 'Mem' }).tenant_id;
  db.prepare("UPDATE tenants SET role = 'operator' WHERE tenant_id = ?").run(op);
  db.prepare("UPDATE tenants SET role = 'member' WHERE tenant_id = ?").run(member);
  __resetTenantRoleCacheForTests();
  const repo = join(base, 'repo');
  const paHome = join(base, 'pahome');
  const filesDir = join(base, 'files');
  const rootDir = join(base, 'voice-inbox-dir', 'ask-evidence');
  const outside = join(base, 'outside');
  for (const d of [repo, paHome, filesDir, outside]) mkdirSync(d, { recursive: true });
  const deps: AskEvidenceDeps = {
    db,
    rootDir,
    filesDir,
    repoRoot: repo,
    paHomeDir: paHome,
    workdirFor: (key) => join(paHome, 'topic-brains', key),
    redact,
    denyGlobs,
    ...(limits !== undefined ? { limits } : {}),
  };
  return {
    db, base, repo, paHome, filesDir, rootDir, outside, op, member, deps,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* closed */
      }
      rmSync(base, { recursive: true, force: true });
    },
  };
}

let clock = 0;
function turn(f: Fx, tenant: string, o: { conv?: string; request?: string; answer?: string; steps?: string[]; running?: boolean } = {}): { taskId: string; conversationId: string } {
  const task = createTask(f.db, tenant, { source: 'text', requestText: o.request ?? 'do the thing', ...(o.conv !== undefined ? { conversationId: o.conv } : {}) });
  clock += 1;
  f.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run(`2026-11-30T09:${String(Math.floor(clock / 60)).padStart(2, '0')}:${String(clock % 60).padStart(2, '0')}.000Z`, task.task_id);
  transitionTask(f.db, tenant, task.task_id, 'routed', { eventKind: 'task.routed' });
  transitionTask(f.db, tenant, task.task_id, 'running', { eventKind: 'task.progress', eventSummary: 'working' });
  for (const step of o.steps ?? []) appendEvent(f.db, tenant, task.task_id, 'task.progress', { summary: step, payload: { step } });
  if (o.running !== true) {
    transitionTask(f.db, tenant, task.task_id, 'done', { eventKind: 'task.completed', eventPayload: {}, resultSummary: o.answer ?? 'finished it' });
  }
  return { taskId: task.task_id, conversationId: task.conversation_id };
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function input(f: Fx, tenant: string, conv: string, over: Partial<AskEvidenceInput> = {}): AskEvidenceInput {
  return { kind: 'busy', tenantId: tenant, conversationId: conv, role: 'operator', question: 'where are we?', laneKeys: [], sessions: [], ...over };
}

const read = (dir: string, rel: string): string => readFileSync(join(dir, rel), 'utf8');

describe('ask-evidence', () => {
  it('E-U1 layout, modes and the index', async () => {
    const f = fx();
    try {
      const done = turn(f, f.op, { request: 'first job', answer: 'first answer', steps: ['step a'] });
      const run = turn(f, f.op, { conv: done.conversationId, request: 'second job', steps: ['s1', 's2'], running: true });
      mkdirSync(join(f.filesDir, done.taskId), { recursive: true });
      writeFileSync(join(f.filesDir, done.taskId, 'notes.txt'), 'attached text');
      writeFileSync(join(f.filesDir, done.taskId, 'audio.webm'), 'xx');
      const lane = join(f.paHome, 'topic-brains', '0_5');
      mkdirSync(lane, { recursive: true });
      const ev = await materializeAskEvidence(f.deps, input(f, f.op, done.conversationId, {
        runningTaskId: run.taskId,
        laneKeys: ['0_5'],
        sessions: [{ label: 'Session One', lines: ['ran npm test'] }],
      }));
      assert.ok(ev);
      // NTFS has no POSIX mode bits: the 0700/0600 modes are only observable off Windows
      if (process.platform !== 'win32') {
        assert.equal(statSync(ev.dir).mode & 0o777, 0o700);
        assert.equal(statSync(f.rootDir).mode & 0o777, 0o700);
        for (const p of walk(ev.dir)) assert.equal(statSync(p).mode & 0o777, 0o600, p);
      }
      assert.ok(askEvidenceInUse().has(ev.dir));
      for (const rel of ['live.md', 'asks.md', 'notes.md', 'conversation/index.md', 'conversation/turn-0001.md', 'sessions/01-session-one.md', 'files/attachments/' + done.taskId + '/notes.txt', 'INDEX.md']) {
        if (rel === 'asks.md' || rel === 'notes.md') continue;
        assert.ok(existsSync(join(ev.dir, rel)), rel);
      }
      assert.ok(!existsSync(join(ev.dir, 'files/attachments', done.taskId, 'audio.webm')));
      const idx = read(ev.dir, 'INDEX.md');
      assert.ok(idx.startsWith('# What this folder holds'));
      assert.match(idx, /- live\.md: /);
      assert.match(idx, /- conversation\/index\.md: .*\(1 turns\)/);
      assert.match(idx, /- sessions\/: .*\(1 sessions\)/);
      assert.match(idx, /- files\/attachments\/: /);
      assert.ok(!idx.includes('- parts.md'));
      assert.ok(!idx.includes('- files/named/'));
      assert.ok(!idx.includes('sessions/named.md'));
      assert.deepEqual(ev.readRoots, [require_real(lane)]);
      assert.match(idx, new RegExp('- ' + require_real(lane).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      await releaseAskEvidence(ev.dir);
    } finally {
      f.cleanup();
    }
  });

  it('E-U2 live.md holds every step', async () => {
    const f = fx();
    try {
      const steps = Array.from({ length: 40 }, (_, i) => `did thing ${i + 1}`);
      const run = turn(f, f.op, { request: 'big job', steps, running: true });
      const ev = await materializeAskEvidence(f.deps, input(f, f.op, run.conversationId, { runningTaskId: run.taskId }));
      assert.ok(ev);
      const live = read(ev.dir, 'live.md');
      // the fixture's own `working` transition is step 1, so thing N is step N+1
      for (let i = 1; i <= 40; i += 1) assert.ok(live.includes(`${i + 1}. did thing ${i}`), `step ${i}`);
      assert.ok(live.includes('1. working'));
      assert.equal(ev.stepCount, 41);
      assert.match(read(ev.dir, 'INDEX.md'), /all 41 progress steps/);
      await releaseAskEvidence(ev.dir);
      const none = await materializeAskEvidence(f.deps, input(f, f.op, run.conversationId));
      assert.ok(none);
      assert.ok(read(none.dir, 'live.md').includes('No work is running in this conversation right now.'));
      await releaseAskEvidence(none.dir);
    } finally {
      f.cleanup();
    }
  });

  it('E-U3 the size limit names what it left out', async () => {
    const f = fx({ maxTotalBytes: 300 });
    try {
      const done = turn(f, f.op, { request: 'r', answer: 'a'.repeat(2000) });
      const run = turn(f, f.op, { conv: done.conversationId, steps: ['x'], running: true });
      const ev = await materializeAskEvidence(f.deps, input(f, f.op, done.conversationId, { runningTaskId: run.taskId }));
      assert.ok(ev);
      const idx = read(ev.dir, 'INDEX.md');
      assert.match(idx, /## Left out\n- conversation\/turn-0001\.md: over the evidence size limit\./);
      assert.ok(ev.leftOut.some((l) => l.includes('over the evidence size limit')));
      assert.ok(!existsSync(join(ev.dir, 'conversation/turn-0001.md')));
      assert.ok(ev.bytes <= 300);
      await releaseAskEvidence(ev.dir);
    } finally {
      f.cleanup();
    }
  });

  it('E-U4 named paths: absolute, home, relative, trailing punctuation', () => {
    const base = mkdtempSync(join(tmpdir(), 'vi-named-'));
    try {
      const repo = join(base, 'repo');
      const lane = join(base, 'lane');
      const home = join(base, 'home');
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(lane, 'out'), { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(join(repo, 'src', 'a.ts'), '');
      writeFileSync(join(lane, 'out', 'b.csv'), '');
      writeFileSync(join(home, 'n.md'), '');
      const text = [
        `See ${join(base, 'abs', 'x.log')}, then \`${join(base, 'abs', 'y.txt')}\`.`,
        'Also ~/n.md; and src/a.ts! and (out/b.csv) plus nothing/missing.ts and ./not.',
      ].join('\n');
      const got = extractNamedPaths(text, { repoRoot: repo, laneDirs: [lane], home });
      assert.ok(got.includes(join(base, 'abs', 'x.log')), 'absolute with trailing comma stripped');
      assert.ok(got.includes(join(base, 'abs', 'y.txt')), 'absolute in backticks');
      assert.ok(got.includes(join(home, 'n.md')), 'home');
      assert.ok(got.includes(join(repo, 'src', 'a.ts')), 'relative to repo');
      assert.ok(got.includes(join(lane, 'out', 'b.csv')), 'relative to lane');
      assert.ok(!got.some((g) => g.includes('missing.ts')), 'nonexistent relative dropped');
      assert.equal(new Set(got).size, got.length);
      assert.ok(matchesDenyGlob('a/b/secrets.env', ['**/*secret*']));
      assert.ok(matchesDenyGlob('.git/config', ['**/.git/**']));
      assert.ok(!matchesDenyGlob('.git', ['**/.git/**']), 'final segment does not match a /** glob');
      assert.ok(!matchesDenyGlob('plans/x.md', denyGlobs));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('E-U5 named files: secrets, foreign folders, symlinks and hard links are refused', async () => {
    const f = fx();
    try {
      const canary = join(f.outside, 'canary.md');
      writeFileSync(canary, 'OUTSIDE-CANARY');
      const w = (p: string, c: string | Buffer): string => {
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, c);
        return p;
      };
      const secretsEnv = w(join(f.repo, 'secrets.env'), 'A=1');
      const cfg = w(join(f.repo, 'config.yaml'), 'k: v');
      const gitCfg = w(join(f.repo, '.git', 'config'), '[core]');
      const okRepo = w(join(f.repo, 'src', 'ok.ts'), 'export const ok = 1;');
      const link = join(f.repo, 'link.md');
      symlinkSync(canary, link);
      w(join(f.repo, 'orig.md'), 'twin');
      const hard = join(f.repo, 'hard.md');
      linkSync(join(f.repo, 'orig.md'), hard);
      const bin = w(join(f.repo, 'bin.dat'), Buffer.from([65, 0, 66]));
      const cli = w(join(f.paHome, 'cli-config', 'x'), 'c');
      const ledger = w(join(f.paHome, 'voice-inbox', 'ledger.sqlite'), 'db');
      const foreign = w(join(f.paHome, 'topic-brains', '0_5.t-1', 'x.md'), 'FOREIGN');
      const auth = w(join(f.paHome, 'auth', 'x.json'), '{}');
      const plan = w(join(f.paHome, 'plans', 'x.md'), 'plan text');
      const done = turn(f, f.op);
      const question = [secretsEnv, cfg, gitCfg, okRepo, link, hard, bin, cli, ledger, foreign, auth, plan].join(' and ');
      const ev = await materializeAskEvidence(f.deps, input(f, f.op, done.conversationId, { question }));
      assert.ok(ev);
      const reasonOf = (p: string): string | undefined => ev.leftOut.find((l) => l.startsWith(`${p}: `));
      assert.match(reasonOf(secretsEnv) ?? '', /name looks like a secret/);
      assert.match(reasonOf(cfg) ?? '', /name looks like a secret/);
      assert.match(reasonOf(gitCfg) ?? '', /name looks like a secret/);
      assert.match(reasonOf(link) ?? '', /not in a folder an Ask may read/);
      assert.match(reasonOf(hard) ?? '', /hard-linked file/);
      assert.match(reasonOf(bin) ?? '', /not a text file/);
      for (const p of [cli, ledger, foreign, auth]) assert.match(reasonOf(p) ?? '', /not in a folder an Ask may read/, p);
      const all = walk(ev.dir);
      const blob = all.map((p) => readFileSync(p, 'utf8')).join('\n');
      assert.ok(!blob.includes('OUTSIDE-CANARY') && !blob.includes('FOREIGN') && !blob.includes('A=1') && !blob.includes('twin'));
      assert.equal(read(ev.dir, 'files/named/pa-home/plans/x.md'), 'plan text');
      assert.equal(read(ev.dir, 'files/named/repo/src/ok.ts'), 'export const ok = 1;');
      assert.equal(all.filter((p) => relative(ev.dir, p).replace(/\\/g, '/').startsWith('files/named/')).length, 2);
      await releaseAskEvidence(ev.dir);
      // namedPathAllowed directly
      assert.deepEqual(namedPathAllowed(okRepo, { repoRoot: f.repo, paHomeDir: f.paHome, role: 'operator', denyGlobs }), { ok: true, root: 'repo', rel: 'src/ok.ts' });
      assert.equal(namedPathAllowed(okRepo, { repoRoot: f.repo, paHomeDir: f.paHome, role: 'member', denyGlobs }).ok, false);
    } finally {
      f.cleanup();
    }
  });

  it('E-U6 member: no named files, only her own lane root, only her own attachments', async () => {
    const f = fx();
    try {
      const opTurn = turn(f, f.op, { request: 'OPCANARY-request', answer: 'OPCANARY-answer', steps: ['OPCANARY-step'] });
      mkdirSync(join(f.filesDir, opTurn.taskId), { recursive: true });
      writeFileSync(join(f.filesDir, opTurn.taskId, 'op.txt'), 'OPCANARY-file');
      const opDoc = join(f.repo, 'doc.md');
      writeFileSync(opDoc, 'OPCANARY-repo');
      const mine = turn(f, f.member, { request: 'my job', answer: 'my answer' });
      mkdirSync(join(f.filesDir, mine.taskId), { recursive: true });
      writeFileSync(join(f.filesDir, mine.taskId, 'mine.txt'), 'my attachment');
      const lane = join(f.paHome, 'topic-brains', `0_5.${f.member}`);
      mkdirSync(lane, { recursive: true });
      mkdirSync(join(f.paHome, 'topic-brains', '0_5'), { recursive: true });
      const ev = await materializeAskEvidence(f.deps, input(f, f.member, mine.conversationId, {
        role: 'member',
        question: `read ${opDoc} and ${join(f.paHome, 'plans', 'x.md')}`,
        laneKeys: ['0_5', `0_5.${f.member}`],
        namedSessions: 'OPCANARY-named',
      }));
      assert.ok(ev);
      for (const p of walk(ev.dir)) assert.ok(!readFileSync(p, 'utf8').includes('OPCANARY'), p);
      assert.ok(!existsSync(join(ev.dir, 'files/named')));
      assert.ok(!existsSync(join(ev.dir, 'sessions/named.md')));
      assert.equal(read(ev.dir, `files/attachments/${mine.taskId}/mine.txt`), 'my attachment');
      assert.ok(!existsSync(join(ev.dir, 'files/attachments', opTurn.taskId)));
      assert.deepEqual(ev.readRoots, [require_real(lane)]);
      assert.equal(laneRootAllowed('0_5', f.member, 'member'), false);
      assert.equal(laneRootAllowed(`0_5.${f.member}`, f.member, 'member'), true);
      assert.equal(laneRootAllowed('0_5.t-999999', f.member, 'member'), false);
      assert.equal(laneRootAllowed('0_5', f.op, 'operator'), true);
      assert.equal(laneRootAllowed('-100_7', f.op, 'operator'), true);
      assert.equal(laneRootAllowed('0_5.t-1', f.op, 'operator'), false);
      await releaseAskEvidence(ev.dir);
    } finally {
      f.cleanup();
    }
  });

  it('E-U7 every written file is redacted', async () => {
    const f = fx();
    try {
      const secret = 'sk-ant-api03-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
      const run = turn(f, f.op, { steps: [`exported KEY=${secret} for the run`], running: true });
      const doc = join(f.repo, 'note.txt');
      writeFileSync(doc, `token ${secret}`);
      const ev = await materializeAskEvidence(f.deps, input(f, f.op, run.conversationId, { runningTaskId: run.taskId, question: `see ${doc}`, sessions: [{ label: 'S', lines: [secret] }] }));
      assert.ok(ev);
      assert.ok(redact(secret) !== secret, 'the redactor recognises the fixture secret');
      for (const p of walk(ev.dir)) assert.ok(!readFileSync(p, 'utf8').includes(secret), p);
      assert.ok(existsSync(join(ev.dir, 'files/named/repo/note.txt')));
      await releaseAskEvidence(ev.dir);
    } finally {
      f.cleanup();
    }
  });

  it('E-U8 release and sweep', async () => {
    const f = fx();
    try {
      const done = turn(f, f.op);
      const ev = await materializeAskEvidence(f.deps, input(f, f.op, done.conversationId));
      assert.ok(ev);
      const inUse = ev.dir;
      const nowMs = Date.now();
      const old = join(f.rootDir, `busy-${String(nowMs - 3_600_000).padStart(13, '0')}-deadbeef`);
      const fresh = join(f.rootDir, `notes-${String(nowMs).padStart(13, '0')}-cafebabe`);
      const unrelated = join(f.rootDir, 'keep-me');
      const oldInUse = join(f.rootDir, `busy-${String(nowMs - 3_600_000).padStart(13, '0')}-0badf00d`);
      for (const d of [old, fresh, unrelated, oldInUse]) {
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, 'x'), 'x');
      }
      const removed = await sweepAskEvidence(f.rootDir, 600_000, nowMs);
      assert.equal(removed, 2, 'old + old-looking unregistered folder removed');
      assert.ok(!existsSync(old));
      assert.ok(existsSync(fresh) && existsSync(unrelated) && existsSync(inUse));
      await releaseAskEvidence(inUse);
      assert.ok(!existsSync(inUse));
      assert.ok(!askEvidenceInUse().has(inUse));
      // an in-use folder with an old embedded time survives the sweep
      let clockNow = nowMs - 7_200_000;
      const aged = await materializeAskEvidence({ ...f.deps, now: () => clockNow }, input(f, f.op, done.conversationId));
      assert.ok(aged);
      clockNow = nowMs;
      assert.equal(await sweepAskEvidence(f.rootDir, 600_000, nowMs), 0);
      assert.ok(existsSync(aged.dir));
      await releaseAskEvidence(aged.dir);
      assert.ok(!existsSync(aged.dir));
      await releaseAskEvidence(join(f.base, 'not-an-evidence-dir'));
      assert.ok(existsSync(f.base));
      utimesSync(f.base, new Date(), new Date());
    } finally {
      f.cleanup();
    }
  });

  it('E-U9 closedTurns defaults are unchanged', () => {
    const f = fx();
    try {
      const steps = Array.from({ length: 20 }, (_, i) => `step ${i + 1} ` + 'z'.repeat(400));
      const t = turn(f, f.op, { steps, answer: 'q'.repeat(30000) });
      const def = closedTurns(f.db, f.op, t.conversationId);
      assert.equal(def.length, 1);
      assert.equal(def[0].steps.length, 12);
      assert.ok(def[0].steps[0].startsWith('step 9 '));
      assert.ok(def[0].steps.every((s) => s.length <= 300));
      assert.equal(def[0].answer.length, 20000 + ' [trimmed]'.length);
      assert.deepEqual(closedTurns(f.db, f.op, t.conversationId, {}), def);
      const uncut = closedTurns(f.db, f.op, t.conversationId, { maxSteps: Number.MAX_SAFE_INTEGER, stepMax: 4000, answerMax: Number.MAX_SAFE_INTEGER });
      assert.equal(uncut[0].steps.length, 21); // 20 + the fixture's `working` transition
      assert.equal(uncut[0].steps[1].length, 'step 1 '.length + 400);
      assert.equal(uncut[0].answer.length, 30000);
      assert.equal(ASK_EVIDENCE_DEFAULT_LIMITS.maxNamedFiles, 200);
    } finally {
      f.cleanup();
    }
  });
});

function require_real(p: string): string {
  return realpathSyncLocal(p);
}
