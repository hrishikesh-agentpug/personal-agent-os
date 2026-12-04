/**
 * Turn parts (2026-11-30, slice A) — the server half: the conversation detail
 * projects each turn's answer_parts[] (an answered Ask that is not a status
 * line or an ack, plus worker parts read from task.result_ready events), the
 * Ask follow-up says which channel it rendered on, part text leaves the
 * server only through answer_parts, and a server without the follow-up engine
 * (it failed to start) omits the key. Contract: CONTRACTS.md "Follow-ups v2" -> Turn
 * parts. Real task_complete.py closes every Ask (the glance edge).
 */

// PA_HOME and friends must be pinned ABOVE every other import.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.PA_HOME = mkdtempSync(join(tmpdir(), 'vi-turn-parts-'));
process.env.PA_NOTIFY_DISABLED = '1';
process.env.PA_ATTENTION_LOG = join(process.env.PA_HOME, 'attention.jsonl');
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-turn-parts';
for (const k of ['TYPESAFE_API_KEY', 'GROQ_API_KEY', 'PA_WORKER_DISPATCH_ID', 'PA_WORKER_CLI', 'PA_WORKER_MODEL', 'PA_WORKER_EFFORT']) delete process.env[k];

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent, createTask, mintConversationShare, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import { type VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';
import { askChannel, createFollowupEngine, type FollowupEngineDeps } from '../followup-engine.js';
import { getFollowup, type PublicFollowup } from '../followups.js';
import { askLineIsPart } from '../turn-parts.js';
import { runLedgerScript } from '../followup-wiring.js';

const HOME = process.env.PA_HOME as string;

function findRepoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i += 1) {
    if (existsSync(join(dir, 'projects', 'voice-inbox'))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new Error('repo root not found');
}
const repoRoot = findRepoRoot();

mkdirSync(join(HOME, 'voice-inbox'), { recursive: true });
const db = openLedger(join(HOME, 'voice-inbox', 'ledger.sqlite'));
const config: VoiceInboxConfig = {
  port: 8787,
  inboxTopic: '0_1',
  sessionTtlHours: 168,
  pairingTtlMinutes: 10,
};
const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
const TENANT = tenant.tenant_id;

/** Set by a case: the next `[late]` answer closes this turn first (an Ask answered after the close). */
let lateTurn: string | null = null;

const engine = createFollowupEngine({
  db,
  store,
  signalInterrupt: () => {},
  clearInterrupt: () => {},
  isInFlight: () => false,
  stopWorker: async () => 0,
  pump: async () => {},
  fire: async () => {},
  classify: async (ev) =>
    ev.message.startsWith('how far') || /^thanks/i.test(ev.message)
      ? { kind: 'ask', by: 'brain', rung: 'typesafe', confidence: 0.9, reason: 'sounds like a question' }
      : { kind: 'queue', by: 'fallback', reason: 'assistant unavailable' },
  answer: async (ev) => {
    if (/^thanks/i.test(ev.question)) {
      return { ack: true, summary: 'Acknowledged.', short: 'Acknowledged.', by: 'model', source: 'From the progress log' };
    }
    if (ev.question.includes('[late]') && lateTurn !== null) {
      transitionTask(db, TENANT, lateTurn, 'done', { eventKind: 'task.completed', resultSummary: 'All tables migrated.' });
    }
    const text = ev.question.startsWith('how far') ? 'It is copying rows.' : 'It touches invoices and payments.';
    return { ack: false, summary: text, short: text, by: 'model', source: 'From the progress log' };
  },
  completeGlance: async ({ taskId, summary, short, glanceFor }) => {
    const code = await runLedgerScript(repoRoot, 'task_complete.py', [
      '--task', taskId, '--glance', '--summary', summary, '--short', short,
      ...(glanceFor ? ['--glance-for', glanceFor] : []),
    ]);
    return code === 0;
  },
  answerInput: async () => true,
  releaseToPlacement: async () => true,
  repoRoot,
  workdirFor: (key) => join(HOME, 'topic-brains', key),
  undoMs: 10_000,
  log: () => {},
} as FollowupEngineDeps);

const deps: RouteDeps = {
  db,
  config,
  repoRoot,
  followups: engine,
  pairingCodesPath: join(HOME, 'pairing-codes.json'),
  routeQueuePath: join(HOME, 'voice-inbox', 'route-queue.jsonl'),
  topicNamesPath: join(HOME, 'telegram-topic-names.json'),
  answersDir: join(HOME, 'answers'),
  filesDir: join(HOME, 'files'),
};
const { token } = createSession(db, TENANT, 168);
const handle = createRouter(deps);

function request(method: string, path: string, body?: unknown, auth = true): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8'),
  };
}

