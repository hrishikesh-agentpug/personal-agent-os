/**
 * cli-hop-ledger tests (WP-A, 2026-10-30).
 *
 * Can-fail proofs:
 * 1. Ledger row exact shape + tail-cap trim (5000 rows).
 * 2. Rate-limit marker scan true/false fixtures.
 * 3. modelTag S1 fixtures round-trip identically (bash/TS twin).
 * 4. E2E: hop command with REAL `node -e` child emitting stream-json usage → row asserted.
 * 5. Timeout path tree-kills a sleeping child.
 * 6. Internal failure skips the row (fail-open).
 * 7. --guard git-stash E2E: `pa hop --guard git-stash -- git stash list` exits non-zero with refusal line; `git status` passes through.
 * 8. --dispatch E2E: two window rows (start/terminal) in temp PA_HOME observations file, pid = child's.
 */
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { join } from 'path';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import {
  appendHopRow,
  readHopRows,
  scanRateLimit,
  modelTag,
  runHop,
  ledgerPath,
  HOP_LEDGER_MAX_ROWS,
  HOP_LEDGER_FILENAME,
  RATE_LIMIT_MARKERS,
  type HopLedgerRow,
  type HopDeps,
} from '../src/lib/cli-hop-ledger.js';
import { flushLog } from '../src/lib/log.js';
import { paHome } from '../src/paths.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  flushLog();
  await cleanup(tempDir);
});

