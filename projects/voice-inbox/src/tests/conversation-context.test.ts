/**
 * Conversation history renderer for model prompts (C3): closed-turn selection,
 * numbering, exact bytes, the reduction ladder, determinism, the cursor reader
 * and the shared work-log step rule. Real ledger in a temp dir.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, createInputRequest, createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import {
  TURN_ANSWER_MAX,
  closedTurns,
  conversationSearchChunks,
  hasClosedTurnsAfter,
  relevantExcerpts,
  searchTerms,
  type SearchChunk,
  renderConversationHistory,
  renderTurn,
  renderTurnsSince,
  runningWorkSummary,
  workLogSteps,
  type ClosedTurn,
} from '../conversation-context.js';

type Db = ReturnType<typeof openLedger>;

interface Fx {
  db: Db;
  tenant: string;
  other: string;
  cleanup: () => void;
}

function fixture(): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'vi-conversation-context-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const tenant = upsertTenant(db, { telegramUserId: 4001, telegramChatId: 4001, displayName: 'A' }).tenant_id;
  const other = upsertTenant(db, { telegramUserId: 4002, telegramChatId: 4002, displayName: 'B' }).tenant_id;
  return {
    db,
    tenant,
    other,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

let clock = 0;

/** A turn in `conversationId` (or a new root) driven to `done`. createdAt is pinned so ordering is deterministic. */
function doneTurn(
  f: Fx,
  opts: {
    conversationId?: string;
    request?: string;
    answer?: string;
    steps?: string[];
    completed?: Record<string, unknown>;
    tenant?: string;
  } = {},
): { taskId: string; conversationId: string } {
  const tenant = opts.tenant ?? f.tenant;
  const task = createTask(f.db, tenant, {
    source: 'text',
    requestText: opts.request ?? 'do the thing',
    ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
  });
  clock += 1;
  const createdAt = `2026-11-30T08:${String(Math.floor(clock / 60)).padStart(2, '0')}:${String(clock % 60).padStart(2, '0')}.000Z`;
  f.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run(createdAt, task.task_id);
  transitionTask(f.db, tenant, task.task_id, 'routed', { eventKind: 'task.routed' });
  transitionTask(f.db, tenant, task.task_id, 'running', { eventKind: 'task.progress', eventSummary: 'working' });
  for (const step of opts.steps ?? []) {
    appendEvent(f.db, tenant, task.task_id, 'task.progress', { summary: step, payload: { step } });
  }
  transitionTask(f.db, tenant, task.task_id, 'done', {
    eventKind: 'task.completed',
    eventPayload: opts.completed ?? {},
    resultSummary: opts.answer ?? 'finished it',
  });
  return { taskId: task.task_id, conversationId: task.conversation_id };
}

function turnFixture(over: Partial<ClosedTurn> = {}): ClosedTurn {
  return {
    number: 1,
    taskId: 'vi-aaaaaaaaaaaa',
    completedEventId: 1,
    createdAt: '2026-11-30T08:00:01.000Z',
    request: 'what is x',
    steps: [],
    answer: 'x is 4',
    files: [],
    keepNotes: [],
    ...over,
  };
}

