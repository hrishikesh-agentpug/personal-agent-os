/**
 * Thread notes: quick-ask extension (parts prompts, usage, steps), the thread-ask
 * answerer and the notes refresher. Fake runners and model functions only.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { glanceWriterArgs, glanceWriterEnv, neutraliseMentions } from '../src/lib/model-router/glance-writer.js';
import { quickText, resolveCheapestToolLessModel, toolLessModelCall, type FamilyRunner, type QuickPromptParts } from '../src/lib/model-router/quick-ask.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import type { ModelPrefs } from '../src/model-prefs.js';
import type { PaConfig } from '../src/types.js';
import {
  ASK_STABLE_HEAD,
  ASK_STABLE_TAIL,
  answerFollowupQuestion,
  answerThreadQuestion,
  buildAnswerPrompt,
  buildAskStable,
  buildThreadAskTurn,
  isNotFoundAnswer,
  NOT_FOUND_ANSWER,
  DEEP_HEADER,
  DEEP_INTRO,
  type ConversationContext,
} from '../src/lib/model-router/followup-answer.js';
import {
  buildSummaryRefreshTurn,
  NOTES_RULES,
  parseNotesOps,
  parseSummaryReply,
  refreshConversationNotes,
  refreshConversationSummary,
  SUMMARY_RECAP_MAX,
} from '../src/lib/model-router/notes-refresher.js';

const choice = { cli: 'claude', command: 'claude', model: 'm' };
const okOut = (result = 'ok') => JSON.stringify({ is_error: false, result });
const fixedNow = () => 1_000_000;

describe('thread notes: quick-ask extension', () => {
  it('Q1 the env allowlist carries USER and LOGNAME', () => {
    const env = glanceWriterEnv({ USER: 'u', LOGNAME: 'l', USERNAME: 'n', PATH: 'p', TYPESAFE_API_KEY: 't' });
    assert.deepEqual(Object.keys(env).sort(), ['LOGNAME', 'PATH', 'USER', 'USERNAME']);
  });

  it('Q2 a string prompt is today\'s single call', async () => {
    const calls: Array<Parameters<FamilyRunner>[0]> = [];
    const runner: FamilyRunner = async (c) => { calls.push(c); return { ok: true, stdout: okOut() }; };
    const r = await toolLessModelCall(choice, 'hi @there', 30_000, runner);
    assert.ok(r.ok);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, glanceWriterArgs('m'));
    assert.equal(calls[0].prompt, neutraliseMentions('hi @there'));
  });

  it('Q3 parts: stable goes to a private system file that is removed afterwards', async () => {
    let seen: { path: string; content: string; mode: number } | undefined;
    const calls: Array<Parameters<FamilyRunner>[0]> = [];
    const runner: FamilyRunner = async (c) => {
      calls.push(c);
      const p = c.args[c.args.length - 1];
      seen = { path: p, content: readFileSync(p, 'utf8'), mode: statSync(p).mode & 0o777 };
      return { ok: true, stdout: okOut() };
    };
    const r = await toolLessModelCall(choice, { stable: 'S @x', turn: 'T' }, 30_000, runner);
    assert.ok(r.ok);
    assert.equal(calls.length, 1);
    const p = seen!.path;
    assert.deepEqual(calls[0].args, [...glanceWriterArgs('m'), '--append-system-prompt-file', p]);
    assert.equal(seen!.content, 'S (at)x');
    if (process.platform !== 'win32') assert.equal(seen!.mode, 0o600);
    assert.equal(calls[0].prompt, 'T');
    assert.equal(existsSync(p), false);
  });

  it('Q4 a failed parts run retries once as a single prompt', async () => {
    const calls: Array<Parameters<FamilyRunner>[0]> = [];
    const runner: FamilyRunner = async (c) => {
      calls.push(c);
      return calls.length === 1 ? { ok: false, error: 'boom' } : { ok: true, stdout: okOut('second') };
    };
    const r = await toolLessModelCall(choice, { stable: 'S @x', turn: 'T' }, 30_000, runner);
    assert.ok(r.ok && r.text === 'second');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].args, glanceWriterArgs('m'));
    assert.equal(calls[1].prompt, 'S (at)x\n\nT');
  });

  it('Q4b no retry when under 3 seconds remain', async () => {
    let n = 0;
    const runner: FamilyRunner = async () => { n++; return { ok: false, error: 'x' }; };
    const r = await toolLessModelCall(choice, { stable: 'S', turn: 'T' }, 2_000, runner);
    assert.equal(r.ok, false);
    assert.equal(n, 1);
  });

  it('Q5 usage and cost are parsed from the CLI json', async () => {
    const stdout = '{"is_error":false,"result":"ok","usage":{"input_tokens":10,"cache_read_input_tokens":37769,"cache_creation_input_tokens":564,"output_tokens":42},"total_cost_usd":0.0005}';
    const r = await toolLessModelCall(choice, 'p', 30_000, async () => ({ ok: true, stdout }));
    assert.ok(r.ok);
    assert.deepEqual(r.usage, { inputTokens: 10, cacheReadTokens: 37769, cacheWriteTokens: 564, outputTokens: 42, costUsd: 0.0005 });
  });

  it('Q6 steps:[model] passes the parts and budget, and never falls to Groq', async () => {
    const parts: QuickPromptParts = { stable: 'S', turn: 'T' };
    let got: { prompt: unknown; budget: number } | undefined;
    let groqCalls = 0;
    const r = await quickText(parts, { purpose: 'x', budgetMs: 30_000, steps: ['model'] }, {
      modelFn: async (prompt, budget) => { got = { prompt, budget }; return { ok: false }; },
      groqFn: async () => { groqCalls++; return 'late'; },
      nowFn: fixedNow,
    });
    assert.equal(got!.budget, 30_000);
    assert.deepEqual(got!.prompt, parts);
    assert.equal(groqCalls, 0);
    assert.deepEqual(r, { ok: false, tried: ['model'], latencyMs: 0 });
  });

  it('Q7 secrets in the stable part never reach the model', async () => {
    const secret = 'ghp_' + 'A'.repeat(36);
    let seen = '';
    await quickText({ stable: `token ${secret}`, turn: 'T' }, { purpose: 'x', budgetMs: 30_000, steps: ['model'] }, {
      modelFn: async (prompt) => { seen = JSON.stringify(prompt); return { ok: true, text: 'a', model: 'm' }; },
      nowFn: fixedNow,
    });
    assert.ok(seen.includes('"stable"'));
    assert.ok(!seen.includes(secret));
  });
});

const conv: ConversationContext = { history: 'HIST', historyShortened: false, notes: ['n1'], prior: [{ question: 'q1', answer: 'a1' }] };

describe('thread notes: thread ask and busy-time answerer', () => {
  it('Q8 answerThreadQuestion builds stable + turn, flags not-found, never uses Groq by default', async () => {
    let parts: QuickPromptParts | undefined;
    let groqCalls = 0;
    const deps = {
      modelFn: async (p: string | QuickPromptParts) => { parts = p as QuickPromptParts; return { ok: true as const, text: "I can't find that in this conversation.", model: 'm' }; },
      groqFn: async () => { groqCalls++; return 'x'; },
      nowFn: fixedNow,
    };
    const r = await answerThreadQuestion({ question: 'what is it?', conversation: conv }, {}, deps);
    assert.ok(r.ok && r.notFound === true);
    assert.equal(parts!.stable, ASK_STABLE_HEAD + 'HIST' + ASK_STABLE_TAIL);
    assert.ok(parts!.turn.includes('=== NOTES ===\n- n1'));
    const turn = parts!.turn;
    assert.ok(turn.indexOf('Q: q1\nA: a1') >= 0 && turn.indexOf('Q: q1\nA: a1') < turn.indexOf('=== QUESTION ===\nwhat is it?'));
    assert.ok(turn.includes("Only if nothing in the record or the material is relevant to the question, reply with exactly: I can't find that in this conversation."));
    assert.ok(turn.includes('Questions about open items, status, decisions or what happened are answered by working them out from the record: do your best with what it shows.'));
    const bad = await answerThreadQuestion({ question: 'q', conversation: conv }, {}, { modelFn: async () => ({ ok: false }), groqFn: async () => { groqCalls++; return 'x'; }, nowFn: fixedNow });
    assert.deepEqual(bad, { ok: false, reason: 'no-model' });
    assert.equal(groqCalls, 0);
  });

  it('Q9 answerFollowupQuestion: parts with a conversation, today\'s string without', async () => {
    const seen: Array<string | QuickPromptParts> = [];
    const deps = { modelFn: async (p: string | QuickPromptParts) => { seen.push(p); return { ok: true as const, text: 'Fine.', model: 'm' }; }, nowFn: fixedNow };
    const withConv = { question: 'where?', conversation: conv };
    await answerFollowupQuestion(withConv, {}, deps);
    const p = seen[0] as QuickPromptParts;
    assert.equal(p.stable, buildAskStable(conv));
    assert.ok(p.turn.includes('The conversation record sent with your instructions is evidence too.'));
    assert.ok(p.turn.includes('=== NOTES ===\n- n1'));
    const plain = { question: 'where?' };
    await answerFollowupQuestion(plain, {}, deps);
    assert.equal(seen[1], buildAnswerPrompt(plain));
    assert.ok(!buildAnswerPrompt(plain).includes('conversation record'));
  });
});

describe('thread notes: notes refresher', () => {
  it('Q10 parseNotesOps validates and clamps', () => {
    assert.deepEqual(parseNotesOps('```json\n{"ops":[{"op":"add","text":" a ","turn":3,"asked":true}]}\n```'), [{ op: 'add', text: 'a', asked: true, turn: 3 }]);
    assert.deepEqual(parseNotesOps('{"ops":[]}'), []);
    assert.equal(parseNotesOps('nonsense'), undefined);
    assert.deepEqual(parseNotesOps('{"ops":[{"op":"update","id":"B1","text":"x"}]}'), []);
    const many = Array.from({ length: 25 }, (_, i) => ({ op: 'add', text: `n${i}` }));
    assert.equal(parseNotesOps(JSON.stringify({ ops: many }))!.length, 20);
    assert.deepEqual(parseNotesOps('{"ops":[{"op":"remove","id":"A2"}]}'), [{ op: 'remove', alias: 'A2' }]);
    assert.equal(parseNotesOps(`{"ops":[{"op":"add","text":"${'x'.repeat(700)}"}]}`)!.length, 1);
    assert.equal(parseNotesOps(`{"ops":[{"op":"add","text":"${'x'.repeat(900)}"}]}`)!.length, 1);
    assert.deepEqual(parseNotesOps(`{"ops":[{"op":"add","text":"${'x'.repeat(901)}"}]}`), []);
  });

  it('Q10c notes are formatted by content: the rules ask for it and line breaks survive parsing', () => {
    assert.ok(NOTES_RULES.includes('Start every note with a short bold label naming what it is'));
    assert.ok(NOTES_RULES.includes('puts each part on its own "- " bullet line; at most 6 bullets'));
    assert.ok(NOTES_RULES.includes('Use "\\n" line breaks inside the JSON string.'));
    assert.ok(NOTES_RULES.includes('wall of text'));
    assert.ok(NOTES_RULES.includes('split a longer set into a second note, never cut it'));
    assert.ok(NOTES_RULES.includes('keeping every fact and, where you can, the wording'));
    assert.ok(!NOTES_RULES.includes('One fact per note'));
    assert.deepEqual(parseNotesOps('{"ops":[{"op":"add","text":"**Open:** x\\n- a\\n- b"}]}'), [{ op: 'add', text: '**Open:** x\n- a\n- b', asked: false }]);
    assert.deepEqual(parseNotesOps('{"ops":[{"op":"update","id":"A1","text":"\\r\\n**Open:** x\\r\\n- a\\r- b\\n"}]}'), [{ op: 'update', alias: 'A1', text: '**Open:** x\n- a\n- b' }]);
  });

  it('Q10b refreshConversationNotes builds the stable and turn parts', async () => {
    const seen: QuickPromptParts[] = [];
    const reply = { ok: true as const, text: '{"ops":[{"op":"add","text":"new"}]}', model: 'm' };
    const deps = { modelFn: async (p: string | QuickPromptParts) => { seen.push(p as QuickPromptParts); return reply; }, nowFn: fixedNow };
    const input = { protectedNotes: [], autoNotes: [{ alias: 'A1', text: 'x' }], dismissed: [], turns: 'T1', spokenSave: false };
    const r = await refreshConversationNotes(input, {}, deps);
    assert.ok(r.ok && r.ops.length === 1);
    assert.equal(seen[0].stable, NOTES_RULES);
    assert.ok(NOTES_RULES.includes('- Copy file paths, links, names, numbers and dates only as they appear in the turns. Never guess or construct where something lives; if the turns do not state it, leave it out.'));
    assert.ok(seen[0].turn.includes('=== AUTOMATIC NOTES ===\nA1: x'));
    assert.ok(seen[0].turn.includes('=== READ-ONLY NOTES ===\n(none)'));
    assert.ok(!seen[0].turn.includes('=== EXTRA RULE ==='));
    await refreshConversationNotes({ ...input, spokenSave: true }, {}, deps);
    assert.ok(seen[1].turn.startsWith('=== EXTRA RULE ===\nWhen the person asked in a turn to save something to the notes, add it with "asked":true.'));
    const bad = await refreshConversationNotes(input, {}, { modelFn: async () => ({ ok: true, text: 'blah', model: 'm' }), nowFn: fixedNow });
    assert.deepEqual(bad, { ok: false, reason: 'unparseable' });
  });
});

// Summary-line refresh (voice-inbox schema v30, 2026-12-07): a rename or a
// fork under a new title rewrites the conversation's stored recap with the
// same cheapest-tool-less ladder as the notes refresh.
describe('summary-line refresh (schema v30)', () => {
  it('SR1 buildSummaryRefreshTurn renders the title, the current line, (none) placeholders and the fork heading', () => {
    const turn = buildSummaryRefreshTurn({ title: 'New title', currentRecap: 'Old line.', notes: ['n1', 'n2'], turns: 'T1\nT2' });
    assert.ok(turn.includes('=== NEW TITLE ===\nNew title'));
    assert.ok(turn.includes('=== CURRENT SUMMARY LINE ===\nOld line.'));
    assert.ok(turn.includes('=== NOTES ===\n- n1\n- n2'));
    assert.ok(turn.includes('=== FINISHED TURNS ===\nT1\nT2'));
    const empty = buildSummaryRefreshTurn({ title: 'T', currentRecap: '   ', notes: [], turns: '' });
    assert.ok(empty.includes('=== CURRENT SUMMARY LINE ===\n(none)'));
    assert.ok(empty.includes('=== NOTES ===\n(none)'));
    assert.ok(empty.includes('=== FINISHED TURNS ===\n(none)'));
    const fork = buildSummaryRefreshTurn({ title: 'T', currentRecap: '', notes: [], turns: 'P1', forkedFrom: 'vi-222222222222' });
    assert.ok(fork.includes('=== FINISHED TURNS OF THE CONVERSATION THIS ONE WAS FORKED FROM ===\nP1'));
    assert.ok(!fork.includes('=== FINISHED TURNS ===\n'));
  });

  it('SR2 parseSummaryReply: recap, fenced recap, keep, and the unusable shapes', () => {
    assert.equal(parseSummaryReply('{"recap":"A. B"}'), 'A. B');
    assert.equal(parseSummaryReply('```json\n{"recap":"Fenced line."}\n```'), 'Fenced line.');
    assert.equal(parseSummaryReply('{"keep":true}'), null);
    assert.equal(parseSummaryReply('"just a string"'), undefined);
    assert.equal(parseSummaryReply('{"note":"no recap key"}'), undefined);
    assert.equal(parseSummaryReply(JSON.stringify({ recap: 'x'.repeat(401) })), undefined);
    assert.equal(parseSummaryReply(JSON.stringify({ recap: 'x'.repeat(400) }))!.length, SUMMARY_RECAP_MAX);
    assert.equal(parseSummaryReply('{"recap":"  spaced   out  "}'), 'spaced out');
  });

  it('SR3 refreshConversationSummary parses a model recap and never touches groq without allowGroq', async () => {
    let groqCalls = 0;
    const groqFn = async () => { groqCalls++; return '{"recap":"groq line"}'; };
    const r = await refreshConversationSummary(
      { title: 'T', currentRecap: 'Old.', notes: [], turns: 'T1' },
      {},
      { modelFn: async () => ({ ok: true as const, text: '{"recap":"New line."}', model: 'm' }), groqFn, nowFn: fixedNow },
    );
    assert.deepEqual(r, { ok: true, recap: 'New line.', by: 'model' });
    assert.equal(groqCalls, 0);
    const bad = await refreshConversationSummary(
      { title: 'T', currentRecap: 'Old.', notes: [], turns: 'T1' },
      {},
      { modelFn: async () => ({ ok: false }), groqFn, nowFn: fixedNow },
    );
    assert.deepEqual(bad, { ok: false, reason: 'no-model' });
    assert.equal(groqCalls, 0);
    const viaGroq = await refreshConversationSummary(
      { title: 'T', currentRecap: 'Old.', notes: [], turns: 'T1' },
      { allowGroq: true },
      { modelFn: async () => ({ ok: false }), groqFn, nowFn: fixedNow },
    );
    assert.deepEqual(viaGroq, { ok: true, recap: 'groq line', by: 'groq' });
    assert.equal(groqCalls, 1);
  });
});

describe('busy ask depth', () => {
  it('Q11 the busy prompt answers the question, not just status', () => {
    const p = buildAnswerPrompt({ question: 'q' });
    assert.ok(!p.includes('status assistant'));
    assert.ok(p.includes('Answer the question itself using ONLY the evidence below'));
    assert.ok(p.includes(`Only if nothing in the evidence is relevant to the question, reply with exactly: ${NOT_FOUND_ANSWER}`));
    const steps = Array.from({ length: 15 }, (_, i) => `step${i + 1}x`);
    const p2 = buildAnswerPrompt({ question: 'q', running: { request: 'r', state: 'running', steps } });
    const line = p2.split('\n').find((l) => l.startsWith('Progress (newest last):'))!;
    assert.ok(line.includes('step4x') && line.includes('step15x') && !line.includes('step3x'));
  });

  it('Q12 tier 1 answers from an earlier turn in the conversation record', async () => {
    const conversation: ConversationContext = {
      history: '### Turn 1 · 2026-11-30T08:00:00Z\nRequest: where do assets go?\nAnswer:\nThe staging bucket is vi-assets-7.',
    };
    let calls = 0;
    const deps = {
      modelFn: async (p: string | QuickPromptParts) => {
        calls++;
        const parts = p as QuickPromptParts;
        return { ok: true as const, text: parts.stable.includes('vi-assets-7') ? 'The staging bucket is vi-assets-7.' : NOT_FOUND_ANSWER, model: 'm' };
      },
      nowFn: fixedNow,
    };
    const r = await answerFollowupQuestion({ question: 'which bucket did we pick?', conversation }, {}, deps);
    assert.equal(r.notFound, false);
    assert.match(r.summary, /vi-assets-7/);
    assert.equal(r.source, 'From this conversation');
    assert.equal(calls, 1);
  });

  it('Q13 the not-found sentinel is detected, quoted or not', async () => {
    for (const text of [NOT_FOUND_ANSWER, `"${NOT_FOUND_ANSWER}"`]) {
      const deps = { modelFn: async () => ({ ok: true as const, text, model: 'm' }), nowFn: fixedNow };
      const r = await answerFollowupQuestion({ question: 'q' }, {}, deps);
      assert.equal(r.notFound, true);
      const t = await answerThreadQuestion({ question: 'q', conversation: conv }, {}, deps);
      assert.ok(t.ok && t.notFound === true);
      assert.equal(isNotFoundAnswer(text), true);
    }
    assert.equal(isNotFoundAnswer('Yes.'), false);
  });

  it('Q14 the deep section sits before the question', () => {
    const deep = { text: 'EXCERPT-XYZ' };
    const prompts = [buildAnswerPrompt({ question: 'q', deep }), buildThreadAskTurn({ question: 'q', conversation: conv, deep })];
    for (const p of prompts) {
      const a = p.indexOf(DEEP_HEADER), b = p.indexOf(DEEP_INTRO), c = p.indexOf('EXCERPT-XYZ'), d = p.indexOf('=== QUESTION ===');
      assert.ok(a >= 0 && a < b && b < c && c < d);
    }
    assert.ok(!buildAnswerPrompt({ question: 'q' }).includes(DEEP_HEADER));
    assert.ok(!buildThreadAskTurn({ question: 'q', conversation: conv }).includes(DEEP_HEADER));
  });
});

// Rung-2 resolve (2026-12-04 wave, spec plans/2026-12-04-autonomous-quick-ask-rung2-dead.md):
// zclaude is a first-class tool-less candidate and is skipped during the z.ai
// peak-billing window (weekday 06:00-10:00 UTC). The window is pinned via the
// injected nowFn seam — never the real clock.
describe('quick-ask rung 2: cheapest tool-less resolve', () => {
  const claudeOff: ModelPrefs = { cli: { claude: false }, model: {} };
  const config = async () =>
    ({
      workers: [
        { name: 'claude', command: 'C:/fake/claude.exe' },
        { name: 'zclaude', command: 'C:/fake/zclaude.cmd' },
      ],
    }) as unknown as PaConfig;
  const resolution: ModelResolutionDeps = {
    catalog: {
      version: 1,
      generatedAt: '2026-12-04T00:00:00Z',
      workers: {
        claude: { live: ['haiku'], source: 'test', probed: false, default: 'haiku' },
        zclaude: { live: ['glm-5.3-flash'], source: 'test', probed: false, default: 'glm-5.3-flash' },
      },
      deprecated: {},
    },
    prefs: claudeOff,
    runtime: {
      version: 1,
      models: {
        haiku: { aliases: [], strengths: { speed: 0.9 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'flat', basis: 'subscription' }, asOf: '2026-12-04' },
        'glm-5.3-flash': { aliases: [], strengths: { speed: 0.9 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'flat', basis: 'subscription' }, asOf: '2026-12-04' },
      },
    },
  };

  it('QA1 outside the peak window, with claude prefs-off, zclaude is the rung-2 candidate', async () => {
    const r = await resolveCheapestToolLessModel(undefined, {
      loadConfigFn: config,
      prefs: claudeOff,
      resolution,
      nowFn: () => new Date('2026-12-04T14:00:00Z'), // Fri 19:30 IST — outside 06:00-10:00 UTC
    });
    assert.deepEqual(r, { cli: 'zclaude', command: 'C:/fake/zclaude.cmd', model: 'glm-5.3-flash' });
  });

  it('QA2 during the pinned peak window zclaude is skipped and resolve returns undefined', async () => {
    const r = await resolveCheapestToolLessModel(undefined, {
      loadConfigFn: config,
      prefs: claudeOff,
      resolution,
      nowFn: () => new Date('2026-12-04T07:00:00Z'), // Fri 07:00 UTC — inside the window
    });
    assert.equal(r, undefined);
  });
});
