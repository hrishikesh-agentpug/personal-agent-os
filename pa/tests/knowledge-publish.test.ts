/**
 * WP-12 (account-isolation W2) — the knowledge-publish maintenance job
 * (SPEC §3.10, S2/S4/S6/S13/S14).
 *
 * Everything runs against a temp PA_HOME (spaces/, approvals.json,
 * approval-asks.json under it) and a temp KB dir pointed at by
 * PA_KB_SOURCES_PATH. The card transport, ledger module and task_complete
 * spawn are injected fakes — no live ~/.pa, no real KB, no real ledger.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'fs';
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import {
  COMMON_MARKER,
  sectionHash,
  readApprovals,
  recordDecisions,
} from '../src/lib/knowledge-approvals.js';
import { approvalsStorePath, approvalAsksPath, commonSpaceDir } from '../src/lib/knowledge-spaces.js';
import { createKnowledgePublishJob } from '../src/lib/maintenance/jobs/knowledge-publish.js';
import type { ApprovalAsk, SnoozedItem } from '../src/lib/maintenance/jobs/knowledge-publish.js';
import type { DecisionCardDeps, OpenDecisionCardInput } from '../src/lib/decision-card.js';
import type { notifyUser } from '../src/lib/notify.js';
import { createTempPaHome, cleanup } from './helpers.js';

// ---------------------------------------------------------------------------
// The form validator replica — projects/voice-inbox/scripts/task_input.py
// `validate_form_steps` (create-side form contract, read 2026-11-26).
// Pinned here so every opened card in every case below is validated against
// the same rules the ledger enforces: a form whose option lacks a `note` is
// a test failure (note is REQUIRED, FORM_OPTION_NOTE_MAX).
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
      const optWhere = `${where}.options[${i}]`;
      if (typeof option !== 'object' || option === null || Array.isArray(option)) return `${optWhere} must be an object`;
      for (const key of Object.keys(option)) {
        if (key !== 'label' && key !== 'note') return `${optWhere}: unknown field "${key}"`;
      }
      if (typeof option.label !== 'string' || option.label.length < 1 || option.label.length > FORM_LIMITS.LABEL_MAX) {
        return `${optWhere}.label must be a string of 1..${FORM_LIMITS.LABEL_MAX} chars`;
      }
      if (typeof option.note !== 'string' || option.note.length < 1 || option.note.length > FORM_LIMITS.NOTE_MAX) {
        return `${optWhere}.note must be a string of 1..${FORM_LIMITS.NOTE_MAX} chars`;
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
// The card-world fake: ledger + transport + spawn, and the answers dir.
// ---------------------------------------------------------------------------

const TENANT = 't-op';
const REPO_ROOT = join(tmpdir(), 'wp12-fake-repo');

class FakeDb {
  inTx = false;
  txCount = 0;
  constructor(private world: CardWorld) {}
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
    return () => {
      this.txCount++;
      this.inTx = true;
      try {
        return fn();
      } finally {
        this.inTx = false;
      }
    };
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
    // Validate EVERY opened form against the task_input.py rules — an option
    // without a note (or any other contract breach) is a test failure here.
    if (input.ask && 'steps' in input.ask) {
      const err = validateFormStepsReplica(input.ask.steps);
      if (err) this.formViolations.push(err);
    }
    this.seq += 1;
    return { ok: true, taskId: `vi-card-${this.seq}` };
  }) as unknown as NonNullable<DecisionCardDeps['cardFn']>;

  loadModules = async () => {
    const world = this;
    const db = new FakeDb(world);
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

  cancel(requestId: string): void {
    const req = this.requests.get(requestId);
    assert.ok(req, `unknown request ${requestId}`);
    req.status = 'cancelled';
  }
}

// ---------------------------------------------------------------------------
// Harness: temp PA_HOME + temp KB dir + env, and a few KB file builders.
// ---------------------------------------------------------------------------

let ph: string;
let kbDir: string;
let savedEnv: string | undefined;
let world: CardWorld;
type NotifyFn = typeof notifyUser;
let notifyCalls: Array<{ subject: string; body: string; opts?: Parameters<NotifyFn>[2] }>;

const NOTIFY = (async (subject: string, body: string, opts?: Parameters<NotifyFn>[2]) => {
  notifyCalls.push({ subject, body, opts });
  return { sent: true, suppressed: false };
}) as NotifyFn;

function makeJob() {
  return createKnowledgePublishJob({ cardDeps: world.deps(), notifyFn: NOTIFY });
}

function runJob(now: number) {
  return makeJob().run({ now, everyMs: 900_000 });
}

function familyFile(sections: Array<[string, string]>, marked = true): string {
  const lines = ['# Common — Family', ''];
  if (marked) lines.push(COMMON_MARKER, '');
  for (const [heading, body] of sections) lines.push(`## ${heading}`, '', body, '');
  return lines.join('\n');
}

function seedAsk(ask: Partial<ApprovalAsk> & { requestId: string; items: ApprovalAsk['items'] }): void {
  const store = readAsksStore();
  store.open.push({
    taskId: ask.taskId ?? 'vi-task-seed',
    tenantId: ask.tenantId ?? TENANT,
    conversationId: ask.conversationId ?? 'vi-conv-seed',
    openedAt: ask.openedAt ?? new Date(0).toISOString(),
    source: 'publisher',
    ...ask,
  } as ApprovalAsk);
  writeFileSync(approvalAsksPath(), JSON.stringify(store, null, 2), 'utf8');
}

function readAsksStore(): { version: 1; open: ApprovalAsk[]; snoozed: SnoozedItem[] } {
  try {
    return JSON.parse(readFileSync(approvalAsksPath(), 'utf8'));
  } catch {
    return { version: 1, open: [], snoozed: [] };
  }
}

function commonFiles(): string[] {
  const dir = commonSpaceDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort();
}

const HOUR = 3_600_000;

beforeEach(async () => {
  ph = await createTempPaHome();
  kbDir = await mkdtemp(join(tmpdir(), 'wp12-kb-'));
  savedEnv = process.env.PA_KB_SOURCES_PATH;
  process.env.PA_KB_SOURCES_PATH = join(kbDir, 'Sources.md');
  world = new CardWorld(ph);
  notifyCalls = [];
  // Seeded store files are written directly — spaces/ must exist.
  mkdirSync(dirname(approvalAsksPath()), { recursive: true });
});

afterEach(async () => {
  if (savedEnv === undefined) delete process.env.PA_KB_SOURCES_PATH;
  else process.env.PA_KB_SOURCES_PATH = savedEnv;
  await rm(kbDir, { recursive: true, force: true });
  await cleanup(ph);
});

// ---------------------------------------------------------------------------

describe('knowledge-publish', () => {
  const NOW = 1_766_000_000_000; // a fixed wall-clock anchor; runs take `now`

  it('P1: nothing approved ⇒ nothing in common, ONE card opened with ≤8 steps, ask recorded', async () => {
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile([['Asha', 'Asha’s school play is Friday.']]), 'utf8');
    await writeFile(join(kbDir, 'Sources.md'), '# Sources\n', 'utf8');
    const r = await runJob(NOW);
    assert.deepEqual(commonFiles(), ['MANIFEST.json'], 'no content file is published');
    const manifest = JSON.parse(readFileSync(join(commonSpaceDir(), 'MANIFEST.json'), 'utf8'));
    assert.deepEqual(manifest.files, [], 'the manifest is truthful about the empty publish set');
    assert.equal(world.cards.length, 1, 'exactly one card');
    const card = world.cards[0].input;
    assert.equal(card.skill, 'knowledge');
    assert.equal(card.title, 'Share with the family?');
    assert.equal(card.homeTopic, '0_0', 'the operator’s inbox key');
    assert.equal(world.tasks.length, 1, 'one decision task behind the card');
    assert.equal(world.tasks[0].requestText, 'Share with the family?', 'requestText is the title');
    assert.equal(world.tasks[0].conversationId, 'vi-card-1');
    assert.equal(card.short, '1 note(s) wait for your yes before family accounts can see them.');
    // The form ask lives in the INPUT REQUEST (kind 'form', params.steps) —
    // the transport card carries only the notice fields.
    const requestIds = [...world.requests.keys()];
    assert.equal(requestIds.length, 1);
    const request = world.requests.get(requestIds[0])!;
    assert.equal(request.kind, 'form');
    assert.equal(request.prompt, 'Choose for each note.');
    const steps = (request.params as { steps: Array<Record<string, unknown>> }).steps;
    assert.equal(steps.length, 1);
    assert.equal(steps[0].id, 's1');
    assert.equal(steps[0].title, 'Asha');
    assert.equal(steps[0].decide, 'Share this exact text with every family account?');
    assert.deepEqual(steps[0].options, [
      { label: 'Share with everyone', note: 'Family accounts can read it' },
      { label: 'Keep private', note: 'Only you can read it' },
    ]);
    assert.equal(steps[0].preselected, 'Keep private');
    assert.deepEqual(world.formViolations, [], 'every opened form passes the task_input.py rules');
    const body = card.body;
    assert.ok(body.includes('### Common - Family.md › Asha'), 'per-item header');
    assert.ok(body.includes('## Asha'), 'the exact section text is in the body');
    assert.ok(body.includes('Once shared, a family account may already have read it; un-sharing stops future reads only.'));
    const store = readAsksStore();
    assert.equal(store.open.length, 1);
    const ask = store.open[0];
    assert.equal(ask.source, 'publisher');
    assert.equal(typeof ask.tenantId, 'string');
    assert.equal(ask.requestId, requestIds[0], 'the ask carries the input request id');
    assert.equal(ask.taskId, world.requests.get(requestIds[0])!.taskId);
    assert.equal(typeof ask.openedAt, 'string');
    assert.deepEqual(ask.items, [{ stepId: 's1', file: 'Common - Family.md', heading: 'Asha', sha256: sectionHash('## Asha\n\nAsha’s school play is Friday.\n') }]);
    assert.equal(r.touched, 1, 'MANIFEST.json written');
    assert.equal(r.detail!.pendingAsk, true);
  });

  it('P2: answered share ⇒ the SAME run publishes exactly the approved sections (E7 step 2)', async () => {
    await writeFile(
      join(kbDir, 'Common - Family.md'),
      familyFile([['Asha', 'Asha’s school play is Friday.'], ['Vikram', 'Vikram lost a tooth.']]),
      'utf8',
    );
    // First run opens the card; answer it; second run collects + publishes.
    await runJob(NOW);
    assert.equal(world.cards.length, 1);
    const requestId = [...world.requests.keys()][0];
    world.answer(requestId, { s1: 'Share with everyone' });
    const r2 = await runJob(NOW + 60_000);
    const ashaHash = sectionHash('## Asha\n\nAsha’s school play is Friday.\n');
    const vikramHash = sectionHash('## Vikram\n\nVikram lost a tooth.\n');
    const expected = '# Family\n\n## Asha\n\nAsha’s school play is Friday.';
    assert.equal(readFileSync(join(commonSpaceDir(), 'Common - Family.md'), 'utf8'), expected, 'exactly the approved section, joined per the pinned formula');
    const manifest = JSON.parse(readFileSync(join(commonSpaceDir(), 'MANIFEST.json'), 'utf8'));
    assert.deepEqual(manifest.files, [{ file: 'Common - Family.md', sections: [{ heading: 'Asha', sha256: ashaHash }] }]);
    assert.deepEqual(commonFiles().sort(), ['Common - Family.md', 'MANIFEST.json']);
    assert.equal(r2.touched, 2, 'content file + manifest');
    assert.equal(r2.detail!.published, 1);
    // Vikram was never decided: with no ask open and a pending section, step 6
    // opens a SECOND card for it in the same run.
    assert.equal(r2.detail!.pendingAsk, true);
    assert.equal(world.cards.length, 2, 'a fresh card for the still-pending section');
    const secondAsk = readAsksStore().open;
    assert.equal(secondAsk.length, 1, 'the answered ask dropped, the new ask open');
    assert.deepEqual(secondAsk[0].items, [{ stepId: 's1', file: 'Common - Family.md', heading: 'Vikram', sha256: vikramHash }]);
    assert.deepEqual(readAsksStore().open.filter((a) => a.requestId === requestId), [], 'the answered ask is dropped');
    const approvals = JSON.parse(readFileSync(approvalsStorePath(), 'utf8'));
    assert.equal(approvals.decisions.length, 1);
    assert.equal(approvals.decisions[0].sha256, ashaHash);
    assert.equal(approvals.decisions[0].decision, 'share');
    assert.equal(approvals.decisions[0].requestId, requestId);
    assert.notEqual(approvals.decisions[0].sha256, vikramHash);
    assert.equal(world.spawns.length, 1, 'the decision task was completed via task_complete.py');
    assert.ok(world.spawns[0].args.includes('--task'));
  });

  it('P3: a closed (unanswered) ask ⇒ items snoozed 24 h; no card while snoozed; a new card after expiry (S4)', async () => {
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile([['Asha', 'Asha’s school play is Friday.']]), 'utf8');
    const sha = sectionHash('## Asha\n\nAsha’s school play is Friday.\n');
    seedAsk({ requestId: 'ir-seed', taskId: 'vi-task-seed', items: [{ stepId: 's1', file: 'Common - Family.md', heading: 'Asha', sha256: sha }] });
    // The seeded request is unknown to the fake ledger ⇒ readDecisionAnswer is closed/missing.
    const r1 = await runJob(NOW);
    let store = readAsksStore();
    assert.deepEqual(store.open, [], 'the closed ask is dropped');
    assert.equal(store.snoozed.length, 1);
    assert.equal(store.snoozed[0].until, new Date(NOW + 24 * HOUR).toISOString(), 'until = now + 24 h');
    assert.deepEqual(store.snoozed[0], { file: 'Common - Family.md', heading: 'Asha', sha256: sha, until: new Date(NOW + 24 * HOUR).toISOString() });
    assert.equal(world.cards.length, 0, 'no card while the item is snoozed');
    assert.equal(r1.detail!.pendingAsk, false);
    // Second run inside the snooze window: still no card.
    await runJob(NOW + HOUR);
    assert.equal(world.cards.length, 0);
    assert.equal(readAsksStore().open.length, 0);
    // After expiry the item is pending again ⇒ the card re-opens.
    await runJob(NOW + 25 * HOUR);
    assert.equal(world.cards.length, 1, 'a snoozed item counts as pending once its until has passed');
    assert.equal(readAsksStore().open.length, 1);
  });

  it('P4: two concurrent recordDecisions calls hold the S14 lock — no decision is lost', async () => {
    const mk = (heading: string, sha: string) => [{ file: 'Common - Family.md', heading, sha256: sha, decision: 'share' as const }];
    await Promise.all([
      recordDecisions(mk('Asha', 'a'.repeat(64))),
      recordDecisions(mk('Vikram', 'b'.repeat(64))),
    ]);
    const approvals = JSON.parse(readFileSync(approvalsStorePath(), 'utf8'));
    assert.deepEqual(approvals.decisions.map((d: { heading: string }) => d.heading).sort(), ['Asha', 'Vikram']);
  });

  it('P5: the form replica pins the task_input.py rules — a missing option note is an error', () => {
    const ok = [{
      id: 's1', title: 'Asha', decide: 'Share this exact text with every family account?',
      options: [
        { label: 'Share with everyone', note: 'Family accounts can read it' },
        { label: 'Keep private', note: 'Only you can read it' },
      ],
      preselected: 'Keep private',
    }];
    assert.equal(validateFormStepsReplica(ok), null);
    const noNote = [{
      id: 's1', title: 'Asha', decide: 'd',
      options: [{ label: 'Share with everyone' }, { label: 'Keep private', note: 'n' }],
    }];
    assert.match(validateFormStepsReplica(noNote) ?? '', /note/, 'a form whose option lacks a note is a test failure');
    assert.ok(validateFormStepsReplica(Array.from({ length: 9 }, (_, i) => ({ ...ok[0], id: `s${i + 1}` }))) !== null, '9 steps breach FORM_STEPS_MAX');
    const badPre = [{ ...ok[0], preselected: 'Maybe' }];
    assert.match(validateFormStepsReplica(badPre) ?? '', /preselected/);
    const badId = [{ ...ok[0], id: 'S1' }];
    assert.match(validateFormStepsReplica(badId) ?? '', /id/);
  });

  it('P6: keep-private ⇒ never re-asked for that exact text', async () => {
    const sha = sectionHash('## Asha\n\nAsha’s school play is Friday.\n');
    await recordDecisions([{ file: 'Common - Family.md', heading: 'Asha', sha256: sha, decision: 'keep-private' }]);
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile([['Asha', 'Asha’s school play is Friday.']]), 'utf8');
    await runJob(NOW);
    await runJob(NOW + HOUR);
    assert.equal(world.cards.length, 0, 'no card for a keep-private section');
    const store = readAsksStore();
    assert.deepEqual(store.open, []);
    assert.deepEqual(store.snoozed, [], 'keep-private is a decision, not a snooze');
    assert.deepEqual(commonFiles(), ['MANIFEST.json']);
  });

  it('P7: text edited after approval ⇒ withheld and a NEW card (the hash is the decision key)', async () => {
    const oldSha = sectionHash('## Asha\n\nAsha’s school play is Friday.\n');
    await recordDecisions([{ file: 'Common - Family.md', heading: 'Asha', sha256: oldSha, decision: 'share' }]);
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile([['Asha', 'Asha’s school play is NOW Monday.']]), 'utf8');
    const r = await runJob(NOW);
    assert.deepEqual(commonFiles(), ['MANIFEST.json'], 'the changed section is withheld');
    assert.equal(r.detail!.published, 0);
    assert.equal(world.cards.length, 1, 'a new card asks about the new text');
    const newSha = sectionHash('## Asha\n\nAsha’s school play is NOW Monday.\n');
    assert.deepEqual(readAsksStore().open[0].items, [{ stepId: 's1', file: 'Common - Family.md', heading: 'Asha', sha256: newSha }]);
    assert.notEqual(newSha, oldSha);
  });

  it('P8: the marker removed ⇒ the file stops being a shared source and its copy is deleted', async () => {
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile([['Asha', 'Asha’s school play is Friday.']]), 'utf8');
    await runJob(NOW); // opens the card
    const requestId = [...world.requests.keys()][0];
    world.answer(requestId, { s1: 'Share with everyone' });
    await runJob(NOW + HOUR); // publishes
    assert.deepEqual(commonFiles().sort(), ['Common - Family.md', 'MANIFEST.json']);
    // Operator un-shares by removing the marker.
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile([['Asha', 'Asha’s school play is Friday.']], false), 'utf8');
    const r3 = await runJob(NOW + 2 * HOUR);
    assert.deepEqual(commonFiles(), ['MANIFEST.json'], 'the earlier copy disappeared');
    assert.equal(r3.detail!.published, 0);
    assert.equal(world.cards.length, 1, 'the unmarked file is operator-only — never re-asked');
  });

  it('P9: a non-matching foreign file in common is never touched; a matching stray is removed', async () => {
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile([['Asha', 'Asha’s school play is Friday.']]), 'utf8');
    const dir = commonSpaceDir();
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'photo.txt'), 'keep me', 'utf8');
    writeFileSync(join(dir, 'sub', 'nested.md'), 'keep me too', 'utf8');
    writeFileSync(join(dir, 'Stray.md'), 'not written this run', 'utf8');
    await runJob(NOW); // card opens
    const requestId = [...world.requests.keys()][0];
    world.answer(requestId, { s1: 'Share with everyone' });
    await runJob(NOW + HOUR);
    assert.equal(readFileSync(join(dir, 'photo.txt'), 'utf8'), 'keep me', 'txt never matches');
    assert.equal(readFileSync(join(dir, 'sub', 'nested.md'), 'utf8'), 'keep me too', 'nested paths never match');
    assert.equal(existsSync(join(dir, 'Stray.md')), false, 'set membership: a file not in the publish set is removed');
    assert.equal(existsSync(join(dir, 'Common - Family.md')), true);
  });

  it('P10: no KB setting ⇒ skipped, nothing written or deleted', async () => {
    delete process.env.PA_KB_SOURCES_PATH;
    const dir = commonSpaceDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Common - Old.md'), 'stale', 'utf8');
    const r = await runJob(NOW);
    assert.equal(r.touched, 0);
    assert.equal((r.detail as { skipped?: string }).skipped, 'no-kb');
    assert.equal(readFileSync(join(dir, 'Common - Old.md'), 'utf8'), 'stale', 'no write happens');
    assert.equal(world.cards.length, 0);
    assert.equal(notifyCalls.length, 0);
  });

  it('P11: a corrupt approvals store ⇒ quarantine + ONE alert + publish NOTHING this run', async () => {
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile([['Asha', 'Asha’s school play is Friday.']]), 'utf8');
    const dir = commonSpaceDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Common - Family.md'), 'previous content', 'utf8');
    writeFileSync(approvalsStorePath(), '{ corrupt', 'utf8');
    const r = await runJob(NOW);
    assert.equal(notifyCalls.length, 1);
    assert.equal(notifyCalls[0].subject, 'Shared notes: approvals store set aside');
    assert.equal(notifyCalls[0].opts?.dedupKey, 'knowledge-approvals-corrupt');
    assert.equal(notifyCalls[0].opts?.severity, 'error');
    assert.equal(r.touched, 0, 'no write, no delete');
    assert.equal(readFileSync(join(dir, 'Common - Family.md'), 'utf8'), 'previous content', 'the previous content stays');
    assert.equal(world.cards.length, 0, 'no card either');
    assert.match((r.detail as { quarantinedTo?: string }).quarantinedTo ?? '', /corrupt-\d{14}$/);
  });

  it('P12: more than 8 pending sections ⇒ ONE card, exactly the first 8 in file/section order', async () => {
    const sections: Array<[string, string]> = Array.from({ length: 9 }, (_, i) => [`S${i + 1}`, `body ${i + 1}`]);
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile(sections), 'utf8');
    await runJob(NOW);
    assert.equal(world.cards.length, 1);
    const ask = readAsksStore().open[0];
    assert.equal(ask.items.length, 8);
    const p12Request = world.requests.get(ask.requestId)!;
    assert.equal(p12Request.kind, 'form');
    assert.equal((p12Request.params as { steps: unknown[] }).steps.length, 8);
    assert.deepEqual(ask.items.map((i) => i.heading), ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8'], 'KB file-name order, then section order');
    assert.equal(world.cards[0].input.short, '8 note(s) wait for your yes before family accounts can see them.');
  });

  it('P13: an open ask without a string tenantId is dropped as closed (its items snooze)', async () => {
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile([['Asha', 'Asha’s school play is Friday.']]), 'utf8');
    const sha = sectionHash('## Asha\n\nAsha’s school play is Friday.\n');
    seedAsk({ requestId: 'ir-seed', tenantId: undefined as unknown as string, items: [{ stepId: 's1', file: 'Common - Family.md', heading: 'Asha', sha256: sha }] });
    const r = await runJob(NOW);
    const store = readAsksStore();
    assert.deepEqual(store.open, [], 'dropped as closed');
    assert.equal(store.snoozed.length, 1, 'closed ⇒ snoozed 24 h');
    assert.equal(world.cards.length, 0);
    assert.equal(r.detail!.pendingAsk, false);
  });

  it('P14: the kbDirFn seam resolves the KB dir without the env', async () => {
    delete process.env.PA_KB_SOURCES_PATH;
    const sha = sectionHash('## Asha\n\nAsha’s school play is Friday.\n');
    await recordDecisions([{ file: 'Common - Family.md', heading: 'Asha', sha256: sha, decision: 'share' }]);
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile([['Asha', 'Asha’s school play is Friday.']]), 'utf8');
    const job = createKnowledgePublishJob({ cardDeps: world.deps(), notifyFn: NOTIFY, kbDirFn: () => kbDir });
    const r = await job.run({ now: NOW, everyMs: 900_000 });
    assert.equal(r.detail!.published, 1);
    assert.ok(existsSync(join(commonSpaceDir(), 'Common - Family.md')));
  });

  it('P15: an unparseable form answer records no decision, drops the ask, and re-asks the pending section', async () => {
    await writeFile(join(kbDir, 'Common - Family.md'), familyFile([['Asha', 'Asha’s school play is Friday.']]), 'utf8');
    await runJob(NOW); // card opens
    const requestId = [...world.requests.keys()][0];
    const req = world.requests.get(requestId)!;
    const dir = join(ph, 'voice-inbox', 'answers', req.taskId);
    mkdirSync(dir, { recursive: true });
    const pointer = join(dir, `${requestId}.txt`);
    writeFileSync(pointer, 'yes please', 'utf8'); // not the form JSON
    req.status = 'answered';
    req.answerPointer = pointer;
    const r = await runJob(NOW + HOUR);
    assert.deepEqual(commonFiles(), ['MANIFEST.json'], 'nothing published');
    assert.deepEqual(readAsksStore().open.filter((a) => a.requestId === requestId), [], 'the answered ask is dropped');
    const approvalsAfter = await readApprovals();
    assert.equal(approvalsAfter.store.decisions.length, 0, 'no decision recorded');
    assert.equal(world.cards.length, 2, 'the section is still pending ⇒ the same run opens a fresh card for it');
    assert.equal(r.detail!.pendingAsk, true);
  });
});