describe('conversation-context: closed turns', () => {
  it('selects done turns only; failed, cancelled, running and glance-answered turns are excluded; numbering follows visible order', () => {
    const f = fixture();
    try {
      const first = doneTurn(f, { request: 'first ask', answer: 'first answer' });
      const conv = first.conversationId;
      // failed
      const failed = createTask(f.db, f.tenant, { source: 'text', requestText: 'will fail', conversationId: conv });
      f.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run('2026-11-30T09:00:00.000Z', failed.task_id);
      transitionTask(f.db, f.tenant, failed.task_id, 'failed', { eventKind: 'task.failed' });
      // glance-answered: done, but its completion carries glance:true
      const glance = createTask(f.db, f.tenant, { source: 'text', requestText: 'quick one', conversationId: conv });
      f.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run('2026-11-30T09:01:00.000Z', glance.task_id);
      transitionTask(f.db, f.tenant, glance.task_id, 'routed', { eventKind: 'task.routed' });
      transitionTask(f.db, f.tenant, glance.task_id, 'done', {
        eventKind: 'task.completed',
        eventPayload: { glance: true },
        resultSummary: 'glance text',
      });
      // cancelled
      const cancelled = createTask(f.db, f.tenant, { source: 'text', requestText: 'cancel me', conversationId: conv });
      f.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run('2026-11-30T09:02:00.000Z', cancelled.task_id);
      transitionTask(f.db, f.tenant, cancelled.task_id, 'cancelled', { eventKind: 'task.cancelled' });
      // still running
      const running = createTask(f.db, f.tenant, { source: 'text', requestText: 'still going', conversationId: conv });
      f.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run('2026-11-30T09:03:00.000Z', running.task_id);
      transitionTask(f.db, f.tenant, running.task_id, 'routed', { eventKind: 'task.routed' });
      transitionTask(f.db, f.tenant, running.task_id, 'running', { eventKind: 'task.progress' });
      const last = doneTurn(f, { conversationId: conv, request: 'last ask', answer: 'last answer' });
      f.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run('2026-11-30T09:30:00.000Z', last.taskId);

      const turns = closedTurns(f.db, f.tenant, conv);
      assert.deepEqual(
        turns.map((t) => [t.number, t.request, t.answer]),
        [
          [1, 'first ask', 'first answer'],
          // visible order: first, failed, cancelled, running, last (glance task is hidden) -> last is the 5th visible
          [5, 'last ask', 'last answer'],
        ],
      );
      assert.ok(turns[1].completedEventId > turns[0].completedEventId);
      // another tenant sees nothing
      assert.deepEqual(closedTurns(f.db, f.other, conv), []);
    } finally {
      f.cleanup();
    }
  });

  it('labels a system turn with its trigger, or Automatic follow-up without one, and carries files and keep_notes from the completion', () => {
    const f = fixture();
    try {
      const a = doneTurn(f, {
        request: 'machine prompt text',
        completed: { attachments: ['report.pdf', 7, 'notes.txt'], keep_notes: ['fact one', null, 'fact two'] },
      });
      appendEvent(f.db, f.tenant, a.taskId, 'task.received', { payload: { origin: 'system', trigger: 'Reminder fired' } });
      const b = doneTurn(f, { conversationId: a.conversationId, request: 'another machine prompt' });
      appendEvent(f.db, f.tenant, b.taskId, 'task.received', { payload: { origin: 'system' } });
      const turns = closedTurns(f.db, f.tenant, a.conversationId);
      assert.equal(turns[0].request, 'Reminder fired');
      assert.deepEqual(turns[0].files, ['report.pdf', 'notes.txt']);
      assert.deepEqual(turns[0].keepNotes, ['fact one', 'fact two']);
      assert.equal(turns[1].request, 'Automatic follow-up');
      assert.deepEqual(turns[1].files, []);
    } finally {
      f.cleanup();
    }
  });

  it('trims an over-long answer to 20000 chars plus the marker', () => {
    const f = fixture();
    try {
      const a = doneTurn(f, { answer: 'w'.repeat(TURN_ANSWER_MAX + 500) });
      const [t] = closedTurns(f.db, f.tenant, a.conversationId);
      assert.equal(t.answer, 'w'.repeat(TURN_ANSWER_MAX) + ' [trimmed]');
    } finally {
      f.cleanup();
    }
  });
});

describe('conversation-context: renderTurn', () => {
  it('exact bytes for a turn with steps and files', () => {
    const t = turnFixture({ number: 2, steps: ['read the file', 'ran the check'], files: ['a.txt', 'b.txt'] });
    assert.equal(
      renderTurn(t),
      '### Turn 2 · 2026-11-30T08:00:01.000Z\n' +
        'Request: what is x\n' +
        'Work log:\n' +
        '- read the file\n' +
        '- ran the check\n' +
        'Answer:\n' +
        'x is 4\n' +
        'Files: a.txt, b.txt',
    );
  });

  it('omits empty sections and honours withSteps and answerMax', () => {
    const t = turnFixture({ steps: ['s1'], answer: 'abcdefghij' });
    assert.equal(renderTurn(t, { withSteps: false }), '### Turn 1 · 2026-11-30T08:00:01.000Z\nRequest: what is x\nAnswer:\nabcdefghij');
    assert.ok(renderTurn(t, { answerMax: 4 }).endsWith('Answer:\nabcd [shortened]'));
    assert.equal(renderTurn(turnFixture({ request: '', answer: '' })), '### Turn 1 · 2026-11-30T08:00:01.000Z');
  });
});

