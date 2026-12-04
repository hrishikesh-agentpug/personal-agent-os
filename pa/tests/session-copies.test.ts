import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import {
  RUN_COPY_MAX_BYTES,
  SESSION_COPY_RETENTION_MS,
  appendSessionCopy,
  findSessionCopy,
  sessionCopyPath,
} from '../src/lib/session-copies.js';
import { cleanupExpiredSessionCopies, sessionCopiesGcJob } from '../src/lib/maintenance/jobs/session-copies-gc.js';
import { digestSessionSince, paCopyPath, readPaCopy, readReferencedSession, readSessionHistory } from '../src/lib/session-history.js';
import { executeWorker } from '../src/workers.js';
import type { WorkerConfig } from '../src/types.js';

// pa's own copy of each CLI session (2026-11-16, follow-ups v2 r9): one file
// per session, the prompt + output of every run appended at its end, kept 2
// days past the session's last activity.

describe('session copies: write', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pa-copies-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('one file per session: each run appends its header, the prompt and its output; secrets are redacted', async () => {
    const tee1 = join(dir, 'run1.out');
    writeFileSync(tee1, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Step one.' }] } })}\n`);
    const copies = join(dir, 'copies');
    const p = await appendSessionCopy({
      worker: 'claude', sessionId: 's-1111', runId: 'r1', prompt: 'lane boilerplate\n\n## Your turn\nmigrate it with key sk-ant-test-00000',
      teePath: tee1, startedAt: '2026-11-16T10:00:00Z', endedAt: '2026-11-16T10:05:00Z', outcome: 'ok', dir: copies,
    });
    assert.equal(p, join(copies, 'claude--s-1111.jsonl'));
    const tee2 = join(dir, 'run2.out');
    writeFileSync(tee2, 'plain text step two\n');
    await appendSessionCopy({ worker: 'claude', sessionId: 's-1111', runId: 'r2', prompt: '## Your turn\nnow the invoices', teePath: tee2, startedAt: '2026-11-16T11:00:00Z', endedAt: '2026-11-16T11:02:00Z', outcome: 'ok', dir: copies });
    const lines = readFileSync(p!, 'utf8').trim().split('\n');
    assert.equal(lines.filter((l) => l.includes('"pa_copy":"run"')).length, 2);
    assert.match(lines[0], /"tee":"run1.out"/);
    assert.doesNotMatch(lines.join('\n'), /AAAAAAAAAAAAAAAAAAAA/, 'redacted');
    assert.equal(findSessionCopy('s-1111', copies), p);
    assert.equal(sessionCopyPath('claude', '../etc/passwd', copies), undefined, 'never an unsafe name');
    assert.equal(await appendSessionCopy({ worker: 'claude', sessionId: '../x', runId: 'r', prompt: 'p', startedAt: 'a', endedAt: 'b', outcome: 'ok', dir: copies }), undefined);
  });

  it('a failover hop copies only its own output from the dispatch\'s shared tee file', async () => {
    const tee = join(dir, 'shared.out');
    writeFileSync(tee, 'hop one (codex) said this\n');
    const offset = readFileSync(tee).length;
    writeFileSync(tee, 'hop one (codex) said this\nhop two (claude) said this\n');
    const p = await appendSessionCopy({ worker: 'claude', sessionId: 's-5555', runId: 'r', prompt: 'p', teePath: tee, teeOffset: offset, startedAt: 'a', endedAt: 'b', outcome: 'ok', dir });
    const text = readFileSync(p!, 'utf8');
    assert.match(text, /hop two \(claude\)/);
    assert.doesNotMatch(text, /hop one/, 'never another hop\'s output');
    assert.doesNotMatch(text, /"pa_copy":"truncated"/, 'the offset is not a truncation');
  });

  it('a huge run keeps its newest part and says how much was dropped', async () => {
    const tee = join(dir, 'big.out');
    writeFileSync(tee, Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n') + '\n');
    const p = await appendSessionCopy({ worker: 'agy', sessionId: 'g-2222', runId: 'r', prompt: 'p', teePath: tee, startedAt: 'a', endedAt: 'b', outcome: 'ok', dir, maxRunBytes: 1000 });
    const text = readFileSync(p!, 'utf8');
    assert.match(text, /"pa_copy":"truncated","dropped_bytes":\d+/);
    assert.match(text, /line 199 /);
    assert.doesNotMatch(text, /line 0 /);
    assert.ok(RUN_COPY_MAX_BYTES >= 1024 * 1024);
  });
});

describe('session copies: read (the second source, after the CLI\'s own file)', () => {
  let dir: string;
  let copies: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pa-copies-read-')); copies = join(dir, 'copies'); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('an agy session whose 24 h run log is gone is still read from pa\'s copy; "since" selects whole runs', async () => {
    const mk = (n: number, text: string) => {
      const tee = join(dir, `agy-${n}.out`);
      writeFileSync(tee, [
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'run_command', tool_info: { parameters: { CommandLine: `make step${n}` } } } }),
        JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } }),
      ].join('\n') + '\n');
      return tee;
    };
    await appendSessionCopy({ worker: 'agy', sessionId: 'g-3333', runId: 'r1', prompt: '## Your turn\nfirst', teePath: mk(1, 'First run done.'), startedAt: '2026-11-15T09:00:00Z', endedAt: '2026-11-15T09:10:00Z', outcome: 'ok', dir: copies });
    await appendSessionCopy({ worker: 'agy', sessionId: 'g-3333', runId: 'r2', prompt: '## Your turn\nsecond', teePath: mk(2, 'Second run done.'), startedAt: '2026-11-16T09:00:00Z', endedAt: '2026-11-16T09:10:00Z', outcome: 'ok', dir: copies });
    rmSync(join(dir, 'agy-1.out'));
    rmSync(join(dir, 'agy-2.out'));
    const opts = { homeDir: dir, copiesDir: copies, tracesPath: join(dir, 'none.jsonl'), teeDir: join(dir, 'none') };
    const read = readSessionHistory({ worker: 'agy', session_id: 'g-3333' }, opts)!;
    assert.equal(read.source, 'output-log');
    assert.equal(read.path, join(copies, 'agy--g-3333.jsonl'));
    assert.deepEqual(read.events.map((e) => `${e.kind}: ${e.text}`), [
      'user: first', 'ran: make step1', 'said: First run done.',
      'user: second', 'ran: make step2', 'said: Second run done.',
    ]);
    const since = digestSessionSince({ worker: 'agy', session_id: 'g-3333', started_at: '2026-11-15T09:00:00Z' }, '2026-11-15T12:00:00Z', opts)!;
    assert.equal(since.sinceApplied, true);
    assert.doesNotMatch(since.text, /step1|First run/);
    assert.match(since.text, /was asked: second[\s\S]*ran: make step2/);
    assert.equal(paCopyPath({ worker: 'agy', session_id: 'g-3333' }, opts), join(copies, 'agy--g-3333.jsonl'));
    const named = readReferencedSession({ id: 'g-3333' }, opts);
    assert.deepEqual([named.worker, named.source], ['agy', 'output-log'], 'a session named by id alone: its CLI comes from the copy');
  });

  it('the run still going (its log newer than the copy) is added after the copy; an already-copied log is not repeated', async () => {
    const old = join(dir, 'old.out');
    writeFileSync(old, 'earlier run output\n');
    await appendSessionCopy({ worker: 'codex', sessionId: 'c-4444', runId: 'r1', prompt: 'p1', teePath: old, startedAt: 'a', endedAt: 'b', outcome: 'ok', dir: copies });
    const copy = join(copies, 'codex--c-4444.jsonl');
    const past = new Date(Date.now() - 60_000);
    utimesSync(old, past, past);
    assert.deepEqual(readPaCopy('c-4444', old, { copiesDir: copies })!.events.filter((e) => e.text.includes('earlier')).length, 1, 'not twice');
    const live = join(dir, 'live.out');
    writeFileSync(live, 'the live run is here\n');
    const future = new Date(Date.now() + 60_000);
    utimesSync(live, future, future);
    const both = readPaCopy('c-4444', live, { copiesDir: copies })!;
    assert.equal(both.path, copy);
    assert.match(both.events.map((e) => e.text).join(' | '), /earlier run output.*the live run is here/);
  });
});

