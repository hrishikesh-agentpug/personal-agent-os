import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { join } from 'path';
import { PassThrough, Writable } from 'stream';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { launchAcpSession } from '../src/lib/bus-acp.js';

// Profiles phase-2 follow-up: launchAcpSession spawns the ACP adapter with
// stdio only — env defaulted to process.env, so profile.cli_env never reached
// the child. The fix makes the env explicit:
//   { ...process.env, ...resolveProfileCliEnvSync() }
// — cli_env above ambient (can-fail vs implicit process.env, which leaves the
// ambient value in place).
//
// capture: child_process.spawn is monkey-patched for the call (the module's
// callsite resolves `spawn` off the mutable child_process exports object, and
// CJS require caches it). The fake child answers the ACP `initialize`
// JSON-RPC so launchAcpSession resolves; session.close() ends it.

const childProcess = require('child_process') as typeof import('child_process');

let tempDir: string;

interface CapturedSpawn {
  cmd: string;
  args: readonly string[];
  options: { env?: NodeJS.ProcessEnv };
}

function fakeAcpChild(cap: CapturedSpawn[]): typeof childProcess.spawn {
  return ((cmd: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    cap.push({ cmd, args, options });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        // Reply to every JSON-RPC line so `initialize` resolves.
        for (const line of chunk.toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          try {
            const req = JSON.parse(line) as { id?: number };
            if (req.id !== undefined) {
              stdout.push(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }) + '\n');
            }
          } catch { /* non-JSON noise */ }
        }
        cb();
      },
    });
    const child = Object.assign(new EventEmitter(), {
      pid: 5151,
      stdin,
      stdout,
      stderr,
      killed: false,
      kill(this: { killed: boolean }) { this.killed = true; return true; },
    }) as unknown as import('child_process').ChildProcess;
    return child;
  }) as typeof childProcess.spawn;
}

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

describe('bus-acp: profile.cli_env reaches the ACP child env', () => {
  it('cli_env.CLAUDE_CONFIG_DIR overrides ambient in the spawned adapter env', async () => {
    const dir = join(tempDir, 'cc');
    await createTempConfig(tempDir, [], { profile: { name: 'work', cli_env: { CLAUDE_CONFIG_DIR: dir, ACP_PROFILE_KEY: 'p' } } });

    const savedAmbient = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = '/ambient';
    const savedSpawn = childProcess.spawn;
    const cap: CapturedSpawn[] = [];
    (childProcess as { spawn: unknown }).spawn = fakeAcpChild(cap);
    try {
      const session = await launchAcpSession('devin');
      assert.equal(cap.length, 1, 'one adapter spawn expected');
      assert.equal(cap[0].cmd, 'devin');
      const env = cap[0].options.env ?? {};
      assert.equal(env.CLAUDE_CONFIG_DIR, dir, 'profile.cli_env must override the ambient value');
      assert.equal(env.ACP_PROFILE_KEY, 'p');
      await session.close();
    } finally {
      (childProcess as { spawn: unknown }).spawn = savedSpawn;
      if (savedAmbient === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedAmbient;
    }
  });
});
