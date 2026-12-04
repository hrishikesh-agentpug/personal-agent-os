import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, cp } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn } from 'node:child_process';
import { cleanup, createTempPaHome } from './helpers.js';
import { repoRootFromModule } from '../src/lib/git-root.js';
import { readObserved, busRepoSlug } from '../src/lib/observations.js';

// WP-H gate (phase-1 automatic work publication, R3, 2026-09-25): the REAL
// bus-inject-claude.py hook, spawned with stdin payloads and an env-injected
// PA_HOME — mirrors bus-hooks.test.ts's spawn-the-real-script discipline so
// the awareness-publication contract is proven against the actual hook, not
// a unit-shimmed fiction.

const HOOK = join(__dirname, '..', '..', 'scripts', 'hooks', 'bus-inject-claude.py');
const PYTHON = process.env.PA_TEST_PYTHON || 'python';

interface HookResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runHookFile(hookPath: string, paHome: string, payload: Record<string, unknown>, extraEnv: Record<string, string> = {}): Promise<HookResult> {
  return new Promise((resolve) => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      PA_HOME: paHome,
      PA_BUS_SESSION: 'test-session-key',
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    for (const k of ['PA_WORKER', 'PA_WORKER_DISPATCH_ID', 'PA_WORKER_RESOURCE',
      'OPENCODE', 'OPENCODE_PID',
      'ANTIGRAVITY_AGENT', 'CHISEL_SESSION_DB', 'CODEX_CLI_PATH',
      'GEMINI_SESSION_ID', 'GEMINI_CLI_PATH', 'PA_BUS_ADDRESS']) {
      delete env[k];
    }
    Object.assign(env, extraEnv);
    const child = spawn(PYTHON, [hookPath], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: stderr + String(err) }));
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

function runHook(paHome: string, payload: Record<string, unknown>, extraEnv: Record<string, string> = {}): Promise<HookResult> {
  return runHookFile(HOOK, paHome, payload, extraEnv);
}

function emitted(res: HookResult): { hookEventName: string; additionalContext: string } | null {
  const line = res.stdout.trim();
  if (!line) return null;
  const parsed = JSON.parse(line);
  return parsed?.hookSpecificOutput ?? null;
}

/** Seed one envelope on an address's queue (the queue file IS the store) —
 * copied idiom from bus-hooks.test.ts:71-75. */
async function seedQueue(paHome: string, address: string, env: Record<string, unknown>): Promise<void> {
  const qf = join(paHome, 'queues', `${address.replace(/:/g, '+')}.jsonl`);
  await mkdir(join(paHome, 'queues'), { recursive: true });
  await writeFile(qf, `${JSON.stringify(env)}\n`, 'utf8');
}

