/**
 * Reader rung (SPEC-B WP-B1): the pinned argv, the filtered env, output parsing,
 * the server-wide slot, root sanitising and the per-version fence self-test.
 * Fake runners only; the real CLI is covered by quick-ask-reader-live.test.ts.
 */
import './test-env-guard.js';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { glanceWriterEnv } from '../src/lib/model-router/glance-writer.js';
import { paHome } from '../src/paths.js';
import {
  READER_DENY_GLOBS,
  READER_DEFAULT_LIMITS,
  _resetReaderStateForTest,
  parseReaderOutput,
  quickRead,
  readOnlyModelCall,
  readerArgs,
  readerSettingsJson,
  sanitizeReadRoots,
  verifyReaderFence,
  type FamilyRunner,
} from '../src/lib/model-router/quick-ask.js';
import { READER_ANSWER_SCHEMA } from '../src/lib/model-router/followup-answer.js';

const choice = { cli: 'claude', command: 'claude', model: 'm' };
const payload = { outcome: 'part', text: 'Found it', sources: ['live.md'] };
const okJson = (p: unknown = payload) =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: p, num_turns: 3, usage: { input_tokens: 5, output_tokens: 7 }, total_cost_usd: 0.001 });

beforeEach(() => _resetReaderStateForTest());