describe('conversation-context: renderConversationHistory', () => {
  function build(f: Fx, n: number, answerLen: number, steps: string[]): string {
    let conv: string | undefined;
    for (let i = 0; i < n; i += 1) {
      const r = doneTurn(f, {
        ...(conv !== undefined ? { conversationId: conv } : {}),
        request: `req ${i + 1}`,
        answer: `${String(i + 1)}:` + 'a'.repeat(answerLen),
        steps,
      });
      conv = r.conversationId;
    }
    return conv as string;
  }

  it('an empty conversation renders nothing', () => {
    const f = fixture();
    try {
      const root = createTask(f.db, f.tenant, { source: 'text', requestText: 'nothing done yet' });
      assert.deepEqual(renderConversationHistory(f.db, f.tenant, root.conversation_id, 10000), { text: '', shortened: false, turns: 0 });
    } finally {
      f.cleanup();
    }
  });

  it('every step of the reduction ladder is reachable and deterministic', () => {
    const f = fixture();
    try {
      const conv = build(f, 6, 1000, ['step one', 'step two']);
      const full = renderConversationHistory(f.db, f.tenant, conv, 1_000_000);
      assert.equal(full.shortened, false);
      assert.equal(full.turns, 6);
      assert.equal((full.text.match(/Work log:/g) ?? []).length, 6);
      // 1. steps kept only for the last 3 turns
      const noSteps = renderConversationHistory(f.db, f.tenant, conv, full.text.length - 10);
      assert.equal(noSteps.shortened, true);
      assert.equal(noSteps.turns, 6);
      assert.equal((noSteps.text.match(/Work log:/g) ?? []).length, 3);
      assert.ok(!noSteps.text.includes('[shortened]'));
      // 2. older answers clamped to 600
      const clamped = renderConversationHistory(f.db, f.tenant, conv, noSteps.text.length - 10);
      assert.equal(clamped.turns, 6);
      assert.equal((clamped.text.match(/ \[shortened\]/g) ?? []).length, 3);
      assert.ok(!clamped.text.includes('earlier turns left out'));
      // 3. oldest turns dropped with a prefix saying how many
      const dropped = renderConversationHistory(f.db, f.tenant, conv, clamped.text.length - 700);
      assert.ok(dropped.turns < 6);
      assert.ok(/^\(\d+ earlier turns left out\.\)\n\n/.test(dropped.text));
      assert.ok(dropped.text.includes('req 6'));
      assert.ok(!dropped.text.includes('req 1\n'));
      // determinism: two calls are byte-equal
      assert.equal(renderConversationHistory(f.db, f.tenant, conv, 1_000_000).text, full.text);
      assert.equal(renderConversationHistory(f.db, f.tenant, conv, clamped.text.length - 700).text, dropped.text);
    } finally {
      f.cleanup();
    }
  });
});

