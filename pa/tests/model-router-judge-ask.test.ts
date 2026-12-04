// WP-C2b — rung 2's JUDGMENT side (unified-routing-brain phase C, SPEC §4.3).
// Pins: the prompt rendering (J1), the reply JSON extraction (J2), the answer
// shaping through rung 1's LENIENT validator (J3, J4), the ask's four failure
// shapes (J5, J6), and J10 — an end-to-end pass through the REAL
// `classifyNeeds` with a REAL child process as the judge.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  extractJudgeJson,
  makeJudgeAsk,
  parseJudgeReply,
  renderJudgePrompt,
  JUDGE_DEFAULT_CONFIDENCE,
  JUDGE_PROMPT_HEADER,
} from '../src/lib/model-router/judge-ask.js';
import { classifyNeeds } from '../src/lib/model-router/needs-classifier.js';
import { resetTypeSafeClientState } from '../src/lib/typesafe-client.js';
import { createTempPaHome, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import type { TypeSafeRequest } from '../src/lib/typesafe-client.js';

process.env.PA_NOTIFY_DISABLED = '1';

const REQ: TypeSafeRequest = {
  state: { text: 'buy a kettle' },
  questions: {
    tier: { type: 'choice', instructions: 'Tier?', criteria: { quick_lookup: { what: 'fast' }, standard: 'normal' } },
    score: { type: 'choice', instructions: 'Score?', criteria: { '1': null, '3': null } },
    chain: { type: 'choice', instructions: 'Rank', criteria: { wa: null, wb: null, wc: null } },
  },
};

const J3_REPLY =
  '{"answers":{"tier":{"choice":"standard","confidence":0.8},"score":{"choice":"3"},"chain":{"choice":"wb","confidence":0.7,"ranking":["wb","wc","wa","zz"]}}}';

describe('J1 - renderJudgePrompt (the JSON-contract prompt)', () => {
  it('renders STATE, every question with its rendered criteria, and the reply format', () => {
    const prompt = renderJudgePrompt(REQ);

    assert.ok(prompt.startsWith(JUDGE_PROMPT_HEADER), 'the pinned header is the first thing the judge reads');
    assert.ok(
      prompt.includes('STATE (JSON):\n{"text":"buy a kettle"}'),
      'the state rides as literal JSON, so the judge reads the same state rung 1 sent',
    );
    assert.ok(prompt.includes('## tier'), 'each question is a headed section');
    assert.ok(prompt.includes('- quick_lookup: fast'), 'a structured criterion renders through renderTypeSafeCriterion');
    assert.ok(prompt.includes('- standard: normal'), 'a plain-string criterion renders verbatim');
    assert.ok(prompt.includes('- 1'), 'a null criterion still renders its option id');
    const lastLine = prompt.trimEnd().split('\n').pop();
    assert.equal(lastLine, 'For the question "chain" also add "ranking": a list of every chain option id, best first.');
  });

  it('a request with no chain question asks for no ranking', () => {
    const { chain: _omitted, ...rest } = REQ.questions;
    const prompt = renderJudgePrompt({ state: REQ.state, questions: rest });
    assert.ok(!prompt.includes('ranking'), 'the ranking line is chain-only — rung 1 has no chain probability map to fill');
  });
});

describe('J2 - extractJudgeJson (prose, fences and the outermost span)', () => {
  it('a bare object', () => {
    assert.deepEqual(extractJudgeJson(J3_REPLY)!.answers.tier, { choice: 'standard', confidence: 0.8 });
  });

  it('prose + object + prose', () => {
    const out = extractJudgeJson(`Thinking out loud.\n${J3_REPLY}\nThat is my answer.`);
    assert.deepEqual(out!.answers.tier, { choice: 'standard', confidence: 0.8 });
  });

  it('two fenced json blocks: the LAST wins (a retry restates its answer)', () => {
    const out = extractJudgeJson(
      '```json\n{"answers":{"tier":{"choice":"first"}}}\n```\n```json\n{"answers":{"tier":{"choice":"second"}}}\n```',
    );
    assert.deepEqual(out!.answers.tier, { choice: 'second' });
  });

  it('a fence holding invalid JSON falls through to the valid bare object after it', () => {
    // The fall-through is only observable when the broken fence holds NO brace:
    // with a brace inside it, `output.indexOf('{')`/`lastIndexOf('}')` span from
    // the fence's own brace across to the later object's closing brace, so the
    // outermost-span candidate is not parseable either. See the report's
    // SPEC GAP (a braced invalid fence loses the reply entirely).
    const out = extractJudgeJson('```json\nnot json at all\n```\n' + J3_REPLY);
    assert.deepEqual(out!.answers.tier, { choice: 'standard', confidence: 0.8 });
  });

  it('DOCUMENTED LIMIT (spec gap, not pinned by the spec): a BRACED invalid fence swallows the reply', () => {
    // Pinned as-is so the gap is observable and re-verifiable; if the orchestrator
    // rules this behaviour intended, invert this assertion.
    const out = extractJudgeJson('```json\n{not json at all}\n```\n' + J3_REPLY);
    assert.equal(out, undefined);
  });

  it('no JSON at all', () => {
    assert.equal(extractJudgeJson('not json'), undefined);
  });

  it('JSON with no answers mapping is NOT a judge reply', () => {
    assert.equal(extractJudgeJson('{"x":1}'), undefined);
  });
});

describe('J3/J4 - parseJudgeReply (shaped, then rung 1\'s lenient validator)', () => {
  it('choice answers map to confidence; ranking drives the chain probabilities', () => {
    const answers = parseJudgeReply(REQ, J3_REPLY)!;

    assert.deepEqual(answers.tier, {
      type: 'choice',
      choice: 'standard',
      confidence: 0.8,
      probabilities: { standard: 0.8 },
    });
    assert.equal((answers.score as { confidence: number }).confidence, JUDGE_DEFAULT_CONFIDENCE);
    assert.equal(JUDGE_DEFAULT_CONFIDENCE, 0.5, 'a missing confidence is the judge\'s default doubt, not 0');
    assert.deepEqual(
      (answers.chain as { probabilities: Record<string, number> }).probabilities,
      { wb: 1, wc: 2 / 3, wa: 1 / 3 },
      'the ranking is best-first descending, and the unknown option zz is dropped',
    );
  });

  it('a chain answer with no choice takes the top of its ranking', () => {
    const answers = parseJudgeReply(
      REQ,
      '{"answers":{"chain":{"ranking":["wc","wb","wa"]},"tier":{"choice":"standard","confidence":0.9}}}',
    )!;
    assert.equal((answers.chain as { choice: string }).choice, 'wc');
  });

  it('an out-of-options choice is absent, and the rest of the reply survives', () => {
    const answers = parseJudgeReply(REQ, '{"answers":{"tier":{"choice":"huge"},"score":{"choice":"3"}}}')!;
    assert.equal(answers.tier, undefined, 'a garbage tier never reaches VALID_TIERS');
    assert.equal((answers.score as { choice: string }).choice, '3');
  });
});

describe('J5/J6 - makeJudgeAsk (the ask classifyNeeds consumes)', () => {
  const pick = { worker: 'wb' };

  it('a good reply resolves ok with a 200 and the worker saw the rendered prompt', async () => {
    const calls: { pick: unknown; prompt: string; timeoutMs: number; slotIndex: number }[] = [];
    const ask = makeJudgeAsk(pick, 1000, 1, async (p, prompt, timeoutMs, slotIndex) => {
      calls.push({ pick: p, prompt, timeoutMs, slotIndex });
      return { ok: true, output: J3_REPLY };
    });

    const result = await ask(REQ, { purpose: 'model-router', lenient: true });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, 200);
    assert.deepEqual(calls, [
      { pick, prompt: renderJudgePrompt(REQ), timeoutMs: 1000, slotIndex: 1 },
    ]);
  });

  it('a timeout, a plain failure, a throw and an unparseable reply map to their error kinds', async () => {
    const timedOut = await makeJudgeAsk(pick, 1000, 1, async () => ({ ok: false, output: '', timedOut: true }))(
      REQ,
      { purpose: 'model-router', lenient: true },
    );
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.ok === false ? timedOut.error : '', 'timeout');

    const failed = await makeJudgeAsk(pick, 1000, 1, async () => ({ ok: false, output: '' }))(REQ, {
      purpose: 'model-router',
      lenient: true,
    });
    assert.equal(failed.ok === false ? failed.error : '', 'network');

    const threw = await makeJudgeAsk(pick, 1000, 1, async () => {
      throw new Error('spawn exploded');
    })(REQ, { purpose: 'model-router', lenient: true });
    assert.equal(threw.ok === false ? threw.error : '', 'network', 'a throw is a failed judge, never an exception into routeTurn');

    const garbage = await makeJudgeAsk(pick, 1000, 1, async () => ({ ok: true, output: 'nope' }))(REQ, {
      purpose: 'model-router',
      lenient: true,
    });
    assert.equal(garbage.ok === false ? garbage.error : '', 'invalid-response');
  });
});

