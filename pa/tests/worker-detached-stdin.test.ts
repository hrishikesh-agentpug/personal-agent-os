import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type * as cpTypes from 'child_process';
import { writeFile, mkdir, chmod, rm } from 'fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import type { WorkerConfig } from '../src/types.js';

// Seam: worker-exec.ts has no injectable spawn seam, but the compiled CommonJS
// calls `(0, child_process_1.spawn)(...)` — a property access on the shared
// module object at call time — so patching `child_process.spawn` in the test
// process captures the real spawn options while still running the real spawn.
// The patch must land on the RAW require('child_process') exports object: a
// TS `import * as` namespace copy has getter-only properties and rejects
// assignment. Tests run against dist (docs/pa-test-discipline.md), so the
// capture proves what the built code actually does.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const cpModule = require('child_process') as { spawn: typeof cpTypes.spawn };

// WP-4 + WP-5 pin (plans/2026-10-19-worker-console-flash-FIX.md): the worker
// spawn's detached flag must be
// `detached: process.platform !== 'win32' && !useStdin`.
//
// - Detached (DETACHED_PROCESS) gives the chain NO console, and claude/zclaude
//   stdin-json input mode dies silently (exit 1, EMPTY stdout+stderr) without
//   an inherited console — the spec's evidence matrix. Stdin workers must spawn
//   NON-detached (windowsHide hides the inherited console; the pre-2026-10-18
//   working shape).
// - WP-4: argv workers keep detached on POSIX — process-group-leader behavior
//   killProcessTree expects.
// - WP-5: on Windows even argv workers spawn NON-detached — a DETACHED root
//   forces every console-app descendant (agy.cmd's tee node, agy's MCP-server
//   children) to allocate a FRESH console, which Windows 11 delegates to
//   Windows Terminal, intermittently VISIBLE. The only zero-window shape is
//   ONE hidden inherited console for the whole chain. Windows argv
//   kill-survival is ceded to the resume machinery (capture-at-spawn +
//   resume-all) and the agy tee's orphan-reaper.
//
// On this Windows machine the expected value is false for EVERY dispatch, so a
// mutation to unconditional `detached: false` is behaviorally INVISIBLE to the
// capture asserts. The source-read test below (comment-stripped, anchored on
// the spawn call) pins the exact expression so that mutation still goes red —
// mirroring the source-pin precedent of worker-tee-console.test.ts.

interface SpawnCapture {
  file: unknown;
  args: unknown;
  opts: cpTypes.SpawnOptions | undefined;
}

let tempDir: string;
let scriptDir: string;
let captures: SpawnCapture[] = [];
const realSpawn = cpModule.spawn.bind(cpModule);

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-wexec-detached-stdin-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
  // Patch AFTER the fs fixtures — the patch itself must not capture anything
  // else; captures are also reset here so foreign spawns from setup never leak.
  captures = [];
  const captureSpawn = ((...callArgs: unknown[]) => {
    captures.push({ file: callArgs[0], args: callArgs[1], opts: callArgs[2] as cpTypes.SpawnOptions | undefined });
    return (realSpawn as (...a: unknown[]) => cpTypes.ChildProcess)(...callArgs);
  }) as unknown as typeof cpTypes.spawn;
  cpModule.spawn = captureSpawn;
});