function running(text: string, lane = '0_5'): string {
  const R = createTask(db, TENANT, { source: 'text', requestText: text }).task_id;
  transitionTask(db, TENANT, R, 'routed', { eventKind: 'task.routed', routedTo: lane });
  transitionTask(db, TENANT, R, 'running', { eventKind: 'task.progress' });
  return R;
}

/** Send an Ask into R, let the engine answer it, return the follow-up's task id. */
async function ask(R: string, text: string, intent?: string): Promise<string> {
  const res = await handle(request('POST', '/api/v1/tasks', { text, continues: R, ...(intent ? { intent } : {}) }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const F = (res.body as { task_id: string }).task_id;
  await engine.tick();
  await engine.tick();
  const deadline = Date.now() + 30_000;
  while (getFollowup(db, TENANT, F)?.state !== 'answered') {
    if (Date.now() > deadline) throw new Error(`follow-up ${F} never answered (state ${getFollowup(db, TENANT, F)?.state})`);
    await new Promise((r) => setTimeout(r, 10));
  }
  return F;
}

type PartRow = {
  id: string; origin: string; order: number; at: string; rev: number; text: string; title?: string;
  question?: string; source_line?: string; ask_task_id?: string; for_task?: string; folded: boolean; after_final: boolean;
};
type TurnRow = {
  task_id: string; state: string; result_summary: string | null;
  answer_parts?: PartRow[];
  glance_lines: Array<Record<string, unknown> & { followup?: { answer: unknown } }>;
  events: Array<{ kind: string; payload: { part?: Record<string, unknown> } }>;
};
async function detailTurns(R: string, router = handle): Promise<TurnRow[]> {
  const d = await router(request('GET', `/api/v1/conversations/${R}`));
  assert.equal(d.status, 200);
  return (d.body as { conversation: { tasks: TurnRow[] } }).conversation.tasks;
}
async function detailTurn(R: string, router = handle): Promise<TurnRow> {
  return (await detailTurns(R, router)).find((t) => t.task_id === R)!;
}
function part(R: string, p: Record<string, unknown>): void {
  appendEvent(db, TENANT, R, 'task.result_ready', { payload: { part: p } });
}

after(() => {
  try { db.close(); } catch { /* already closed */ }
  rmSync(HOME, { recursive: true, force: true });
});

describe('turn parts — routes', () => {
  it('TP1 an Ask the operator picked is a part of the running turn: answer_parts carries it once, the follow-up says channel part', async () => {
    const R = running('Migrate the billing tables');
    const F = await ask(R, 'which tables does the migration touch?', 'ask');
    const turn = await detailTurn(R);
    assert.equal(turn.answer_parts!.length, 1);
    const p = turn.answer_parts![0];
    assert.deepEqual(
      { ...p, order: typeof p.order, at: typeof p.at },
      {
        id: `ask-${F}`, origin: 'ask', order: 'number', at: 'string', rev: 1,
        text: 'It touches invoices and payments.', question: 'which tables does the migration touch?',
        source_line: 'From the progress log', ask_task_id: F, folded: false, after_final: false,
      }
    );
    assert.deepEqual(turn.glance_lines[0].followup!.answer, { ack: false, source: 'From the progress log', channel: 'part' });
    assert.deepEqual(Object.keys(turn.glance_lines[0]).sort(), ['answer', 'at', 'followup', 'question', 'source', 'task_id']);
  });

  it('TP2 a brain-routed status check stays a work-log line: no part, channel line', async () => {
    const R = running('Migrate the billing tables');
    await ask(R, 'how far along is it?');
    const turn = await detailTurn(R);
    assert.deepEqual(turn.answer_parts, []);
    assert.equal((turn.glance_lines[0].followup!.answer as { channel: string }).channel, 'line');
  });

  it('TP3 thanks is an acknowledgement: no part, channel ack', async () => {
    const R = running('Migrate the billing tables');
    await ask(R, 'thanks!');
    const turn = await detailTurn(R);
    assert.deepEqual(turn.answer_parts, []);
    assert.deepEqual(turn.glance_lines[0].followup!.answer, { ack: true, source: 'From the progress log', channel: 'ack' });
  });

  it('TP4 an Ask answered after the turn closed sorts after the final (after_final)', async () => {
    const R = running('Migrate the billing tables');
    lateTurn = R;
    const F = await ask(R, '[late] which tables does the migration touch?', 'ask');
    lateTurn = null;
    const turn = await detailTurn(R);
    assert.equal(turn.state, 'done');
    assert.equal(turn.result_summary, 'All tables migrated.');
    assert.deepEqual(turn.answer_parts!.map((p) => [p.id, p.after_final, p.folded]), [[`ask-${F}`, true, false]]);
  });

  it('TP5 worker parts: newest rev wins in place, ask and worker parts interleave by first publication, a done turn folds worker parts, part text leaves only through answer_parts', async () => {
    const R = running('Migrate the billing tables');
    part(R, { key: 'plan', rev: 1, text: 'Plan v1', title: 'Plan' });
    const F = await ask(R, 'which tables does the migration touch?', 'ask');
    part(R, { key: 'plan', rev: 2, text: 'Plan v2: invoices first.', title: 'Plan' });
    part(R, { key: 'notes', text: 'Notes: payments need a backfill.' });
    part(R, { key: 'Bad Key!', text: 'ignored' });
    part(R, { key: 'empty', text: '   ' });
    appendEvent(db, TENANT, R, 'task.result_ready', { payload: { preview: 'no part here' } });
    transitionTask(db, TENANT, R, 'done', { eventKind: 'task.completed', resultSummary: 'All tables migrated.' });
    const turn = await detailTurn(R);
    assert.deepEqual(
      turn.answer_parts!.map((p) => [p.id, p.origin, p.rev, p.text, p.folded, p.after_final]),
      [
        [`w-${R}-plan`, 'worker', 2, 'Plan v2: invoices first.', true, false],
        [`ask-${F}`, 'ask', 1, 'It touches invoices and payments.', false, false],
        [`w-${R}-notes`, 'worker', 1, 'Notes: payments need a backfill.', true, false],
      ]
    );
    assert.equal(turn.answer_parts![0].title, 'Plan');
    const ready = turn.events.filter((e) => e.kind === 'task.result_ready');
    assert.equal(ready.length, 6);
    for (const e of ready) assert.ok(e.payload.part === undefined || !('text' in e.payload.part), 'part text never rides an event');
    assert.deepEqual(ready[0].payload.part, { key: 'plan', rev: 1, title: 'Plan' });
  });

  it('TP6 a cancelled turn keeps its worker parts open', async () => {
    const R = running('Migrate the billing tables');
    part(R, { key: 'draft', text: 'Draft one.' });
    transitionTask(db, TENANT, R, 'cancelled', { eventKind: 'task.cancelled' });
    const turn = await detailTurn(R);
    assert.deepEqual(turn.answer_parts!.map((p) => [p.id, p.folded, p.after_final]), [[`w-${R}-draft`, false, false]]);
  });

  it('TP7 no follow-up engine: no answer_parts key; glance lines unchanged', async () => {
    const R = running('Migrate the billing tables');
    await ask(R, 'which tables does the migration touch?', 'ask');
    const noV2 = createRouter({ ...deps, followups: undefined });
    for (const turns of [await detailTurns(R, noV2)]) {
      assert.ok(turns.length > 0);
      for (const t of turns) assert.equal('answer_parts' in t, false);
    }
    for (const t of await detailTurns(R)) assert.equal('answer_parts' in t, true);
  });

  it('TP8 the share payload never carries answer_parts or part text', async () => {
    const R = running('Migrate the billing tables');
    part(R, { key: 'plan', text: 'Plan v1' });
    await ask(R, 'which tables does the migration touch?', 'ask');
    transitionTask(db, TENANT, R, 'done', { eventKind: 'task.completed', resultSummary: 'All tables migrated.' });
    const share = mintConversationShare(db, TENANT, R);
    const res = await handle(request('GET', `/api/v1/share/${share.token}`, undefined, false));
    assert.equal(res.status, 200);
    const turns = (res.body as { conversation: { turns: TurnRow[] } }).conversation.turns;
    for (const t of turns) assert.equal('answer_parts' in t, false);
    const mine = turns.find((t) => t.task_id === R)!;
    const ready = mine.events.find((e) => e.kind === 'task.result_ready')!;
    assert.deepEqual(ready.payload.part, { key: 'plan' });
  });
});

describe('turn parts — units', () => {
  it('TU1 askChannel: status checks are lines only when short; operator Asks are parts', () => {
    const c = (question: string, decidedBy: 'brain' | 'operator', a: { summary: string; ack?: boolean; notFound?: boolean }) =>
      askChannel({ question, decidedBy, answer: { ack: a.ack ?? false, summary: a.summary, notFound: a.notFound ?? false } });
    assert.equal(c('thanks', 'brain', { ack: true, summary: 'Acknowledged.' }), 'ack');
    assert.equal(c('what bucket?', 'operator', { summary: "I can't find that in this conversation.", notFound: true }), 'not_found');
    assert.equal(c('how far along is it?', 'brain', { summary: 'It is copying rows. About half done.' }), 'line');
    assert.equal(c('status?', 'operator', { summary: 'It is copying rows.' }), 'line');
    assert.equal(c('which tables does the migration touch?', 'operator', { summary: 'Invoices and payments.' }), 'part');
    assert.equal(c('how far along is it?', 'brain', { summary: 'One. Two. Three.' }), 'part');
    assert.equal(c('how far along is it?', 'brain', { summary: 'Copying rows\nand indexes' }), 'part');
    assert.equal(c('how far along is it?', 'brain', { summary: 'x'.repeat(301) }), 'part');
  });

  it('TU2 askLineIsPart: historic rows without channel read as parts; legacy Glance lines and acks never', () => {
    const f = (kind: PublicFollowup['kind'], answer: PublicFollowup['answer']): PublicFollowup => ({
      state: 'answered', requested: 'auto', kind, decided_by: 'brain', reason: null, version: 1,
      undo_until: null, target_task: null, continued_on: null, answer, last_error: null,
    });
    const ans = (ack: boolean, channel: 'ack' | 'line' | 'part' | 'not_found' | null) => ({ ack, source: 's', channel });
    assert.equal(askLineIsPart(undefined), false);
    assert.equal(askLineIsPart(f('queue', null)), false);
    assert.equal(askLineIsPart(f('ask', null)), true);
    assert.equal(askLineIsPart(f('ask', ans(true, null))), false);
    assert.equal(askLineIsPart(f('ask', ans(false, 'line'))), false);
    assert.equal(askLineIsPart(f('ask', ans(false, 'part'))), true);
    assert.equal(askLineIsPart(f('ask', ans(false, 'not_found'))), true);
    assert.equal(askLineIsPart(f('ask', ans(false, null))), true);
  });

  it('TPX1 the real detail payload renders in the real app: the Ask part sits in the answer region, its marker and the status answer in the work log', async () => {
    const { readFileSync } = await import('node:fs');
    type El = { nodeType: number; className: string; attrs: Record<string, string>; children: unknown[]; textContent?: string; [k: string]: unknown };
    const makeEl = (tag: string): El => {
      const el: El = {
        tagName: tag.toUpperCase(), nodeType: 1, className: '', attrs: {}, children: [], dataset: {}, style: {}, hidden: false,
        isConnected: undefined, listeners: {},
        setAttribute: (k: string, v: string) => { el.attrs[k] = String(v); if (k === 'hidden') el.hidden = true; },
        addEventListener: () => {},
        append: (...kids: unknown[]) => { el.children.push(...kids); },
        replaceChildren: (...kids: unknown[]) => { el.children.length = 0; el.children.push(...kids); },
      };
      return el;
    };
    const textOf = (node: unknown): string => {
      if (node === null || node === undefined || node === false) return '';
      if (Array.isArray(node)) return node.map(textOf).join('');
      const n = node as El;
      if (n.nodeType === 3) return n.textContent ?? '';
      return Array.isArray(n.children) ? n.children.map(textOf).join('') : '';
    };
    const findByClass = (node: unknown, cls: string): El[] => {
      const out: El[] = [];
      const walk = (v: unknown): void => {
        if (Array.isArray(v)) { v.forEach(walk); return; }
        const n = v as El;
        if (!n || typeof n !== 'object' || !Array.isArray(n.children)) return;
        if ((String(n.className || '') + ' ' + String(n.attrs?.class || '')).split(/\s+/).includes(cls)) out.push(n);
        n.children.forEach(walk);
      };
      walk(node);
      return out;
    };
    const pub = join(repoRoot, 'projects', 'voice-inbox', 'public');
    const stripped = readFileSync(join(pub, 'app.js'), 'utf8').replace(/\nboot\(\);\s*$/, '\n');
    const shapes = readFileSync(join(pub, 'answer-shapes.js'), 'utf8');
    const factory = new Function(
      'document', 'window', 'localStorage', 'navigator', 'history', 'location', 'fetch', 'getComputedStyle',
      'WebSocket', 'Image', 'Notification', 'URL', 'requestAnimationFrame',
      shapes + '\n' + stripped + '\n; return { renderTurnContent, state };'
    );
    const app = factory(
      {
        createElement: (t: string) => makeEl(t), createElementNS: (_n: string, t: string) => makeEl(t),
        createTextNode: (t: string) => ({ nodeType: 3, textContent: t }),
        addEventListener: () => {}, removeEventListener: () => {}, hidden: false, body: makeEl('body'),
        querySelector: () => null, getElementById: () => null,
      },
      { addEventListener: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) },
      new Map<string, string>([['vi.session_token', 'sess-tok']]),
      { userAgent: 'test' }, { pushState: () => {}, replaceState: () => {} },
      { pathname: '/', search: '', hash: '', href: 'http://localhost/' },
      () => Promise.resolve({ status: 200, ok: true, headers: { get: () => null }, json: () => Promise.resolve({ ok: true, qa: [] }) }),
      () => ({}), class {}, class {}, { requestPermission: () => Promise.resolve('denied') }, URL, (fn: () => void) => fn(),
    ) as { renderTurnContent: (t: unknown, c: unknown, n: unknown, o: unknown) => unknown[]; state: { expanded: Set<string> } };

    const R = running('Migrate the billing tables');
    const F = await ask(R, 'which tables does the migration touch?', 'ask');
    await ask(R, 'how far along is it?');
    const dres = await handle(request('GET', `/api/v1/conversations/${R}`));
    assert.equal(dres.status, 200);
    const conversation = (dres.body as { conversation: { tasks: Array<{ task_id: string }> } }).conversation;
    const turn = conversation.tasks.find((t) => t.task_id === R)!;
    app.state.expanded.add(R);
    const nodes = app.renderTurnContent(turn, conversation, null, {});

    const parts = findByClass(nodes, 'turn-part');
    assert.equal(parts.length, 1, 'exactly one .turn-part');
    assert.equal(parts[0].attrs.id, 'part-ask-' + F);
    assert.ok(textOf(parts[0]).includes('It touches invoices and payments.'), textOf(parts[0]));
    const log = findByClass(nodes, 'work-log')[0];
    assert.ok(log, 'a work-log element is expected');
    const marks = findByClass(log, 'fu-mark');
    assert.ok(marks.some((m) => textOf(m).includes('You asked: “which tables does the migration touch?” ↓')), marks.map(textOf).join(' | '));
    const glance = findByClass(log, 'glance-line');
    assert.ok(glance.some((g) => textOf(g).includes('You asked: how far along is it?')), glance.map(textOf).join(' | '));
    assert.equal(findByClass(nodes, 'fu-answer').length, 0, 'no under-the-log Ask block');
  });
});