describe('conversation-context: renderTurnsSince', () => {
  it('returns turns after the cursor oldest first, honours maxChars with at least one turn, and reports more/lastEventId', () => {
    const f = fixture();
    try {
      const a = doneTurn(f, { request: 'one', answer: 'A'.repeat(300) });
      doneTurn(f, { conversationId: a.conversationId, request: 'two', answer: 'B'.repeat(300) });
      doneTurn(f, { conversationId: a.conversationId, request: 'three', answer: 'C'.repeat(300) });
      const all = closedTurns(f.db, f.tenant, a.conversationId);
      const everything = renderTurnsSince(f.db, f.tenant, a.conversationId, 0, 100000);
      assert.deepEqual(everything.turns.map((t) => t.request), ['one', 'two', 'three']);
      assert.equal(everything.more, false);
      assert.equal(everything.lastEventId, all[2].completedEventId);
      assert.ok(everything.text.indexOf('Request: one') < everything.text.indexOf('Request: three'));
      // after the first turn's event
      const since = renderTurnsSince(f.db, f.tenant, a.conversationId, all[0].completedEventId, 100000);
      assert.deepEqual(since.turns.map((t) => t.request), ['two', 'three']);
      // tight budget: one turn fits, more remain, the cursor stops at it
      const tight = renderTurnsSince(f.db, f.tenant, a.conversationId, 0, 450);
      assert.deepEqual(tight.turns.map((t) => t.request), ['one']);
      assert.equal(tight.more, true);
      assert.equal(tight.lastEventId, all[0].completedEventId);
      // a single turn longer than the budget is still included, clamped
      const tiny = renderTurnsSince(f.db, f.tenant, a.conversationId, 0, 100);
      assert.equal(tiny.turns.length, 1);
      assert.equal(tiny.text.length, 100);
      assert.equal(tiny.more, true);
      // nothing after the last event
      const none = renderTurnsSince(f.db, f.tenant, a.conversationId, all[2].completedEventId, 1000);
      assert.deepEqual(none, { text: '', turns: [], lastEventId: all[2].completedEventId, more: false });
      assert.equal(hasClosedTurnsAfter(f.db, f.tenant, a.conversationId, all[1].completedEventId), true);
      assert.equal(hasClosedTurnsAfter(f.db, f.tenant, a.conversationId, all[2].completedEventId), false);
      assert.equal(hasClosedTurnsAfter(f.db, f.other, a.conversationId, 0), false);
    } finally {
      f.cleanup();
    }
  });
});

describe('conversation-context: workLogSteps and runningWorkSummary', () => {
  it('skips steer, landed and turn-group markers, replaces the started placeholder with the summary, keeps the last maxSteps', () => {
    const f = fixture();
    try {
      const task = createTask(f.db, f.tenant, { source: 'text', requestText: 'work' });
      transitionTask(f.db, f.tenant, task.task_id, 'routed', { eventKind: 'task.routed' });
      transitionTask(f.db, f.tenant, task.task_id, 'running', {
        eventKind: 'task.progress',
        eventSummary: 'kickoff summary',
        eventPayload: { step: 'started' },
      });
      appendEvent(f.db, f.tenant, task.task_id, 'task.progress', { summary: 's1', payload: { step: 'real step 1' } });
      appendEvent(f.db, f.tenant, task.task_id, 'task.progress', { summary: 'marker', payload: { step: 'landed marker', landed: true } });
      appendEvent(f.db, f.tenant, task.task_id, 'task.progress', { summary: 'steer', payload: { steer_outcome: 'queued', step: 'steer' } });
      appendEvent(f.db, f.tenant, task.task_id, 'task.progress', { summary: 'group', payload: { turn_group: 'g1', step: 'group' } });
      appendEvent(f.db, f.tenant, task.task_id, 'task.progress', { summary: '  summary only  ' });
      appendEvent(f.db, f.tenant, task.task_id, 'task.progress', { payload: { step: '   ' } });
      for (let i = 2; i <= 6; i += 1) {
        appendEvent(f.db, f.tenant, task.task_id, 'task.progress', { summary: `x${i}`, payload: { step: `real step ${i}` } });
      }
      const defaults = workLogSteps(f.db, f.tenant, task.task_id);
      assert.deepEqual(defaults.steps, ['real step 2', 'real step 3', 'real step 4', 'real step 5', 'real step 6']);
      assert.ok(typeof defaults.firstAt === 'string');
      const wide = workLogSteps(f.db, f.tenant, task.task_id, { maxSteps: 50, stepMax: 6 });
      assert.deepEqual(wide.steps, ['kickof', 'real s', 'summar', 'real s', 'real s', 'real s', 'real s', 'real s']);
      // a foreign tenant reads nothing
      assert.deepEqual(workLogSteps(f.db, f.other, task.task_id).steps, []);
    } finally {
      f.cleanup();
    }
  });

  it('runningWorkSummary prefers running, then awaiting_input with its prompt, then queued states', () => {
    const f = fixture();
    try {
      const root = createTask(f.db, f.tenant, { source: 'text', requestText: 'waiting task' });
      f.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run('2026-11-30T07:00:00.000Z', root.task_id);
      assert.equal(runningWorkSummary(f.db, f.tenant, root.conversation_id)?.state, 'received');
      transitionTask(f.db, f.tenant, root.task_id, 'routed', { eventKind: 'task.routed' });
      transitionTask(f.db, f.tenant, root.task_id, 'running', { eventKind: 'task.progress', eventPayload: { step: 'digging' } });
      createInputRequest(f.db, f.tenant, root.task_id, { kind: 'text', prompt: 'Which account?', params: {} });
      const waiting = runningWorkSummary(f.db, f.tenant, root.conversation_id);
      assert.equal(waiting?.state, 'awaiting_input');
      assert.equal(waiting?.waitingFor, 'Which account?');
      assert.equal(waiting?.request, 'waiting task');
      assert.deepEqual(waiting?.steps, ['digging']);
      assert.equal(runningWorkSummary(f.db, f.other, root.conversation_id), undefined);
    } finally {
      f.cleanup();
    }
  });
});

