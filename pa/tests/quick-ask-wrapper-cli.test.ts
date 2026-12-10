/**
 * Quick-ask / glance-writer against a WRAPPER cli (a zclaude.bat-shaped launcher).
 * The fake wrapper prints a banner to stdout, refuses to run without
 * ZHIPU_API_KEY, then prints one claude-style JSON result line. On win32 it is
 * a real .bat, so the spawn path (cmd/bat needs a shell) is exercised too.
 * NOTE: the PA_HOME assignment MUST stay above the other imports (CJS emit order).
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.PA_HOME = join(tmpdir(), `quick-ask-wrapper-test-${process.pid}-${Date.now()}`);

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { toolLessModelCall } from '../src/lib/model-router/quick-ask.js';
import { defaultFamilyRunner, glanceWriterArgs, glanceWriterEnv, parseFamilyJsonOutput } from '../src/lib/model-router/glance-writer.js';
import { rmRetry } from './rm-retry.js';

const dir = join(process.env.PA_HOME as string, 'fake-bin');
let wrapper = '';
let savedKey: string | undefined;

before(() => {
  mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    wrapper = join(dir, 'fake-zclaude.bat');
    const lines = [
      '@echo off',
      'echo Z.AI wrapper banner line 1',
      'echo Z.AI wrapper banner line 2',
      'if "%ZHIPU_API_KEY%"=="" (',
      '  echo ERROR: ZHIPU_API_KEY is not set 1>&2',
      '  exit /b 1',
      ')',
      'more >nul',
      'echo {"type":"result","is_error":false,"result":"fake answer"}',
    ];
    writeFileSync(wrapper, lines.join('\r\n') + '\r\n');
  } else {
    wrapper = join(dir, 'fake-zclaude');
    writeFileSync(wrapper, [
      '#!/bin/sh',
      'echo "Z.AI wrapper banner line 1"',
      'echo "Z.AI wrapper banner line 2"',
      'if [ -z "$ZHIPU_API_KEY" ]; then echo "ERROR: ZHIPU_API_KEY is not set" >&2; exit 1; fi',
      'cat >/dev/null',
      'echo \'{"type":"result","is_error":false,"result":"fake answer"}\'',
      '',
    ].join('\n'));
    chmodSync(wrapper, 0o755);
  }
  savedKey = process.env.ZHIPU_API_KEY;
  process.env.ZHIPU_API_KEY = 'dummy-key-for-test';
});

after(async () => {
  if (savedKey === undefined) delete process.env.ZHIPU_API_KEY;
  else process.env.ZHIPU_API_KEY = savedKey;
  await rmRetry(process.env.PA_HOME as string);
});

describe('wrapper cli through the tool-less model path', () => {
  it('quick-ask rung 2 gets the answer past the banner, with the launch secret forwarded', async () => {
    const res = await toolLessModelCall({ cli: 'zclaude', command: wrapper, model: 'fake-model' }, 'say hi', 20_000);
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.text, 'fake answer');
  });

  it('the glance family runner reaches the wrapper and its output parses', async () => {
    const run = await defaultFamilyRunner({
      command: wrapper, args: glanceWriterArgs('fake-model'), env: glanceWriterEnv(process.env),
      cwd: dir, timeoutMs: 20_000, prompt: 'say hi',
    });
    assert.equal(run.ok, true);
    if (!run.ok) return;
    const parsed = parseFamilyJsonOutput(run.stdout) as { result?: string } | undefined;
    assert.equal(parsed?.result, 'fake answer');
  });

  it('glanceWriterEnv forwards the member secret allowlist and nothing else extra', () => {
    const env = glanceWriterEnv({ PATH: '/bin', ZHIPU_API_KEY: 'k', CLAUDE_CODE_GIT_BASH_PATH: 'fake-bash-path', OPENAI_API_KEY: 'no' });
    assert.deepEqual(env, { PATH: '/bin', ZHIPU_API_KEY: 'k', CLAUDE_CODE_GIT_BASH_PATH: 'fake-bash-path' });
  });
});

describe('parseFamilyJsonOutput', () => {
  it('parses banner lines followed by a json line, and plain json', () => {
    assert.deepEqual(parseFamilyJsonOutput('banner 1\nbanner 2\n{"result":"x"}\n'), { result: 'x' });
    assert.deepEqual(parseFamilyJsonOutput(' {"result":"y"} \n'), { result: 'y' });
    assert.deepEqual(parseFamilyJsonOutput('{"a":1}\r\nnoise\r\n{"result":"z"}\r\n'), { result: 'z' });
  });
  it('returns undefined for garbage', () => {
    assert.equal(parseFamilyJsonOutput('no json here\nat all'), undefined);
    assert.equal(parseFamilyJsonOutput('{broken\n'), undefined);
    assert.equal(parseFamilyJsonOutput(''), undefined);
  });
});
