import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addPendingItem,
  bumpRunSeq,
  configureThreadStore,
  createThread,
  getThread,
  hasPendingWork,
  removePendingItem,
  settleTakenItems,
  takePendingInput,
  takePendingInputIfActive,
  untakenPendingItems,
  updatePendingItem,
  withLineage,
  MAX_PENDING_ITEMS_PER_THREAD,
  PENDING_ITEMS_PER_TURN,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
} from '../src/lib/lane-engine/thread-store.js';
import {
  claudeHistoryPath,
  digestHistory,
  digestSessionSince,
  findSessionReferences,
  readReferencedSession,
  historyPathHint,
  parseHistoryLines,
  readSessionHistory,
  _resetSessionHistoryCacheForTest,
} from '../src/lib/session-history.js';
import { readSessionHistory as readHistoryAgain } from '../src/lib/session-history.js';
import { quickChoice, quickText, DEFAULT_CHOICE_BUDGET_MS, DEFAULT_TEXT_BUDGET_MS, GROQ_RESERVE_MS, MODEL_MIN_MS, TYPESAFE_MAX_MS } from '../src/lib/model-router/quick-ask.js';
import { createHash } from 'node:crypto';
import { buildFollowupRequest, classifyFollowup, FOLLOWUP_QUESTION_ID, FOLLOWUP_ASK_MIN_CONFIDENCE, FOLLOWUP_INSTRUCTIONS_WIDENED } from '../src/lib/model-router/followup-classify.js';
import { answerFollowupQuestion, templateAnswer } from '../src/lib/model-router/followup-answer.js';
import { shapeGlanceAnswer } from '../src/lib/model-router/glance.js';
import type { TypeSafeResult } from '../src/lib/typesafe-client.js';

// Follow-ups v2 (2026-11-15): the shared-core pieces — pending items on a
// lane record, per-CLI lineage, session-history reading, the quick-ask
// ladder, the follow-up classifier and the Ask answer writer.

const KEY = '0_5';
const T1 = 'vi-aaaaaaaaaaa1';
const T2 = 'vi-aaaaaaaaaaa2';
const T3 = 'vi-aaaaaaaaaaa3';

function typesafeChoice(choice: string, confidence = 0.9): TypeSafeResult {
  return {
    ok: true,
    answers: { [FOLLOWUP_QUESTION_ID]: { type: 'choice', choice, probabilities: { [choice]: confidence }, confidence } },
    usage: { inputTokens: 1, outputTokens: 1 },
    latencyMs: 5,
    status: 200,
    retries: 0,
  };
}
const typesafeDown = async (): Promise<TypeSafeResult> => ({ ok: false, error: 'timeout', message: 'down', latencyMs: 5, retries: 0 } as unknown as TypeSafeResult);

