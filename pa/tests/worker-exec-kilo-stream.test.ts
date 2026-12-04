import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import { KILO_STREAM_WORKERS, isKiloStreamWorker } from '../src/worker-exec.js';
import type { WorkerConfig } from '../src/types.js';

// Real kilo 7.8.17 `--format json` shapes (captured 2026-10-24): every event
// carries a TOP-LEVEL sessionID; the reply is `part.text` on a `text` event;
// `tool_use` events carry tool output that must never become the answer.
const KILO_SESSION = 'ses_e93ef2f02ffeuUQx5QPsCekqdY';
const KILO_FIXTURE = [
  `{"type":"step_start","timestamp":1792814441839,"sessionID":"${KILO_SESSION}","part":{"id":"prt_1","sessionID":"${KILO_SESSION}","messageID":"msg_1","type":"step-start"}}`,
  `{"type":"tool_use","timestamp":1792814441900,"sessionID":"${KILO_SESSION}","part":{"id":"prt_2","sessionID":"${KILO_SESSION}","messageID":"msg_1","type":"tool","tool":"read","state":{"status":"completed","output":"SECRET-TOOL-OUTPUT"}}}`,
  `{"type":"text","timestamp":1792814442000,"sessionID":"${KILO_SESSION}","part":{"id":"prt_3","sessionID":"${KILO_SESSION}","messageID":"msg_1","type":"text","text":"KILO-OK"}}`,
  `{"type":"step_finish","timestamp":1792814442102,"sessionID":"${KILO_SESSION}","part":{"id":"prt_4","sessionID":"${KILO_SESSION}","messageID":"msg_1","type":"step-finish","reason":"stop"}}`,
];

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-kilo-stream-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  await rm(scriptDir, { recursive: true, force: true }).catch(() => {});
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'kilo',
    command: process.platform === 'win32' ? 'cmd.exe' : 'sh',
    args: process.platform === 'win32' ? ['/d', '/c', 'type'] : ['-c', 'cat'],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 9,
    input_mode: 'stdin-text',
    check_timeout: 5,
    output_format: 'stream-json',
    ...overrides,
  };
}

async function writeNdjsonStub(name: string, lines: string[], opts: { noTrailingNewline?: boolean } = {}): Promise<{ command: string; args: string[] }> {
  const path = join(scriptDir, `${name}.mjs`);
  const content = lines.join('\n') + (opts.noTrailingNewline ? '' : '\n');
  await writeFile(path, `process.stdout.write(${JSON.stringify(content)})\n`, 'utf8');
  return { command: `"${process.execPath}"`, args: [path] };
}

