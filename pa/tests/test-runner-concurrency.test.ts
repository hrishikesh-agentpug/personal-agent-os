// Adaptive test-concurrency chooser (2026-10-30 push-gate speed wave).
// run-tests.mjs is a plain script, not compiled TS; the chooser is EXPORTED
// from it (CLI main is import-guarded) and these tests drive the REAL
// exported function from both wrappers (pa, voice-inbox)
// so the duplicated copies cannot drift. Pure functions — no spawns, no real
// suite runs. require(esm) precedent: gen-chains.test.ts.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// dist/tests -> repo root (tests run against dist; __dirname is dist/tests).
const REPO = join(__dirname, '..', '..', '..');
const WRAPPERS: Record<string, string> = {
  pa: join(REPO, 'pa', 'scripts', 'run-tests.mjs'),
  voiceInbox: join(REPO, 'projects', 'voice-inbox', 'scripts', 'run-tests.mjs'),
};

type Chooser = (freememBytes: number, env?: Record<string, string | undefined>) => number | null;
const load = (p: string): Chooser => createRequire(__filename)(p).chooseTestConcurrency;

type TimeoutChooser = (env?: Record<string, string | undefined>) => number;
const loadTimeout = (p: string): TimeoutChooser => createRequire(__filename)(p).chooseTestTimeoutMs;

const GB = 1024 ** 3;

describe('run-tests adaptive concurrency chooser', () => {
  for (const [pkg, wrapper] of Object.entries(WRAPPERS)) {
    describe(pkg, () => {
      const choose = (): Chooser => load(wrapper);

      it('exports chooseTestConcurrency', () => {
        assert.equal(typeof choose(), 'function');
      });

      it('PA_TEST_CONCURRENCY positive integer wins over memory', () => {
        assert.equal(choose()(0, { PA_TEST_CONCURRENCY: '8' }), 8);
        assert.equal(choose()(100 * GB, { PA_TEST_CONCURRENCY: '4' }), 4);
        assert.equal(choose()(1 * GB, { PA_TEST_CONCURRENCY: '3' }), 3);
      });

      it('non-positive / non-integer / junk override falls through to memory rule', () => {
        assert.equal(choose()(6 * GB, { PA_TEST_CONCURRENCY: '0' }), null);
        assert.equal(choose()(6 * GB, { PA_TEST_CONCURRENCY: '-2' }), null);
        assert.equal(choose()(6 * GB, { PA_TEST_CONCURRENCY: '2.5' }), null);
        assert.equal(choose()(6 * GB, { PA_TEST_CONCURRENCY: 'abc' }), null);
        assert.equal(choose()(6 * GB, { PA_TEST_CONCURRENCY: '' }), null);
        assert.equal(choose()(6 * GB, {}), null);
      });

      it('freemem <3GB -> 1, <5GB -> 2, otherwise Node default (null)', () => {
        assert.equal(choose()(2.9 * GB, {}), 1);
        assert.equal(choose()(3 * GB, {}), 2, 'exactly 3GB is NOT <3GB');
        assert.equal(choose()(4.9 * GB, {}), 2);
        assert.equal(choose()(5 * GB, {}), null, 'exactly 5GB is NOT <5GB');
        assert.equal(choose()(16 * GB, {}), null);
      });
    });
  }
});

// Per-test timeout chooser (2026-10-30 npm-test-speed wave): same three-copy
// parity contract as the concurrency chooser. A hung test file wedged two
// gate runs (one spun a full core for 3h11m after its worktree was torn
// down); --test-timeout turns that into a bounded red. Default 10 min — the
// slowest healthy top-level test observed (2026-10-05 full run + 2026-10-30
// gate log) is ~3.5 min. There is deliberately NO disable path.
describe('run-tests per-test timeout chooser', () => {
  const DEFAULT_MS = 600_000;

  for (const [pkg, wrapper] of Object.entries(WRAPPERS)) {
    describe(pkg, () => {
      const choose = (): TimeoutChooser => loadTimeout(wrapper);

      it('exports chooseTestTimeoutMs', () => {
        assert.equal(typeof choose(), 'function');
      });

      it('defaults to 10 min when the override is absent, empty or junk', () => {
        assert.equal(choose()({}), DEFAULT_MS);
        assert.equal(choose()({ PA_TEST_TIMEOUT: '' }), DEFAULT_MS);
        assert.equal(choose()({ PA_TEST_TIMEOUT: 'abc' }), DEFAULT_MS);
        assert.equal(choose()({ PA_TEST_TIMEOUT: '0' }), DEFAULT_MS, 'no disable path');
        assert.equal(choose()({ PA_TEST_TIMEOUT: '-5' }), DEFAULT_MS);
        assert.equal(choose()({ PA_TEST_TIMEOUT: '2.5' }), DEFAULT_MS);
        // The no-argument call reads process.env, and CI sets PA_TEST_TIMEOUT
        // for the whole step, so clear it here to test the real default.
        const saved = process.env.PA_TEST_TIMEOUT;
        delete process.env.PA_TEST_TIMEOUT;
        try {
          assert.equal(choose()(), DEFAULT_MS);
        } finally {
          if (saved !== undefined) process.env.PA_TEST_TIMEOUT = saved;
        }
      });

      it('PA_TEST_TIMEOUT positive integer ms wins', () => {
        assert.equal(choose()({ PA_TEST_TIMEOUT: '30000' }), 30_000);
        assert.equal(choose()({ PA_TEST_TIMEOUT: '900000' }), 900_000);
      });
    });
  }
});
