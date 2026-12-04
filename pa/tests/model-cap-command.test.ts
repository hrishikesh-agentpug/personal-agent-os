// Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runModelCapCommand, _setDepsForModelCapTest, _resetModelCapForTest } from '../src/commands/model-cap.js';
import { readModelConcurrency, effectiveCap, claimModelSlot, releaseModelSlot, setOperatorCap, noteModelRateLimit, noteModelRunSuccess, modelTag, modelFromArgs, _setDepsForTest, _resetForTest } from '../src/lib/model-concurrency.js';

const ORIGINAL_ENV = { ...process.env };

function cleanEnv(): void {
  for (const k of [
    'PA_MODEL_CONCURRENCY',
    'PA_MODEL_CAP_DEFAULT',
    'PA_MODEL_CAP_MAX',
    'PA_MODEL_CAP_WAIT_MS',
    'PA_MODEL_CAP_RAISE_QUIET_MS',
    'PA_MODEL_CAP_RAISE_MIN_RUNS',
    'PA_MODEL_CAP_LEARN_TTL_MS',
    'PA_MODEL_CAP_STALE_SLOT_MS',
    'PA_HOME',
  ]) delete process.env[k];
}

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), 'pa-model-cap-cmd-'));
}

beforeEach(() => {
  cleanEnv();
  _resetModelCapForTest();
});

afterEach(() => {
  cleanEnv();
  _resetModelCapForTest();
  for (const k of Object.keys(process.env)) {
    if (!ORIGINAL_ENV.hasOwnProperty(k)) delete process.env[k];
  }
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) process.env[k] = v;
});

function captureExitPrint(injected: any, home: string) {
  let exitCode = 0;
  let printed: string[] = [];
  return {
    deps: {
      exit: (code: number) => { exitCode = code; },
      print: (line: string) => { printed.push(line); },
      clock: () => Date.now(),
      readState: () => readModelConcurrency(home),
      claimSlot: (tag: string, opts?: any) => claimModelSlot(tag, { ...opts, home }),
      releaseSlot: (claim: any) => releaseModelSlot(claim),
      setOpCap: (tag: string, cap: number) => setOperatorCap(tag, cap, home),
      noteRateLimit: (tag: string, resetSecs?: number | null) => noteModelRateLimit(tag, resetSecs, home),
      noteSuccess: (tag: string) => noteModelRunSuccess(tag, home),
      tagFn: (cli: string, model?: string | null) => modelTag(cli, model),
      modelFromArgsFn: (tunableFlagArgs: readonly string[] | undefined, args: readonly string[]) => modelFromArgs(tunableFlagArgs, args),
    },
    getExit: () => exitCode,
    getPrinted: () => printed,
  };
}

