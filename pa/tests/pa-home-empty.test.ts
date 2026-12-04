// WP-E (profiles phase 1, 2026-11-13): empty-string PA_HOME means UNSET.
// Every production PA_HOME resolution falls to the default home (~/.pa) —
// never binds '' (join('', x) is a cwd-relative path; from a Task-Scheduler
// launch that is a System32-relative write). Drives the REAL rate-limits
// resolvers (statePath / peekActiveBenches) over a seeded fake default home,
// with PA_HOME set to '' — the discriminating fixture for the ?? → || sweep.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import os from 'os';
import { join } from 'path';
import { clearRateLimitCache, isWorkerCoolingDown, peekActiveBenches } from '../src/rate-limits.js';
import {
  readModelConcurrency,
  type ModelConcurrencyState,
  _setDepsForTest as _setMcDepsForTest,
  _resetForTest as _resetMcDepsForTest,
} from '../src/lib/model-concurrency.js';

let dir: string;
const prevPaHome = process.env.PA_HOME;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pa-home-empty-'));
  mkdirSync(join(dir, '.pa'), { recursive: true });
  // Mock the default home so the post-fix resolution lands on the seeded
  // temp dir, never the operator's live ~/.pa.
  mock.method(os, 'homedir', () => dir);
});

afterEach(() => {
  mock.restoreAll();
  _resetMcDepsForTest();
  if (prevPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = prevPaHome;
  clearRateLimitCache();
  rmSync(join(dir, '.pa'), { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
  // Pre-fix code resolves statePath() cwd-relative and may create the state
  // file in the test cwd — sweep the stray so the tree stays clean.
  rmSync(join(process.cwd(), 'rate-limit-state.json'), { force: true });
});

describe('empty-string PA_HOME falls to the default home', () => {
  it('statePath (isWorkerCoolingDown) reads <defaultHome>/.pa/rate-limit-state.json', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    writeFileSync(
      join(dir, '.pa', 'rate-limit-state.json'),
      JSON.stringify({ codex: { cooldown_until: future } }),
      'utf8',
    );
    process.env.PA_HOME = '';
    clearRateLimitCache();
    assert.equal(await isWorkerCoolingDown('codex'), true);
  });

  it('peekActiveBenches() reads the default home when home arg is absent', () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    writeFileSync(
      join(dir, '.pa', 'rate-limit-state.json'),
      JSON.stringify({ codex: { cooldown_until: future } }),
      'utf8',
    );
    process.env.PA_HOME = '';
    const benches = peekActiveBenches();
    assert.ok(benches.cli.has('codex'), `expected codex in cli benches, got ${[...benches.cli].join(',')}`);
  });

  it('an unset PA_HOME still resolves through the same resolver', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    writeFileSync(
      join(dir, '.pa', 'rate-limit-state.json'),
      JSON.stringify({ codex: { cooldown_until: future } }),
      'utf8',
    );
    delete process.env.PA_HOME;
    clearRateLimitCache();
    assert.equal(await isWorkerCoolingDown('codex'), true);
    assert.ok(existsSync(join(dir, '.pa', 'rate-limit-state.json')));
  });
});

// WP-E follow-up (2026-11-13): the model-concurrency governor reads PA_HOME
// through its injected deps seam (`deps.getEnv`), a form the literal
// `env.PA_HOME ??` enumeration cannot see. Drive the REAL exported
// readModelConcurrency() with home ABSENT and getEnv returning '' — the
// discriminating fixture for that resolver's `??` leg.
describe('model-concurrency deps-seam resolver falls to the default home', () => {
  it('readModelConcurrency() with PA_HOME="" via the deps seam reads <defaultHome>/.pa/model-concurrency.json', async () => {
    const seeded: ModelConcurrencyState = {
      version: 1,
      savedAtMs: 1,
      groups: {
        'seam-empty': {
          cap: 5, source: 'operator',
          lastRateLimitedAtMs: null, lastRaiseAtMs: null,
          successSinceDrop: 0, events: 0,
        },
      },
    };
    writeFileSync(join(dir, '.pa', 'model-concurrency.json'), JSON.stringify(seeded), 'utf8');
    _setMcDepsForTest({ getEnv: (name) => (name === 'PA_HOME' ? '' : process.env[name]) });
    const state = await readModelConcurrency();
    assert.equal(
      state.groups['seam-empty']?.cap,
      5,
      `expected the seeded default-home operator row, got groups=${JSON.stringify(Object.keys(state.groups))}`,
    );
  });
});
