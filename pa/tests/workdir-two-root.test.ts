/**
 * WORKDIR defaults in two-root mode (restructure WP-B, SPEC §5.7 step 3 /
 * WP-14 spike verdict "cwd=P").
 *
 * The three WORKDIR call sites must default to the PROFILE root when a
 * profile root is configured, and to the framework root — byte-identical to
 * the pre-WP-B default — when the switch is OFF (single mode, the SPEC §5.7
 * single-mode equivalence bar). Env/seam precedence is pinned too:
 * PA_RUN_PUSH_LANDING_REPO and the skill cwd still win over the run.ts
 * fallback; deps.repoRootFn still wins over the bus-drain default.
 *
 * The framework root in this suite is the repo this test compiles into
 * (walkUpToRepoRoot finds pa/package.json above dist/), the same root the
 * migrated modules resolve from their own compiled locations.
 */
import './test-env-guard.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile as writeFileAsync } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { runBusDrain } from '../src/lib/maintenance/jobs/bus-drain.js';
import { resolvePushLandingRepoRoot } from '../src/commands/run.js';
import { steerWorkdirDefault } from '../src/lib/model-router/steer-resolve.js';
import { frameworkRoot, resetRootsCacheForTests } from '../src/lib/roots.js';
import {
  registerBusAddress,
  sendBusMessage,
  busCursorPath,
  _resetBusQueueForTest,
} from '../src/lib/bus-queue.js';
import type { CommandResult, PaConfig, RunOptions, WorkerConfig } from '../src/types.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

let base: string;
/** Valid profile root (git top + pa-profile.json), disjoint from F. */
let P: string;

const WORKER: WorkerConfig = {
  name: 'testworker',
  command: 'testworker',
  args: ['{prompt_file}'],
  check: 'testworker --version',
  rate_limit_patterns: [],
  priority: 1,
};

const ctx: MaintenanceJobContext = { now: Date.now(), everyMs: 60_000 };