describe('observation hooks — awareness publication (WP-H, phase-1 R3)', () => {
  let paHome: string;
  let repoRoot: string;

  beforeEach(async () => {
    paHome = await createTempPaHome();
    repoRoot = await repoRootFromModule(__filename);
  });

  afterEach(async () => {
    await cleanup(paHome);
  });

  it('Claude PostToolUse Edit inside the repo writes one hook line and readObserved returns it', async () => {
    const editPath = join(repoRoot, 'pa', 'scripts', 'tests', '__observation_scratch_claude.ts');
    const res = await runHook(paHome, {
      hook_event_name: 'PostToolUse',
      session_id: 'obs-claude-1',
      cwd: repoRoot,
      tool_name: 'Edit',
      tool_input: { file_path: editPath },
    });
    assert.equal(res.code, 0, res.stderr);

    const observed = await readObserved(Date.now(), { windowMs: 7_200_000, repoRoot });
    const match = observed.find((e) => e.path === 'pa/scripts/tests/__observation_scratch_claude.ts');
    assert.ok(match, 'readObserved must return the written observation');
    assert.equal(match!.owner.provider, 'claude');
  });

  it('a Bash tool call writes nothing', async () => {
    const res = await runHook(paHome, {
      hook_event_name: 'PostToolUse',
      session_id: 'obs-bash-1',
      cwd: repoRoot,
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' },
    });
    assert.equal(res.code, 0, res.stderr);
    const observed = await readObserved(Date.now(), { windowMs: 7_200_000, repoRoot });
    assert.equal(observed.length, 0);
  });

  it('a path outside the repo writes nothing', async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), 'pa-obs-outside-'));
    const outsideFile = join(outsideDir, 'x.ts');
    await writeFile(outsideFile, '// x', 'utf8');
    try {
      const res = await runHook(paHome, {
        hook_event_name: 'PostToolUse',
        session_id: 'obs-outside-1',
        cwd: outsideDir,
        tool_name: 'Edit',
        tool_input: { file_path: outsideFile },
      });
      assert.equal(res.code, 0, res.stderr);
      const observed = await readObserved(Date.now(), { windowMs: 7_200_000, repoRoot });
      assert.equal(observed.length, 0);
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('a PA-dispatched worker writes nothing', async () => {
    const editPath = join(repoRoot, 'pa', 'scripts', 'tests', '__observation_scratch_worker.ts');
    const res = await runHook(paHome, {
      hook_event_name: 'PostToolUse',
      session_id: 'obs-worker-1',
      cwd: repoRoot,
      tool_name: 'Edit',
      tool_input: { file_path: editPath },
    }, { PA_WORKER_DISPATCH_ID: 'd-test1' });
    assert.equal(res.code, 0, res.stderr);
    const observed = await readObserved(Date.now(), { windowMs: 7_200_000, repoRoot });
    assert.equal(observed.length, 0, 'PA-spawned workers never observe — the window covers them');
  });

  it('a Stop event writes nothing', async () => {
    const editPath = join(repoRoot, 'pa', 'scripts', 'tests', '__observation_scratch_stop.ts');
    // The observer only fires on the non-deliver (non-Stop) branch; a Stop
    // event's tool_input is irrelevant here — it must never call _observe.
    const res = await runHook(paHome, {
      hook_event_name: 'Stop',
      session_id: 'obs-stop-1',
      cwd: repoRoot,
      stop_hook_active: false,
      tool_input: { file_path: editPath },
    });
    assert.equal(res.code, 0, res.stderr);
    const observed = await readObserved(Date.now(), { windowMs: 7_200_000, repoRoot });
    assert.equal(observed.length, 0);
  });

  it('Devin PreToolUse write records provider devin', async () => {
    const editPath = join(repoRoot, 'pa', 'scripts', 'tests', '__observation_scratch_devin.ts');
    const res = await runHook(paHome, {
      hook_event_name: 'PreToolUse',
      session_id: 'obs-devin-1',
      cwd: repoRoot,
      tool_name: 'Edit',
      tool_input: { file_path: editPath },
    }, { CHISEL_SESSION_DB: '1' });
    assert.equal(res.code, 0, res.stderr);
    const observed = await readObserved(Date.now(), { windowMs: 7_200_000, repoRoot });
    const match = observed.find((e) => e.path === 'pa/scripts/tests/__observation_scratch_devin.ts');
    assert.ok(match, 'readObserved must return the devin observation');
    assert.equal(match!.owner.provider, 'devin');
  });

  it('opencode PostToolUse edit with filePath records source plugin', async () => {
    const editPath = join(repoRoot, 'pa', 'scripts', 'tests', '__observation_scratch_opencode.ts');
    const res = await runHook(paHome, {
      hook_event_name: 'PostToolUse',
      session_id: 'obs-opencode-1',
      cwd: repoRoot,
      tool_name: 'edit_file',
      tool_input: { filePath: editPath },
    }, { OPENCODE: '1' });
    assert.equal(res.code, 0, res.stderr);
    const observed = await readObserved(Date.now(), { windowMs: 7_200_000, repoRoot });
    const match = observed.find((e) => e.path === 'pa/scripts/tests/__observation_scratch_opencode.ts');
    assert.ok(match, 'readObserved must return the opencode observation');
    assert.equal(match!.owner.provider, 'opencode');
    assert.equal(match!.owner.source, 'plugin');
  });

  it('a relative path resolves against the payload cwd', async () => {
    const cwd = join(repoRoot, 'pa', 'scripts', 'tests');
    const res = await runHook(paHome, {
      hook_event_name: 'PostToolUse',
      session_id: 'obs-relative-1',
      cwd,
      tool_name: 'Edit',
      tool_input: { file_path: '__observation_scratch_relative.ts' },
    });
    assert.equal(res.code, 0, res.stderr);
    const observed = await readObserved(Date.now(), { windowMs: 7_200_000, repoRoot });
    const match = observed.find((e) => e.path === 'pa/scripts/tests/__observation_scratch_relative.ts');
    assert.ok(match, 'a relative file_path must resolve against payload.cwd');
  });

  it('an unwritable observations path never breaks the hook (KNOWN-BAD witness for failure isolation)', async () => {
    // Create a FILE named "observations" so append_observation's mkdir fails.
    await writeFile(join(paHome, 'observations'), 'not a directory', 'utf8');
    const selfAddrBase = `claude@${busRepoSlug(repoRoot)}`;
    // seedQueue idiom (bus-hooks.test.ts:71-75) — seed one pending envelope
    // for the self address so the hook's normal (non-observation) output
    // path is still exercised. runHookFile always sets PA_BUS_SESSION=
    // 'test-session-key', which wins over payload.session_id in the hook's
    // own key precedence — the seeded address must hash the same key.
    const { sessionBusAddress } = await import('../src/lib/bus-queue.js');
    const selfAddr = sessionBusAddress(selfAddrBase, 'test-session-key');
    await seedQueue(paHome, selfAddr, {
      id: 'obs-env-1', from: 'devin@x#1', to: selfAddr, ts: new Date().toISOString(), hops: 0, body: 'hi', hash: 'h1',
    });

    const editPath = join(repoRoot, 'pa', 'scripts', 'tests', '__observation_scratch_unwritable.ts');
    const res = await runHook(paHome, {
      hook_event_name: 'PostToolUse',
      session_id: 'obs-unwritable-1',
      cwd: repoRoot,
      tool_name: 'Edit',
      tool_input: { file_path: editPath },
    });
    assert.equal(res.code, 0, res.stderr);
    const out = emitted(res);
    assert.ok(out, 'hook must still emit the pending-message context');
    assert.match(out!.additionalContext, /pending message\(s\)/);
  });

  it('hook stdout is unchanged by observation (no extra output lines)', async () => {
    const editPath = join(repoRoot, 'pa', 'scripts', 'tests', '__observation_scratch_stdout.ts');
    const res = await runHook(paHome, {
      hook_event_name: 'PostToolUse',
      session_id: 'obs-stdout-1',
      cwd: repoRoot,
      tool_name: 'Edit',
      tool_input: { file_path: editPath },
    });
    assert.equal(res.code, 0, res.stderr);
    // No pending messages seeded, so today's contract is silence — the
    // observer must not add a stdout line of its own.
    const lines = res.stdout.split('\n').filter((l) => l.trim());
    assert.equal(lines.length, 0, 'observation publication must never add stdout output');
  });

  // Known-bad proof for the failure-isolation witness above: it passes
  // before the observer exists, so "seen failing pre-implementation" cannot
  // apply on the live hook. Copy the three files into a scratch dir, strip
  // the try/except around _observe's body in the COPY ONLY, and confirm the
  // copy crashes/loses output under the exact same unwritable-observations
  // condition — proving the live hook's try/except is load-bearing. Never
  // edit the live hook for this: hooks are live on save.
  it('known-bad proof: an unwrapped _observe would break the hook under the same condition', async () => {
    const scratchDir = await mkdtemp(join(tmpdir(), 'pa-obs-knownbad-'));
    const hooksScratch = join(scratchDir, 'pa', 'scripts', 'hooks');
    await mkdir(hooksScratch, { recursive: true });
    const hooksReal = join(repoRoot, 'pa', 'scripts', 'hooks');
    await cp(join(hooksReal, 'bus-inject-claude.py'), join(hooksScratch, 'bus-inject-claude.py'));
    await cp(join(hooksReal, '_observations.py'), join(hooksScratch, '_observations.py'));
    await cp(join(hooksReal, '_host_pid.py'), join(hooksScratch, '_host_pid.py'));

    const { readFile, writeFile: writeFileFs } = await import('fs/promises');
    const src = await readFile(join(hooksScratch, 'bus-inject-claude.py'), 'utf8');
    const withTry = "def _observe(data: dict, self_addr: str) -> None:";
    assert.ok(src.includes(withTry), 'copy must still contain _observe to strip its try/except');
    // Replace the try/except-wrapped body with an unguarded body that raises.
    // The file is CRLF-terminated on disk — match \r?\n, not a bare \n, or
    // the replace silently no-ops (confirmed: a bare \n regex here matches
    // nothing against this file).
    const broken = src.replace(
      /def _observe\(data: dict, self_addr: str\) -> None:\r?\n(?:.|\r|\n)*?\r?\n\r?\n\r?\ndef main/,
      'def _observe(data: dict, self_addr: str) -> None:\r\n    raise RuntimeError("boom — no isolation in this copy")\r\n\r\n\r\ndef main'
    );
    assert.notEqual(broken, src, 'the replace must have matched _observe');
    await writeFileFs(join(hooksScratch, 'bus-inject-claude.py'), broken, 'utf8');

    const tmpPaHome = await mkdtemp(join(tmpdir(), 'pa-obs-knownbad-home-'));
    try {
      const editPath = join(scratchDir, 'pa', 'scripts', 'hooks', '__scratch_edit.ts');
      const res = await runHookFile(join(hooksScratch, 'bus-inject-claude.py'), tmpPaHome, {
        hook_event_name: 'PostToolUse',
        session_id: 'obs-knownbad-1',
        cwd: scratchDir,
        tool_name: 'Edit',
        tool_input: { file_path: editPath },
      });
      // main() itself has no outer try/except around the whole body beyond
      // the top-level stdin parse, so an unguarded _observe raising
      // propagates out of main() and the interpreter exits non-zero — this
      // is exactly the failure the live hook's try/except in _observe
      // prevents.
      assert.notEqual(res.code, 0, 'the unwrapped copy must fail — proving the live isolation is load-bearing');
    } finally {
      await rm(tmpPaHome, { recursive: true, force: true });
      await rm(scratchDir, { recursive: true, force: true });
    }
  });
});