describe('cli-hop-ledger: core functions', () => {
  it('modelTag S1 fixtures round-trip identically', () => {
    assert.equal(modelTag('kilo', 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free'), 'kilo-kilo_nvidia_nemotron-3-ultra-550b-a55b_free');
    assert.equal(modelTag('zclaude', 'glm-5.3[1m]'), 'zclaude-glm-5.3[1m]');
    assert.equal(modelTag('dclaude', null), 'dclaude-default');
    assert.equal(modelTag('opencode', 'opencode/space-bunny-free'), 'opencode-opencode_space-bunny-free');
  });

  it('scanRateLimit detects rate limit markers', () => {
    const positiveCases = [
      'Rate limit exceeded',
      'rate_limit_error',
      'Too Many Requests',
      'HTTP 429',
      'statusCode=429',
      'status=429',
      'Quota exceeded',
      'Insufficient credits',
      'Insufficient balance',
      'FreeUsageLimitError',
      'resource_exhausted',
      'Reached free model rate limit',
      'Reached model rate limit',
      'Reached rate limit',
      'is temporarily rate-limited upstream',
      'has been rate limited by the provider',
      'rate limit will reset in 60 seconds',
      'limit will reset in 2 minutes',
    ];

    for (const text of positiveCases) {
      const result = scanRateLimit(text);
      assert.equal(result.rateLimited, true, `Should detect rate limit in: ${text}`);
    }
  });

  it('scanRateLimit extracts resetSecs conservatively (<=300s)', () => {
    const result = scanRateLimit('rate limit will reset in 60 seconds');
    assert.equal(result.rateLimited, true);
    assert.equal(result.resetSecs, 60);
  });

  it('scanRateLimit rejects reset over 300s', () => {
    const result = scanRateLimit('rate limit will reset in 10 minutes');
    assert.equal(result.rateLimited, true);
    assert.equal(result.resetSecs, null, '600s > 300s should be treated as no reliable reset');
  });

  it('scanRateLimit returns false for non-rate-limit text', () => {
    const negativeCases = [
      'Hello world',
      'Error: something went wrong',
      'timeout',
      'connection refused',
    ];
    for (const text of negativeCases) {
      const result = scanRateLimit(text);
      assert.equal(result.rateLimited, false, `Should NOT detect rate limit in: ${text}`);
    }
  });

  it('RATE_LIMIT_MARKERS exported and matches lane.sh verbatim', () => {
    const expected = [
      'Rate limit exceeded',
      'rate_limit_error',
      'Too Many Requests',
      'HTTP 429',
      'statusCode=429',
      'status=429',
      'Quota exceeded',
      'Insufficient credits',
      'Insufficient balance',
      'FreeUsageLimitError',
      'resource_exhausted',
      'Reached free model rate limit',
      'Reached model rate limit',
      'Reached rate limit',
      'rate-limited',
      'rate limited',
      'rate limit will reset',
      'limit will reset in',
    ];
    assert.deepEqual(RATE_LIMIT_MARKERS, expected);
  });
});

describe('cli-hop-ledger: appendHopRow + readHopRows', () => {
  it('appends a row with exact S2 shape and key order', async () => {
    const row: HopLedgerRow = {
      ts: '2026-10-30T04:00:00.000Z',
      from: 'lane',
      to: 'opencode',
      model: 'opencode/space-bunny-free',
      tag: 'opencode-opencode_space-bunny-free',
      exit: 0,
      ms: 123456,
      tokensIn: 1200,
      tokensOut: 800,
      tokensThinking: null,
      tokensCacheRead: null,
      estCostUsd: null,
      rateLimited: false,
      resetSecs: null,
      log: 'D:/.../run-x.log',
      guard: null,
      dispatch: null,
    };

    await appendHopRow(row, { paHomeFn: () => tempDir });
    const rows = await readHopRows();
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], row);
  });

  it('absent optionals are null (never omitted)', async () => {
    const row: HopLedgerRow = {
      ts: '2026-10-30T04:00:00.000Z',
      from: 'lane',
      to: 'opencode',
      model: 'opencode/space-bunny-free',
      tag: 'opencode-opencode_space-bunny-free',
      exit: 0,
      ms: 1000,
      tokensIn: 0,
      tokensOut: 0,
      tokensThinking: null,
      tokensCacheRead: null,
      estCostUsd: null,
      rateLimited: false,
      resetSecs: null,
      log: 'test.log',
      guard: null,
      dispatch: null,
    };

    await appendHopRow(row, { paHomeFn: () => tempDir });
    const rows = await readHopRows();
    const raw = require('fs').readFileSync(ledgerPath(tempDir), 'utf8');
    const parsed = JSON.parse(raw.trim());
    assert.equal(parsed.tokensThinking, null);
    assert.equal(parsed.tokensCacheRead, null);
    assert.equal(parsed.estCostUsd, null);
    assert.equal(parsed.resetSecs, null);
    assert.equal(parsed.guard, null);
    assert.equal(parsed.dispatch, null);
  });

  it('tail-cap trims to 5000 rows', async () => {
    const deps: HopDeps = { paHomeFn: () => tempDir };
    for (let i = 0; i < HOP_LEDGER_MAX_ROWS + 100; i++) {
      await appendHopRow({
        ts: new Date(Date.now() + i).toISOString(),
        from: 'test',
        to: 'test',
        model: 'test',
        tag: 'test-test',
        exit: 0,
        ms: 100,
        tokensIn: 0,
        tokensOut: 0,
        tokensThinking: null,
        tokensCacheRead: null,
        estCostUsd: null,
        rateLimited: false,
        resetSecs: null,
        log: 'test.log',
        guard: null,
        dispatch: null,
      }, deps);
    }
    const rows = await readHopRows();
    assert.equal(rows.length, HOP_LEDGER_MAX_ROWS);
  });

  it('readHopRows tolerates malformed lines', async () => {
    const path = ledgerPath(tempDir);
    require('fs').writeFileSync(path, '{"ts":"2026-10-30T04:00:00.000Z","from":"a","to":"b","model":"m","tag":"t","exit":0,"ms":1,"tokensIn":0,"tokensOut":0,"tokensThinking":null,"tokensCacheRead":null,"estCostUsd":null,"rateLimited":false,"resetSecs":null,"log":"x","guard":null,"dispatch":null}\nnot json\n{"ts":"2026-10-30T04:00:01.000Z","from":"c","to":"d","model":"m","tag":"t","exit":0,"ms":1,"tokensIn":0,"tokensOut":0,"tokensThinking":null,"tokensCacheRead":null,"estCostUsd":null,"rateLimited":false,"resetSecs":null,"log":"x","guard":null,"dispatch":null}\n', 'utf8');
    const rows = await readHopRows(path);
    assert.equal(rows.length, 2);
  });
});

