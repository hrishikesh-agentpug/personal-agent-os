import './test-env-guard.js';
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  AGY_EFFORT_LADDER,
  buildLabelerPreamble,
  createClaudeLabelerRunner,
  emptyJudgeSkipCounts,
  estimateTypeSafeInputTokens,
  finalizeCandidates,
  historyCandidates,
  judgeRowId,
  labelerArgs,
  labelerEnv,
  labelerRubricVersion,
  labelRows,
  ledgerCandidates,
  LABELER_JSON_SCHEMA,
  normalizeForDedup,
  parseLabelerOutput,
  readLabelCache,
  resolveAgyJudgeModel,
  resolveLabelerModel,
  runJudgeEval,
  selectJudgeSample,
  type JudgeCandidate,
  type JudgeEvalRow,
  type LabelerCallResult,
} from '../src/lib/typesafe-judge-eval.js';
import { REQUEST_CLASS_QUESTION } from '../src/lib/request-class-judge.js';
import { renderTypeSafeCriterion, type TypeSafeRequest, type TypeSafeResult } from '../src/lib/typesafe-client.js';

const identity = (text: string): string => text;

/** Writes a top-level-valid catalogue with the given claude worker entry into
 *  test-env-guard's temp PA_HOME; removed by the caller's finally/afterEach. */
function writeClaudeCatalog(claudeEntry: unknown): string {
  const catalogPath = join(process.env.PA_HOME!, 'model-catalog.json');
  mkdirSync(process.env.PA_HOME!, { recursive: true });
  writeFileSync(
    catalogPath,
    JSON.stringify({ version: 1, generatedAt: '2026-12-04T00:00:00.000Z', workers: { claude: claudeEntry } }),
    'utf8'
  );
  return catalogPath;
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function userLine(fields: Record<string, unknown>): string {
  return JSON.stringify({ role: 'user', timestamp: '2026-09-05T10:00:00.000Z', thread_id: 5, ...fields });
}

function rowsFrom(candidates: JudgeCandidate[]): JudgeEvalRow[] {
  return finalizeCandidates(candidates, emptyJudgeSkipCounts(), identity);
}

function labelerStdout(labels: Array<{ id: string; label: string; reason: string }>): string {
  return JSON.stringify({ type: 'result', is_error: false, structured_output: { labels } });
}

function recordsOf(prompt: string): Array<{ id: string; text: string }> {
  const marker = 'Records (JSON):\n';
  return JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length)) as Array<{ id: string; text: string }>;
}

function choiceResult(choice: string, confidence: number): TypeSafeResult {
  return {
    ok: true,
    answers: {
      request_class: {
        type: 'choice',
        choice,
        probabilities: { code: choice === 'code' ? confidence : 1 - confidence, general: choice === 'general' ? confidence : 1 - confidence },
        confidence,
      },
    },
    usage: { inputTokens: 1, outputTokens: 1 },
    latencyMs: 1,
    status: 200,
    retries: 0,
  };
}

