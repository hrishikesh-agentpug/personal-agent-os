import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, realpath, appendFile, utimes } from 'fs/promises';
import { existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn } from 'node:child_process';
import { cleanup } from './helpers.js';
import { sessionBusAddress } from '../src/lib/bus-queue.js';

// Hook-level proof of the bus wake (SPEC P2, scenarios 1-3): the REAL hook
// scripts, spawned with stdin payloads and a fresh temp PA_HOME. Wake
// assertions check exit code AND the exact first notice line, because
// `python <missing file>` also exits 2.

const HOOKS = join(__dirname, '..', '..', 'scripts', 'hooks');
const WATCH = join(HOOKS, 'bus-watch-claude.py');
const INJECT = join(HOOKS, 'bus-inject-claude.py');
const SESSION_START = join(HOOKS, 'bus-session-start.py');
const PYTHON = process.env.PA_TEST_PYTHON || 'python';

interface HookResult { code: number; stdout: string; stderr: string }

function runHook(script: string, paHome: string, payload: Record<string, unknown>, extraEnv: Record<string, string> = {}): Promise<HookResult> {
  return new Promise((resolve) => {
    const env: Record<string, string | undefined> = { ...process.env, PA_HOME: paHome };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    for (const k of ['PA_WORKER', 'PA_WORKER_DISPATCH_ID', 'PA_WORKER_RESOURCE', 'PA_BUS_SESSION', 'PA_BUS_ADDRESS',
      'PA_HOOK_EVENT', 'OPENCODE', 'OPENCODE_PID', 'ANTIGRAVITY_AGENT', 'CHISEL_SESSION_DB', 'CODEX_CLI_PATH',
      'GEMINI_SESSION_ID', 'GEMINI_CLI_PATH', 'GEMINI_PROJECT_DIR', 'CLAUDE_PROJECT_DIR',
      'KGCLAUDE_SESSION', 'KGCLAUDE_FAMILY', 'CLAUDECODE']) {
      delete env[k];
    }
    // Claude Code sets CLAUDECODE for every hook it spawns; the SessionStart
    // provider detection needs it to register as `claude`.
    env.CLAUDECODE = '1';
    Object.assign(env, extraEnv);
    const child = spawn(PYTHON, [script], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    // Python's text-mode stdio writes CRLF on Windows; the notice text itself is what is asserted.
    child.on('close', (code) => resolve({ code: code ?? -1, stdout: stdout.replace(/\r\n/g, '\n'), stderr: stderr.replace(/\r\n/g, '\n') }));
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: stderr + String(err) }));
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

const sanitize = (a: string) => a.replace(/:/g, '+');

describe('bus wake hooks (SPEC P2) — real spawned scripts', () => {
  let paHome: string;
  let scratch: string;
  let repo: string;
  let addr: string;
  let queueFile: string;
  const SESSION = 'sess-wake-1';
  const BODY = 'TOP-SECRET-BODY-TEXT-do-not-leak';

  const envelope = (id: string, extra: Record<string, unknown> = {}) => ({
    id, from: 'devin@elsewhere#1', to: addr, ts: '2026-11-30T08:00:00.000Z', hops: 0, body: BODY, hash: 'h', ...extra,
  });
  const seed = async (...envs: Array<Record<string, unknown>>) => {
    await mkdir(join(paHome, 'queues'), { recursive: true });
    await appendFile(queueFile, envs.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  };
  const watchPayload = (filePath = queueFile) => ({
    hook_event_name: 'FileChanged', session_id: SESSION, cwd: repo, file_path: filePath, event: 'change',
  });
  const readCursor = async () => JSON.parse(await readFile(join(paHome, 'queues', `${sanitize(addr)}.cursor.json`), 'utf8'));

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'pa-buswake-'));
    paHome = join(scratch, 'home');
    await mkdir(paHome, { recursive: true });
    repo = join(scratch, 'Wake Repo');
    await mkdir(join(repo, '.git'), { recursive: true });
    addr = sessionBusAddress('claude@wake-repo', SESSION);
    queueFile = join(paHome, 'queues', `${sanitize(addr)}.jsonl`);
  });
  afterEach(async () => { await cleanup(scratch); });

  it('(a) FileChanged on the own queue with unseen mail wakes: exit 2, exact notice, no body, id notified', async () => {
    await seed(envelope('bus-aaaaaaaaaaaa'));
    const res = await runHook(WATCH, paHome, watchPayload());
    assert.equal(res.code, 2, res.stderr);
    const lines = res.stderr.split('\n');
    assert.equal(lines[0], `[pa bus] 1 new message(s) for ${addr}. Read them with: pa bus inbox ${addr}`);
    assert.equal(lines[1], '- bus-aaaaaaaaaaaa from devin@elsewhere#1 at 2026-11-30T08:00:00.000Z');
    assert.ok(res.stderr.includes('untrusted'), 'untrusted-text line present');
    assert.ok(!res.stderr.includes(BODY) && !res.stdout.includes(BODY), 'notice never carries a body');
    assert.deepEqual((await readCursor()).notified, ['bus-aaaaaaaaaaaa']);
  });

  it('wave: a wake on a cursor-less address leaves a cursor the TS side reads, so the ladder sees the id as notified', async () => {
    await seed(envelope('bus-acacacacacac'));
    const res = await runHook(WATCH, paHome, watchPayload());
    assert.equal(res.code, 2, res.stderr);
    const saved = process.env.PA_HOME;
    process.env.PA_HOME = paHome;
    try {
      const bq: any = await import('../src/lib/bus-queue.js');
      const cur = await bq.readBusCursor(addr);
      assert.ok(cur, 'readBusCursor must not read the wake-written cursor as absent');
      assert.deepEqual(cur.notified, ['bus-acacacacacac']);
      assert.deepEqual(await bq.unnotifiedBusMessages(addr), []);
    } finally {
      if (saved === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = saved;
    }
  });

  it('(b) the same payload again is silent: exit 0, no output', async () => {
    await seed(envelope('bus-bbbbbbbbbbbb'));
    const first = await runHook(WATCH, paHome, watchPayload());
    assert.equal(first.code, 2);
    const second = await runHook(WATCH, paHome, watchPayload());
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.stdout + second.stderr, '');
  });

  it('(c) a foreign file_path exits 0 with no output', async () => {
    await seed(envelope('bus-cccccccccccc'));
    const other = join(paHome, 'queues', 'claude@other#1.jsonl');
    const res = await runHook(WATCH, paHome, watchPayload(other));
    assert.equal(res.code, 0);
    assert.equal(res.stdout + res.stderr, '');
    assert.equal(existsSync(join(paHome, 'queues', `${sanitize(addr)}.cursor.json`)), false, 'cursor untouched');
  });

  it('(d) the seventh wake inside an hour is deferred: exit 0, ids recorded in notified', async () => {
    for (let i = 1; i <= 6; i++) {
      await seed(envelope(`bus-00000000000${i}`));
      const res = await runHook(WATCH, paHome, watchPayload());
      assert.equal(res.code, 2, `wake ${i}: ${res.stderr}`);
    }
    await seed(envelope('bus-000000000007'));
    const seventh = await runHook(WATCH, paHome, watchPayload());
    assert.equal(seventh.code, 0, seventh.stderr);
    assert.equal(seventh.stdout + seventh.stderr, '');
    const cur = await readCursor();
    assert.ok(cur.notified.includes('bus-000000000007'), 'deferred id is in notified');
    assert.equal(cur.wakes.length, 6, 'deferral does not add a wake');
  });

  it('(e) worker env never wakes', async () => {
    await seed(envelope('bus-eeeeeeeeeeee'));
    const res = await runHook(WATCH, paHome, watchPayload(), { PA_WORKER_DISPATCH_ID: 'd-1' });
    assert.equal(res.code, 0);
    assert.equal(res.stdout + res.stderr, '');
    assert.equal(existsSync(join(paHome, 'queues', `${sanitize(addr)}.cursor.json`)), false);
  });

  it('(f) an envelope with origin carries the machine and profile label in its notice line', async () => {
    await seed(envelope('bus-ffffffffffff', { origin: { machine: 'win', profile: 'personal', acceptedAt: '2026-11-30T08:00:41.120Z' } }));
    const res = await runHook(WATCH, paHome, watchPayload());
    assert.equal(res.code, 2, res.stderr);
    assert.equal(res.stderr.split('\n')[1],
      '- bus-ffffffffffff from devin@elsewhere#1 (machine win, profile personal) at 2026-11-30T08:00:00.000Z');
  });

  it('(f2) more than five ids list five then "- and <k> more"', async () => {
    await seed(...Array.from({ length: 7 }, (_, i) => envelope(`bus-11111111111${i}`)));
    const res = await runHook(WATCH, paHome, watchPayload());
    assert.equal(res.code, 2, res.stderr);
    const lines = res.stderr.split('\n');
    assert.equal(lines[0], `[pa bus] 7 new message(s) for ${addr}. Read them with: pa bus inbox ${addr}`);
    assert.equal(lines[6], '- and 2 more');
  });

  it('(g) PostToolUse and UserPromptSubmit counts never contain the body', async () => {
    await seed(envelope('bus-gggggggggggg'));
    for (const ev of ['PostToolUse', 'UserPromptSubmit']) {
      const res = await runHook(INJECT, paHome, { hook_event_name: ev, session_id: SESSION, cwd: repo }, { PA_HOOK_EVENT: ev });
      assert.equal(res.code, 0, res.stderr);
      const out = JSON.parse(res.stdout).hookSpecificOutput;
      assert.equal(out.hookEventName, ev);
      assert.equal(out.additionalContext,
        `[pa bus] 1 pending message(s) for ${addr}. Use bus_inbox (MCP) or \`pa bus inbox ${addr}\` (CLI) to read. Protocol: bus.md.`);
      assert.ok(!res.stdout.includes(BODY), 'count never carries the body');
    }
  });

  it('(h) SessionStart source=resume with a new session_id arms watchPaths for the NEW address', async () => {
    const newSession = 'sess-wake-resumed';
    const newAddr = sessionBusAddress('claude@wake-repo', newSession);
    const res = await runHook(SESSION_START, paHome,
      { hook_event_name: 'SessionStart', source: 'resume', session_id: newSession, cwd: repo });
    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout).hookSpecificOutput;
    assert.equal(out.hookEventName, 'SessionStart');
    const queues = await realpath(join(paHome, 'queues'));
    assert.deepEqual(out.watchPaths, [join(queues, `${sanitize(newAddr)}.jsonl`)]);
    assert.ok(out.additionalContext.includes(newAddr));
    const reg = JSON.parse(await readFile(join(paHome, 'queues', 'registry.json'), 'utf8'));
    assert.ok(reg[newAddr].capabilities.includes('watch'), 'Claude-family row gains the watch capability');
  });

  it('(h2) SessionStart for a non-Claude CLI gets no watchPaths', async () => {
    const res = await runHook(SESSION_START, paHome,
      { hook_event_name: 'SessionStart', source: 'startup', session_id: 'g-1', cwd: repo }, { GEMINI_SESSION_ID: 'g-1', CLAUDECODE: '' });
    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout).hookSpecificOutput;
    assert.equal('watchPaths' in out, false);
    const reg = JSON.parse(await readFile(join(paHome, 'queues', 'registry.json'), 'utf8'));
    for (const e of Object.values(reg) as Array<{ capabilities: string[] }>) assert.ok(!e.capabilities.includes('watch'));
  });

  it('(i) a non-git cwd registers claude@no-repo#…', async () => {
    const plain = join(scratch, 'plain-dir');
    await mkdir(plain, { recursive: true });
    const res = await runHook(SESSION_START, paHome,
      { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-nogit', cwd: plain });
    assert.equal(res.code, 0, res.stderr);
    const expected = sessionBusAddress('claude@no-repo', 'sess-nogit');
    const reg = JSON.parse(await readFile(join(paHome, 'queues', 'registry.json'), 'utf8'));
    assert.deepEqual(Object.keys(reg), [expected]);
  });

  describe('(j) worker turns pinned to a conversation', () => {
    const CONV = 'conv:vi-0123456789ab';
    const workerEnv = { PA_WORKER_DISPATCH_ID: 'd-1', PA_BUS_ADDRESS: CONV };
    let convQueue: string;
    beforeEach(async () => {
      convQueue = join(paHome, 'queues', `${sanitize(CONV)}.jsonl`);
      await mkdir(join(paHome, 'queues'), { recursive: true });
      await writeFile(convQueue, JSON.stringify({ id: 'bus-jjjjjjjjjjjj', from: 'devin@x#1', to: CONV, ts: '2026-11-30T08:00:00.000Z', hops: 0, body: BODY, hash: 'h' }) + '\n', 'utf8');
    });

    it('PostToolUse and UserPromptSubmit emit the count, Stop emits nothing, nothing is written', async () => {
      const before = await readFile(convQueue, 'utf8');
      for (const ev of ['PostToolUse', 'UserPromptSubmit']) {
        const res = await runHook(INJECT, paHome, { hook_event_name: ev, session_id: 's', cwd: repo }, { ...workerEnv, PA_HOOK_EVENT: ev });
        assert.equal(res.code, 0, res.stderr);
        const out = JSON.parse(res.stdout).hookSpecificOutput;
        assert.equal(out.additionalContext.startsWith(`[pa bus] 1 pending message(s) for ${CONV}.`), true, out.additionalContext);
        assert.ok(!res.stdout.includes(BODY));
      }
      const stop = await runHook(INJECT, paHome, { hook_event_name: 'Stop', session_id: 's', cwd: repo }, { ...workerEnv, PA_HOOK_EVENT: 'Stop' });
      assert.equal(stop.stdout.trim(), '');
      assert.equal(await readFile(convQueue, 'utf8'), before, 'queue untouched');
      assert.equal(existsSync(join(paHome, 'queues', 'registry.json')), false, 'no registration');
      assert.equal(existsSync(join(paHome, 'queues', `${sanitize(CONV)}.cursor.json`)), false, 'no cursor');
    });

    it('SessionStart prints the pinned-turn context only, and registers nothing', async () => {
      const res = await runHook(SESSION_START, paHome, { hook_event_name: 'SessionStart', source: 'startup', session_id: 's', cwd: repo }, workerEnv);
      assert.equal(res.code, 0, res.stderr);
      const out = JSON.parse(res.stdout).hookSpecificOutput;
      assert.equal(out.additionalContext, `[pa bus] This turn sends and receives as ${CONV}. 1 unread message(s). Read: pa bus inbox ${CONV}`);
      assert.equal('watchPaths' in out, false, 'workers never arm the wake');
      assert.equal(existsSync(join(paHome, 'queues', 'registry.json')), false);
    });

    it('a worker without a pin, or with a non-pinned address, is a full no-op', async () => {
      const a = await runHook(SESSION_START, paHome, { hook_event_name: 'SessionStart', session_id: 's', cwd: repo }, { PA_WORKER_DISPATCH_ID: 'd-1' });
      assert.equal(a.stdout.trim(), '');
      const b = await runHook(INJECT, paHome, { hook_event_name: 'PostToolUse', session_id: 's', cwd: repo }, { PA_WORKER_DISPATCH_ID: 'd-1', PA_BUS_ADDRESS: 'claude@x#1', PA_HOOK_EVENT: 'PostToolUse' });
      assert.equal(b.stdout.trim(), '');
    });
  });

  it('cursor writes by the hooks preserve every existing key (F6)', async () => {
    await mkdir(join(paHome, 'queues'), { recursive: true });
    const cursorFile = join(paHome, 'queues', `${sanitize(addr)}.cursor.json`);
    await writeFile(cursorFile, JSON.stringify({ last_event: 'old', last_event_at: '2020-01-01T00:00:00.000Z', delivered: ['bus-d'], notified: ['bus-n'], wakes: [], custom: 'keep' }), 'utf8');
    const old = new Date(Date.now() - 3_600_000);
    await utimes(cursorFile, old, old);
    const res = await runHook(SESSION_START, paHome, { hook_event_name: 'SessionStart', source: 'startup', session_id: SESSION, cwd: repo });
    assert.equal(res.code, 0, res.stderr);
    const cur = JSON.parse(await readFile(cursorFile, 'utf8'));
    assert.deepEqual(cur.delivered, ['bus-d']);
    assert.deepEqual(cur.notified, ['bus-n']);
    assert.equal(cur.custom, 'keep');
    assert.equal(cur.last_event, 'hook', 'heartbeat still refreshed');
  });
});
