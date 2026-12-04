import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, chmod, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker, isRateLimited } from '../src/workers.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig } from '../src/types.js';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  // Write empty secrets.env to prevent real Telegram alerts during tests
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-wexec-cmd-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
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

// Writes a stub CLI script named exactly `<baseName>.cmd` (Windows) or
// `<baseName>.cmd` shell script (POSIX, executable bit set) that echoes
// `marker` to stdout. spawn() always runs with shell:true, so both forms
// execute correctly regardless of platform.
async function writeStub(baseName: string, marker: string): Promise<string> {
  const path = join(scriptDir, `${baseName}.cmd`);
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\necho ${marker}\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\necho ${marker}\n`, 'utf8');
    await chmod(path, 0o755);
  }
  return path;
}

describe('worker-exec command contract (no name-based rewriting) — account-isolation re-anchor (WP-18)', () => {
  it('spawns worker.command verbatim for a gemini-named worker pointed at a gemini.cmd stub', async () => {
    // Regression guard: worker-exec.ts used to rewrite any worker named
    // "stubcli" whose command was "stubcli" or ended in "stubcli.cmd" to the
    // machine-specific <shim-dir>/stubcli.cmd, ignoring the configured
    // command entirely. That made the scaffolded default config unusable
    // on every machine except the original maintainer's.
    const stubPath = await writeStub('stubcli', 'MARKER_STUBCLI_CONTRACT');
    const worker = makeWorker({
      name: 'stubcli',
      command: stubPath,
      args: [],
      input_mode: 'arg',
    });

    const result = await executeWorker(worker, 'test prompt', { timeout: 10 });
    assert.ok(result.output.includes('MARKER_STUBCLI_CONTRACT'),
      `Expected stub output, got: ${JSON.stringify(result)}`);
  });

  it('spawns worker.command verbatim for an agy-named worker pointed at an agy.cmd stub', async () => {
    // Same rewrite existed for "agy" -> <shim-dir>/agy.cmd.
    const stubPath = await writeStub('agy', 'MARKER_AGY_CONTRACT');
    const worker = makeWorker({
      name: 'agy',
      command: stubPath,
      args: [],
      input_mode: 'arg',
    });

    const result = await executeWorker(worker, 'test prompt', { timeout: 10 });
    assert.ok(result.output.includes('MARKER_AGY_CONTRACT'),
      `Expected stub output, got: ${JSON.stringify(result)}`);
  });

  it('isRateLimited for devin only scans result.error, not result.output', () => {
    const worker = makeWorker({
      name: 'devin',
      command: 'echo',
      args: [],
      rate_limit_patterns: ['rate limit'],
    });

    const hitInOutput = isRateLimited(worker, { output: 'rate limit', error: '', exitCode: 0, success: true });
    assert.equal(hitInOutput.hit, false, 'devin output text must NOT trigger rate-limit match');

    const hitInError = isRateLimited(worker, { output: 'normal response', error: 'rate limit exceeded', exitCode: 1, success: false });
    assert.equal(hitInError.hit, true, 'devin stderr text must trigger rate-limit match');
  });
});

// BUGWAVE-B2 (RCA-detectors §1b): the instant-crash exit-1 class was undiagnosable
// because spawn-failed rows carried only a 1000-char excerpt and successes logged
// nothing. These tests pin the crash-class observability fields on the real
// spawn path: a stub child that emits multi-line stderr (with a secret-shaped
// token) and exits non-zero, read back from the real app.log.jsonl.
async function readLogEntries(paHomeDir: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(paHomeDir, 'app.log.jsonl'), 'utf8');
  const out: Array<Record<string, unknown>> = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line) as Record<string, unknown>); } catch { /* interleaved partial line — skip */ }
  }
  return out;
}

describe('worker-exec spawn-failed observability (B2 crash class) — account-isolation re-anchor (WP-18)', () => {
  it('a non-zero exit logs spawnDurationMs, childPid and full REDACTED stderr; stderr_excerpt stays intact', async () => {
    // Generic-shape token (redact.ts's ghp_ pattern) so the assert exercises the
    // real scrub without needing secrets.env plumbing.
    const token = 'ghp_' + '0'.repeat(24); // built at run time; long enough for the redactor's ghp_ shape (20+ chars)
    const stubPath = join(scriptDir, 'crashb2.cmd');
    if (process.platform === 'win32') {
      await writeFile(stubPath, `@echo off\r\necho first crash line 1>&2\r\necho token ${token} 1>&2\r\nexit /b 1\r\n`, 'utf8');
    } else {
      await writeFile(stubPath, `#!/bin/sh\necho 'first crash line' >&2\necho "token ${token}" >&2\nexit 1\n`, 'utf8');
      await chmod(stubPath, 0o755);
    }
    const worker = makeWorker({ name: 'crashb2', command: stubPath, args: [] });

    const result = await executeWorker(worker, 'test prompt', { timeout: 10, suppressExitAlert: true });
    assert.equal(result.success, false, 'stub must fail');

    await flushLog();
    const entries = await readLogEntries(tempDir);
    const hits = entries.filter(e =>
      e.module === 'worker-exec' && e.message === 'spawn-failed'
      && e.exitCode === 1 && e.worker === 'crashb2');
    assert.equal(hits.length, 1,
      `expected exactly one spawn-failed exit-1 row for crashb2, got ${hits.length}; log: ${JSON.stringify(entries).slice(0, 2000)}`);
    const row = hits[0];

    // spawn-to-exit duration: the RCA's primary discriminator (instant-crash
    // vs long-run failure).
    assert.equal(typeof row.spawnDurationMs, 'number', `spawnDurationMs must be a number, row: ${JSON.stringify(row)}`);
    assert.ok((row.spawnDurationMs as number) >= 0);
    // child pid: which process actually died (wrapper vs descendant disambiguation).
    assert.ok(Number.isInteger(row.childPid) && (row.childPid as number) > 0,
      `childPid must be a positive int, row: ${JSON.stringify(row)}`);
    // full stderr beyond the excerpt cap — the crash class's stderr is tiny but
    // was being truncated at 1000 chars alongside genuinely large outputs.
    assert.equal(typeof row.stderr, 'string', `stderr field missing, row: ${JSON.stringify(row)}`);
    assert.ok((row.stderr as string).includes('first crash line'));
    // Detector contract (systemic-log-detectors D9) reads stderr_excerpt — must not regress.
    assert.equal(typeof row.stderr_excerpt, 'string');
    assert.ok((row.stderr_excerpt as string).includes('first crash line'));
    // Redaction: same scrub as every worker-exec log line (log() scrubs context).
    assert.ok(!JSON.stringify(row).includes(token), 'raw secret token must never reach the log row');
    assert.ok((row.stderr as string).includes('<redacted:token>'), 'token shape must be redacted in stderr');
  });

  it('a zero exit logs a debug spawn-exited row with spawnDurationMs and childPid', async () => {
    const stubPath = await writeStub('okb2', 'MARKER_OK_B2');
    const worker = makeWorker({ name: 'okb2', command: stubPath, args: [] });

    const result = await executeWorker(worker, 'test prompt', { timeout: 10 });
    assert.equal(result.success, true, `stub must succeed, got: ${JSON.stringify(result)}`);

    await flushLog();
    const entries = await readLogEntries(tempDir);
    const rows = entries.filter(e =>
      e.module === 'worker-exec' && e.message === 'spawn-exited' && e.worker === 'okb2');
    assert.equal(rows.length, 1, `expected exactly one spawn-exited row for okb2, got ${rows.length}`);
    assert.equal(rows[0].level, 'debug', 'success-path row must be debug level');
    assert.equal(rows[0].exitCode, 0);
    assert.equal(typeof rows[0].spawnDurationMs, 'number');
    assert.ok(Number.isInteger(rows[0].childPid) && (rows[0].childPid as number) > 0);
  });
});