describe('session copies: retention (2 days since last active)', () => {
  it('deletes only copies not appended to for 2 days, and only files of its own shape', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pa-copies-gc-'));
    try {
      const now = Date.now();
      const stale = join(root, 'claude--s-old1.jsonl');
      const fresh = join(root, 'claude--s-new1.jsonl');
      const stranger = join(root, 'notes.txt');
      for (const f of [stale, fresh, stranger]) writeFileSync(f, 'x');
      const threeDays = new Date(now - 3 * 24 * 3600_000);
      utimesSync(stale, threeDays, threeDays);
      utimesSync(stranger, threeDays, threeDays);
      const oneDay = new Date(now - 24 * 3600_000);
      utimesSync(fresh, oneDay, oneDay);
      assert.equal(await cleanupExpiredSessionCopies(now - SESSION_COPY_RETENTION_MS, root), 1);
      assert.deepEqual([existsSync(stale), existsSync(fresh), existsSync(stranger)], [false, true, true]);
      assert.equal(SESSION_COPY_RETENTION_MS, 2 * 24 * 3600_000);
      assert.equal(sessionCopiesGcJob.targets[0].maxAgeMs, SESSION_COPY_RETENTION_MS);
      assert.equal(sessionCopiesGcJob.destructive, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('session copies: written by the real executeWorker at the end of a run', () => {
  let tempDir: string;
  let scriptDir: string;
  beforeEach(async () => {
    tempDir = await createTempPaHome();
    await createTempSecrets(tempDir, '');
    scriptDir = mkdtempSync(join(tmpdir(), 'pa-copies-exec-'));
  });
  afterEach(async () => {
    await cleanup(tempDir);
    rmSync(scriptDir, { recursive: true, force: true });
  });

  it('a kilo run (session id on its stream) lands in <PA_HOME>/session-copies/kilo--<id>.jsonl with the prompt and the stream', async () => {
    const sid = 'ses_copytest1234';
    const script = join(scriptDir, 'kilo.mjs');
    writeFileSync(script, `process.stdout.write(${JSON.stringify([
      { type: 'tool_use', sessionID: sid, part: { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'make copy' } } } },
      { type: 'text', sessionID: sid, part: { type: 'text', text: 'COPY-REPLY' } },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n')});\n`, 'utf8');
    const worker = {
      name: 'kilo', command: `"${process.execPath}"`, args: [script, 'run', '--format', 'json', '{prompt}'],
      check: 'echo ok', rate_limit_patterns: [], priority: 9, input_mode: 'arg', check_timeout: 5, output_format: 'stream-json',
    } as unknown as WorkerConfig;
    const result = await executeWorker(worker, '## Your turn\nplease copy me', { timeout: 15, contextId: 'copy-ctx-1' });
    assert.equal(result.sessionId, sid);
    const copy = join(tempDir, 'session-copies', `kilo--${sid}.jsonl`);
    for (let i = 0; i < 100 && !existsSync(copy); i++) await new Promise((r) => setTimeout(r, 20));
    const text = readFileSync(copy, 'utf8');
    assert.match(text, /"pa_copy":"run".*"tee":"copy-ctx-1.out"/);
    assert.match(text, /"pa_copy":"prompt".*please copy me/);
    assert.match(text, /COPY-REPLY/);
    const read = readSessionHistory({ worker: 'kilo', session_id: sid })!;
    assert.equal(read.source, 'output-log');
    assert.match(read.events.map((e) => `${e.kind}: ${e.text}`).join('\n'), /was asked|user: please copy me[\s\S]*ran: make copy[\s\S]*said: COPY-REPLY/);
  });
});