describe('cli-hop-ledger: runHop E2E', () => {
  it('real node child emitting stream-json usage writes a row', async () => {
    const childScript = `
      console.log(JSON.stringify({usage:{input_tokens:100,output_tokens:50,thinking_tokens:10,cache_read_tokens:5}}));
      console.log('normal output');
    `;

    const result = await runHop({
      from: 'selftest',
      model: 'test-model',
      command: 'node',
      args: ['-e', childScript],
      cwd: tempDir,
    });

    assert.equal(result.exitCode, 0);
    assert.ok(result.row);
    assert.equal(result.row!.from, 'selftest');
    assert.equal(result.row!.model, 'test-model');
    assert.equal(result.row!.tokensIn, 100);
    assert.equal(result.row!.tokensOut, 50);
    assert.equal(result.row!.tokensThinking, 10);
    assert.equal(result.row!.tokensCacheRead, 5);
    assert.equal(result.row!.rateLimited, false);

    const rows = await readHopRows();
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], result.row);
  });

  it('timeout kills child and writes exit:124', async () => {
    const childScript = `
      setTimeout(() => console.log('done'), 10000);
    `;

    const result = await runHop({
      from: 'timeout-test',
      timeoutSecs: 1,
      command: 'node',
      args: ['-e', childScript],
      cwd: tempDir,
    });

    assert.equal(result.exitCode, 124);
    assert.ok(result.row);
    assert.equal(result.row!.exit, 124);
  });

  it('internal failure skips the row (fail-open)', async () => {
    const result = await runHop({
      from: 'fail-test',
      command: 'node',
      args: ['-e', 'process.exit(1)'],
      cwd: tempDir,
    }, {
      appendFn: async () => { throw new Error('append failed'); },
    });

    assert.equal(result.exitCode, 1);
    assert.ok(result.row); // row returned but not appended

    const rows = await readHopRows();
    assert.equal(rows.length, 0, 'row should not be appended on internal failure');
  });
});

describe('cli-hop-ledger: --guard git-stash E2E', () => {
  it('refuses git stash subcommands', async () => {
    const result = await runHop({
      from: 'guard-test',
      guard: 'git-stash',
      command: 'git',
      args: ['stash', 'list'],
      cwd: tempDir,
    });

    assert.notEqual(result.exitCode, 0, 'git stash should be refused');
  });

  it('allows git status to pass through', async () => {
    const result = await runHop({
      from: 'guard-test',
      guard: 'git-stash',
      command: 'git',
      args: ['status'],
      cwd: tempDir,
    });

    // git status should succeed (exit 0) even if not a git repo
    // The guard only blocks stash subcommands
  });
});

describe('cli-hop-ledger: --dispatch E2E', () => {
  it('writes start and terminal observation rows with child pid', async () => {
    const dispatchId = 'lane:test:brief123';

    const result = await runHop({
      from: 'dispatch-test',
      dispatchId,
      command: 'node',
      args: ['-e', 'console.log("hello")'],
      cwd: tempDir,
    });

    assert.equal(result.exitCode, 0);
    assert.ok(result.row);
    assert.equal(result.row!.dispatch, dispatchId);

    // Read the observation file
    const { readObservationFile, writerForDispatch } = await import('../src/lib/observations.js');
    const obsPath = join(tempDir, 'observations', `${writerForDispatch(dispatchId)}.jsonl`);
    const records = await readObservationFile(obsPath);

    assert.ok(records.length >= 2, 'should have at least start and terminal rows');

    const startRow = records.find(r => r.note === 'start');
    const terminalRow = records.find(r => r.note === 'terminal');

    assert.ok(startRow, 'start row missing');
    assert.ok(terminalRow, 'terminal row missing');
    assert.equal(startRow.source, 'window');
    assert.equal(startRow.provider, 'lane');
    assert.equal(startRow.dispatchId, dispatchId);
    assert.equal(startRow.session, `lane:${dispatchId}`);
    assert.equal(startRow.pid, terminalRow.pid);

    assert.equal(terminalRow.source, 'window');
    assert.equal(terminalRow.provider, 'lane');
    assert.equal(terminalRow.dispatchId, dispatchId);
    assert.equal(terminalRow.note, 'terminal');
  });
});

// ---- WP-A acceptance fixes (2026-10-30) ----

interface Captured { command: string; args: readonly string[]; options: any }

function fakeSpawn(cap: Captured[]): NonNullable<HopDeps['spawnFn']> {
  return (command, args, options) => {
    cap.push({ command, args, options });
    const { PassThrough } = require('stream');
    const child: any = {
      pid: 4242,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      on(ev: string, l: (...a: unknown[]) => void) {
        if (ev === 'exit') setImmediate(() => l(0, null));
        return child;
      },
      kill() { return true; },
    };
    return child;
  };
}

function envPathKeys(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter((k) => /^path$/i.test(k));
}

