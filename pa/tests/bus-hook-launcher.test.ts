import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn } from 'node:child_process';
import { cleanup } from './helpers.js';
import { sessionBusAddress } from '../src/lib/bus-queue.js';

// SPEC P2 launcher: `sh pa-hook.sh <script> <Event>` must exit 0 silently
// whenever anything is missing, pass stdin and the script's exit code through,
// and never export a PA_HOME it derived itself.

const HOOKS = join(__dirname, '..', '..', 'scripts', 'hooks');
const LAUNCHER = join(HOOKS, 'pa-hook.sh');
const PYTHON = process.env.PA_TEST_PYTHON || 'python';

interface Res { code: number; stdout: string; stderr: string }

function runLauncher(args: string[], env: Record<string, string | undefined>, stdin = '{}'): Promise<Res> {
  return new Promise((resolve) => {
    const full: Record<string, string | undefined> = { ...process.env, PYTHON, ...env };
    delete full.NODE_TEST_CONTEXT;
    delete full.NODE_OPTIONS;
    for (const k of Object.keys(env)) if (env[k] === undefined) delete full[k];
    // Python's expanduser reads USERPROFILE on Windows, HOME elsewhere: keep both on the fake home.
    if (env.HOME !== undefined) full.USERPROFILE = env.HOME;
    const child = spawn('sh', [LAUNCHER, ...args], { env: full, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    // Python's text-mode stdio writes CRLF on Windows; the notice text itself is what is asserted.
    child.on('close', (code) => resolve({ code: code ?? -1, stdout: stdout.replace(/\r\n/g, '\n'), stderr: stderr.replace(/\r\n/g, '\n') }));
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: stderr + String(err) }));
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

describe('pa-hook.sh launcher (SPEC P2)', () => {
  let scratch: string;
  let fakeHome: string;
  let paHome: string;
  let fakeHooks: string;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'pa-launcher-'));
    fakeHome = join(scratch, 'home');
    paHome = join(scratch, 'pahome');
    fakeHooks = join(scratch, 'hooks');
    await mkdir(fakeHome, { recursive: true });
    await mkdir(join(paHome, 'bus'), { recursive: true });
    await mkdir(fakeHooks, { recursive: true });
    // An allowlisted name whose body proves what the launcher passed through.
    await writeFile(join(fakeHooks, 'bus-session-start.py'),
      'import os, sys\n'
      + 'sys.stdout.write("PA_HOME=" + os.environ.get("PA_HOME", "none") + " EVENT=" + os.environ.get("PA_HOOK_EVENT", "") + " STDIN=" + sys.stdin.read())\n'
      + 'sys.exit(7)\n', 'utf8');
  });
  afterEach(async () => { await cleanup(scratch); });

  const record = (home: string, dir: string, eol = '\n') => writeFile(join(home, 'bus', 'hooks-dir'), dir + eol, 'utf8');

  it('no record: exit 0 and empty output', async () => {
    const res = await runLauncher(['bus-session-start.py', 'SessionStart'], { HOME: fakeHome, PA_HOME: paHome });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout + res.stderr, '');
  });

  it('a record plus the script runs it with stdin and event, and passes the exit code through', async () => {
    await record(paHome, fakeHooks);
    const res = await runLauncher(['bus-session-start.py', 'SessionStart'], { HOME: fakeHome, PA_HOME: paHome }, '{"x":1}');
    assert.equal(res.code, 7, res.stderr);
    assert.equal(res.stdout, `PA_HOME=${paHome} EVENT=SessionStart STDIN={"x":1}`);
  });

  it('passes the wake hook exit 2 and its notice through the real script', async () => {
    await record(paHome, HOOKS, '\r\n');
    const addr = sessionBusAddress('claude@launch-repo', 'sess-l');
    const repo = join(scratch, 'launch-repo');
    await mkdir(join(repo, '.git'), { recursive: true });
    const queue = join(paHome, 'queues', `${addr.replace(/:/g, '+')}.jsonl`);
    await mkdir(join(paHome, 'queues'), { recursive: true });
    await appendFile(queue, JSON.stringify({ id: 'bus-123456789abc', from: 'devin@x#1', to: addr, ts: '2026-11-30T08:00:00.000Z', hops: 0, body: 'b', hash: 'h' }) + '\n');
    const payload = JSON.stringify({ hook_event_name: 'FileChanged', session_id: 'sess-l', cwd: repo, file_path: queue, event: 'change' });
    const res = await runLauncher(['bus-watch-claude.py', 'FileChanged'],
      { HOME: fakeHome, PA_HOME: paHome, CLAUDE_PROJECT_DIR: undefined, PA_BUS_SESSION: undefined, PA_BUS_ADDRESS: undefined, PA_WORKER_DISPATCH_ID: undefined, PA_WORKER_RESOURCE: undefined, PA_WORKER: undefined }, payload);
    assert.equal(res.code, 2, res.stderr);
    assert.equal(res.stderr.split('\n')[0], `[pa bus] 1 new message(s) for ${addr}. Read them with: pa bus inbox ${addr}`);
  });

  it('a non-allowlisted script name exits 0 without running it', async () => {
    await record(paHome, fakeHooks);
    await writeFile(join(fakeHooks, 'evil.py'), 'import sys\nprint("RAN")\nsys.exit(9)\n', 'utf8');
    const res = await runLauncher(['evil.py', 'SessionStart'], { HOME: fakeHome, PA_HOME: paHome });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout + res.stderr, '');
  });

  it('a record pointing at a missing directory exits 0 with empty output', async () => {
    await record(paHome, join(scratch, 'nope'));
    const res = await runLauncher(['bus-session-start.py', 'SessionStart'], { HOME: fakeHome, PA_HOME: paHome });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout + res.stderr, '');
  });

  it('PA_HOME with backslashes is normalized for the record lookup', async () => {
    await record(paHome, fakeHooks);
    // Same directory, spelled with a doubled separator; the backslash form is what a Windows caller sends.
    const res = await runLauncher(['bus-session-start.py', 'SessionStart'], { HOME: fakeHome, PA_HOME: paHome.replace(/\//g, '\\') });
    // On POSIX a backslash path is not a real path, so the lookup must be normalized to forward slashes to find it.
    assert.equal(res.code, 7, res.stderr);
  });

  it('a launcher-derived home is never exported to the script', async () => {
    await mkdir(join(fakeHome, '.pa', 'bus'), { recursive: true });
    await record(join(fakeHome, '.pa'), fakeHooks);
    const res = await runLauncher(['bus-session-start.py', 'SessionStart'], { HOME: fakeHome, PA_HOME: undefined });
    assert.equal(res.code, 7, res.stderr);
    assert.ok(res.stdout.startsWith('PA_HOME=none '), res.stdout);
  });

  it('~/.pa-home pointer (Q1) locates the install when PA_HOME is unset, and is not exported', async () => {
    await record(paHome, fakeHooks);
    await writeFile(join(fakeHome, '.pa-home'), paHome + '\r\n', 'utf8');
    const res = await runLauncher(['bus-session-start.py', 'SessionStart'], { HOME: fakeHome, PA_HOME: undefined });
    assert.equal(res.code, 7, res.stderr);
    assert.ok(res.stdout.startsWith('PA_HOME=none '), res.stdout);
  });

  it('wave: with PA_HOME unset, the hook scripts use the same ~/.pa-home install the launcher found', async () => {
    await record(paHome, HOOKS);
    await writeFile(join(fakeHome, '.pa-home'), paHome + '\n', 'utf8');
    const addr = sessionBusAddress('claude@ptr-repo', 'sess-p');
    const repo = join(scratch, 'ptr-repo');
    await mkdir(join(repo, '.git'), { recursive: true });
    await mkdir(join(paHome, 'queues'), { recursive: true });
    const queue = join(paHome, 'queues', `${addr.replace(/:/g, '+')}.jsonl`);
    await appendFile(queue, JSON.stringify({ id: 'bus-123456789abd', from: 'devin@x#1', to: addr, ts: '2026-11-30T08:00:00.000Z', hops: 0, body: 'b', hash: 'h' }) + '\n');
    const payload = JSON.stringify({ hook_event_name: 'FileChanged', session_id: 'sess-p', cwd: repo, file_path: queue, event: 'change' });
    const res = await runLauncher(['bus-watch-claude.py', 'FileChanged'],
      { HOME: fakeHome, PA_HOME: undefined, CLAUDE_PROJECT_DIR: undefined, PA_BUS_SESSION: undefined, PA_BUS_ADDRESS: undefined, PA_WORKER_DISPATCH_ID: undefined, PA_WORKER_RESOURCE: undefined, PA_WORKER: undefined }, payload);
    assert.equal(res.code, 2, res.stderr);
    assert.equal(res.stderr.split('\n')[0], `[pa bus] 1 new message(s) for ${addr}. Read them with: pa bus inbox ${addr}`);
  });

  it('PA_HOME beats the ~/.pa-home pointer; an empty pointer falls back to ~/.pa', async () => {
    const other = join(scratch, 'other');
    await mkdir(join(other, 'bus'), { recursive: true });
    await record(paHome, fakeHooks);
    await writeFile(join(fakeHome, '.pa-home'), other + '\n', 'utf8');
    const a = await runLauncher(['bus-session-start.py', 'SessionStart'], { HOME: fakeHome, PA_HOME: paHome });
    assert.equal(a.code, 7, a.stderr);
    await writeFile(join(fakeHome, '.pa-home'), '\n', 'utf8');
    await mkdir(join(fakeHome, '.pa', 'bus'), { recursive: true });
    await record(join(fakeHome, '.pa'), fakeHooks);
    const b = await runLauncher(['bus-session-start.py', 'SessionStart'], { HOME: fakeHome, PA_HOME: undefined });
    assert.equal(b.code, 7, b.stderr);
  });
});
