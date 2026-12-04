/**
 * WP1 (2026-11-25): the hard-max evaluator and the liveness monitors must read
 * the state dir the Claude-family child REALLY writes. Incident
 * 2026-11-24T21:36:39Z (lane pwa-0_2-th1): `profile.cli_env` set
 * CLAUDE_CONFIG_DIR, so the CLI wrote its session JSONL under
 * `<CLAUDE_CONFIG_DIR>/projects/<slug>` while the monitors scanned
 * `~/.claude/projects/<slug>` — no usable state, no verdict, and a run active
 * half a second earlier was killed at the 3600 s max timeout.
 *
 * Side-effect-free outside a fresh tmp dir (public-tree test convention).
 */
import './test-env-guard.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import type { WorkerConfig } from '../src/types.js';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readUsableStateTail, resolveStateDir, scopeStateDirForCwd } from '../src/state-monitor.js';
import { cwdToClaudeProjectDir } from '../src/lib/lane-engine/session-resume.js';

// The optional third argument is the behaviour under test. Typed through an
// alias so this file also compiles against the two-argument predecessor and
// goes red on its assertions rather than on a type error.
const scope: (stateDir: string, cwd: string, claudeConfigDir?: string) => string = scopeStateDirForCwd;

const CLAUDE_STATE_DIR = '~/.claude/projects';

describe('state dir follows the child CLAUDE_CONFIG_DIR', () => {
  it('T1: relocates a homedir claude state_dir to <CLAUDE_CONFIG_DIR>/projects/<slug>', () => {
    const cfg = join(tmpdir(), 'state-dir-t1', 'cfg');
    assert.equal(
      scope(resolveStateDir(CLAUDE_STATE_DIR), '/x/y', cfg),
      resolve(cfg, 'projects', cwdToClaudeProjectDir('/x/y')),
    );
  });

  it('T2: without a CLAUDE_CONFIG_DIR (absent or blank) the scoped dir is unchanged', () => {
    const unchanged = join(homedir(), '.claude', 'projects', cwdToClaudeProjectDir('/x/y'));
    for (const cfg of [undefined, '', '   ']) {
      assert.equal(scope(resolveStateDir(CLAUDE_STATE_DIR), '/x/y', cfg), unchanged);
    }
  });

  it('T3: a non-Claude state_dir is returned unchanged even when CLAUDE_CONFIG_DIR is set', () => {
    const devin = resolveStateDir('~/.local/share/devin/cli');
    assert.equal(scope(devin, '/x/y', join(tmpdir(), 'state-dir-t3')), devin);
  });

  it('T4: the evaluator read path finds the relocated session file; the old dir does not', async () => {
    const root = mkdtempSync(join(tmpdir(), 'state-dir-t4-'));
    try {
      // A cwd unique to this run, so the real ~/.claude holds no dir for it.
      const cwd = join(root, 'work');
      const cfg = join(root, 'cfg');
      const projectDir = join(cfg, 'projects', cwdToClaudeProjectDir(cwd));
      mkdirSync(projectDir, { recursive: true });
      const line = JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString() });
      writeFileSync(join(projectDir, 's.jsonl'), `${line}\n`);

      const relocated = scope(resolveStateDir(CLAUDE_STATE_DIR), cwd, cfg);
      const tail = await readUsableStateTail(relocated, '*.jsonl', 'claude');
      assert.equal(tail.content, `${line}\n`);
      assert.equal(tail.path, resolve(projectDir, 's.jsonl'));

      const old = scope(resolveStateDir(CLAUDE_STATE_DIR), cwd);
      assert.equal((await readUsableStateTail(old, '*.jsonl', 'claude')).content, null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // T5 (INT-4, e2e): the wiring, not just the seam — a REAL executeWorker run
  // whose worker env carries CLAUDE_CONFIG_DIR must scan the relocated dir at
  // hard-max, proven by the new 'hard-max evaluator verdict' log row's
  // stateDir field (the exact incident-2026-11-24 kill, made observable).
  it('T5: a hard-max run with CLAUDE_CONFIG_DIR in the worker env scans <cfg>/projects, not ~/.claude', async () => {
    const { createTempPaHome, createTempConfig, createTempSecrets, cleanup } = await import('./helpers.js');
    const paHome = await createTempPaHome();
    await createTempSecrets(paHome, '');
    const root = mkdtempSync(join(tmpdir(), 'state-dir-t5-'));
    try {
      const cfg = join(root, 'cfg');
      const slug = cwdToClaudeProjectDir(process.cwd());
      const projectDir = join(cfg, 'projects', slug);
      mkdirSync(projectDir, { recursive: true });

      // Worker: silent hang (idle fires), keeps its session file fresh under
      // the RELOCATED dir so the evaluator has usable state to read.
      const workerScript = join(root, 'hang.js');
      const stateFile = join(projectDir, 's.jsonl');
      await writeFile(workerScript, `
        const fs = require('fs');
        const p = ${JSON.stringify(stateFile)};
        const line = () => JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString() }) + '\\n';
        fs.writeFileSync(p, line());
        setInterval(() => { try { fs.appendFileSync(p, line()); } catch {} }, 300);
        setTimeout(() => {}, 60000);
      `);
      // Judge: returns a kill verdict (each consult = one marker line).
      const markerFile = join(root, 'judge-marker.txt');
      const evalScript = join(root, 'judge.js');
      await writeFile(evalScript, `
        const fs = require('fs');
        fs.appendFileSync(${JSON.stringify(markerFile)}, Date.now() + '\\n');
        process.stdout.write(JSON.stringify({ verdict: 'kill', summary: 'Stop now', reason: 'stuck' }));
      `);

      await createTempConfig(paHome, [
        { name: 'worker-under-test', command: 'node', args: [workerScript], check: 'echo ok', priority: 1 },
        { name: 'evaluator', command: 'node', args: [evalScript], check: 'echo ok', priority: 2 },
      ], { evaluator: { worker: 'evaluator', timeout: 10 } });

      const { executeWorker } = await import('../src/workers.js');
      const worker: WorkerConfig = {
        name: 'worker-under-test', command: 'node', args: [workerScript], check: 'echo ok',
        rate_limit_patterns: [], priority: 1, input_mode: 'arg', check_timeout: 5,
        state_dir: CLAUDE_STATE_DIR, state_pattern: '*.jsonl',
      };
      const result = await executeWorker(worker, 'unused', {
        timeout: 4, idleTimeout: 1, suppressExitAlert: true,
        env: { CLAUDE_CONFIG_DIR: cfg }, // the worker env — exactly the incident's shape
      });
      assert.equal(result.success, false, JSON.stringify(result));
      assert.ok(result.error?.includes('exceeded max timeout'), `expected hard-max kill, got: ${result.error}`);
      assert.ok(existsSync(markerFile), 'judge was never consulted at hard-max');

      // The verdict row must name the RELOCATED dir, never ~/.claude.
      const { flushLog } = await import('../src/lib/log.js');
      await flushLog();
      const raw = await readFile(join(paHome, 'app.log.jsonl'), 'utf8');
      const rows = raw.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);
      const verdictRows = rows.filter((r) => r.module === 'worker-exec' && r.message === 'hard-max evaluator verdict');
      assert.ok(verdictRows.length >= 1, `no hard-max verdict row; log: ${raw.slice(0, 2000)}`);
      for (const row of verdictRows) {
        assert.equal(row.stateDir, resolve(projectDir), `verdict row scanned the wrong dir: ${JSON.stringify(row)}`);
        assert.equal(String(row.stateDir).startsWith(join(homedir(), '.claude')), false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      await cleanup(paHome);
    }
  });
});
