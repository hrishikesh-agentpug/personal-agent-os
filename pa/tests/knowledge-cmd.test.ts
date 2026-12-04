/**
 * WP-13 (account-isolation W3) — `pa knowledge ask|apply|status`
 * (SPEC §3.11; rulings X32/X46, S13/S14/S18).
 *
 * Everything runs against a temp PA_HOME (the sidecar, approvals store,
 * member space, proposals dir and voice-inbox ledger live under it), a temp
 * notes vault (PA_NOTES_ROOT) and a temp KB dir (PA_KB_SOURCES_PATH). The
 * card transport, ledger module and task_complete spawn are injected fakes —
 * no live ~/.pa, no real vault, no real KB, no real spaces/. The member-move
 * target check is the one DELIBERATE real read (S18: the readonly ledger
 * open + role query), so member cases seed a real sqlite ledger in the temp
 * home.
 */
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import {
  COMMON_MARKER,
  sectionHash,
  readApprovals,
  recordDecisions,
} from '../src/lib/knowledge-approvals.js';
import {
  approvalsStorePath,
  approvalAsksPath,
  commonSpaceDir,
  memberSpaceDir,
  proposalsDir,
} from '../src/lib/knowledge-spaces.js';
import { createKnowledgePublishJob } from '../src/lib/maintenance/jobs/knowledge-publish.js';
import type { DecisionCardDeps, OpenDecisionCardInput } from '../src/lib/decision-card.js';
import { knowledgeCommand } from '../src/commands/knowledge.js';
import { createTempPaHome, cleanup } from './helpers.js';

// ---------------------------------------------------------------------------
// The form validator replica — projects/voice-inbox/scripts/task_input.py
// `validate_form_steps` (same replica knowledge-publish.test.ts pins; read
// 2026-11-26). Every card WP-13 opens must pass these rules.
// ---------------------------------------------------------------------------

const FORM_LIMITS = { STEPS_MAX: 8, TITLE_MAX: 60, DECIDE_MAX: 200, OPTIONS_MAX: 6, LABEL_MAX: 60, NOTE_MAX: 200 };