describe('typesafe-judge-eval', () => {
  it('historyCandidates keeps operator requests and counts every skip reason', () => {
    const content = [
      JSON.stringify({ role: 'assistant', text: 'done, fixed it', timestamp: '2026-09-05T10:00:00.000Z' }),
      userLine({ text: 'please fix the crash in the parser module' }),
      userLine({ text: '/status', via: 'button' }),
      userLine({ text: '[Voice inbox task vi-0123456789ab] route this request', via: 'route' }),
      userLine({ text: '/status now please' }),
      userLine({ text: '   ' }),
      userLine({ text: 'an old request about the garden', timestamp: '2026-01-01T00:00:00.000Z' }),
      'not json',
      userLine({ text: '[Voice message] remind me to buy milk tomorrow', thread_id: 7 }),
      '',
    ].join('\n');
    const skipped = emptyJudgeSkipCounts();
    const out = historyCandidates(content, { sinceIso: '2026-09-01T00:00:00.000Z' }, skipped);
    assert.deepEqual(
      out.map((c) => [c.source, c.stratum, c.text]),
      [
        ['history', 'history:5', 'please fix the crash in the parser module'],
        ['history', 'history:7', '[Voice message] remind me to buy milk tomorrow'],
      ]
    );
    assert.deepEqual(skipped, { outsideWindow: 1, synthetic: 2, command: 1, noText: 1, short: 0, duplicate: 0, malformed: 1 });
  });

  it('ledgerCandidates reads voice-inbox requests with the bot text rule', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tasks (task_id TEXT PRIMARY KEY, source TEXT, request_text TEXT, transcript TEXT, created_at TEXT)');
    const insert = db.prepare('INSERT INTO tasks (task_id, source, request_text, transcript, created_at) VALUES (?, ?, ?, ?, ?)');
    insert.run('vi-000000000001', 'voice', 'cleaned request words here', 'um raw words here', '2026-09-10T01:00:00.000Z');
    insert.run('vi-000000000002', 'voice', '(voice recording)', null, '2026-09-10T02:00:00.000Z');
    insert.run('vi-000000000003', 'text', 'typed request words', null, '2026-09-10T03:00:00.000Z');
    insert.run('vi-000000000004', 'text', 'too early request words', null, '2026-08-01T03:00:00.000Z');
    const skipped = emptyJudgeSkipCounts();
    const out = ledgerCandidates(db, { sinceIso: '2026-09-01T00:00:00.000Z' }, skipped);
    db.close();
    assert.deepEqual(
      out.map((c) => [c.source, c.stratum, c.text]),
      [
        ['voice-inbox', 'voice-inbox', 'cleaned request words here'],
        ['voice-inbox', 'voice-inbox', 'typed request words'],
      ]
    );
    assert.equal(skipped.noText, 1);
    assert.equal(skipped.outsideWindow, 1);
  });

  it('finalizeCandidates drops short and duplicate rows, redacts and caps text', () => {
    const skipped = emptyJudgeSkipCounts();
    const long = `write a long request ${'x'.repeat(5000)}`;
    const rows = finalizeCandidates(
      [
        { source: 'voice-inbox', stratum: 'voice-inbox', createdAt: '2026-09-03T00:00:00.000Z', text: '[Voice message] fix the crash   in the parser' },
        { source: 'history', stratum: 'history:1', createdAt: '2026-09-01T00:00:00.000Z', text: 'ok thanks' },
        { source: 'history', stratum: 'history:1', createdAt: '2026-09-02T00:00:00.000Z', text: 'Fix the Crash in the parser' },
        { source: 'history', stratum: 'history:2', createdAt: '2026-09-04T00:00:00.000Z', text: 'rotate the key sk-ABCDEFGHIJ in the vault' },
        { source: 'history', stratum: 'history:2', createdAt: '2026-09-05T00:00:00.000Z', text: long },
      ],
      skipped,
      (text) => text.replace(/sk-[A-Z]+/g, '<redacted:token>')
    );
    assert.equal(rows.length, 3);
    assert.equal(skipped.short, 1);
    assert.equal(skipped.duplicate, 1);
    assert.equal(rows[0].text, 'Fix the Crash in the parser');
    assert.equal(rows[0].source, 'history');
    assert.equal(rows[0].id, judgeRowId(normalizeForDedup('[Voice message] fix the crash   in the parser')));
    assert.equal(rows[1].text, 'rotate the key <redacted:token> in the vault');
    assert.equal(rows[2].text.length, 4000);
    for (const r of rows) assert.match(r.id, /^r-[0-9a-f]{12}$/);
  });

  it('selectJudgeSample is deterministic, mixes topics and reserves a third for voice-inbox', () => {
    const candidates: JudgeCandidate[] = [];
    const add = (source: 'history' | 'voice-inbox', stratum: string, count: number): void => {
      for (let i = 0; i < count; i++) {
        candidates.push({ source, stratum, createdAt: '2026-09-05T00:00:00.000Z', text: `request ${stratum} number ${i} about something` });
      }
    };
    add('voice-inbox', 'voice-inbox', 30);
    add('history', 'history:a', 40);
    add('history', 'history:b', 5);
    add('history', 'history:c', 5);
    const rows = rowsFrom(candidates);
    const sample = selectJudgeSample(rows, 30);
    const count = (stratum: string): number => sample.filter((r) => r.stratum === stratum).length;
    assert.equal(sample.length, 30);
    assert.equal(count('voice-inbox'), 10);
    assert.deepEqual([count('history:a'), count('history:b'), count('history:c')], [10, 5, 5]);
    assert.deepEqual(
      selectJudgeSample([...rows].reverse(), 30).map((r) => r.id),
      sample.map((r) => r.id)
    );
    const keys = sample.map((r) => r.orderKey);
    assert.deepEqual(keys, [...keys].sort());
    const fourVoice = selectJudgeSample([...rows.filter((r) => r.source === 'voice-inbox').slice(0, 4), ...rows.filter((r) => r.source === 'history')], 30);
    assert.equal(fourVoice.filter((r) => r.source === 'voice-inbox').length, 4);
    assert.equal(fourVoice.length, 30);
  });

  it('parseLabelerOutput accepts structured_output or a JSON result and drops bad entries', () => {
    const batch = new Set(['r-1', 'r-2', 'r-3']);
    const a = parseLabelerOutput(
      labelerStdout([
        { id: 'r-1', label: 'code', reason: 'asks for a fix' },
        { id: 'r-2', label: 'maybe', reason: 'x' },
        { id: 'r-9', label: 'general', reason: 'x' },
        { id: 'r-3', label: 'general', reason: 'a' },
        { id: 'r-3', label: 'code', reason: 'b' },
      ]),
      batch
    );
    assert.deepEqual([...a.entries()], [['r-1', { label: 'code', reason: 'asks for a fix' }]]);
    const b = parseLabelerOutput(
      JSON.stringify({ is_error: false, result: '```json\n{"labels":[{"id":"r-2","label":"unclear","reason":"fragment"}]}\n```' }),
      batch
    );
    assert.deepEqual([...b.entries()], [['r-2', { label: 'unclear', reason: 'fragment' }]]);
    assert.equal(parseLabelerOutput(JSON.stringify({ is_error: true, result: 'boom' }), batch).size, 0);
    assert.equal(parseLabelerOutput('not json', batch).size, 0);
  });

  it('readLabelCache ignores other rubric versions and torn lines', () => {
    const dir = tempDir('je-cache-');
    const path = join(dir, 'judge-labels.jsonl');
    writeFileSync(
      path,
      [
        JSON.stringify({ id: 'r-1', label: 'code', rubric: 'X', reason: '', model: 'opus', labeledAt: '', source: 'history', text: 't' }),
        JSON.stringify({ id: 'r-2', label: 'general', rubric: 'Y', reason: '', model: 'opus', labeledAt: '', source: 'history', text: 't' }),
        'garbage',
        JSON.stringify({ id: 'r-3', label: 'bogus', rubric: 'X', reason: '', model: 'opus', labeledAt: '', source: 'history', text: 't' }),
        '',
      ].join('\n'),
      'utf8'
    );
    assert.deepEqual([...readLabelCache(path, 'X').keys()], ['r-1']);
    assert.equal(readLabelCache(join(dir, 'missing.jsonl'), 'X').size, 0);
  });

  it('labelRows uses the cache, retries missing ids once and caches new labels', async () => {
    const dir = tempDir('je-label-');
    const cachePath = join(dir, 'judge-labels.jsonl');
    const rows = rowsFrom([
      { source: 'history', stratum: 'history:1', createdAt: '2026-09-01T00:00:00.000Z', text: 'first request about the build' },
      { source: 'history', stratum: 'history:1', createdAt: '2026-09-02T00:00:00.000Z', text: 'second request about groceries' },
      { source: 'history', stratum: 'history:1', createdAt: '2026-09-03T00:00:00.000Z', text: 'third request about something vague' },
    ]);
    const cache = new Map([
      [rows[0].id, { id: rows[0].id, label: 'code' as const, reason: '', rubric: 'R', model: 'opus', labeledAt: '', source: 'history' as const, text: rows[0].text }],
    ]);
    const prompts: string[] = [];
    const outcome = await labelRows(rows, {
      cache,
      cachePath,
      rubric: 'R',
      model: 'fake-labeler-1',
      nowIso: () => '2026-09-17T00:00:00.000Z',
      runner: async (prompt: string): Promise<LabelerCallResult> => {
        prompts.push(prompt);
        if (prompts.length === 1) return { ok: true, stdout: labelerStdout([{ id: rows[1].id, label: 'general', reason: 'shopping' }]) };
        return { ok: true, stdout: labelerStdout([{ id: rows[2].id, label: 'unclear', reason: 'vague' }]) };
      },
    });
    assert.equal(outcome.calls, 2);
    assert.equal(outcome.cached, 1);
    assert.equal(outcome.labeledNow, 2);
    assert.equal(outcome.labelErrors, 0);
    assert.equal(outcome.stopped, false);
    assert.deepEqual([...outcome.labels.entries()].sort(), [[rows[0].id, 'code'], [rows[1].id, 'general'], [rows[2].id, 'unclear']].sort());
    assert.deepEqual(recordsOf(prompts[0]).map((r) => r.id), [rows[1].id, rows[2].id]);
    assert.deepEqual(recordsOf(prompts[1]).map((r) => r.id), [rows[2].id]);
    const cachedLines = readFileSync(cachePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(cachedLines.map((l) => [l.id, l.label, l.rubric, l.text]), [
      [rows[1].id, 'general', 'R', rows[1].text],
      [rows[2].id, 'unclear', 'R', rows[2].text],
    ]);
  });

  it('labelRows stops after two batches with no valid labels and never caches a failure', async () => {
    const dir = tempDir('je-stop-');
    const cachePath = join(dir, 'judge-labels.jsonl');
    const rows = rowsFrom(
      Array.from({ length: 45 }, (_, i) => ({
        source: 'history' as const,
        stratum: 'history:1',
        createdAt: '2026-09-01T00:00:00.000Z',
        text: `request number ${i} for the labeler`,
      }))
    );
    let calls = 0;
    const outcome = await labelRows(rows, {
      cache: new Map(),
      cachePath,
      rubric: 'R',
      model: 'fake-labeler-1',
      nowIso: () => '2026-09-17T00:00:00.000Z',
      runner: async (): Promise<LabelerCallResult> => {
        calls += 1;
        return { ok: false, error: 'exit 1: not logged in' };
      },
    });
    assert.equal(calls, 4);
    assert.equal(outcome.calls, 4);
    assert.equal(outcome.stopped, true);
    assert.equal(outcome.labelErrors, 45);
    assert.equal(outcome.lastError, 'exit 1: not logged in');
    assert.equal(existsSync(cachePath), false);
  });

  it('the labeler invocation carries the rubric and schema without the TypeSafe key or a proxy base url', () => {
    assert.deepEqual(labelerArgs('fake-opus-9'), [
      '-p',
      '--model',
      'fake-opus-9',
      '--effort',
      'high',
      '--output-format',
      'json',
      '--json-schema',
      LABELER_JSON_SCHEMA,
      '--tools',
      '',
      '--safe-mode',
      '--no-session-persistence',
    ]);
    assert.deepEqual(
      labelerEnv({
        PATH: 'p',
        HOME: 'h',
        TYPESAFE_API_KEY: 'k',
        TYPESAFE_BASE_URL: 'b',
        ANTHROPIC_BASE_URL: 'u',
        ANTHROPIC_AUTH_TOKEN: 't',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm',
        CLAUDECODE: '1',
      }),
      { PATH: 'p', HOME: 'h' }
    );
    const preamble = buildLabelerPreamble();
    assert.ok(preamble.includes(renderTypeSafeCriterion(REQUEST_CLASS_QUESTION.criteria.code)));
    assert.ok(preamble.includes(renderTypeSafeCriterion(REQUEST_CLASS_QUESTION.criteria.general)));
    const schema = JSON.parse(LABELER_JSON_SCHEMA) as { properties: { labels: { items: { properties: { label: { enum: string[] } } } } } };
    assert.deepEqual(schema.properties.labels.items.properties.label.enum, ['code', 'general', 'unclear']);
    assert.match(labelerRubricVersion(), /^[0-9a-f]{12}$/);
  });

  // Tripwire (brief F1, 2026-12-04): the labeler model must come from the
  // catalogue — a hand-written model name may never reach the command line,
  // so the LABELER_MODEL constant must stay gone from the source.
  it('labelerArgs takes the resolved model and the source never names a labeler model', () => {
    const args = labelerArgs('fake-labeler-1');
    const at = args.indexOf('--model');
    assert.notEqual(at, -1);
    assert.equal(args[at + 1], 'fake-labeler-1');
    // __dirname is pa/dist/tests after the build; two ups land on pa/. The
    // repo-wide convention, so the test names no machine path.
    const source = readFileSync(join(__dirname, '..', '..', 'src', 'lib', 'typesafe-judge-eval.ts'), 'utf8');
    assert.ok(!source.includes('LABELER_MODEL'), 'LABELER_MODEL reappeared in typesafe-judge-eval.ts');
  });

  it('createClaudeLabelerRunner returns stdout on exit 0, an error on a non-zero exit and on a timeout', async () => {
    const cwd = tempDir('je-runner-');
    const echo = createClaudeLabelerRunner(process.execPath, cwd, 20_000, [
      '-e',
      'let s="";process.stdin.on("data",(d)=>{s+=d;});process.stdin.on("end",()=>{process.stdout.write(s.toUpperCase());});',
    ]);
    assert.deepEqual(await echo('abc'), { ok: true, stdout: 'ABC' });
    const failing = createClaudeLabelerRunner(process.execPath, cwd, 20_000, ['-e', 'process.stderr.write("bad thing");process.exit(3);']);
    assert.deepEqual(await failing('abc'), { ok: false, error: 'exit 3: bad thing' });
    const hanging = createClaudeLabelerRunner(process.execPath, cwd, 300, ['-e', 'setTimeout(()=>{},10000);']);
    assert.deepEqual(await hanging('abc'), { ok: false, error: 'timeout after 300 ms' });
  });

  it('a dry run sends nothing, needs no key or config and prints the cost estimate', async () => {
    const dir = tempDir('je-dry-');
    const catalogPath = writeClaudeCatalog({ live: ['fake-opus-9'], aliasTargets: { opus: ['fake-opus-9'] }, source: 'x', probed: false });
    const historyPath = join(dir, 'conversation-history.jsonl');
    const texts = [
      'please refactor the parser module today',
      'remind me to call the bank at four',
      'what should I cook for dinner tonight',
      'maybe we should talk about it later on',
    ];
    writeFileSync(historyPath, texts.map((text) => userLine({ text })).join('\n'), 'utf8');
    const rubric = labelerRubricVersion();
    const unclearId = judgeRowId(normalizeForDedup(texts[3]));
    writeFileSync(
      join(dir, 'judge-labels.jsonl'),
      `${JSON.stringify({ id: unclearId, label: 'unclear', reason: '', rubric, model: 'fake-opus-9', labeledAt: '', source: 'history', text: texts[3] })}\n`,
      'utf8'
    );
    const lines: string[] = [];
    let askCalls = 0;
    let runnerCalls = 0;
    let configCalls = 0;
    try {
      const code = await runJudgeEval(
        { limit: 150, agy: 10, dryRun: true, labelsOnly: false },
        {
          print: (line) => lines.push(line),
          historyPath,
          ledgerPath: join(dir, 'no-ledger.sqlite'),
          evalDir: dir,
          redactFn: identity,
          configuredFn: () => false,
          askFn: async () => {
            askCalls += 1;
            return { ok: false, error: 'no-key', latencyMs: 0, retries: 0 };
          },
          labelerRunner: async () => {
            runnerCalls += 1;
            return { ok: false, error: 'unused' };
          },
          loadConfigFn: async () => {
            configCalls += 1;
            throw new Error('unused');
          },
        }
      );
      assert.equal(code, 0);
      assert.equal(askCalls + runnerCalls + configCalls, 0);
      assert.ok(lines[0].startsWith('typesafe judge-eval: rows=4 history=4 voice-inbox=0 eligible=4 since=all until=now skipped'), lines[0]);
      const tokens = texts.slice(0, 3).reduce((sum, t) => sum + estimateTypeSafeInputTokens(t), 0);
      assert.equal(
        lines[1],
        `typesafe judge-eval: dry-run, nothing sent; rubric=${rubric} labels cached=1 (unclear=1) to_label=3 labeler_calls=1 typesafe_calls_max=3 est_typesafe_input_tokens=${tokens} agy_calls_max=3`
      );
    } finally {
      rmSync(catalogPath, { force: true });
    }
  });

  it('a scoring run without a key exits 1 before labelling or any request', async () => {
    const dir = tempDir('je-nokey-');
    const catalogPath = writeClaudeCatalog({ live: ['fake-opus-9'], aliasTargets: { opus: ['fake-opus-9'] }, source: 'x', probed: false });
    const historyPath = join(dir, 'conversation-history.jsonl');
    writeFileSync(historyPath, userLine({ text: 'please refactor the parser module today' }), 'utf8');
    const lines: string[] = [];
    let askCalls = 0;
    let runnerCalls = 0;
    try {
      const code = await runJudgeEval(
        { limit: 150, agy: 10, dryRun: false, labelsOnly: false },
        {
          print: (line) => lines.push(line),
          historyPath,
          ledgerPath: join(dir, 'no-ledger.sqlite'),
          evalDir: dir,
          redactFn: identity,
          configuredFn: () => false,
          askFn: async () => {
            askCalls += 1;
            return { ok: false, error: 'no-key', latencyMs: 0, retries: 0 };
          },
          labelerRunner: async () => {
            runnerCalls += 1;
            return { ok: false, error: 'unused' };
          },
          loadConfigFn: async () => ({ policy: {}, claudeCommand: 'claude' }),
        }
      );
      assert.equal(code, 1);
      assert.equal(askCalls, 0);
      assert.equal(runnerCalls, 0);
      assert.equal(lines[lines.length - 1], 'typesafe judge-eval: not configured (TYPESAFE_API_KEY unset or circuit breaker open); nothing was sent');
    } finally {
      rmSync(catalogPath, { force: true });
    }
  });

  // Brief F1 (2026-12-04): with rows still to label and no catalogue in
  // PA_HOME, the labeler has no model, so the run must refuse (exit 1) with
  // the exact message and never call the labeler. Can-fail: pre-fix the run
  // proceeded on the hand-written constant.
  it('a run with rows to label and no catalogue exits 1 without calling the labeler', async () => {
    const catalogPath = join(process.env.PA_HOME!, 'model-catalog.json');
    rmSync(catalogPath, { force: true });
    const dir = tempDir('je-nocat-');
    const historyPath = join(dir, 'conversation-history.jsonl');
    writeFileSync(historyPath, userLine({ text: 'please refactor the parser module today' }), 'utf8');
    const lines: string[] = [];
    let runnerCalls = 0;
    const code = await runJudgeEval(
      { limit: 150, agy: 10, dryRun: false, labelsOnly: false },
      {
        print: (line) => lines.push(line),
        historyPath,
        ledgerPath: join(dir, 'no-ledger.sqlite'),
        evalDir: dir,
        redactFn: identity,
        configuredFn: () => true,
        labelerRunner: async () => {
          runnerCalls += 1;
          return { ok: false, error: 'unused' };
        },
        loadConfigFn: async () => ({ policy: {}, claudeCommand: 'claude' }),
      }
    );
    assert.equal(code, 1);
    assert.equal(runnerCalls, 0);
    assert.ok(
      lines.includes(
        'typesafe judge-eval: the model catalogue lists no Opus model for the claude worker, so the labeler has no model; nothing was sent'
      ),
      lines.join('\n')
    );
  });

  it('a configured run scores typesafe, the ladder, the regex and the agy subsample', async () => {
    const dir = tempDir('je-run-');
    const catalogPath = writeClaudeCatalog({ live: ['fake-opus-9', 'opus'], source: 'x', probed: false });
    const historyPath = join(dir, 'conversation-history.jsonl');
    const outPath = join(dir, 'out', 'judge.jsonl');
    const labelsByText: Record<string, string> = {
      'please refactor the parser module today': 'code',
      'remind me to call the bank at four': 'general',
      'what should I cook for dinner tonight': 'general',
      'maybe we should talk about it later on': 'unclear',
    };
    writeFileSync(historyPath, Object.keys(labelsByText).map((text) => userLine({ text })).join('\n'), 'utf8');
    const purposes: string[] = [];
    const agyOptions: Array<{ model?: string; timeoutMs: number; command?: string }> = [];
    const lines: string[] = [];
    let code: number;
    try {
      code = await runJudgeEval(
        { limit: 150, agy: 3, dryRun: false, labelsOnly: false, outPath },
        {
          print: (line) => lines.push(line),
          historyPath,
          ledgerPath: join(dir, 'no-ledger.sqlite'),
          evalDir: dir,
          redactFn: identity,
          configuredFn: () => true,
          loadConfigFn: async () => ({ policy: { judge_model: 'm', judge_timeout_ms: 5 }, claudeCommand: 'claude' }),
          labelerRunner: async (prompt: string) => ({
            ok: true,
            stdout: labelerStdout(recordsOf(prompt).map((r) => ({ id: r.id, label: labelsByText[r.text], reason: 'fixture' }))),
          }),
          askFn: async (request: TypeSafeRequest, opts: { purpose: string }) => {
            purposes.push(opts.purpose);
            const text = (request.state as { request: string }).request;
            if (text.startsWith('please refactor')) return choiceResult('code', 0.97);
            if (text.startsWith('remind me')) return choiceResult('code', 0.6);
            return { ok: false, error: 'timeout', latencyMs: 4000, retries: 0 };
          },
          agyFn: async (text: string, options: { model?: string; timeoutMs: number; command?: string }) => {
            agyOptions.push(options);
            return text.startsWith('please refactor') ? 'code' : undefined;
          },
        }
      );
    } finally {
      rmSync(catalogPath, { force: true });
    }
    assert.equal(code, 0, lines.join('\n'));
    const expected = [
      'labels: code=1 general=2 unclear=1 label_error=0 cached=0 labeled_now=4 labeler_calls=1',
      'typesafe: band 0.95-1.00 n=1 agree=100%',
      'typesafe: band 0.90-0.95 n=0 agree=0%',
      'typesafe: band 0.80-0.90 n=0 agree=0%',
      'typesafe: band 0.70-0.80 n=0 agree=0%',
      'typesafe: band 0.50-0.70 n=1 agree=0%',
      'typesafe: band 0.00-0.50 n=0 agree=0%',
      'typesafe: scored=2 recommended_threshold=none target=90%',
      'typesafe: agree=50% (1/2) unavailable=1 label->judge code->code=1 code->general=0 general->code=1 general->general=0',
      'typesafe_ladder: agree=67% (2/3) label->judge code->code=1 code->general=0 general->code=1 general->general=1',
      'regex: agree=100% (3/3) label->judge code->code=1 code->general=0 general->code=0 general->general=2',
      'agy_subsample: rows=3 agy agree=100% unavailable=2 typesafe agree=50% regex agree=100%',
      `typesafe judge-eval: wrote ${outPath}`,
    ];
    assert.deepEqual(lines.slice(1), expected);
    assert.deepEqual(purposes, ['typesafe-judge-eval', 'typesafe-judge-eval', 'typesafe-judge-eval']);
    assert.deepEqual(agyOptions.map((o) => [o.model, o.timeoutMs]), [['m', 5], ['m', 5], ['m', 5]]);
    const out = readFileSync(outPath, 'utf8');
    const outLines = out.trim().split('\n');
    assert.equal(outLines.length, 3);
    for (const l of outLines) assert.match(String((JSON.parse(l) as { id: unknown }).id), /^r-[0-9a-f]{12}$/);
    for (const text of Object.keys(labelsByText)) assert.equal(out.includes(text), false);
    assert.equal(readFileSync(join(dir, 'judge-labels.jsonl'), 'utf8').trim().split('\n').length, 4);
  });
});