describe('follow-ups v2: pending items on a lane record', () => {
  let dir: string;
  let live: Set<string>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fu-core-'));
    process.env.PA_HOME = join(dir, 'pa-home');
    mkdirSync(process.env.PA_HOME, { recursive: true });
    live = new Set();
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(dir, 'threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
      composePendingItems: (items) => items.map((i) => `${i.kind}:${i.text}`).join('|'),
      pendingItemLive: (item) => item.taskIds.some((t) => live.has(t)),
    });
  });

  afterEach(() => {
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    rmSync(dir, { recursive: true, force: true });
  });

  async function newRecord(): Promise<string> {
    const res = await createThread(KEY, { title: 'work', goal: 'do the work', workdir: dir, voiceTaskIds: ['vi-000000000000'] });
    assert.ok(res.ok);
    return res.thread.id;
  }

  it('add is idempotent by id, refuses bad text, never touches voiceTaskIds until taken', async () => {
    const id = await newRecord();
    assert.deepEqual(await addPendingItem(KEY, id, { id: T1, kind: 'queue', text: 'one', taskIds: [T1] }), { ok: true, added: true });
    assert.deepEqual(await addPendingItem(KEY, id, { id: T1, kind: 'queue', text: 'one again', taskIds: [T1] }), { ok: true, added: false });
    assert.equal((await addPendingItem(KEY, id, { id: T2, kind: 'queue', text: '   ', taskIds: [T2] })).ok, false);
    const rec = (await getThread(KEY, id))!;
    assert.equal(rec.pendingItems?.length, 1);
    assert.equal(rec.pendingItems![0].text, 'one');
    assert.ok(!(rec.voiceTaskIds ?? []).includes(T1));
    assert.equal(hasPendingWork(rec), true);
  });

  it('items with an identical at come out in send seq order even when added in reverse (re-home)', async () => {
    const id = await newRecord();
    const at = new Date(Date.UTC(2026, 10, 15, 0, 0, 1)).toISOString();
    await addPendingItem(KEY, id, { id: T1, kind: 'queue', text: 'second', taskIds: [T1], at, seq: 2 });
    await addPendingItem(KEY, id, { id: T2, kind: 'queue', text: 'first', taskIds: [T2], at, seq: 1 });
    const rec = (await getThread(KEY, id))!;
    assert.deepEqual(untakenPendingItems(rec).map((i) => i.text), ['first', 'second']);
  });

  it('the record refuses past its cap', async () => {
    const id = await newRecord();
    for (let i = 0; i < MAX_PENDING_ITEMS_PER_THREAD; i++) {
      const tid = `vi-${i.toString(16).padStart(12, '0')}`;
      assert.equal((await addPendingItem(KEY, id, { id: tid, kind: 'queue', text: `m${i}`, taskIds: [tid] })).ok, true);
    }
    const over = await addPendingItem(KEY, id, { id: 'vi-ffffffffffff', kind: 'queue', text: 'over', taskIds: [] });
    assert.equal(over.ok, false);
  });

  it('a take puts redirects first, then queued in send order; queued alone are capped per turn', async () => {
    const id = await newRecord();
    const at = (s: number) => new Date(Date.UTC(2026, 10, 15, 0, 0, s)).toISOString();
    for (let i = 0; i < PENDING_ITEMS_PER_TURN + 2; i++) {
      const tid = `vi-${(i + 1).toString(16).padStart(12, '0')}`;
      await addPendingItem(KEY, id, { id: tid, kind: 'queue', text: `q${i}`, taskIds: [tid], at: at(i) });
    }
    const taken = await takePendingInput(KEY, id);
    assert.equal(taken.length, 1);
    assert.equal(taken[0], Array.from({ length: PENDING_ITEMS_PER_TURN }, (_, i) => `queue:q${i}`).join('|'));
    const rec = (await getThread(KEY, id))!;
    assert.equal(untakenPendingItems(rec).length, 2, 'the rest wait for the next turn');
    assert.equal(rec.voiceTaskIds!.slice(0, PENDING_ITEMS_PER_TURN).length, PENDING_ITEMS_PER_TURN, 'taken items join the record');

    // A redirect arriving later still goes first and brings every queued one.
    await addPendingItem(KEY, id, { id: T3, kind: 'redirect', text: 'fix', taskIds: [T3], at: at(59) });
    await bumpRunSeq(KEY, id); // run 1 (took the first five)
    const next = await takePendingInputIfActive(KEY, id, 1);
    assert.deepEqual(next, ['redirect:fix|queue:q5|queue:q6']);
    const after = (await getThread(KEY, id))!;
    assert.equal(after.pendingItems!.every((i) => i.takenRunSeq === 2), true, 'run 1 settled its five; run 2 took the rest');
  });

  it('a redirect turn brings at most 5 queued items along; the rest wait for the next turn, in order', async () => {
    const id = await newRecord();
    const at = (sec: number) => new Date(Date.UTC(2026, 10, 15, 0, 0, sec)).toISOString();
    for (let i = 0; i < 7; i++) {
      const tid = `vi-${(i + 1).toString(16).padStart(12, '0')}`;
      await addPendingItem(KEY, id, { id: tid, kind: 'queue', text: `q${i}`, taskIds: [tid], at: at(i) });
    }
    await addPendingItem(KEY, id, { id: T3, kind: 'redirect', text: 'fix', taskIds: [T3], at: at(30) });
    assert.deepEqual(await takePendingInput(KEY, id), ['redirect:fix|queue:q0|queue:q1|queue:q2|queue:q3|queue:q4']);
    await bumpRunSeq(KEY, id);
    assert.deepEqual(await takePendingInputIfActive(KEY, id, 1), ['queue:q5|queue:q6']);
  });

  it('settle drops only what a settled run took; remove/edit refuse a taken item', async () => {
    const id = await newRecord();
    await addPendingItem(KEY, id, { id: T1, kind: 'queue', text: 'one', taskIds: [T1] });
    await takePendingInput(KEY, id); // taken by run 1
    await addPendingItem(KEY, id, { id: T2, kind: 'queue', text: 'two', taskIds: [T2] });
    assert.equal(await removePendingItem(KEY, id, T1), 'taken');
    assert.equal(await updatePendingItem(KEY, id, T1, { text: 'x' }), 'taken');
    assert.equal(await updatePendingItem(KEY, id, T2, { kind: 'redirect' }), 'done');
    assert.deepEqual(await settleTakenItems(KEY, id, 1), [T1]);
    const rec = (await getThread(KEY, id))!;
    assert.deepEqual(rec.pendingItems!.map((i) => [i.id, i.kind]), [[T2, 'redirect']]);
    assert.equal(await removePendingItem(KEY, id, T2), 'done');
    assert.equal(await removePendingItem(KEY, id, T2), 'absent');
  });

  it('a START take re-delivers items a dead run took while their work is live; answered ones are dropped', async () => {
    const id = await newRecord();
    await addPendingItem(KEY, id, { id: T1, kind: 'queue', text: 'one', taskIds: [T1] });
    await addPendingItem(KEY, id, { id: T2, kind: 'queue', text: 'two', taskIds: [T2] });
    live.add(T1);
    live.add(T2);
    assert.equal((await takePendingInput(KEY, id)).length, 1); // run 1 took both, then died
    live.delete(T2); // T2 was answered before the run died
    await bumpRunSeq(KEY, id);
    const again = await takePendingInput(KEY, id);
    assert.deepEqual(again, ['queue:one']);
    const rec = (await getThread(KEY, id))!;
    assert.deepEqual(rec.pendingItems!.map((i) => [i.id, i.takenRunSeq]), [[T1, 2]]);
  });

  it('lineage keeps one entry per CLI, newest first; the same session only refreshes', () => {
    let l = withLineage(undefined, { worker: 'claude', session_id: 'c1', started_at: 't' }, { nowIso: '2026-11-15T00:00:01Z' });
    l = withLineage(l, { worker: 'codex', session_id: 'x1', started_at: 't' }, { nowIso: '2026-11-15T00:00:02Z', output_log: '/o' });
    l = withLineage(l, { worker: 'claude', session_id: 'c1', started_at: 't' }, { nowIso: '2026-11-15T00:00:03Z' });
    assert.deepEqual(l.map((e) => [e.worker, e.session_id]), [['claude', 'c1'], ['codex', 'x1']]);
    l = withLineage(l, { worker: 'claude', session_id: 'c2', started_at: 't2' }, { nowIso: '2026-11-15T00:00:04Z' });
    assert.deepEqual(l.map((e) => [e.worker, e.session_id]), [['claude', 'c2'], ['codex', 'x1']]);
    assert.equal(l[1].output_log, '/o');
  });
});