afterEach(async () => {
  cpModule.spawn = realSpawn as unknown as typeof cpTypes.spawn;
  await cleanup(tempDir);
  await rm(scriptDir, { recursive: true, force: true }).catch(() => {});
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'test',
    command: 'echo',
    args: ['{prompt}'],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

// A stub that just echoes a marker and exits — the pin asserts on the CAPTURED
// spawn options, not the run result, so the child need not drain stdin
// (worker-exec swallows EPIPE on child.stdin: `child.stdin.on('error', ...)`).
async function writeEchoStub(baseName: string, marker: string): Promise<string> {
  const path = join(scriptDir, `${baseName}.cmd`);
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\necho ${marker}\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\necho ${marker}\n`, 'utf8');
    await chmod(path, 0o755);
  }
  return path;
}

function workerSpawnCapture(baseName: string): SpawnCapture {
  // shell:true puts the worker command in `file` (quoteCommandForShell), the
  // args in `args` — match the dispatch by its distinctive stub basename.
  const hits = captures.filter((c) => JSON.stringify(c.file).includes(baseName));
  assert.equal(hits.length, 1, `expected exactly one spawn for the ${baseName} worker, got ${hits.length} of ${captures.length} captures: ${JSON.stringify(captures)}`);
  return hits[0];
}

async function dispatch(worker: WorkerConfig): Promise<void> {
  try {
    await executeWorker(worker, 'test prompt', { timeout: 20 });
  } catch {
    // The run result is irrelevant here — the assertions below are on the
    // captured spawn options.
  }
}

describe('worker-exec spawn detached flag vs stdin mode (WP-4, 2026-10-19 silent exit-1)', () => {
  it('stdin-json workers spawn NON-detached (detached stdin-json = silent exit-1, spec §WP-4)', async () => {
    const stubPath = await writeEchoStub('detstdinjson', 'MARKER_DET_STDIN_JSON');
    await dispatch(makeWorker({
      name: 'zclaude',
      command: stubPath,
      args: ['--print', '--output-format', 'stream-json'],
      input_mode: 'stdin-json',
    }));

    const cap = workerSpawnCapture('detstdinjson');
    assert.equal(cap.opts?.detached, false,
      'stdin-json workers must spawn NON-detached — detached (DETACHED_PROCESS) gives the chain no console and claude/zclaude stdin-json dies silently with exit 1 and zero output (spec §WP-4)');
    assert.equal(cap.opts?.windowsHide, true,
      'windowsHide must stay true — it hides the stdin worker\'s inherited console (the pre-2026-10-18 working shape)');
  });

  it('stdin-text workers spawn NON-detached too (useStdin = stdin-json OR stdin-text)', async () => {
    const stubPath = await writeEchoStub('detstdintext', 'MARKER_DET_STDIN_TEXT');
    await dispatch(makeWorker({
      name: 'codex',
      command: stubPath,
      args: ['exec', '-'],
      input_mode: 'stdin-text',
    }));

    const cap = workerSpawnCapture('detstdintext');
    assert.equal(cap.opts?.detached, false,
      'stdin-text workers must spawn NON-detached — the flag is `detached: !useStdin`, and useStdin covers stdin-text as well');
  });

  it('argv (non-stdin) workers: detached only on POSIX — on Windows the whole chain inherits ONE hidden console (WP-5)', async () => {
    const stubPath = await writeEchoStub('detargv', 'MARKER_DET_ARGV');
    await dispatch(makeWorker({
      name: 'agy',
      command: stubPath,
      args: ['{prompt}'],
      input_mode: 'arg',
    }));

    const cap = workerSpawnCapture('detargv');
    assert.equal(cap.opts?.detached, process.platform !== 'win32',
      'argv workers keep detached ONLY on POSIX (process-group leader for killProcessTree); on Windows a DETACHED root forces every console-app descendant to allocate a FRESH console (WT delegation race, intermittently visible — spec §WP-5), so the root must be non-detached + windowsHide');
    assert.equal(cap.opts?.windowsHide, true, 'windowsHide must stay true for argv workers too');
  });

  // Source-read pin (WP-5): on win32 the expected captured value is false for
  // every dispatch, so an unconditional `detached: false` mutation is
  // behaviorally invisible to the asserts above. Pin the exact expression in
  // the source so that mutation still fails — same precedent as
  // worker-tee-console.test.ts. Comment lines are stripped before matching so
  // prose about the flag can never satisfy the pin.
  it('worker-exec spawn carries the WP-5 expression detached: platform!=="win32" && !useStdin (source pin)', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'src', 'worker-exec.ts'), 'utf8');
    const anchor = src.indexOf('const child = spawn(quoteCommandForShell(worker.command), args, {');
    assert.ok(anchor !== -1, 'worker spawn call anchor moved — update this pin');
    const optsWindow = src.slice(anchor, anchor + 3000);
    const codeOnly = optsWindow.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    assert.match(codeOnly, /detached:\s*process\.platform\s*!==\s*'win32'\s*&&\s*!useStdin/,
      'the worker spawn must be detached ONLY for argv workers on POSIX (process.platform !== \'win32\' && !useStdin) — spec §WP-5; on Windows the non-detached + windowsHide root is the only zero-window shape');
  });
});