/** Scope process.env + reset the roots cache around one assertion block. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  resetRootsCacheForTests();
  try { return await fn(); } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetRootsCacheForTests();
  }
}

before(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'workdir-two-root-')));
  P = join(base, 'profile');
  mkdirSync(P, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: P }).status, 0, 'git init for profile root');
  writeFileSync(
    join(P, 'pa-profile.json'),
    JSON.stringify({ kind: 'profile', contract: 1, profile: 'workdir-two-root', backlog_prefix: 'SB' }),
  );
});

after(() => { rmSync(base, { recursive: true, force: true }); });

test('steer-resolve workdir default: profile root in two-root mode', async () => {
  await withEnv({ PA_PROFILE_ROOT: P }, async () => {
    assert.equal(await steerWorkdirDefault(), P);
  });
});

test('steer-resolve workdir default: framework root in single mode (equivalence)', async () => {
  await withEnv({ PA_PROFILE_ROOT: undefined }, async () => {
    // PA_HOME (set by test-env-guard/createTempPaHome) has no config.yaml
    // here, so no profile.data_repo exists — the default-off switch.
    assert.equal(await steerWorkdirDefault(), await frameworkRoot(__filename));
  });
});

test('bus-drain default (no repoRootFn): spawn cwd is the profile root in two-root mode', async () => {
  const dir = await createTempPaHome();
  _resetBusQueueForTest();
  try {
    await registerBusAddress('devin:off-p', { capabilities: ['hooks', 'spawn'], worker: 'testworker' });
    await sendBusMessage({ from: 'cli@a', to: 'devin:off-p', body: 'two-root cwd probe' });
    // Stale cursor: a hooks capability alone must not suppress the drain.
    await writeFileAsync(
      busCursorPath('devin:off-p'),
      JSON.stringify({ last_event: 'inbox', last_event_at: new Date(Date.now() - 10 * 60_000).toISOString(), pid: 9999 }),
      'utf8',
    );
    const calls: RunOptions[] = [];
    await withEnv({ PA_PROFILE_ROOT: P }, async () => {
      await runBusDrain(ctx, {
        executeFn: async (_w, _p, options): Promise<CommandResult> => {
          calls.push(options);
          return { success: true, output: 'done', exitCode: 0 };
        },
        loadConfigFn: async () => ({ workers: [WORKER] } as unknown as PaConfig),
        // NO repoRootFn — the DEFAULT under test.
      });
    });
    assert.equal(calls.length, 1, 'one spawn for the offline address');
    assert.equal(calls[0].cwd, P, 'bus worker cwd must default to the profile root in two-root mode');
  } finally {
    _resetBusQueueForTest();
    await cleanup(dir);
  }
});

test('bus-drain default (no repoRootFn): spawn cwd is the framework root in single mode', async () => {
  const dir = await createTempPaHome();
  _resetBusQueueForTest();
  try {
    await registerBusAddress('devin:off-s', { capabilities: ['hooks', 'spawn'], worker: 'testworker' });
    await sendBusMessage({ from: 'cli@a', to: 'devin:off-s', body: 'single-mode cwd probe' });
    await writeFileAsync(
      busCursorPath('devin:off-s'),
      JSON.stringify({ last_event: 'inbox', last_event_at: new Date(Date.now() - 10 * 60_000).toISOString(), pid: 9999 }),
      'utf8',
    );
    const calls: RunOptions[] = [];
    await withEnv({ PA_PROFILE_ROOT: undefined }, async () => {
      await runBusDrain(ctx, {
        executeFn: async (_w, _p, options): Promise<CommandResult> => {
          calls.push(options);
          return { success: true, output: 'done', exitCode: 0 };
        },
        loadConfigFn: async () => ({ workers: [WORKER] } as unknown as PaConfig),
      });
    });
    assert.equal(calls.length, 1, 'one spawn for the offline address');
    assert.equal(calls[0].cwd, await frameworkRoot(__filename), 'single mode must keep the framework-root cwd (byte-identical default)');
  } finally {
    _resetBusQueueForTest();
    await cleanup(dir);
  }
});

test('bus-drain deps.repoRootFn seam still wins over the new default', async () => {
  const dir = await createTempPaHome();
  _resetBusQueueForTest();
  try {
    await registerBusAddress('devin:off-seam', { capabilities: ['hooks', 'spawn'], worker: 'testworker' });
    await sendBusMessage({ from: 'cli@a', to: 'devin:off-seam', body: 'seam precedence probe' });
    await writeFileAsync(
      busCursorPath('devin:off-seam'),
      JSON.stringify({ last_event: 'inbox', last_event_at: new Date(Date.now() - 10 * 60_000).toISOString(), pid: 9999 }),
      'utf8',
    );
    const calls: RunOptions[] = [];
    await withEnv({ PA_PROFILE_ROOT: P }, async () => {
      await runBusDrain(ctx, {
        executeFn: async (_w, _p, options): Promise<CommandResult> => {
          calls.push(options);
          return { success: true, output: 'done', exitCode: 0 };
        },
        loadConfigFn: async () => ({ workers: [WORKER] } as unknown as PaConfig),
        repoRootFn: async () => 'D:/seam/root',
      });
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cwd, 'D:/seam/root', 'deps.repoRootFn keeps exact precedence');
  } finally {
    _resetBusQueueForTest();
    await cleanup(dir);
  }
});

test('push-landing fallback: profile root in two-root mode, framework root in single mode', async () => {
  await withEnv({ PA_PROFILE_ROOT: P, PA_RUN_PUSH_LANDING_REPO: undefined }, async () => {
    assert.equal(await resolvePushLandingRepoRoot(undefined), P);
  });
  await withEnv({ PA_PROFILE_ROOT: undefined, PA_RUN_PUSH_LANDING_REPO: undefined }, async () => {
    assert.equal(await resolvePushLandingRepoRoot(undefined), await frameworkRoot(__filename));
  });
});

test('push-landing precedence unchanged: env seam first, then skill cwd, fallback last', async () => {
  // Seam beats everything, including a skill cwd (documented order:
  // PA_RUN_PUSH_LANDING_REPO → skillCwd → profile-root fallback).
  await withEnv({ PA_PROFILE_ROOT: P, PA_RUN_PUSH_LANDING_REPO: join(base, 'seam-repo') }, async () => {
    assert.equal(await resolvePushLandingRepoRoot(join(base, 'skill-cwd')), join(base, 'seam-repo'));
  });
  // With the seam absent, the skill cwd wins over the fallback.
  await withEnv({ PA_PROFILE_ROOT: P, PA_RUN_PUSH_LANDING_REPO: undefined }, async () => {
    assert.equal(await resolvePushLandingRepoRoot(join(base, 'skill-cwd')), join(base, 'skill-cwd'));
  });
});