describe('worker-exec kilo stream-json parsing', () => {
  it('the kilo dialect set covers kilo (and its opencode sibling), not other workers', () => {
    assert.deepEqual([...KILO_STREAM_WORKERS].sort(), ['kilo', 'opencode']);
    assert.equal(isKiloStreamWorker({ name: 'kilo' } as WorkerConfig), true);
    assert.equal(isKiloStreamWorker({ name: 'opencode' } as WorkerConfig), true);
    assert.equal(isKiloStreamWorker({ name: 'claude' } as WorkerConfig), false);
  });

  it('captures the session id from the top-level sessionID key', async () => {
    const stub = await writeNdjsonStub('kilo-full', KILO_FIXTURE);
    const result = await executeWorker(makeWorker({ command: stub.command, args: stub.args }), 'test prompt', { timeout: 10 });
    assert.equal(result.exitCode, 0);
    assert.equal(result.sessionId, KILO_SESSION);
  });

  it('accumulates text parts into the answer and never leaks tool output', async () => {
    const stub = await writeNdjsonStub('kilo-text', KILO_FIXTURE);
    const result = await executeWorker(makeWorker({ command: stub.command, args: stub.args }), 'test prompt', { timeout: 10 });
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, 'KILO-OK');
    assert.ok(!result.output.includes('SECRET-TOOL-OUTPUT'), 'tool output must not become the answer');
  });

  it('captures from the trailing buffer when the last line has no newline', async () => {
    const stub = await writeNdjsonStub('kilo-notrail', [KILO_FIXTURE[0], KILO_FIXTURE[2]], { noTrailingNewline: true });
    const result = await executeWorker(makeWorker({ command: stub.command, args: stub.args }), 'test prompt', { timeout: 10 });
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, 'KILO-OK');
    assert.equal(result.sessionId, KILO_SESSION);
  });

  it('the opencode worker gets the same dialect (one fork, one parser)', async () => {
    const stub = await writeNdjsonStub('opencode-full', KILO_FIXTURE);
    const result = await executeWorker(
      makeWorker({ name: 'opencode', command: stub.command, args: stub.args }),
      'test prompt',
      { timeout: 10 },
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.sessionId, KILO_SESSION);
    assert.equal(result.output, 'KILO-OK');
  });

  it('the dialect is GATED: a claude worker fed kilo events captures neither id nor text', async () => {
    const stub = await writeNdjsonStub('kilo-gate', KILO_FIXTURE);
    const result = await executeWorker(
      makeWorker({ name: 'claude', command: stub.command, args: stub.args }),
      'test prompt',
      { timeout: 10 },
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.sessionId, undefined, 'no other worker may take kilo session ids');
    assert.equal(result.output, '', 'no other worker may take kilo text parts');
  });

  it('opencode 2: a typed error event on stdout lands in result.error with its retry window', async () => {
    // Real opencode 2 shape: one `error` event, exit 1, nothing on stderr.
    const errFixture = [
      `{"type":"step_start","timestamp":1792832439720,"sessionID":"${KILO_SESSION}","part":{"type":"step-start"}}`,
      `{"type":"error","timestamp":1792832439724,"sessionID":"${KILO_SESSION}","error":{"type":"provider.free-limit","message":"Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.","status":429,"retryAfterMs":53990000}}`,
    ];
    const stubPath = join(scriptDir, 'opencode-typed-error.mjs');
    await writeFile(
      stubPath,
      `process.stdout.write(${JSON.stringify(errFixture.join('\n') + '\n')});\nprocess.exit(1);\n`,
      'utf8',
    );
    const result = await executeWorker(
      makeWorker({ name: 'opencode', command: `"${process.execPath}"`, args: [stubPath] }),
      'test prompt',
      { timeout: 10 },
    );
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /free usage limit/i);
    assert.match(result.error ?? '', /retryAfterMs=53990000/, 'the exact reset window must reach the classifier');
    assert.equal(result.sessionId, KILO_SESSION, 'the session id from step_start is still captured');
  });

  it('opencode free-tier probe: a failing run whose CLI log recorded the 429 surfaces the phrase', async () => {
    // Real shape: the CLI writes the Console error to its OWN log and then
    // hangs; stderr stays empty. pa reads the log at settle so the classifier
    // can bench the worker.
    const stateDir = join(scriptDir, 'oc-state');
    await mkdir(join(stateDir, 'log'), { recursive: true });
    const at = new Date().toISOString();
    await writeFile(
      join(stateDir, 'log', 'opencode.log'),
      `timestamp=${at} level=ERROR run=abc message="stream error" providerID=opencode modelID=beam-free error.error="AI_APICallError: Free usage limit reached. Subscribe to OpenCode Go"\n`,
      'utf8',
    );
    const stubPath = join(scriptDir, 'opencode-fail.mjs');
    await writeFile(stubPath, `process.exit(1);\n`, 'utf8');
    const result = await executeWorker(
      makeWorker({ name: 'opencode', command: `"${process.execPath}"`, args: [stubPath], state_dir: stateDir }),
      'test prompt',
      { timeout: 10 },
    );
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /free usage limit/i);
  });

  it('opencode free-tier probe: an OLD log line (before this run) does not taint the failure', async () => {
    const stateDir = join(scriptDir, 'oc-state-old');
    await mkdir(join(stateDir, 'log'), { recursive: true });
    const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await writeFile(
      join(stateDir, 'log', 'opencode.log'),
      `timestamp=${old} level=ERROR run=old error.error="AI_APICallError: Free usage limit reached"\n`,
      'utf8',
    );
    const stubPath = join(scriptDir, 'opencode-fail-old.mjs');
    await writeFile(stubPath, `process.exit(1);\n`, 'utf8');
    const result = await executeWorker(
      makeWorker({ name: 'opencode', command: `"${process.execPath}"`, args: [stubPath], state_dir: stateDir }),
      'test prompt',
      { timeout: 10 },
    );
    assert.equal(result.success, false);
    assert.doesNotMatch(result.error ?? '', /free usage limit/i, 'a stale log line must not bench the worker');
  });
});