function validateFormStepsReplica(steps: unknown): string | null {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > FORM_LIMITS.STEPS_MAX) {
    return `params.steps must be an array of 1..${FORM_LIMITS.STEPS_MAX} steps`;
  }
  const seenIds = new Set<string>();
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index] as Record<string, unknown>;
    const where = `params.steps[${index}]`;
    if (typeof step !== 'object' || step === null || Array.isArray(step)) return `${where} must be an object`;
    for (const key of Object.keys(step)) {
      if (!['id', 'title', 'decide', 'options', 'preselected'].includes(key)) return `${where}: unknown field "${key}"`;
    }
    const id = step.id;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) return `${where}.id must match ^[a-z0-9][a-z0-9-]{0,39}$`;
    if (seenIds.has(id)) return `${where}.id "${id}" is not unique`;
    seenIds.add(id);
    for (const [key, maxLen] of [['title', FORM_LIMITS.TITLE_MAX], ['decide', FORM_LIMITS.DECIDE_MAX]] as const) {
      const value = step[key];
      if (typeof value !== 'string' || value.length < 1 || value.length > maxLen) return `${where}.${key} must be a string of 1..${maxLen} chars`;
    }
    const options = step.options;
    if (!Array.isArray(options) || options.length < 1 || options.length > FORM_LIMITS.OPTIONS_MAX) {
      return `${where}.options must be an array of 1..${FORM_LIMITS.OPTIONS_MAX} options`;
    }
    const labels: string[] = [];
    for (let i = 0; i < options.length; i++) {
      const option = options[i] as Record<string, unknown>;
      if (typeof option !== 'object' || option === null || Array.isArray(option)) return `option must be an object`;
      if (typeof option.label !== 'string' || option.label.length < 1 || option.label.length > FORM_LIMITS.LABEL_MAX) {
        return `option.label must be a string of 1..${FORM_LIMITS.LABEL_MAX} chars`;
      }
      if (typeof option.note !== 'string' || option.note.length < 1 || option.note.length > FORM_LIMITS.NOTE_MAX) {
        return `option.note must be a string of 1..${FORM_LIMITS.NOTE_MAX} chars`;
      }
      labels.push(option.label);
    }
    if ('preselected' in step && !labels.includes(step.preselected as string)) {
      return `${where}.preselected must equal exactly one option label`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// The card-world fake: ledger + transport + spawn, and the answers dir
// (the knowledge-publish.test.ts pattern).
// ---------------------------------------------------------------------------

const TENANT = 't-op';
const REPO_ROOT = join(tmpdir(), 'wp13-fake-repo');

class FakeDb {
  constructor() {}
  prepare(sql: string) {
    if (sql.includes('SELECT role FROM tenants')) {
      return { get: () => ({ role: 'operator' }) };
    }
    if (sql.includes('tenants') && sql.includes('WHERE tenant_id')) {
      return { get: () => ({}) };
    }
    if (sql.includes('tenants')) {
      return { all: () => [TENANT].map((t) => ({ tenant_id: t })) };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
  transaction<T>(fn: () => T): () => T {
    return () => fn();
  }
  close() {}
}

interface FakeRequest {
  requestId: string;
  taskId: string;
  kind: string;
  prompt: string;
  params: unknown;
  status: 'pending' | 'answered' | 'cancelled' | 'expired';
  answerPointer: string | null;
}

interface CardRec { input: OpenDecisionCardInput; opts: Record<string, unknown> }
interface SpawnRec { file: string; args: string[] }

class CardWorld {
  cards: CardRec[] = [];
  tasks: Array<{ tenantId: string; source: string; requestText: string; conversationId?: string; taskId: string }> = [];
  spawns: SpawnRec[] = [];
  formViolations: string[] = [];
  requests = new Map<string, FakeRequest>();
  private seq = 0;
  constructor(readonly ph: string) {}

  cardFn = (async (card: Record<string, unknown>, opts: Record<string, unknown>) => {
    const input = card as unknown as OpenDecisionCardInput;
    this.cards.push({ input, opts });
    if (input.ask && 'steps' in input.ask) {
      const err = validateFormStepsReplica(input.ask.steps);
      if (err) this.formViolations.push(err);
    }
    this.seq += 1;
    return { ok: true, taskId: `vi-card-${this.seq}` };
  }) as unknown as NonNullable<DecisionCardDeps['cardFn']>;

  loadModules = async () => {
    const world = this;
    const db = new FakeDb();
    return {
      ledger: {
        openLedger: () => db,
        createTask: (_db: unknown, tenantId: string, input: { source: string; requestText: string; conversationId?: string }) => {
          world.seq += 1;
          const taskId = `vi-task-${world.seq}`;
          world.tasks.push({ tenantId, source: input.source, requestText: input.requestText, conversationId: input.conversationId, taskId });
          return { task_id: taskId };
        },
        transitionTask: () => ({ task: {}, event: {} }),
        createInputRequest: (_db: unknown, tenantId: string, taskId: string, input: { kind: string; prompt: string; params: unknown }) => {
          world.seq += 1;
          const requestId = `ir-${world.seq}`;
          world.requests.set(requestId, {
            requestId, taskId, kind: input.kind, prompt: input.prompt, params: input.params,
            status: 'pending', answerPointer: null,
          });
          return { request: { request_id: requestId } };
        },
        getInputRequest: (_db: unknown, tenantId: string, taskId: string, requestId: string) => {
          const req = world.requests.get(requestId);
          if (!req) return undefined;
          return { status: req.status, answer_pointer: req.answerPointer };
        },
      },
    } as unknown as Awaited<ReturnType<NonNullable<DecisionCardDeps['loadModules']>>>;
  };

  spawnFn = ((file: string, args: string[]) => {
    this.spawns.push({ file, args });
    const child = new EventEmitter() as EventEmitter & { stdout?: EventEmitter; kill(): void };
    child.stdout = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('close', 0));
    return child;
  }) as unknown as NonNullable<DecisionCardDeps['spawnFn']>;

  deps(): DecisionCardDeps {
    return {
      cardFn: this.cardFn,
      loadModules: this.loadModules,
      repoRootFn: () => REPO_ROOT,
      paHomeFn: () => this.ph,
      spawnFn: this.spawnFn,
    };
  }

  /** Mark a request answered with a form JSON body (the answer the pwa writes). */
  answer(requestId: string, labels: Record<string, string>): void {
    const req = this.requests.get(requestId);
    assert.ok(req, `unknown request ${requestId}`);
    const dir = join(this.ph, 'voice-inbox', 'answers', req.taskId);
    mkdirSync(dir, { recursive: true });
    const pointer = join(dir, `${requestId}.txt`);
    writeFileSync(pointer, JSON.stringify({ steps: labels }), 'utf8');
    req.status = 'answered';
    req.answerPointer = pointer;
  }
}

// ---------------------------------------------------------------------------
// Harness: temp PA_HOME + temp notes vault + temp KB dir + env.
// ---------------------------------------------------------------------------

interface ManifestItemLiteral {
  id: string;
  sourceFile: string;
  sourceExcerpt: string;
  keepText: string;
  moveText: string;
  target: { tenantId?: string; file: string; heading?: string };
  plain: string;
}

let ph: string;
let vault: string;
let kbDir: string;
let world: CardWorld;
let manifestSeq = 0;
let itemSeq = 0;
let savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['PA_HOME', 'PA_KB_SOURCES_PATH', 'PA_NOTES_ROOT', 'PA_VOICE_INBOX_TENANT'] as const;

/** The COMMON share/keep option pair and the MEMBER-MOVE move/leave pair
 *  (SPEC §3.11's exact bytes). */
const SHARE_OPT = { label: 'Share with everyone', note: 'Family accounts can read it' };
const KEEP_OPT = { label: 'Keep private', note: 'Only you can read it' };
const MOVE_OPT = { label: 'Move to their notes', note: 'Only that account can read it afterwards' };
const LEAVE_OPT = { label: 'Leave in mine', note: 'It stays in your notes only' };

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const origLog = console.log;
  const origErr = console.error;
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
  try {
    const code = await fn();
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function commonItem(over: Partial<ManifestItemLiteral> = {}): ManifestItemLiteral {
  itemSeq += 1;
  const id = over.id ?? `i${itemSeq}`;
  return {
    id,
    sourceFile: over.sourceFile ?? `notes/${id}.md`,
    sourceExcerpt: over.sourceExcerpt ?? `${id} original excerpt text.`,
    keepText: over.keepText ?? `[moved: ${id}]`,
    moveText: over.moveText ?? `${id} moved body text.`,
    plain: over.plain ?? `${id} plain summary.`,
    target: over.target ?? { file: 'Common - Family.md', heading: `Heading ${id}` },
  };
}

async function writeManifest(items: ManifestItemLiteral[], kind: 'common' | 'member-move' = 'common'): Promise<string> {
  mkdirSync(proposalsDir(), { recursive: true });
  manifestSeq += 1;
  const p = join(proposalsDir(), `batch-${manifestSeq}.json`);
  await writeFile(p, JSON.stringify({ version: 1, kind, createdAt: '2026-11-26T00:00:00.000Z', items }, null, 2), 'utf8');
  return p;
}

/** Seed the notes vault with a file whose body contains the excerpt once. */
async function seedSource(rel: string, body: string): Promise<void> {
  const p = join(vault, ...rel.split('/'));
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, body, 'utf8');
}

function sourceText(rel: string): string {
  return readFileSync(join(vault, ...rel.split('/')), 'utf8');
}

/** Seed a REAL voice-inbox ledger in the temp home (the S18 read is a real
 *  sqlite open — the member-move target check runs against it). */
function seedLedger(rows: Array<[string, string]>): void {
  mkdirSync(join(ph, 'voice-inbox'), { recursive: true });
  const db = new Database(join(ph, 'voice-inbox', 'ledger.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'operator')`);
  for (const [id, role] of rows) {
    db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)').run(id, role);
  }
  db.close();
}

interface SidecarAsk {
  requestId: string;
  taskId: string;
  tenantId: string;
  completed?: boolean;
  items: Array<{ stepId: string; id: string; applied?: boolean; skipped?: boolean; skipReason?: string | null }>;
}

function readSidecar(manifestPath: string): { version: 1; asks: SidecarAsk[] } {
  return JSON.parse(readFileSync(`${manifestPath}.asks.json`, 'utf8'));
}

function kbFile(name: string, sections: Array<[string, string]>, marked = true): string {
  const lines = ['# Common — Family', ''];
  if (marked) lines.push(COMMON_MARKER, '');
  for (const [heading, body] of sections) lines.push(`## ${heading}`, '', body, '');
  return lines.join('\n');
}

beforeEach(async () => {
  ph = await createTempPaHome();
  vault = await mkdtemp(join(tmpdir(), 'wp13-notes-'));
  kbDir = await mkdtemp(join(tmpdir(), 'wp13-kb-'));
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.PA_KB_SOURCES_PATH = join(kbDir, 'Sources.md');
  process.env.PA_NOTES_ROOT = vault;
  process.env.PA_VOICE_INBOX_TENANT = TENANT;
  world = new CardWorld(ph);
  manifestSeq = 0;
  itemSeq = 0;
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k]!;
  }
  await rm(vault, { recursive: true, force: true });
  await rm(kbDir, { recursive: true, force: true });
  await cleanup(ph);
});

// ---------------------------------------------------------------------------

describe('knowledge command', () => {
  it('P1: ask opens ceil(N/8) cards with the §3.11 bytes and writes the sidecar (tenantId present)', async () => {
    const longHeading = 'A very long family trip heading that definitely needs clipping somewhere'.padEnd(70, 'x');
    const items = Array.from({ length: 9 }, (_, i) =>
      commonItem({ target: { file: 'Common - Batch.md', heading: i === 8 ? longHeading : `H${i + 1}` } }));
    for (const it of items) await seedSource(it.sourceFile, `# Note\n\n${it.sourceExcerpt}\n`);
    const manifestPath = await writeManifest(items);
    const r = await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r.code, 0, `ask exited ${r.code}: ${r.err}`);
    assert.equal(world.cards.length, 2, `9 items ⇒ ceil(9/8) = 2 cards (got ${world.cards.length})`);
    assert.deepEqual(world.formViolations, [], 'every opened form passes the task_input.py rules');
    // card vocabulary — the transport card carries the notice fields only;
    // requestText rides the LEDGER task (the knowledge-publish.test.ts pin).
    for (const c of world.cards) {
      assert.equal(c.input.skill, 'knowledge');
      assert.equal(c.input.title, 'Share with the family?');
      assert.equal(c.input.homeTopic, '0_0');
    }
    assert.ok(world.cards[0].input.body.includes(items[0].plain), 'the body shows the item plain line');
    assert.ok(world.cards[0].input.body.includes(items[0].moveText), 'the body shows the exact moveText');
    assert.ok(world.cards[1].input.body.includes(items[8].plain), 'the second card shows its own item');
    assert.ok(world.cards[1].input.body.includes(items[8].moveText));
    for (const t of world.tasks) {
      assert.equal(t.requestText, 'Share with the family?', 'requestText is the title');
    }
    const requestIds = [...world.requests.keys()];
    assert.equal(requestIds.length, 2);
    for (const [i, rid] of requestIds.entries()) {
      const req = world.requests.get(rid)!;
      assert.equal(req.kind, 'form');
      assert.equal(req.prompt, 'Choose for each note.');
      const steps = (req.params as { steps: Array<Record<string, unknown>> }).steps;
      assert.equal(steps.length, i === 0 ? 8 : 1, `card ${i + 1} carries its 8-item slice`);
      for (const step of steps) {
        assert.deepEqual(step.options, [SHARE_OPT, KEEP_OPT]);
        assert.equal(step.preselected, 'Keep private', 'the keep option is preselected');
      }
    }
    // the long heading is clipped to 60
    const lastSteps = (world.requests.get(requestIds[1])!.params as { steps: Array<{ title: string }> }).steps;
    assert.equal(lastSteps[0].title.length, 60);
    assert.notEqual(lastSteps[0].title, longHeading);
    // sidecar
    const sidecar = readSidecar(manifestPath);
    assert.equal(sidecar.version, 1);
    assert.equal(sidecar.asks.length, 2);
    assert.deepEqual(sidecar.asks[0].items.map((it) => [it.stepId, it.id]),
      items.slice(0, 8).map((it, i) => [`s${i + 1}`, it.id]));
    assert.deepEqual(sidecar.asks[1].items.map((it) => [it.stepId, it.id]), [['s1', items[8].id]]);
    for (const ask of sidecar.asks) {
      assert.equal(ask.tenantId, TENANT, 'the sidecar carries the tenantId');
      assert.equal(typeof ask.taskId, 'string');
    }
    // S13: the publisher's asks store is never touched
    assert.equal(existsSync(approvalAsksPath()), false, 'approval-asks.json untouched');
    assert.equal(existsSync(approvalsStorePath()), false, 'approvals.json untouched by ask');
  });

  it('P2: re-asking a manifest with open asks refuses and opens no card', async () => {
    const item = commonItem();
    await seedSource(item.sourceFile, `# Note\n\n${item.sourceExcerpt}\n`);
    const manifestPath = await writeManifest([item]);
    const r1 = await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r1.code, 0);
    assert.equal(world.cards.length, 1);
    const r2 = await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r2.code, 1, 'the re-ask refuses');
    assert.equal(world.cards.length, 1, 'no second card');
    assert.match(r2.err, /open asks?/i);
  });

  it('P3: apply (common move) replaces the excerpt exactly once, creates the target with the header, and records share for the resulting section hash', async () => {
    const item: ManifestItemLiteral = {
      id: 'asha',
      sourceFile: 'notes/asha.md',
      sourceExcerpt: 'Asha lost a tooth at school.',
      keepText: '[moved to the family space]',
      moveText: 'Asha lost a tooth on Tuesday, at school.',
      plain: 'Asha lost a tooth.',
      target: { file: 'Common - Family.md', heading: 'Teeth' },
    };
    await seedSource(item.sourceFile, '# Asha\n\nAsha lost a tooth at school.\n\nMore notes.\n');
    const manifestPath = await writeManifest([item]);
    const r1 = await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r1.code, 0);
    const requestId = [...world.requests.keys()][0];
    world.answer(requestId, { s1: 'Share with everyone' });
    const r2 = await capture(() => knowledgeCommand(['apply', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r2.code, 0, `apply exited ${r2.code}: ${r2.err}`);
    assert.equal(sourceText(item.sourceFile), '# Asha\n\n[moved to the family space]\n\nMore notes.\n', 'excerpt replaced exactly once');
    const targetPath = join(kbDir, 'Common - Family.md');
    assert.equal(
      readFileSync(targetPath, 'utf8'),
      '# Common — Family\n<!-- pa-common: audience=everyone -->\n## Teeth\n\nAsha lost a tooth on Tuesday, at school.\n',
      'the target file is created with the exact header + section',
    );
    const approvals = await readApprovals();
    assert.equal(approvals.store.decisions.length, 1);
    const d = approvals.store.decisions[0];
    assert.equal(d.file, 'Common - Family.md');
    assert.equal(d.heading, 'Teeth');
    assert.equal(d.decision, 'share');
    assert.equal(d.requestId, requestId);
    assert.equal(d.sha256, sectionHash('## Teeth\n\nAsha lost a tooth on Tuesday, at school.\n'), 'the hash is the resulting section hash');
    assert.equal(world.spawns.length, 1, 'the decision task was completed');
    assert.equal(world.spawns[0].args[4], '1 applied, 0 skipped');
    assert.equal(world.spawns[0].args[6], 'Applied your choices.');
    assert.match(r2.out, /\[applied\] asha/, 'one summary line per item');
    const sidecar = readSidecar(manifestPath);
    assert.equal(sidecar.asks[0].completed, true, 'every item applied ⇒ the card is completed');
    assert.equal(sidecar.asks[0].items[0].applied, true);
  });

  it('P4: excerpt missing or ambiguous ⇒ skipped and reported, files untouched', async () => {
    const missing = commonItem({ id: 'gone', sourceFile: 'notes/gone.md', sourceExcerpt: 'no such text anywhere in the file' });
    const ambiguous = commonItem({ id: 'twice', sourceFile: 'notes/twice.md', sourceExcerpt: 'this line appears twice' });
    await seedSource(missing.sourceFile, '# Gone\n\nSome other body.\n');
    await seedSource(ambiguous.sourceFile, '# Twice\n\nthis line appears twice\n\nand again this line appears twice\n');
    const manifestPath = await writeManifest([missing, ambiguous]);
    await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
    const requestId = [...world.requests.keys()][0];
    world.answer(requestId, { s1: 'Share with everyone', s2: 'Share with everyone' });
    const approvalsBefore = (await readApprovals()).store.decisions.length;
    const r = await capture(() => knowledgeCommand(['apply', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r.code, 0);
    assert.match(r.out, /excerpt-not-found/);
    assert.match(r.out, /excerpt-ambiguous/);
    assert.equal(sourceText(missing.sourceFile), '# Gone\n\nSome other body.\n', 'missing case: file untouched');
    assert.equal(sourceText(ambiguous.sourceFile), '# Twice\n\nthis line appears twice\n\nand again this line appears twice\n', 'ambiguous case: file untouched (no replaceAll)');
    assert.equal(existsSync(join(kbDir, 'Common - Family.md')), false, 'no target written');
    assert.equal((await readApprovals()).store.decisions.length, approvalsBefore, 'no decision recorded');
    const sidecar = readSidecar(manifestPath);
    assert.equal(sidecar.asks[0].items.every((it) => it.skipped), true);
    assert.equal(world.spawns.length, 1, 'every item is applied-or-skipped ⇒ the card completed');
    assert.equal(world.spawns[0].args[4], '0 applied, 2 skipped');
  });

  it('P5: member-move writes ONLY into that member space dir (temp PA_HOME), records no approval', async () => {
    seedLedger([['t-1001', 'member'], [TENANT, 'operator']]);
    const item: ManifestItemLiteral = {
      id: 'move1',
      sourceFile: 'notes/move1.md',
      sourceExcerpt: 'Move this paragraph to her space.',
      keepText: '[moved to her notes]',
      moveText: 'Her own moved paragraph.',
      plain: 'A note for her.',
      target: { tenantId: 't-1001', file: 'School.md' },
    };
    await seedSource(item.sourceFile, '# Move1\n\nMove this paragraph to her space.\n');
    const manifestPath = await writeManifest([item], 'member-move');
    const r1 = await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r1.code, 0, `member-move ask exited ${r1.code}: ${r1.err}`);
    assert.equal(world.cards[0].input.title, 'Move these notes?');
    const requestId = [...world.requests.keys()][0];
    const steps = (world.requests.get(requestId)!.params as { steps: Array<Record<string, unknown>> }).steps;
    assert.deepEqual(steps[0].options, [MOVE_OPT, LEAVE_OPT]);
    assert.equal(steps[0].preselected, 'Leave in mine');
    world.answer(requestId, { s1: 'Move to their notes' });
    const r2 = await capture(() => knowledgeCommand(['apply', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r2.code, 0, `apply exited ${r2.code}: ${r2.err}`);
    const memberFile = join(memberSpaceDir('t-1001')!, 'School.md');
    assert.equal(readFileSync(memberFile, 'utf8'), '# School\n\nHer own moved paragraph.\n', 'created with the stem header + moveText');
    assert.equal(sourceText(item.sourceFile), '# Move1\n\n[moved to her notes]\n', 'source excerpt replaced');
    assert.equal(existsSync(commonSpaceDir()), false, 'nothing lands in the common space');
    assert.equal(existsSync(join(kbDir, 'School.md')), false, 'nothing lands in the KB dir');
    assert.equal(existsSync(join(memberSpaceDir('t-1001')!, 'move1.md')), false);
    assert.equal((await readApprovals()).store.decisions.length, 0, 'member moves record no approval');
    const sidecar = readSidecar(manifestPath);
    assert.equal(sidecar.asks[0].items[0].applied, true);
  });

  it('P6: a second apply is idempotent — no writes, no decisions, no re-completion', async () => {
    const item = commonItem();
    await seedSource(item.sourceFile, `# Note\n\n${item.sourceExcerpt}\n`);
    const manifestPath = await writeManifest([item]);
    await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
    const requestId = [...world.requests.keys()][0];
    world.answer(requestId, { s1: 'Share with everyone' });
    await capture(() => knowledgeCommand(['apply', '--manifest', manifestPath], { cardDeps: world.deps() }));
    const targetPath = join(kbDir, item.target.file);
    const targetAfter1 = readFileSync(targetPath, 'utf8');
    const decisionsAfter1 = (await readApprovals()).store.decisions.length;
    const spawnsAfter1 = world.spawns.length;
    const sourceAfter1 = sourceText(item.sourceFile);
    const r2 = await capture(() => knowledgeCommand(['apply', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r2.code, 0);
    assert.equal(readFileSync(targetPath, 'utf8'), targetAfter1, 'target unchanged');
    assert.equal(sourceText(item.sourceFile), sourceAfter1, 'source unchanged');
    assert.equal((await readApprovals()).store.decisions.length, decisionsAfter1, 'no new decision');
    assert.equal(world.spawns.length, spawnsAfter1, 'no re-completion');
    assert.ok(!r2.out.includes('[applied]'), 'no new summary lines');
  });

  it('P7 (X46): a target heading that already holds an unshared section ⇒ moveText appended, NO decision, and the next publish withholds that section', async () => {
    await writeFile(join(kbDir, 'Common - Family.md'), kbFile('Common - Family.md', [['Trips', 'We went to the coast.']]), 'utf8');
    const item = commonItem({ target: { file: 'Common - Family.md', heading: 'Trips' } });
    await seedSource(item.sourceFile, `# Note\n\n${item.sourceExcerpt}\n`);
    const manifestPath = await writeManifest([item]);
    await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
    const requestId = [...world.requests.keys()][0];
    world.answer(requestId, { s1: 'Share with everyone' });
    const r = await capture(() => knowledgeCommand(['apply', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r.code, 0);
    const combined =
      '# Common — Family\n\n' + COMMON_MARKER + '\n\n## Trips\n\nWe went to the coast.\n\n' + item.moveText + '\n';
    assert.equal(readFileSync(join(kbDir, 'Common - Family.md'), 'utf8'), combined, 'moveText appended at the end of the existing section');
    assert.equal((await readApprovals()).store.decisions.length, 0, 'NO share recorded — the combined section was never shown as a whole');
    // the next publish run withholds the combined section
    const cardsBefore = world.cards.length;
    const job = createKnowledgePublishJob({ cardDeps: world.deps(), notifyFn: (async () => ({ sent: true, suppressed: false })) as never });
    const pub = await job.run({ now: 1_766_000_000_000, everyMs: 900_000 });
    assert.equal(pub.detail!.published, 0, 'the combined section is withheld');
    assert.equal(existsSync(join(commonSpaceDir(), 'Common - Family.md')), false, 'nothing published for that file');
    const manifest = JSON.parse(readFileSync(join(commonSpaceDir(), 'MANIFEST.json'), 'utf8')) as { files: unknown[] };
    assert.deepEqual(manifest.files, []);
    assert.equal(world.cards.length, cardsBefore + 1, 'the publisher opens its own card for the combined section');
    assert.equal(world.cards[cardsBefore].input.title, 'Share with the family?', 'it is a publisher card');
    // the publisher's re-ask binds the COMBINED section text (its own store,
    // never the WP-13 sidecar — S13)
    const pubStore = JSON.parse(readFileSync(approvalAsksPath(), 'utf8')) as { open: Array<{ items: Array<{ heading: string; sha256: string }> }> };
    assert.equal(pubStore.open.length, 1);
    assert.equal(pubStore.open[0].items[0].heading, 'Trips');
    assert.equal(pubStore.open[0].items[0].sha256, sectionHash('## Trips\n\nWe went to the coast.\n\n' + item.moveText + '\n'), 'the re-ask carries the combined hash');
  });

  it('P8: a target heading whose prior section hash had a share ⇒ share recorded for the combined hash', async () => {
    await writeFile(join(kbDir, 'Common - Family.md'), kbFile('Common - Family.md', [['Trips', 'We went to the coast.']]), 'utf8');
    const priorRaw = '## Trips\n\nWe went to the coast.\n';
    await recordDecisions([{ file: 'Common - Family.md', heading: 'Trips', sha256: sectionHash(priorRaw), decision: 'share' }]);
    const item = commonItem({ target: { file: 'Common - Family.md', heading: 'Trips' } });
    await seedSource(item.sourceFile, `# Note\n\n${item.sourceExcerpt}\n`);
    const manifestPath = await writeManifest([item]);
    await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
    const requestId = [...world.requests.keys()][0];
    world.answer(requestId, { s1: 'Share with everyone' });
    const r = await capture(() => knowledgeCommand(['apply', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r.code, 0);
    const approvals = await readApprovals();
    assert.equal(approvals.store.decisions.length, 2, 'the prior share + the combined share');
    const combined = approvals.store.decisions[1];
    assert.equal(combined.decision, 'share');
    assert.equal(combined.requestId, requestId);
    assert.equal(combined.sha256, sectionHash('## Trips\n\nWe went to the coast.\n\n' + item.moveText + '\n'), 'the hash is the COMBINED section hash');
    const job = createKnowledgePublishJob({ cardDeps: world.deps(), notifyFn: (async () => ({ sent: true, suppressed: false })) as never });
    const pub = await job.run({ now: 1_766_000_000_000 + 1, everyMs: 900_000 });
    assert.equal(pub.detail!.published, 1, 'the combined section publishes (every byte of it was approved or shown)');
  });

  it('P9: a keep answer on a common item records keep-private for the synthetic section hash and touches no file', async () => {
    const item = commonItem();
    await seedSource(item.sourceFile, `# Note\n\n${item.sourceExcerpt}\n`);
    const manifestPath = await writeManifest([item]);
    await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
    const requestId = [...world.requests.keys()][0];
    world.answer(requestId, { s1: 'Keep private' });
    const r = await capture(() => knowledgeCommand(['apply', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r.code, 0);
    assert.equal(sourceText(item.sourceFile), `# Note\n\n${item.sourceExcerpt}\n`, 'the source keeps the excerpt');
    assert.equal(existsSync(join(kbDir, item.target.file)), false, 'no target file written');
    const approvals = await readApprovals();
    assert.equal(approvals.store.decisions.length, 1);
    const d = approvals.store.decisions[0];
    assert.equal(d.decision, 'keep-private');
    assert.equal(d.sha256, sectionHash('## ' + item.target.heading + '\n\n' + item.moveText), 'the synthetic never-applied section hash');
    assert.equal(world.spawns[0].args[4], '1 applied, 0 skipped', 'a kept item counts as applied');
  });

  it('P10: schema + path-rule violations refuse the WHOLE manifest, print the first error, and open no card', async () => {
    const good = commonItem();
    const cases: Array<{ name: string; build: () => Promise<string>; expect: RegExp }> = [
      {
        name: '.. segment',
        build: async () => writeManifest([commonItem({ sourceFile: 'notes/../secret.md' })]),
        expect: /\.\. segment/,
      },
      {
        name: 'leading /',
        build: async () => writeManifest([commonItem({ sourceFile: '/etc/passwd.md' })]),
        expect: /relative to the notes vault root/,
      },
      {
        name: 'drive letter',
        build: async () => writeManifest([commonItem({ sourceFile: 'C:/notes/x.md' })]),
        expect: /must not name a drive/,
      },
      {
        name: 'backslash separators',
        build: async () => writeManifest([commonItem({ sourceFile: 'notes\\asha.md' })]),
        expect: /\/ separators/,
      },
      {
        name: 'target.file with a separator',
        build: async () => writeManifest([commonItem({ target: { file: 'sub/Family.md', heading: 'H' } })]),
        expect: /target\.file/,
      },
      {
        name: 'target.file not .md',
        build: async () => writeManifest([commonItem({ target: { file: 'Family.txt', heading: 'H' } })]),
        expect: /target\.file/,
      },
      {
        name: 'malformed member tenant',
        build: async () => writeManifest([commonItem({ target: { tenantId: 't-asha', file: 'School.md' } })], 'member-move'),
        expect: /member space id/,
      },
      {
        name: 'member tenant with no ledger row',
        build: async () => {
          seedLedger([[TENANT, 'operator']]);
          return writeManifest([commonItem({ target: { tenantId: 't-1001', file: 'School.md' } })], 'member-move');
        },
        expect: /no ledger row/,
      },
      {
        name: 'member tenant whose row is not role member',
        build: async () => {
          seedLedger([['t-1001', 'operator']]);
          return writeManifest([commonItem({ target: { tenantId: 't-1001', file: 'School.md' } })], 'member-move');
        },
        expect: /not role member/,
      },
      {
        name: 'no ledger file at all',
        build: async () => {
          await rm(join(ph, 'voice-inbox', 'ledger.sqlite'), { force: true });
          return writeManifest([commonItem({ target: { tenantId: 't-1001', file: 'School.md' } })], 'member-move');
        },
        expect: /ledger/,
      },
      {
        name: 'no notes root resolvable',
        build: async () => {
          delete process.env.PA_NOTES_ROOT;
          delete process.env.PA_KB_SOURCES_PATH;
          return writeManifest([good]);
        },
        expect: /notes vault root could not be resolved/,
      },
      {
        name: 'bad version',
        build: async () => {
          mkdirSync(proposalsDir(), { recursive: true });
          const p = join(proposalsDir(), 'bad-version.json');
          await writeFile(p, JSON.stringify({ version: 2, kind: 'common', createdAt: 'x', items: [good] }), 'utf8');
          return p;
        },
        expect: /version must be 1/,
      },
      {
        name: 'empty items',
        build: async () => writeManifest([]),
        expect: /non-empty array/,
      },
    ];
    for (const c of cases) {
      const manifestPath = await c.build();
      const r = await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
      assert.equal(r.code, 1, `case "${c.name}" must refuse (exited ${r.code})`);
      assert.match(r.err, c.expect, `case "${c.name}" prints its violation`);
      assert.equal(world.cards.length, 0, `case "${c.name}" opens no card`);
      assert.equal(existsSync(`${manifestPath}.asks.json`), false, `case "${c.name}" writes no sidecar`);
    }
  });

  it('P11: status prints open asks and the last publish manifest', async () => {
    const item = commonItem();
    await seedSource(item.sourceFile, `# Note\n\n${item.sourceExcerpt}\n`);
    const manifestPath = await writeManifest([item]);
    await capture(() => knowledgeCommand(['ask', '--manifest', manifestPath], { cardDeps: world.deps() }));
    const requestId = [...world.requests.keys()][0];
    const r1 = await capture(() => knowledgeCommand(['status', '--manifest', manifestPath], { cardDeps: world.deps() }));
    assert.equal(r1.code, 0);
    assert.match(r1.out, new RegExp(requestId), 'the open ask is printed');
    assert.match(r1.out, /open/);
    mkdirSync(commonSpaceDir(), { recursive: true });
    writeFileSync(
      join(commonSpaceDir(), 'MANIFEST.json'),
      JSON.stringify({ publishedAt: '2026-11-26T00:00:00.000Z', files: [{ file: 'Common - Family.md', sections: [] }] }, null, 2),
      'utf8',
    );
    const r2 = await capture(() => knowledgeCommand(['status'], { cardDeps: world.deps() }));
    assert.equal(r2.code, 0);
    assert.match(r2.out, /2026-11-26T00:00:00\.000Z/, 'the last publish manifest is printed');
    assert.match(r2.out, /Common - Family\.md/);
  });
});
