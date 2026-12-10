// Request-class judge (the code/general eval fixture; moved from
// routing-policy.test.ts in unified routing brain phase E).

import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  agyJudgeArgs,
  classifyRequestText,
  DEFAULT_AGY_JUDGE_TIMEOUT_MS,
  DEFAULT_CODE_PATTERNS,
  judgeWithTypeSafe,
  REQUEST_CLASS_QUESTION,
  TYPESAFE_JUDGE_STATE_MAX_CHARS,
} from '../src/lib/request-class-judge.js';
import type { TypeSafeResult } from '../src/lib/typesafe-client.js';

describe('classifyRequestText', () => {
  it('code: fix + bug', () => {
    assert.equal(classifyRequestText('the dispatcher crashes on empty input, fix this bug'), 'code');
  });
  it('code: implement + code noun', () => {
    assert.equal(classifyRequestText('implement a retry function for the poller'), 'code');
  });
  it('code: code file extension', () => {
    assert.equal(classifyRequestText('look at worker-exec.ts line 40'), 'code');
  });
  it('code: refactor/typescript', () => {
    assert.equal(classifyRequestText('refactor the typescript parser into two modules'), 'code');
  });
  it('general: scheduling ask', () => {
    assert.equal(classifyRequestText('remind me to call the bank at 4pm'), 'general');
  });
  it('general: fix without a code noun', () => {
    assert.equal(classifyRequestText('fix my meeting schedule'), 'general');
  });
  it('general: plain question', () => {
    assert.equal(classifyRequestText('what did the doctor say about fasting?'), 'general');
  });
  it('custom patterns are appended', () => {
    assert.equal(classifyRequestText('update the spreadsheet macro', ['\\bspreadsheet\\b']), 'code');
  });
});

describe('regex signals', () => {
  it('sql matches as a word but not inside sqlite', () => {
    assert.equal(classifyRequestText('how big is the sqlite database on my phone'), 'general');
    assert.equal(classifyRequestText('explain this sql'), 'code');
  });

  it('built-in patterns are all valid regexes', () => {
    for (const re of DEFAULT_CODE_PATTERNS) assert.ok(re instanceof RegExp);
  });
});

describe('typesafe judge (eval fixture)', () => {
  it('judgeWithTypeSafe returns the class with its confidence under the given purpose', async () => {
    const purposes: string[] = [];
    const answer = (choice: string) => async (_request: unknown, opts: { purpose: string }) => {
      purposes.push(opts.purpose);
      return {
        ok: true,
        answers: { request_class: { type: 'choice', choice, probabilities: { code: 0.17, general: 0.83 }, confidence: 0.83 } },
        usage: { inputTokens: 1, outputTokens: 1 },
        latencyMs: 1,
        status: 200,
        retries: 0,
      } satisfies TypeSafeResult;
    };
    assert.deepEqual(
      await judgeWithTypeSafe('remind me to call the bank', { ask: answer('general'), purpose: 'typesafe-judge-eval' }),
      { requestClass: 'general', confidence: 0.83 }
    );
    assert.equal(await judgeWithTypeSafe('anything', { ask: answer('other') }), undefined);
    const askFail = async () => ({ ok: false, error: 'timeout', latencyMs: 0, retries: 0 }) satisfies TypeSafeResult;
    assert.equal(await judgeWithTypeSafe('anything', { ask: askFail }), undefined);
    assert.deepEqual(purposes, ['typesafe-judge-eval', 'routing-judge']);
  });

  it('judgeWithTypeSafe caps the state text at TYPESAFE_JUDGE_STATE_MAX_CHARS', async () => {
    const longText = 'x'.repeat(10_000);
    let capturedLength = -1;
    const ask = async (request: unknown) => {
      capturedLength = (request as { state: { request: string } }).state.request.length;
      return { ok: false, error: 'timeout', latencyMs: 0, retries: 0 } satisfies TypeSafeResult;
    };
    await judgeWithTypeSafe(longText, { ask });
    assert.equal(capturedLength, TYPESAFE_JUDGE_STATE_MAX_CHARS);
  });
});

describe('REQUEST_CLASS_QUESTION (V2 wording, JE-4, 2026-09-18)', () => {
  it('exposes exactly the code and general options', () => {
    assert.deepEqual(Object.keys(REQUEST_CLASS_QUESTION.criteria).sort(), ['code', 'general']);
  });

  it('carries V2s structured criteria verbatim as measured (86% agreement)', () => {
    assert.deepEqual(REQUEST_CLASS_QUESTION.criteria.code, {
      what:
        "Software engineering work: writing, changing, debugging, testing, reviewing, building or deploying code, scripts, configuration or infrastructure; reading or investigating logs, errors, stack traces, crashes, or unexpected behavior; explaining how a program, developer tool, or THIS ASSISTANT'S OWN workers, jobs, UI, or automations behave. Includes bug reports about the assistant's own app or bot not working, and any request about the assistant's own code.",
      not_for:
        'Managing work items as items only — adding, merging, resuming, or reordering tasks, backlog entries, or conversation threads — without asking anything about the software’s behavior to be checked, fixed, or explained. Also not for asking only for a different reply format, tone, or presentation.',
      examples: [
        'fix the crash in the parser',
        'why does the build fail on Windows',
        'add a retry to the sync script',
        'who is creating these extra processes',
        'is claude rate limited, can you check',
        "the mic icon isn't showing in the app",
        'why is the dashboard button erroring',
      ],
    });
    assert.deepEqual(REQUEST_CLASS_QUESTION.criteria.general, {
      what:
        "Anything else: questions, research, planning, reminders, personal admin, writing, shopping, health, travel, and using apps or services as intended. Includes operating or organizing the assistant's own workflow itself — adding, merging, resuming, or reordering its tasks, backlog items, or threads — as long as it does not ask for the underlying software to be changed, fixed, checked, or explained.",
      not_for:
        "Reporting that the assistant's own software, UI, or a worker is broken, or asking how or why its code behaves — that is code even when it reads like an everyday complaint.",
      examples: [
        'remind me to call the bank at 4pm',
        'what did the doctor say about fasting',
        'compare these two cars',
        'resume all stuck threads',
        'add this to the backlog',
        'merge this task with that one',
      ],
    });
  });

  it('instructions include the earlier-technical-work continuation rule', () => {
    assert.match(REQUEST_CLASS_QUESTION.instructions, /continues, checks on, or is a short reply/);
  });
});

describe('agy judge argv (the model comes from the catalogue, never a name here)', () => {
  it('passes --model only when a model is given', () => {
    assert.deepEqual(agyJudgeArgs('gemini-4-hydrogen-low', 'x'), ['--model', 'gemini-4-hydrogen-low', '-p', 'x']);
    assert.deepEqual(agyJudgeArgs(undefined, 'x'), ['-p', 'x']);
    assert.deepEqual(agyJudgeArgs('  ', 'x'), ['-p', 'x']);
  });

  it('keeps the timeout the eval falls back to', () => {
    assert.equal(DEFAULT_AGY_JUDGE_TIMEOUT_MS, 20000);
  });
});