describe('J10 - E2E through classifyNeeds with a REAL child process as the judge', () => {
  let home = '';
  beforeEach(async () => {
    resetTypeSafeClientState();
    home = await createTempPaHome();
  });
  afterEach(async () => {
    resetTypeSafeClientState();
    if (home) await cleanup(home);
  });

  it('the judge answers rung 1\'s own question set and the turn classifies', async () => {
    const script = join(home, 'fake-judge.js');
    const seen = join(home, 'prompt-seen.txt');
    await writeFile(
      script,
      [
        "const fs = require('fs');",
        `fs.copyFileSync(process.argv[2], ${JSON.stringify(seen)});`,
        'process.stdout.write(JSON.stringify({answers:{tier:{choice:"deep_reasoning",confidence:0.9},score:{choice:"4",confidence:0.9},chain:{choice:"wb",confidence:0.8,ranking:["wb","wa"]}}}));',
      ].join('\n'),
      'utf8',
    );
    await createTempSecrets(home, '');
    await createTempConfig(home, [
      {
        name: 'wj',
        // `command` MUST be the bare 'node': executeWorker spawns with
        // shell:true and never quotes worker.command, so process.execPath
        // (under 'D:/Program Files/nodejs' here) would split at the space.
        command: 'node',
        args: [script, '{prompt_file}'],
        check: 'echo ok',
        rate_limit_patterns: [],
        priority: 1,
      },
    ]);

    const turn = await classifyNeeds({
      text: 'debug the build',
      contextDigest: '',
      topic: {},
      caps: { state_max_chars: 4000 },
      chainWorkers: ['wa', 'wb'],
      ask: makeJudgeAsk({ worker: 'wj' }, 30000, 1),
    });

    assert.ok(turn, 'the judge\'s reply satisfies tier + score, so the turn classifies');
    assert.equal(turn!.tier, 'deep_reasoning');
    assert.equal(turn!.score, 4);
    assert.equal(turn!.confidence, 0.9);
    assert.deepEqual(turn!.chainP, { wb: 1, wa: 0.5 });
    assert.equal(turn!.placement, undefined, 'no placement question was asked');
    assert.equal(turn!.steerWait, undefined);

    const promptSeen = await readFile(seen, 'utf8');
    assert.ok(promptSeen.startsWith(JUDGE_PROMPT_HEADER), 'the child process received the real judge prompt');
  });
});