describe('follow-ups v2: session history', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'fu-hist-'));
    _resetSessionHistoryCacheForTest();
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('claude JSONL: text, commands, edits, results', () => {
    const p = claudeHistoryPath('s-1', '/work/dir', home);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Looking at the schema.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/a.ts' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: '2 failing' }] } }),
    ].join('\n') + '\n');
    const read = readSessionHistory({ worker: 'claude', session_id: 's-1', cwd: '/work/dir' }, { homeDir: home })!;
    assert.equal(read.source, 'native');
    const digest = digestHistory(read.events);
    assert.match(digest, /said: Looking at the schema\./);
    assert.match(digest, /ran: npm test/);
    assert.match(digest, /edited: src\/a\.ts/);
    assert.equal(historyPathHint({ worker: 'claude', session_id: 's-1', cwd: '/work/dir' }, { homeDir: home }), p);
  });

  it('codex rollout by id; a binary agy store falls back to the run-output log', () => {
    const sessions = join(home, 'codex');
    const day = join(sessions, '2026', '11', '15');
    mkdirSync(day, { recursive: true });
    const id = '0199aaaa-bbbb-cccc-dddd-eeeeffff0000';
    writeFileSync(join(day, `rollout-2026-11-15T01-02-03-${id}.jsonl`), [
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Ran the migration.' }] } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['pytest', '-q'] }) } }),
    ].join('\n') + '\n');
    const codex = readSessionHistory({ worker: 'codex', session_id: id }, { homeDir: home, codexSessionsDir: sessions })!;
    assert.equal(codex.source, 'native');
    assert.match(digestHistory(codex.events), /ran: pytest -q/);

    const agyDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(join(agyDir, 'g-1.pb'), Buffer.from([0, 1, 2, 3]));
    const out = join(home, 'tee.out');
    appendFileSync(out, 'Reading the billing schema now.\n\nRunning the dry-run migration.\n');
    const agy = readSessionHistory({ worker: 'agy', session_id: 'g-1', outputLog: out }, { homeDir: home })!;
    assert.equal(agy.source, 'output-log');
    assert.deepEqual(agy.events.map((e) => e.text), ['Reading the billing schema now.', 'Running the dry-run migration.']);
    assert.equal(historyPathHint({ worker: 'agy', session_id: 'g-1', outputLog: out }, { homeDir: home }), out, 'the readable log, not the .pb');
  });

  it('agy\'s stream (pa\'s copy of an agy run): finished tool steps, joined text deltas, the final response, errors', () => {
    const lines = [
      { event: 'init', conversation_id: 'g-1' },
      { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'Looking at the ' } },
      { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'schema.' } },
      { event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm test' } } } },
      { event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm test' } } } },
      { event: 'step_update', step_update: { step_index: 3, step_type: 'tool', state: 'DONE', tool_name: 'write_to_file', tool_info: { parameters: { TargetFile: 'src/db.ts' } } } },
      { event: 'step_update', step_update: { step_index: 4, step_type: 'tool', state: 'ERROR', tool_name: 'view_file', tool_info: { parameters: { AbsolutePath: '/x' }, error: { message: 'no such file' } } } },
      { event: 'step_update', step_update: { step_index: 5, step_type: 'agent_response', text_delta: 'Done: migrated.' } },
      { event: 'result', result: { status: 'SUCCESS', response: 'Done: migrated the billing tables.' } },
    ].map((l) => JSON.stringify(l)).join('\n');
    assert.deepEqual(parseHistoryLines(lines).map((e) => `${e.kind}: ${e.text}`), [
      'said: Looking at the schema.',
      'ran: npm test',
      'edited: src/db.ts',
      'read: view_file /x',
      'error: no such file',
      'said: Done: migrated the billing tables.',
    ]);
  });

  it('plain lines, broken JSON and an unknown session never throw', () => {
    assert.deepEqual(parseHistoryLines('{"type":"assist\nhello there\n'), [{ kind: 'said', text: '{"type":"assist hello there' }]);
    assert.equal(readSessionHistory({ worker: 'claude', session_id: 'nope', cwd: '/x' }, { homeDir: home }), undefined);
  });

  it('digestSessionSince: only what happened after the other CLI\'s last turn, when the history is dated', () => {
    const p = claudeHistoryPath('s-2', '/w', home);
    mkdirSync(join(p, '..'), { recursive: true });
    const line = (at: string, text: string) => JSON.stringify({ type: 'assistant', timestamp: at, message: { content: [{ type: 'text', text }] } });
    writeFileSync(p, [
      line('2026-11-15T10:00:00Z', 'Old work before the switch.'),
      line('2026-11-15T10:05:00Z', 'New work after the switch.'),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'undated result rides its predecessor' }] } }),
    ].join('\n') + '\n');
    const s = { worker: 'claude', session_id: 's-2', cwd: '/w', started_at: '2026-11-15T09:59:00Z' };
    appendFileSync(p, JSON.stringify({ type: 'user', timestamp: '2026-11-15T10:06:00Z', message: { content: 'You are continuing a conversation lane "0_5"…\n\n## Your turn\nuse JWT instead\n\n## Rules\nrules' } }) + '\n');
    const since = digestSessionSince(s, '2026-11-15T10:02:00Z', { homeDir: home })!;
    assert.match(since.text, /- was asked: use JWT instead$/m, 'only the turn itself, never the prompt boilerplate');
    assert.equal(since.sinceApplied, true);
    assert.doesNotMatch(since.text, /Old work/);
    assert.match(since.text, /New work after the switch/);
    assert.match(since.text, /result: undated result rides its predecessor/);
    assert.equal(digestSessionSince(s, '2026-11-15T11:00:00Z', { homeDir: home }), undefined, 'nothing since ⇒ nothing to say');
    // A session that started after the other CLI's last turn is new in full.
    const whole = digestSessionSince({ ...s, started_at: '2026-11-15T10:03:00Z' }, '2026-11-15T10:02:00Z', { homeDir: home })!;
    assert.match(whole.text, /Old work/);
    assert.equal(whole.sinceApplied, true);
    // No `since` (a fork): the newest activity, within the budget.
    const all = digestSessionSince(s, undefined, { homeDir: home, maxChars: 60 })!;
    assert.ok(all.text.length <= 60);
    assert.equal(all.sinceApplied, false);
  });

  it('digestSessionSince: an undated output log (pa\'s own copy) gives the newest activity, marked as undated', () => {
    const out = join(home, 'tee2.out');
    writeFileSync(out, 'Step one done.\n\nStep two running now.\n');
    const d = digestSessionSince({ worker: 'agy', session_id: 'g-9', outputLog: out, started_at: '2026-11-15T09:00:00Z' }, '2026-11-15T10:00:00Z', { homeDir: home })!;
    assert.equal(d.source, 'output-log');
    assert.equal(d.sinceApplied, false, 'it could not tell which part is new');
    assert.match(d.text, /Step two running now/);
  });

  it('findSessionReferences: session ids in a message, with the CLI named before them', () => {
    const refs = findSessionReferences(
      'continue from codex session 0199aaaa-bbbb-cccc-dddd-eeeeffff0000, and see 3158c9fd-f4b1-4992-aa43-fda271ab98f9; '
      + 'also the opencode one ses_AbCdEf123456 and again 0199AAAA-bbbb-cccc-dddd-eeeeffff0000 [Voice task vi-0123456789ab]',
    );
    assert.deepEqual(refs, [
      { id: '0199aaaa-bbbb-cccc-dddd-eeeeffff0000', worker: 'codex' },
      { id: '3158c9fd-f4b1-4992-aa43-fda271ab98f9' }, // no CLI named for it: every store is searched
      { id: 'ses_AbCdEf123456', worker: 'opencode' },
    ]);
    assert.deepEqual(findSessionReferences('claude session 3158c9fd-f4b1-4992-aa43-fda271ab98f9')[0], { id: '3158c9fd-f4b1-4992-aa43-fda271ab98f9', worker: 'claude' });
    assert.deepEqual(findSessionReferences('no ids here, only vi-0123456789ab'), []);
  });

  it('readReferencedSession: the CLI\'s own file first — a claude session from ANY folder, a codex rollout', () => {
    const cl = join(home, '.claude', 'projects', '-home-op-repo', '3158c9fd-f4b1-4992-aa43-fda271ab98f9.jsonl');
    mkdirSync(join(cl, '..'), { recursive: true });
    writeFileSync(cl, JSON.stringify({ type: 'assistant', timestamp: '2026-11-15T10:00:00Z', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'make deploy' } }] } }) + '\n');
    const r = readReferencedSession({ id: '3158c9fd-f4b1-4992-aa43-fda271ab98f9' }, { homeDir: home, teeDir: join(home, 'tee'), tracesPath: join(home, 'traces.jsonl') });
    assert.deepEqual([r.worker, r.source, r.path], ['claude', 'native', cl]);
    assert.match(r.text, /ran: make deploy/);
  });

  it('readReferencedSession: no own file ⇒ pa\'s copy of the output; a binary store ⇒ pa\'s copy preferred; else pa\'s run summaries; else not found', () => {
    const tee = join(home, 'tee');
    mkdirSync(tee, { recursive: true });
    const id = 'aaaaaaaa-1111-2222-3333-444444444444';
    writeFileSync(join(tee, 'pwa-lane-x.out'), [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: id }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Rebuilt the index.' }] } }),
    ].join('\n') + '\n');
    const opts = { homeDir: home, teeDir: tee, tracesPath: join(home, 'traces.jsonl') };
    const copy = readReferencedSession({ id, worker: 'claude' }, opts);
    assert.equal(copy.source, 'output-log');
    assert.equal(copy.nativePath, undefined);
    assert.match(copy.text, /said: Rebuilt the index\./);

    // agy: the .pb exists but is binary — pa's copy wins, the .pb is still named.
    const agyId = 'bbbbbbbb-1111-2222-3333-444444444444';
    const agyDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(join(agyDir, `${agyId}.pb`), Buffer.from([0, 1, 2, 3]));
    writeFileSync(join(tee, 'agy-run.out'), `conversation ${agyId}\nMigrated the billing tables.\n`);
    const agy = readReferencedSession({ id: agyId }, opts);
    assert.deepEqual([agy.worker, agy.source], ['agy', 'output-log']);
    assert.ok(agy.nativePath?.endsWith('.pb'));

    // Only pa's run summaries know it.
    const trId = 'cccccccc-1111-2222-3333-444444444444';
    writeFileSync(join(home, 'traces.jsonl'), JSON.stringify({ v: 1, session_id: trId, worker: 'codex', ts_end: '2026-11-15T10:00:00Z', duration_ms: 61000, outcome: 'ok', commands: ['pytest -q'], files: ['src/a.py'], errors: [] }) + '\n');
    const tr = readReferencedSession({ id: trId }, opts);
    assert.equal(tr.source, 'trace');
    assert.match(tr.text, /ran: pytest -q/);
    assert.match(tr.text, /edited: src\/a\.py/);
    assert.equal(readHistoryAgain({ worker: 'codex', session_id: trId }, opts)?.source, 'trace', 'the lineage reader falls back the same way');

    const none = readReferencedSession({ id: 'dddddddd-1111-2222-3333-444444444444', worker: 'codex' }, opts);
    assert.deepEqual([none.source, none.text, none.worker], ['none', '', 'codex']);
  });

  it('the digest keeps the newest lines within its budget', () => {
    const events = Array.from({ length: 50 }, (_, i) => ({ kind: 'said' as const, text: `step ${i} ${'x'.repeat(40)}` }));
    const d = digestHistory(events, 300);
    assert.ok(d.length <= 300);
    assert.match(d, /step 49/);
    assert.doesNotMatch(d, /step 0 /);
  });
});