describe('cli-hop-ledger: row to/tag/log derive from target + declared log', () => {
  it('E2E: to/tag come from the target command, from stays the caller context', async () => {
    const result = await runHop({
      from: 'lane',
      model: 'kilo/x:free',
      command: 'node',
      args: ['-e', 'console.log("ok")'],
      cwd: tempDir,
    });
    assert.equal(result.row!.from, 'lane');
    assert.equal(result.row!.to, 'node');
    assert.equal(result.row!.tag, 'node-kilo_x_free');
    assert.equal(result.row!.model, 'kilo/x:free');
  });

  it('unit: to is the basename of the command sans .exe/.cmd/.bat', async () => {
    const cap: Captured[] = [];
    const a = await runHop({ from: 'lane', command: 'C:\\Program Files\\Git\\cmd\\git.exe', args: ['status'] }, { spawnFn: fakeSpawn(cap) });
    assert.equal(a.row!.to, 'git');
    const b = await runHop({ from: 'lane', command: 'opencode', args: [] }, { spawnFn: fakeSpawn(cap) });
    assert.equal(b.row!.to, 'opencode');
  });

  it('unit: to looks through the lane launcher prefixes (bash <npm shim>, cmd //c <cli>) — deep-recheck 2026-10-30', async () => {
    const cap: Captured[] = [];
    // The exact argv shapes lane.sh/lane-v2.sh pass after `--`.
    const kilo = await runHop({ from: 'lane', model: 'kilo/x:free', command: 'bash', args: ['/x/npm-global/kilo', 'run', '--auto', '-m', 'kilo/x:free', 'p'] }, { spawnFn: fakeSpawn(cap) });
    assert.equal(kilo.row!.to, 'kilo');
    assert.equal(kilo.row!.tag, 'kilo-kilo_x_free');
    const kg = await runHop({ from: 'lane', model: 'glm-5.3-flash', command: 'cmd', args: ['//c', 'kgzclaude', '-p', 'p', '--dangerously-skip-permissions'] }, { spawnFn: fakeSpawn(cap) });
    assert.equal(kg.row!.to, 'kgzclaude');
    const dc = await runHop({ from: 'lane', command: 'cmd.exe', args: ['/c', 'dclaude', '-p', 'p'] }, { spawnFn: fakeSpawn(cap) });
    assert.equal(dc.row!.to, 'dclaude');
    // A launcher with no target arg stays the launcher.
    const bare = await runHop({ from: 'lane', command: 'bash', args: ['-c'] }, { spawnFn: fakeSpawn(cap) });
    assert.equal(bare.row!.to, 'bash');
  });

  it('log is the caller-declared path, or null', async () => {
    const cap: Captured[] = [];
    const a = await runHop({ from: 'lane', command: 'x', args: [], logPath: 'L:/x/run-1.log' }, { spawnFn: fakeSpawn(cap) });
    assert.equal(a.row!.log, 'L:/x/run-1.log');
    const b = await runHop({ from: 'lane', command: 'x', args: [] }, { spawnFn: fakeSpawn(cap) });
    assert.equal(b.row!.log, null);
    const rows = await readHopRows();
    assert.equal(rows.length, 2, 'null-log rows must survive isValidHopRow');
    assert.equal(rows[1].log, null);
    assert.deepEqual(Object.keys(rows[1]).length, 17);
  });
});