describe('conversation-context: deep search', () => {
  it('C1 searchTerms drops stopwords and stems crudely', () => {
    assert.deepEqual(searchTerms('What did the Codex session decide about the billing tables?'), ['codex', 'session', 'decide', 'bill', 'tabl']);
  });

  it('C2 conversationSearchChunks has no 12-step or 20,000-char caps', () => {
    const f = fixture();
    try {
      const steps = Array.from({ length: 20 }, (_, i) => `Step number ${i + 1} done`);
      const answer = 'a'.repeat(22_000) + ' NEEDLE-77 ' + 'b'.repeat(3_000);
      const t = doneTurn(f, { steps, answer });
      const chunks = conversationSearchChunks(f.db, f.tenant, t.conversationId);
      const stepChunks = chunks.filter((c) => c.text.startsWith('Step: Step number '));
      assert.equal(stepChunks.length, 20);
      assert.ok(chunks.some((c) => c.text.startsWith('Answer: ') && c.text.includes('NEEDLE-77')));
      assert.ok(chunks.every((c) => c.kind === 'conversation'));
      assert.deepEqual(conversationSearchChunks(f.db, f.tenant, 'no-such-conversation'), []);
    } finally {
      f.cleanup();
    }
  });

  it('C3 relevantExcerpts ranks, filters stopwords and caps per kind', () => {
    const filler: SearchChunk[] = Array.from({ length: 300 }, (_, i) => ({ kind: 'conversation', label: `Turn ${i}`, order: 0, text: `Step: working on item ${i} of the list` }));
    const hit: SearchChunk = { kind: 'session', label: 'Codex session', order: 0, text: 'ran: pytest -k refunds' };
    const r = relevantExcerpts('which pytest filter ran for refunds?', [...filler, hit]);
    assert.ok(r !== undefined);
    assert.equal(r.topKind, 'session');
    assert.ok(r.text.includes('ran: pytest -k refunds'));
    assert.ok(r.text.length <= 12_000);
    assert.equal(relevantExcerpts('what did you do?', [hit]), undefined);
    const flood: SearchChunk[] = Array.from({ length: 100 }, (_, i) => ({ kind: 'conversation', label: `Turn ${i}`, order: 0, text: `Answer: refunds ${'x'.repeat(1000)} ${i}` }));
    const r2 = relevantExcerpts('refunds', [...flood, hit])!;
    assert.ok(r2.text.length <= 12_000);
    assert.ok(r2.text.includes('ran: pytest -k refunds'));
    const convChars = r2.text.split('\n').filter((l) => l.startsWith('Answer: ')).reduce((n, l) => n + l.length + 1, 0);
    assert.ok(convChars <= 8_000);
  });
});