describe('follow-ups v2: quick-ask ladder', () => {
  const req = buildFollowupRequest({ message: 'actually use Postgres', running: { request: 'migrate to MySQL' } });
  const reply = (choice: string) => JSON.stringify({ answers: { [FOLLOWUP_QUESTION_ID]: { choice, confidence: 0.8 } } });

  it('TypeSafe answers first', async () => {
    const r = await quickChoice(req, { purpose: 't' }, { askFn: async () => typesafeChoice('redirect'), modelFn: async () => { throw new Error('not reached'); } });
    assert.equal(r.ok && r.by, 'typesafe');
  });

  it('TypeSafe down → the cheapest model, parsed with the judge validator', async () => {
    const r = await quickChoice(req, { purpose: 't' }, { askFn: typesafeDown, modelFn: async () => ({ ok: true, text: reply('redirect'), model: 'claude/haiku' }) });
    assert.ok(r.ok);
    assert.equal(r.by, 'model');
    assert.equal(r.model, 'claude/haiku');
    assert.equal((r.answers[FOLLOWUP_QUESTION_ID] as { choice: string }).choice, 'redirect');
  });

  it('a garbage model reply → Groq; everything down → no answer, every rung tried', async () => {
    const g = await quickChoice(req, { purpose: 't' }, { askFn: typesafeDown, modelFn: async () => ({ ok: true, text: 'sure!', model: 'm' }), groqFn: async () => reply('queue') });
    assert.equal(g.ok && g.by, 'groq');
    const none = await quickChoice(req, { purpose: 't' }, { askFn: typesafeDown, modelFn: async () => ({ ok: false }), groqFn: async () => null });
    assert.deepEqual(none.ok ? [] : none.tried, ['typesafe', 'model', 'groq']);
  });

  it('quickText: model first, then Groq; the text comes back redacted', async () => {
    const t = await quickText('q', { purpose: 't' }, { modelFn: async () => ({ ok: false }), groqFn: async () => 'key sk-ant-test-00000 here' });
    assert.ok(t.ok);
    assert.equal(t.by, 'groq');
    assert.doesNotMatch(t.text, /AAAAAAAAAAAAAAAAAAAA/);
  });
});