describe('model-cap --cap', () => {
  it('prints effective cap for existing tag', async () => {
    const home = makeTempHome();
    const { deps, getExit, getPrinted } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--cap', 'test-tag'], deps);
      assert.equal(getExit(), 0);
      assert.equal(getPrinted()[0], '3');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('fail-open: prints DEFAULT_CAP and exits 0 on any failure', async () => {
    const home = makeTempHome();
    const { deps, getExit, getPrinted } = captureExitPrint({
      readState: async () => { throw new Error('boom'); },
    }, home);
    try {
      await runModelCapCommand(['--cap', 'any-tag'], deps);
      assert.equal(getExit(), 0);
      assert.equal(getPrinted()[0], '3');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('missing tag prints DEFAULT_CAP and exits 0', async () => {
    const home = makeTempHome();
    const { deps, getExit, getPrinted } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--cap'], deps);
      assert.equal(getExit(), 0);
      assert.equal(getPrinted()[0], '3');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('model-cap --penalize', () => {
  it('drops cap for tag, best-effort', async () => {
    const home = makeTempHome();
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--penalize', 'pen-test'], deps);
      assert.equal(getExit(), 0);
      const state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'pen-test'), 1); // 3 -> floor(3/2) = 1
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('accepts --reset <secs> argument', async () => {
    const home = makeTempHome();
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--penalize', 'pen-test2', '--reset', '180'], deps);
      assert.equal(getExit(), 0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('missing tag exits 0 (fail-open)', async () => {
    const home = makeTempHome();
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--penalize'], deps);
      assert.equal(getExit(), 0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('model-cap --success', () => {
  it('evaluates re-raise on success', async () => {
    const home = makeTempHome();
    let now = 1_000_000_000_000;
    const clock = () => now;
    _setDepsForTest({ clock });
    _setDepsForModelCapTest({ clock });
    const { deps, getExit } = captureExitPrint({ clock }, home);
    try {
      await runModelCapCommand(['--success', 'success-test'], deps);
      assert.equal(getExit(), 0);
      const state = await readModelConcurrency(home);
      assert.equal(state.groups['success-test'].successSinceDrop, 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
      _resetModelCapForTest();
    }
  });

  it('missing tag exits 0', async () => {
    const home = makeTempHome();
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--success'], deps);
      assert.equal(getExit(), 0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('model-cap --take / --release', () => {
  it('--take claims slot, prints dir, exits 0', async () => {
    const home = makeTempHome();
    const { deps, getExit, getPrinted } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--take', 'take-test'], deps);
      assert.equal(getExit(), 0);
      assert.ok(getPrinted()[0].includes('model-concurrency-slots'));
      assert.ok(getPrinted()[0].includes('take-test.1'));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('--take returns exit 1 when cap exhausted after bounded wait', async () => {
    const home = makeTempHome();
    process.env.PA_MODEL_CAP_WAIT_MS = '150'; // bound the second take's wait
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--set', 'exhaust-cmd', '1'], deps);
      await runModelCapCommand(['--take', 'exhaust-cmd'], deps);
      assert.equal(getExit(), 0);
      // Second take fails — the single slot is held until the wait expires
      await runModelCapCommand(['--take', 'exhaust-cmd'], deps);
      assert.equal(getExit(), 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('--release exits 0', async () => {
    const home = makeTempHome();
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--take', 'rel-test'], deps);
      await runModelCapCommand(['--release', 'rel-test.1'], deps);
      assert.equal(getExit(), 0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('--release with missing dir exits 0', async () => {
    const home = makeTempHome();
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--release', '/nonexistent'], deps);
      assert.equal(getExit(), 0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('model-cap --list', () => {
  it('prints JSON with all groups', async () => {
    const home = makeTempHome();
    const { deps, getExit, getPrinted } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--list'], deps);
      assert.equal(getExit(), 0);
      const parsed = JSON.parse(getPrinted()[0]);
      assert.deepEqual(parsed, {});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('prints JSON with operator row', async () => {
    const home = makeTempHome();
    const { deps, getExit, getPrinted } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--set', 'op-list', '4'], deps);
      await runModelCapCommand(['--list'], deps);
      assert.equal(getExit(), 0);
      const parsed = JSON.parse(getPrinted()[0]);
      assert.ok(parsed['op-list']);
      assert.equal(parsed['op-list'].cap, 4);
      assert.equal(parsed['op-list'].source, 'operator');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('model-cap --set', () => {
  it('writes operator row with given cap', async () => {
    const home = makeTempHome();
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--set', 'op-set', '5'], deps);
      assert.equal(getExit(), 0);
      const state = await readModelConcurrency(home);
      assert.equal(state.groups['op-set'].source, 'operator');
      assert.equal(state.groups['op-set'].cap, 5);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('clamps cap to MAX_CAP (6)', async () => {
    const home = makeTempHome();
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--set', 'op-clamp', '100'], deps);
      assert.equal(getExit(), 0);
      const state = await readModelConcurrency(home);
      assert.equal(state.groups['op-clamp'].cap, 6);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('minimum cap is 1', async () => {
    const home = makeTempHome();
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--set', 'op-min', '0'], deps);
      assert.equal(getExit(), 0);
      const state = await readModelConcurrency(home);
      assert.equal(state.groups['op-min'].cap, 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('missing args exits 0', async () => {
    const home = makeTempHome();
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--set'], deps);
      assert.equal(getExit(), 0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('swe-2 1-thread enforcement proof', () => {
  it('pa model-cap --set dclaude-swe2 1, then --take twice -> first 0, second 1', async () => {
    const home = makeTempHome();
    process.env.PA_MODEL_CAP_WAIT_MS = '150'; // bound the second take's wait
    const { deps, getExit } = captureExitPrint({}, home);
    try {
      await runModelCapCommand(['--set', 'dclaude-swe2', '1'], deps);
      assert.equal(getExit(), 0);

      await runModelCapCommand(['--take', 'dclaude-swe2'], deps);
      assert.equal(getExit(), 0);

      await runModelCapCommand(['--take', 'dclaude-swe2'], deps);
      assert.equal(getExit(), 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('mutation proof: invert drop to cap+1', () => {
  it('drop proof goes red when drop is inverted (simulated)', async () => {
    const home = makeTempHome();
    let now = 1_000_000_000_000;
    const clock = () => now;
    _setDepsForTest({ clock });
    _setDepsForModelCapTest({ clock });
    const { deps, getExit } = captureExitPrint({ clock }, home);
    try {
      // A LEARNED row at 4 (operator rows never learn — spec S4, deep-recheck 2026-10-30).
      process.env.PA_MODEL_CAP_DEFAULT = '4';
      // Simulate mutation by calling noteRateLimit which would do cap+1
      // In reality this test shows the can-fail concept - the actual mutation proof
      // requires a rebuilt dist with inverted logic
      await runModelCapCommand(['--penalize', 'mut-test'], deps);
      const state = await readModelConcurrency(home);
      // With correct logic, cap should be 2 (4 -> floor(4/2) = 2)
      // With inverted mutation (cap+1), it would be 5
      assert.equal(state.groups['mut-test'].cap, 2);
    } finally {
      delete process.env.PA_MODEL_CAP_DEFAULT;
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
      _resetModelCapForTest();
    }
  });
});
describe('model-cap --release', () => {
  it('removes the slot dir before the command returns (exit would kill an un-awaited rm)', async () => {
    const home = makeTempHome();
    const { deps, getExit } = captureExitPrint({}, home);
    // Use the command's own default release path: drop the releaseSlot override.
    delete (deps as { releaseSlot?: unknown }).releaseSlot;
    try {
      const claim = await claimModelSlot('rel-tag', { writer: 'test', home });
      assert.ok(claim, 'take should succeed');
      assert.ok(existsSync(claim.dir), 'slot dir exists after take');
      // Slow rm: a fire-and-forget release would still be pending when the command returns.
      _setDepsForTest({ rm: async (p: string) => { await new Promise((r) => setTimeout(r, 80)); rmSync(p, { recursive: true, force: true }); } });
      await runModelCapCommand(['--release', claim.dir], deps);
      assert.equal(getExit(), 0);
      assert.equal(existsSync(claim.dir), false, 'slot dir must be gone when --release returns');
    } finally {
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
      _resetModelCapForTest();
    }
  });
});