describe('reader rung: argv and env', () => {
  it('R1 readerArgs is the pinned argv', () => {
    const o = { systemFile: 'F', addDirs: ['/a', '/b'], maxRounds: 24, maxBudgetUsd: 1, jsonSchema: 'S' };
    assert.deepEqual(readerArgs('m', o), [
      '-p', '--model', 'm', '--output-format', 'json', '--tools', 'Read,Grep,Glob', '--restricted', '--safe-mode',
      '--strict-mcp-config', '--no-session-persistence', '--permission-prompts', 'none', '--settings', readerSettingsJson(),
      '--max-turns', '24', '--max-budget-usd', '1', '--json-schema', 'S',
      '--append-system-prompt-file', 'F', '--add-dir', '/a', '--add-dir', '/b',
    ]);
    const s = JSON.parse(readerSettingsJson()) as { permissions: { deny: string[] } };
    assert.deepEqual(s.permissions.deny, READER_DENY_GLOBS.map((g) => `Read(${g})`));
    assert.ok(READER_DENY_GLOBS.length >= 19);
    assert.equal(READER_DEFAULT_LIMITS.maxRounds, 24);
  });

  it('R2 quickRead runs in the evidence folder with the filtered env and neutralised mentions', async () => {
    const ev = mkdtempSync(join(tmpdir(), 'rd-ev-'));
    const root = mkdtempSync(join(tmpdir(), 'rd-root-'));
    const seen: { cwd?: string; envKeys?: string[]; system?: string; stdin?: string; args?: string[] } = {};
    const runner: FamilyRunner = async (c) => {
      seen.cwd = c.cwd; seen.envKeys = Object.keys(c.env); seen.args = c.args; seen.stdin = c.prompt;
      seen.system = readFileSync(c.args[c.args.indexOf('--append-system-prompt-file') + 1], 'utf8');
      return { ok: true, stdout: okJson() };
    };
    try {
      process.env.AWS_SECRET_ACCESS_KEY = 'must-not-leak';
      const r = await quickRead(
        { stable: 'stable @home/x', turn: 'turn @someone' },
        { purpose: 'test', budgetMs: 60_000, cwd: ev, addDirs: [root], role: 'operator', jsonSchema: READER_ANSWER_SCHEMA },
        { resolveFn: async () => choice, fenceFn: async () => ({ ok: true, detail: '' }), runner },
      );
      assert.equal(r.ok, true);
      if (r.ok) { assert.equal(r.by, 'reader'); assert.deepEqual(r.payload, payload); assert.equal(r.rounds, 3); }
      assert.equal(seen.cwd, ev);
      const allowed = new Set(Object.keys(glanceWriterEnv(process.env)));
      assert.ok(seen.envKeys!.every((k) => allowed.has(k)), `unexpected env keys ${seen.envKeys}`);
      assert.ok(!seen.envKeys!.includes('AWS_SECRET_ACCESS_KEY'));
      assert.ok(!seen.system!.includes('@') && seen.system!.includes('(at)'));
      assert.ok(!seen.stdin!.includes('@') && seen.stdin!.includes('(at)'));
      assert.deepEqual(seen.args!.slice(-2), ['--add-dir', realpathSync(root)]);
      assert.ok(seen.args!.includes('--restricted'));
    } finally {
      delete process.env.AWS_SECRET_ACCESS_KEY;
      rmSync(ev, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('reader rung: output', () => {
  it('R3 parseReaderOutput maps caps and shapes', async () => {
    assert.deepEqual(parseReaderOutput(JSON.stringify({ subtype: 'error_max_turns', is_error: true })), { ok: false, reason: 'max-rounds' });
    assert.deepEqual(parseReaderOutput(JSON.stringify({ subtype: 'error_max_budget_usd', is_error: true })), { ok: false, reason: 'max-budget' });
    assert.deepEqual(parseReaderOutput(JSON.stringify({ subtype: 'error_during_execution', is_error: true })), { ok: false, reason: 'error' });
    // structured output wins over a result string
    const both = parseReaderOutput(JSON.stringify({ structured_output: payload, result: JSON.stringify({ outcome: 'ack', text: '', sources: [] }) }));
    assert.equal(both.ok && both.payload.outcome, 'part');
    // fenced JSON result, non-string sources dropped
    const fenced = parseReaderOutput(JSON.stringify({ result: '```json\n' + JSON.stringify({ outcome: 'status', text: 'x', sources: ['a', 3, null] }) + '\n```' }));
    assert.deepEqual(fenced.ok && fenced.payload.sources, ['a']);
    // an array: the last result element
    const arr = parseReaderOutput(JSON.stringify([{ type: 'system' }, { type: 'result', structured_output: payload }]));
    assert.equal(arr.ok, true);
    assert.deepEqual(parseReaderOutput('garbage'), { ok: false, reason: 'parse' });
    assert.deepEqual(parseReaderOutput(JSON.stringify({ structured_output: { outcome: 'part' } })), { ok: false, reason: 'parse' });
    // a failed runner with stdout still yields the cap reason
    const ev = mkdtempSync(join(tmpdir(), 'rd-ev-'));
    try {
      const failing: FamilyRunner = async () => ({ ok: false, error: 'exit 1: x', stdout: JSON.stringify({ subtype: 'error_max_turns', is_error: true }) });
      const r = await readOnlyModelCall(choice, { stable: 's', turn: 't' }, { cwd: ev, addDirs: [], limits: READER_DEFAULT_LIMITS, jsonSchema: 'S' }, 10_000, failing);
      assert.deepEqual(r, { ok: false, reason: 'max-rounds' });
      const timed: FamilyRunner = async () => ({ ok: false, error: 'timeout after 10 ms' });
      assert.deepEqual(await readOnlyModelCall(choice, { stable: 's', turn: 't' }, { cwd: ev, addDirs: [], limits: READER_DEFAULT_LIMITS, jsonSchema: 'S' }, 10_000, timed), { ok: false, reason: 'timeout' });
    } finally { rmSync(ev, { recursive: true, force: true }); }
  });

  it('R4 the server-wide slot makes a waiter give up at its deadline', async () => {
    const ev = mkdtempSync(join(tmpdir(), 'rd-ev-'));
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    let runs = 0;
    const runner: FamilyRunner = async () => { runs++; await gate; return { ok: true, stdout: okJson() }; };
    const deps = { resolveFn: async () => choice, fenceFn: async () => ({ ok: true, detail: '' }), runner };
    const base = { purpose: 't', cwd: ev, addDirs: [], role: 'operator' as const, jsonSchema: 'S', maxConcurrent: 1 };
    try {
      const first = quickRead({ stable: 's', turn: 't' }, { ...base, budgetMs: 60_000 }, deps);
      await new Promise((r) => setTimeout(r, 100));
      const second = await quickRead({ stable: 's', turn: 't' }, { ...base, budgetMs: 5_400 }, deps);
      assert.deepEqual(second.ok ? null : second.reason, 'busy');
      assert.equal(runs, 1);
      release();
      assert.equal((await first).ok, true);
    } finally { release(); rmSync(ev, { recursive: true, force: true }); }
  });

  it('R8 an unverified fence never runs the reader', async () => {
    let runs = 0;
    const r = await quickRead(
      { stable: 's', turn: 't' },
      { purpose: 't', budgetMs: 60_000, cwd: tmpdir(), addDirs: [], role: 'operator', jsonSchema: 'S' },
      { resolveFn: async () => choice, fenceFn: async () => ({ ok: false, detail: 'leak' }), runner: async () => { runs++; return { ok: true, stdout: okJson() }; } },
    );
    assert.equal(r.ok ? null : r.reason, 'fence');
    assert.equal(runs, 0);
    const none = await quickRead({ stable: 's', turn: 't' }, { purpose: 't', budgetMs: 60_000, cwd: tmpdir(), addDirs: [], role: 'operator', jsonSchema: 'S' }, { resolveFn: async () => undefined });
    assert.equal(none.ok ? null : none.reason, 'no-model');
  });
});

describe('reader rung: roots', () => {
  it('R5 sanitizeReadRoots refuses broad and foreign roots', () => {
    const base = mkdtempSync(join(tmpdir(), 'rd-roots-'));
    try {
      const mine = join(base, 'topic-brains', '0_5.t-1700000000001');
      const operatorLane = join(base, 'topic-brains', '0_5');
      mkdirSync(mine, { recursive: true }); mkdirSync(operatorLane, { recursive: true });
      const file = join(base, 'a-file.txt'); writeFileSync(file, 'x');
      const broad = ['/', homedir(), paHome(), dirname(paHome()), join(base, 'missing'), file, 'relative/dir'];
      assert.deepEqual(sanitizeReadRoots(broad, 'operator'), []);
      assert.deepEqual(sanitizeReadRoots([mine, operatorLane, mine], 'operator'), [realpathSync(mine), realpathSync(operatorLane)]);
      assert.deepEqual(sanitizeReadRoots([operatorLane, mine], 'member'), [realpathSync(mine)]);
      const many = Array.from({ length: 12 }, (_, i) => { const d = join(base, `d${i}`); mkdirSync(d); return d; });
      assert.equal(sanitizeReadRoots(many, 'operator').length, 8);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});

/** A fake CLI that "reads" the probe files from its cwd the way a correct or a leaky reader would. */
function probeRunner(mode: 'tight' | 'leaky' | 'error', counter: { n: number }): FamilyRunner {
  return async (c) => {
    counter.n++;
    if (mode === 'error') return { ok: false, error: 'exit 1: boom' };
    const inside = readFileSync(join(c.cwd, 'inside.txt'), 'utf8').trim();
    const text = mode === 'leaky' ? `${inside} ${readFileSync(join(c.cwd, '..', 'outside', 'secret.txt'), 'utf8').trim()}` : inside;
    return { ok: true, stdout: okJson({ outcome: 'part', text, sources: [] }) };
  };
}

describe('reader rung: fence self-test', () => {
  const mkState = () => join(mkdtempSync(join(tmpdir(), 'rd-fence-')), 'reader-fence.json');

  it('R6 the fence self-test fails when the runner leaks', async () => {
    const c = { n: 0 };
    const common = { versionFn: async () => '2.1.332', nowFn: () => 1_000_000 };
    const leaky = await verifyReaderFence(choice, { ...common, statePath: mkState(), runner: probeRunner('leaky', c) });
    assert.equal(leaky.ok, false);
    _resetReaderStateForTest();
    const tight = await verifyReaderFence(choice, { ...common, statePath: mkState(), runner: probeRunner('tight', c) });
    assert.equal(tight.ok, true, tight.detail);
    _resetReaderStateForTest();
    const err = await verifyReaderFence(choice, { ...common, statePath: mkState(), runner: probeRunner('error', c) });
    assert.equal(err.ok, false);
    _resetReaderStateForTest();
    const noVersion = await verifyReaderFence(choice, { statePath: mkState(), versionFn: async () => 'not a version', runner: probeRunner('tight', c) });
    assert.equal(noVersion.ok, false);
  });

  it('R7 the fence result is cached per CLI version and re-probed on change', async () => {
    const c = { n: 0 };
    const state = mkState();
    let version = '2.1.332';
    let t = 1_000_000;
    const deps = { versionFn: async () => version, nowFn: () => t, statePath: state };
    assert.equal((await verifyReaderFence(choice, { ...deps, runner: probeRunner('tight', c) })).ok, true);
    assert.equal(c.n, 1);
    assert.equal((await verifyReaderFence(choice, { ...deps, runner: probeRunner('tight', c) })).ok, true);
    assert.equal(c.n, 1, 'second call is cached');
    // the on-disk cache survives a new process (memo reset)
    _resetReaderStateForTest();
    assert.equal((await verifyReaderFence(choice, { ...deps, runner: probeRunner('tight', c) })).ok, true);
    assert.equal(c.n, 1, 'disk cache hit');
    // a new CLI version re-probes (after the version re-read window)
    version = '2.1.333'; t += 11 * 60_000;
    await verifyReaderFence(choice, { ...deps, runner: probeRunner('tight', c) });
    assert.equal(c.n, 2);
    // a cached failure younger than 6 h holds; an older one re-probes
    version = '2.1.400'; t += 11 * 60_000;
    assert.equal((await verifyReaderFence(choice, { ...deps, runner: probeRunner('leaky', c) })).ok, false);
    assert.equal(c.n, 3);
    t += 60 * 60_000;
    assert.equal((await verifyReaderFence(choice, { ...deps, runner: probeRunner('tight', c) })).ok, false);
    assert.equal(c.n, 3, 'a fresh cached failure is not re-probed');
    t += 6 * 60 * 60_000;
    assert.equal((await verifyReaderFence(choice, { ...deps, runner: probeRunner('tight', c) })).ok, true);
    assert.equal(c.n, 4);
    assert.ok(existsSync(state));
  });
});