describe('follow-ups v2: generous budgets — every rung gets real time when the one before it stalls', () => {
  const req = buildFollowupRequest({ message: 'actually use Postgres' });
  const reply = (choice: string) => JSON.stringify({ answers: { [FOLLOWUP_QUESTION_ID]: { choice, confidence: 0.8 } } });
  /** A fake clock every fake rung advances by the time it "takes". */
  function clock() {
    let t = 1_000_000;
    return { now: () => t, spend: (ms: number) => { t += ms; } };
  }

  it('the defaults: 30 s to decide, 60 s to answer; TypeSafe capped at 10 s, 5 s minimum for the model, 6 s kept for Groq', () => {
    assert.deepEqual([DEFAULT_CHOICE_BUDGET_MS, DEFAULT_TEXT_BUDGET_MS, TYPESAFE_MAX_MS, MODEL_MIN_MS, GROQ_RESERVE_MS], [30_000, 60_000, 10_000, 5_000, 6_000]);
  });

  it('TypeSafe times out (10 s): the cheapest model still gets 14 s and answers', async () => {
    const c = clock();
    const seen: Record<string, number> = {};
    const r = await quickChoice(req, { purpose: 't' }, {
      nowFn: c.now,
      askFn: async (_r, o) => { seen.typesafe = o.timeoutMs ?? 0; c.spend(o.timeoutMs ?? 0); return { ok: false, error: 'timeout' } as never; },
      modelFn: async (_p, budget) => { seen.model = budget; c.spend(9_000); return { ok: true, text: reply('redirect'), model: 'claude/haiku' }; },
      groqFn: async () => { throw new Error('not reached'); },
    });
    assert.deepEqual(seen, { typesafe: 10_000, model: 14_000 });
    assert.ok(r.ok && r.by === 'model');
  });

  it('TypeSafe and the model both stall to their limits: Groq still gets its 6 s and answers', async () => {
    const c = clock();
    let groqBudget = 0;
    const r = await quickChoice(req, { purpose: 't' }, {
      nowFn: c.now,
      askFn: async (_r, o) => { c.spend(o.timeoutMs ?? 0); return { ok: false, error: 'timeout' } as never; },
      modelFn: async (_p, budget) => { c.spend(budget); return { ok: false }; },
      groqFn: async (_p, budget) => { groqBudget = budget; c.spend(1_500); return reply('queue'); },
    });
    assert.equal(groqBudget, 6_000);
    assert.ok(r.ok && r.by === 'groq');
  });

  it('a short budget still leaves TypeSafe a real slice, and the whole ladder never runs past it', async () => {
    const c = clock();
    const spent: string[] = [];
    const r = await quickChoice(req, { purpose: 't', budgetMs: 12_000 }, {
      nowFn: c.now,
      askFn: async (_r, o) => { spent.push(`typesafe:${o.timeoutMs}`); c.spend(o.timeoutMs ?? 0); return { ok: false, error: 'timeout' } as never; },
      modelFn: async (_p, budget) => { spent.push(`model:${budget}`); c.spend(budget); return { ok: false }; },
      groqFn: async (_p, budget) => { spent.push(`groq:${budget}`); c.spend(budget); return null; },
    });
    assert.equal(r.ok, false);
    assert.deepEqual(spent, ['typesafe:4000', 'groq:8000'], 'too little left for a CLI start (5 s min after the 6 s reserve): straight to Groq');
    assert.ok(!r.ok && r.latencyMs <= 12_000);
  });

  it('an Ask answer: a model that needs 40 s still answers inside the 60 s budget', async () => {
    const c = clock();
    let modelBudget = 0;
    const t = await quickText('q', { purpose: 't' }, {
      nowFn: c.now,
      modelFn: async (_p, budget) => { modelBudget = budget; c.spend(40_000); return { ok: true, text: 'Half done.', model: 'm' }; },
    });
    assert.equal(modelBudget, 54_000);
    assert.ok(t.ok && t.by === 'model');
  });
});