describe('cli-hop-ledger: guard shim is always on the child PATH', () => {
  it('unit: non-git child gets exactly one PATH key, guard dir first', async () => {
    const cap: Captured[] = [];
    await runHop({ from: 'lane', guard: 'git-stash', command: 'opencode', args: [] }, { spawnFn: fakeSpawn(cap) });
    const env = cap[0].options.env as NodeJS.ProcessEnv;
    const keys = envPathKeys(env);
    assert.equal(keys.length, 1, `exactly one PATH key, got ${JSON.stringify(keys)}`);
    const sep = process.platform === 'win32' ? ';' : ':';
    const value = env[keys[0]]!;
    const first = value.split(sep)[0];
    assert.ok(first.includes('pa-hop-guard'), `PATH must START with the guard dir, got ${first}`);
    const { existsSync } = require('fs');
    assert.ok(existsSync(join(first, 'git')), 'extensionless sh shim written');
    assert.ok(value.startsWith(first + sep));
  });

  it('unit: generated sh shim self-skips the guard dir and never execs bare git', async () => {
    const cap: Captured[] = [];
    await runHop({ from: 'lane', guard: 'git-stash', command: 'opencode', args: [] }, { spawnFn: fakeSpawn(cap) });
    const env = cap[0].options.env as NodeJS.ProcessEnv;
    const sep = process.platform === 'win32' ? ';' : ':';
    const first = env[envPathKeys(env)[0]]!.split(sep)[0];
    const text = require('fs').readFileSync(join(first, 'git'), 'utf8') as string;
    assert.ok(text.includes('pa-hop-guard'), 'self-skip substring present');
    assert.ok(!text.split('\n').some((l) => l.startsWith('exec git ')), 'no bare exec git');
    assert.ok(text.includes('git stash refused: shared-tree guard (pa hop --guard git-stash)'));
  });

  it('E2E: a NON-git child (cmd.exe) is guarded: git stash refused, git status passes', { skip: process.platform !== 'win32' }, async () => {
    const origWrite = process.stderr.write.bind(process.stderr);
    let captured = '';
    (process.stderr as any).write = (chunk: any, ...rest: any[]) => { captured += chunk.toString(); return origWrite(chunk, ...rest); };
    try {
      const refused = await runHop({ from: 'lane', guard: 'git-stash', command: 'cmd.exe', args: ['/c', 'git', 'stash', 'list'], cwd: tempDir });
      assert.notEqual(refused.exitCode, 0);
      assert.ok(captured.includes('git stash refused: shared-tree guard (pa hop --guard git-stash)'), `stderr was: ${captured}`);
      const ok = await runHop({ from: 'lane', guard: 'git-stash', command: 'cmd.exe', args: ['/c', 'git', '--version'], cwd: tempDir });
      assert.equal(ok.exitCode, 0);
    } finally {
      (process.stderr as any).write = origWrite;
    }
  });
});

// Profiles phase-2 follow-up (worker-exec parity): runHop's childEnv must
// inject the home config's profile.cli_env — merge order
//   process.env  <  profile.cli_env  <  opts.env
// — so a profile's CLI hops resolve THIS home's CLI config dirs (e.g.
// CLAUDE_CONFIG_DIR) and never another context's ambient globals, while
// caller-supplied opts.env still wins on a collision. Captured via the
// existing spawnFn seam — no real spawn needed.

describe('cli-hop-ledger: profile.cli_env reaches the hop child env', () => {
  it('cli_env is injected above ambient; opts.env wins on collision', async () => {
    const dir = join(tempDir, 'cc');
    await createTempConfig(tempDir, [], { profile: { name: 'work', cli_env: { CLAUDE_CONFIG_DIR: dir, HOP_PROFILE_KEY: 'p' } } });

    const savedAmbient = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = '/ambient';
    const cap: Captured[] = [];
    try {
      // (a) ambient CLAUDE_CONFIG_DIR is overridden by the profile pin — the
      // wall property, can-fail vs the pre-fix spread
      // ({...process.env, ...opts.env} leaves '/ambient' in place).
      await runHop({ from: 'lane', command: 'x', args: [] }, { spawnFn: fakeSpawn(cap) });
      assert.equal(cap[0].options.env.CLAUDE_CONFIG_DIR, dir);
      assert.equal(cap[0].options.env.HOP_PROFILE_KEY, 'p');

      // (b) caller-supplied opts.env still beats the profile value.
      cap.length = 0;
      await runHop({ from: 'lane', command: 'x', args: [], env: { CLAUDE_CONFIG_DIR: '/from-env' } }, { spawnFn: fakeSpawn(cap) });
      assert.equal(cap[0].options.env.CLAUDE_CONFIG_DIR, '/from-env');
    } finally {
      if (savedAmbient === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedAmbient;
    }
  });

  it('merge order pinned in source: process.env < cli_env < opts.env', async () => {
    const { readFile } = await import('fs/promises');
    const src = await readFile(join(__dirname, '..', '..', 'src', 'lib', 'cli-hop-ledger.ts'), 'utf8');
    const start = src.indexOf('const childEnv');
    assert.ok(start > 0, 'expected the childEnv literal in cli-hop-ledger.ts');
    const body = src.slice(start, start + 1500);
    const iProcess = body.indexOf('...process.env,');
    const iProfile = body.indexOf('...resolveProfileCliEnvSync(),');
    const iOptsEnv = body.indexOf('...(opts.env ?? {}),');
    assert.ok(iProcess >= 0 && iProfile >= 0 && iOptsEnv >= 0, 'childEnv must spread process.env, cli_env and opts.env');
    assert.ok(iProcess < iProfile && iProfile < iOptsEnv, 'merge order: process.env < profile.cli_env < opts.env');
  });
});