// Profiles phase-2 follow-up: the labeler child env carries this home's
// profile.cli_env. Site ordering: ABOVE the scrubbed labelerEnv base when env
// is omitted (profile beats ambient — can-fail vs the pre-fix
// `env ?? labelerEnv(process.env)`, which leaves the ambient value in place),
// BELOW a caller-supplied env (a wholesale env keeps its own values).
// A real `node` child prints the value; PA_HOME + ambient are restored in
// finally.
describe('createClaudeLabelerRunner: profile.cli_env in the labeler child env', () => {
  const echoEnvScript =
    'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(process.env.CLAUDE_CONFIG_DIR===undefined?"UNDEFINED":process.env.CLAUDE_CONFIG_DIR));';

  it('cli_env overrides ambient when env is omitted; a supplied env keeps its own value', async () => {
    const home = tempDir('je-profile-home-');
    const dir = join(home, 'cc');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(home, 'config.yaml'),
      `profile:\n  name: work\n  cli_env:\n    CLAUDE_CONFIG_DIR: ${JSON.stringify(dir)}\n`,
      'utf8'
    );

    const savedHome = process.env.PA_HOME;
    const savedAmbient = process.env.CLAUDE_CONFIG_DIR;
    process.env.PA_HOME = home;
    process.env.CLAUDE_CONFIG_DIR = '/ambient';
    try {
      const cwd = tempDir('je-labeler-cwd-');
      // (a) env omitted: base is labelerEnv(process.env) — ambient '/ambient'
      // survives the scrub, so only cli_env overriding it makes this green.
      const plain = createClaudeLabelerRunner(process.execPath, cwd, 20_000, ['-e', echoEnvScript]);
      const res = await plain('p');
      assert.deepEqual(res, { ok: true, stdout: dir });

      // (b) caller-supplied env (the site's wholesale base — glanceWriterEnv
      // shape) keeps its own CLAUDE_CONFIG_DIR; a key it omits is filled from
      // cli_env.
      const withEnv = createClaudeLabelerRunner(process.execPath, cwd, 20_000, ['-e', echoEnvScript], {
        CLAUDE_CONFIG_DIR: '/supplied',
        PATH: process.env.PATH,
      });
      const res2 = await withEnv('p');
      assert.deepEqual(res2, { ok: true, stdout: '/supplied' });
    } finally {
      if (savedHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = savedHome;
      if (savedAmbient === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedAmbient;
    }
  });

  // The cli_env fill is scrubbed through the labeler drop list: an
  // operator-authored TYPESAFE_API_KEY must never ride it, while an ordinary
  // key still fills a caller-supplied env. Ambient TYPESAFE_API_KEY is cleared
  // so cli_env is the only possible source — pre-fix, 'leaked-key' reached the
  // child in both arms.
  it('a drop-listed cli_env key never reaches the child in either arm; other cli_env keys still fill a supplied env', async () => {
    const home = tempDir('je-profile-drop-');
    const dir = join(home, 'cc');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(home, 'config.yaml'),
      `profile:\n  name: work\n  cli_env:\n    CLAUDE_CONFIG_DIR: ${JSON.stringify(dir)}\n    TYPESAFE_API_KEY: leaked-key\n    ANTHROPIC_BASE_URL: http://proxy\n`,
      'utf8'
    );
    const echoBoth =
      'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(JSON.stringify({ccd:process.env.CLAUDE_CONFIG_DIR??null,tsk:process.env.TYPESAFE_API_KEY??null,abu:process.env.ANTHROPIC_BASE_URL??null})));';
    const savedHome = process.env.PA_HOME;
    const savedKey = process.env.TYPESAFE_API_KEY;
    const savedBase = process.env.ANTHROPIC_BASE_URL;
    process.env.PA_HOME = home;
    delete process.env.TYPESAFE_API_KEY;
    delete process.env.ANTHROPIC_BASE_URL;
    try {
      const cwd = tempDir('je-labeler-cwd-');
      // (a) env omitted.
      const res = await createClaudeLabelerRunner(process.execPath, cwd, 20_000, ['-e', echoBoth])('p');
      assert.deepEqual(res, { ok: true, stdout: JSON.stringify({ ccd: dir, tsk: null, abu: null }) });
      // (b) env supplied: cli_env still fills the keys it lacks, still
      // filtered — the drop-listed ones never arrive.
      const res2 = await createClaudeLabelerRunner(process.execPath, cwd, 20_000, ['-e', echoBoth], {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
      })('p');
      assert.deepEqual(res2, { ok: true, stdout: JSON.stringify({ ccd: dir, tsk: null, abu: null }) });
    } finally {
      if (savedHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = savedHome;
      if (savedKey === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = savedKey;
      if (savedBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = savedBase;
    }
  });
});

// Catalogue-shape guard (2026-12-04 crash fix): `resolveAgyJudgeModel` used to
// call `entry.live.find(...)` unguarded, so a hand-edited model-catalog.json
// whose `workers.agy` lacked `live` (or had a non-array one, or was a bare
// string) threw at config load and every `pa typesafe eval` exited 1. The
// contract is "wrong shape ⇒ safe fallback, never throws": a wrong-shaped
// entry reads as no entry (undefined). Each case writes a top-level-VALID
// catalogue (version 1 + generatedAt, per readModelCatalogFile) into
// test-env-guard's temp PA_HOME and wrong-shapes only the agy entry. Can-fail:
// pre-fix, cases 3-5 throw TypeError instead of returning undefined, and case
// 7 reads the operator's real ~/.pa file if one exists.
describe('resolveAgyJudgeModel (catalogue shapes, 2026-12-04)', () => {
  const catalogPath = join(process.env.PA_HOME!, 'model-catalog.json');

  function writeCatalog(agyEntry: unknown): void {
    mkdirSync(process.env.PA_HOME!, { recursive: true });
    writeFileSync(
      catalogPath,
      JSON.stringify({ version: 1, generatedAt: '2026-12-04T00:00:00.000Z', workers: { agy: agyEntry } }),
      'utf8'
    );
  }

  afterEach(() => {
    rmSync(catalogPath, { force: true });
  });

  it('prefers the -low live variant', () => {
    writeCatalog({ live: ['gemini-9-pro-high', 'gemini-9-pro-low'] });
    assert.equal(resolveAgyJudgeModel(), 'gemini-9-pro-low');
  });

  it('no -low variant takes the cheapest tier of the same family', () => {
    writeCatalog({ live: ['gemini-9-pro-high', 'gemini-9-pro-medium'] });
    // Can-fail: the pre-F1 code fell back to the catalogue default, live[0].
    assert.equal(resolveAgyJudgeModel(), 'gemini-9-pro-medium');
  });

  it('the cheapest tier wins regardless of file order', () => {
    writeCatalog({ live: ['gemini-9-pro-xhigh', 'gemini-9-pro-low', 'gemini-9-pro-high'] });
    assert.equal(resolveAgyJudgeModel(), 'gemini-9-pro-low');
  });

  it('the default names the family, not the tier — the cheapest tier of that family is taken', () => {
    writeCatalog({ live: ['gemini-9-pro-high', 'gemini-9-pro-medium'], default: 'gemini-9-pro-high' });
    assert.equal(resolveAgyJudgeModel(), 'gemini-9-pro-medium');
  });

  it('two families with no default yield undefined', () => {
    writeCatalog({ live: ['gemini-9-pro-low', 'gemini-9-flash-low'] });
    assert.equal(resolveAgyJudgeModel(), undefined);
  });

  it('with several families the default picks the family whose cheapest tier is taken', () => {
    writeCatalog({ live: ['gemini-9-pro-low', 'gemini-9-flash-low'], default: 'gemini-9-flash-high' });
    assert.equal(resolveAgyJudgeModel(), 'gemini-9-flash-low');
  });

  it('ids without a ladder tier take no part', () => {
    writeCatalog({ live: ['gemini-9-pro-minimal', 'gemini-9-pro'] });
    assert.equal(resolveAgyJudgeModel(), undefined);
  });

  it('the effort ladder is the tier vocabulary, cheapest first', () => {
    assert.deepEqual([...AGY_EFFORT_LADDER], ['low', 'medium', 'high', 'xhigh']);
  });

  it('entry without a live key reads as no entry', () => {
    writeCatalog({ default: 'gemini-9-pro-high' });
    assert.equal(resolveAgyJudgeModel(), undefined);
  });

  it('entry is a bare string reads as no entry', () => {
    writeCatalog('oops');
    assert.equal(resolveAgyJudgeModel(), undefined);
  });

  it('live is a non-array string reads as no entry', () => {
    writeCatalog({ live: 'gemini-9-pro-low' });
    assert.equal(resolveAgyJudgeModel(), undefined);
  });

  it('empty live array reads as no entry', () => {
    writeCatalog({ live: [] });
    assert.equal(resolveAgyJudgeModel(), undefined);
  });

  it('no catalogue file at all reads as no entry', () => {
    rmSync(catalogPath, { force: true });
    assert.equal(resolveAgyJudgeModel(), undefined);
  });
});

// Brief F1 (2026-12-04): the labeler model comes from the catalogue ONLY —
// the claude worker's live Opus-tier id (aliasTargets.opus when live), else
// the bare `opus` alias when the catalogue lists it live and names no target,
// else undefined (the eval refuses to label). Fake ids only; each case writes
// a top-level-VALID catalogue into test-env-guard's temp PA_HOME.
describe('resolveLabelerModel (catalogue, 2026-12-04)', () => {
  const catalogPath = join(process.env.PA_HOME!, 'model-catalog.json');

  function writeCatalog(claudeEntry: unknown): void {
    mkdirSync(process.env.PA_HOME!, { recursive: true });
    writeFileSync(
      catalogPath,
      JSON.stringify({ version: 1, generatedAt: '2026-12-04T00:00:00.000Z', workers: { claude: claudeEntry } }),
      'utf8'
    );
  }

  afterEach(() => {
    rmSync(catalogPath, { force: true });
  });

  it('the live opus target wins', () => {
    writeCatalog({ live: ['fake-opus-9', 'fake-sonnet-9', 'opus'], source: 'x', probed: false, aliasTargets: { opus: ['fake-opus-9'] } });
    assert.equal(resolveLabelerModel(), 'fake-opus-9');
  });

  it('the bare alias listed live with no target is accepted', () => {
    writeCatalog({ live: ['fake-sonnet-9', 'opus'], source: 'x', probed: false });
    assert.equal(resolveLabelerModel(), 'opus');
  });

  it('a non-live target and a non-live alias yield undefined', () => {
    writeCatalog({ live: ['fake-sonnet-9'], source: 'x', probed: false, aliasTargets: { opus: ['fake-opus-9'] } });
    assert.equal(resolveLabelerModel(), undefined);
  });

  it('a string entry reads as no entry', () => {
    writeCatalog('oops');
    assert.equal(resolveLabelerModel(), undefined);
  });

  it('a non-array live reads as no entry', () => {
    writeCatalog({ live: 'fake-opus-9' });
    assert.equal(resolveLabelerModel(), undefined);
  });

  it('no catalogue file yields undefined', () => {
    rmSync(catalogPath, { force: true });
    assert.equal(resolveLabelerModel(), undefined);
  });
});