describe('follow-ups v2: classify + answer', () => {
  it('the request is a forced choice with the tie-break inside; Answer only offered for a typed-text question', () => {
    const plain = buildFollowupRequest({ message: 'x' });
    const q = plain.questions[FOLLOWUP_QUESTION_ID] as { instructions: string; criteria: Record<string, unknown> };
    assert.deepEqual(Object.keys(q.criteria), ['queue', 'redirect', 'ask']);
    assert.match(q.instructions, /torn between redirect and queue, choose queue/);
    const waiting = buildFollowupRequest({ message: 'x', waitingQuestion: { prompt: 'Which account?', answerable: true } });
    assert.ok('answer' in (waiting.questions[FOLLOWUP_QUESTION_ID] as { criteria: Record<string, unknown> }).criteria);
    const card = buildFollowupRequest({ message: 'x', waitingQuestion: { prompt: 'Pick one', answerable: false } });
    assert.ok(!('answer' in (card.questions[FOLLOWUP_QUESTION_ID] as { criteria: Record<string, unknown> }).criteria));
  });

  it('a decision carries kind, rung, confidence and the plain reason; no model = After this, fallback', async () => {
    const d = await classifyFollowup({ message: 'actually use Postgres' }, {}, { askFn: async () => typesafeChoice('redirect') });
    assert.deepEqual(d, { kind: 'redirect', by: 'brain', rung: 'typesafe', confidence: 0.9, reason: 'sounds like a change' });
    const f = await classifyFollowup({ message: 'x' }, {}, { askFn: typesafeDown, modelFn: async () => ({ ok: false }), groqFn: async () => null });
    assert.deepEqual(f, { kind: 'queue', by: 'fallback', reason: 'assistant unavailable' });
    // "answer" when it was not offered is not a valid pick.
    const bad = await classifyFollowup({ message: 'x' }, {}, { askFn: async () => typesafeChoice('answer'), modelFn: async () => ({ ok: false }), groqFn: async () => null });
    assert.equal(bad.by, 'fallback');
    // High-confidence ask (>= 0.75) stays ask.
    const askHigh = await classifyFollowup({ message: 'how far along is it?' }, {}, { askFn: async () => typesafeChoice('ask', 0.89) });
    assert.deepEqual(askHigh, { kind: 'ask', by: 'brain', rung: 'typesafe', confidence: 0.89, reason: 'sounds like a question' });
    // Low-confidence ask (< 0.75) falls back to queue so a real worker answers.
    const askLow = await classifyFollowup({ message: 'is this only one stage?' }, {}, { askFn: async () => typesafeChoice('ask', 0.37) });
    assert.deepEqual(askLow, { kind: 'queue', by: 'brain', rung: 'typesafe', confidence: 0.37, reason: 'sounds like new work' });
  });

  it('widened criteria: ask covers what the existing material answers with no confidence gate, redirect covers additions; off = the earlier request byte for byte', async () => {
    const sha = (r: unknown) => createHash('sha256').update(JSON.stringify(r)).digest('hex');
    const H_RUNNING = '97b46f0afb1ec50cf68cda55969cd5f0d10c70eebe7cc02d0b74d8cad72cd3b8';
    const H_WAITING = '324770bdcc604cafb0d776db64ad2a4cd3904ab3a0b4805677d26594f51dd785';
    const running = { message: 'x', running: { request: 'r' } };
    const waiting = { message: 'x', waitingQuestion: { prompt: 'Which account?', answerable: true } };
    for (const w of [{}, { widened: false }]) {
      assert.equal(sha(buildFollowupRequest({ ...running, ...w })), H_RUNNING);
      assert.equal(sha(buildFollowupRequest({ ...waiting, ...w })), H_WAITING);
    }
    const wide = buildFollowupRequest({ ...waiting, widened: true });
    const q = wide.questions[FOLLOWUP_QUESTION_ID] as { instructions: string; criteria: Record<string, { what: string }> };
    assert.equal(q.instructions, FOLLOWUP_INSTRUCTIONS_WIDENED);
    assert.match(q.instructions, /torn between redirect and queue, choose queue/);
    assert.match(q.instructions, /even when it is substantive/);
    assert.deepEqual(Object.keys(q.criteria), ['queue', 'redirect', 'ask', 'answer']);
    assert.equal(q.criteria.ask!.what, 'A question answerable from what already exists: this conversation, the running work so far (its progress, steps, commands, results and the files it changed or produced), earlier answers and notes. Includes status and ETA checks and a plain acknowledgement (ok, thanks). Answering never starts or changes work.');
    assert.equal(q.criteria.redirect!.what, 'Changes, corrects, narrows, re-prioritises or stops what the running work is doing RIGHT NOW, or adds something that belongs in the result it is producing (an extra item, section, file or check for this same deliverable) — carrying on without it would give a wrong or incomplete result.');
    assert.equal(q.criteria.queue!.what, 'New work, or a question that needs new work or research to answer, that is separate from the result the running work is producing — handle it AFTER the current work finishes. Same or different topic.');
    const plainQ = buildFollowupRequest(waiting).questions[FOLLOWUP_QUESTION_ID] as { criteria: Record<string, unknown> };
    assert.deepEqual(q.criteria.answer, plainQ.criteria.answer);
    const noAnswer = buildFollowupRequest({ message: 'x', widened: true }).questions[FOLLOWUP_QUESTION_ID] as { criteria: Record<string, unknown> };
    assert.deepEqual(Object.keys(noAnswer.criteria), ['queue', 'redirect', 'ask']);
    const askWide = await classifyFollowup({ message: 'is this only one stage?', widened: true }, {}, { askFn: async () => typesafeChoice('ask', 0.37) });
    assert.deepEqual(askWide, { kind: 'ask', by: 'brain', rung: 'typesafe', confidence: 0.37, reason: 'sounds like a question' });
    const askOld = await classifyFollowup({ message: 'is this only one stage?', widened: false }, {}, { askFn: async () => typesafeChoice('ask', 0.37) });
    assert.equal(askOld.kind, 'queue');
  });

  it('answers: ACK for thanks, a shaped model answer, or the template floor', async () => {
    const ev = { question: 'how far along?', running: { request: 'migrate', state: 'running', elapsedMinutes: 4, steps: ['ran the tests'] } };
    const ack = await answerFollowupQuestion({ ...ev, question: 'thanks' }, {}, { modelFn: async () => ({ ok: true, text: 'ACK', model: 'm' }) });
    assert.equal(ack.ack, true);
    const model = await answerFollowupQuestion({ ...ev, history: '- ran: npm test', historySource: 'Claude session' }, {}, { modelFn: async () => ({ ok: true, text: 'About half done; the tests are running.', model: 'm' }) });
    assert.deepEqual([model.ack, model.by, model.source], [false, 'model', 'From the live Claude session']);
    const copy = await answerFollowupQuestion({ ...ev, history: '- ran: npm test', historySource: 'the copy pa keeps of the Claude session' }, {}, { modelFn: async () => ({ ok: true, text: 'Tests are running.', model: 'm' }) });
    assert.equal(copy.source, 'From the copy pa keeps of the Claude session', 'a noun-phrase source is used as is, never "the live …"');
    assert.match(model.summary, /About half done/);
    const floor = await answerFollowupQuestion(ev, {}, { modelFn: async () => ({ ok: false }), groqFn: async () => null });
    assert.equal(floor.by, 'template');
    assert.equal(floor.summary, shapeGlanceAnswer(templateAnswer(ev)));
    assert.match(templateAnswer(ev), /latest step: ran the tests\. It has been running for about 4 minutes\.$/);
  });
});
