import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

// The wrapper (pa/scripts/run-tests.mjs) is proven by every suite run passing
// through it. These tests pin its CONTRACTS (manifest shape, quarantine expiry
// window) without spawning the wrapper itself — spawning it from inside a suite
// that the wrapper is running is circular and deadlocks on Windows.
// Paths anchored to THIS compiled module (pa/dist/tests/) → pa/.

const PA_ROOT = join(__dirname, '..', '..');

describe('run-tests.mjs wrapper contracts (WPG4)', () => {
  it('manifest is a valid JSON array with required fields on every entry', () => {
    const manifest = readFileSync(join(PA_ROOT, 'tests', 'quarantine-manifest.json'), 'utf8');
    const parsed = JSON.parse(manifest);
    assert.ok(Array.isArray(parsed), 'manifest is a JSON array');
    for (const e of parsed) {
      assert.ok(e.file && e.reason && e.quarantined_at, `entry has required fields: ${JSON.stringify(e)}`);
      assert.ok(!isNaN(Date.parse(e.quarantined_at)), `quarantined_at is ISO: ${e.quarantined_at}`);
    }
  });

  it('quarantine-check module exports the expiry gate with the 30-day window', async () => {
    const { runQuarantineCheck } = await import('./quarantine-check.js');
    assert.equal(typeof runQuarantineCheck, 'function');
    // The live check proves the current manifest is within the 30-day window.
    assert.doesNotThrow(() => runQuarantineCheck(), 'live manifest has no expired entries');
  });

  it('wrapper source has no TypeScript syntax (the push-gate regression class)', () => {
    const src = readFileSync(join(PA_ROOT, 'scripts', 'run-tests.mjs'), 'utf8');
    assert.ok(!src.includes('interface '), 'no TS interface declarations in .mjs');
    assert.ok(!src.includes(': string[]'), 'no TS type annotations in .mjs');
    assert.ok(!src.includes(': QuarantineEntry'), 'no TS type references in .mjs');
  });

  it('chunkTestFilesByArgv keeps every spawn argv far under the Windows 32k command-line cap (CI ENAMETOOLONG regression)', async () => {
    const { chunkTestFilesByArgv } = await import(pathToFileURL(join(PA_ROOT, 'scripts', 'run-tests.mjs')).href);
    // CI-long checkout paths (windows-latest: D:\a\<org>\<repo>\...) with a
    // full-suite-sized file list — the exact shape that overflowed one spawn
    // on 2026-11-01.
    const ciPath = 'D:\\a\\exampleterm11-pa\\exampleterm11-pa\\pa\\dist\\tests';
    const ciList = Array.from({ length: 484 }, (_, i) => join(ciPath, `some-test-file-${i}.test.js`));
    const chunks = chunkTestFilesByArgv(ciList);
    assert.ok(chunks.length > 1, 'a CI-shaped full list splits into multiple batches');
    for (const chunk of chunks) {
      const argvLen = chunk.join(' ').length + 200; // +200: flags, reporter args, headroom
      assert.ok(argvLen < 30_000, `each batch stays under the CreateProcess cap, got ${argvLen}`);
    }
    // Order- and membership-preserving: batching must not lose or reorder files.
    assert.deepEqual(chunks.flat(), ciList, 'chunks concatenate back to the input list');
    // A short local-shaped list stays a single batch (interactive runs are
    // byte-identical to the pre-batching runner).
    const short = ['C:\\example repo\\pa\\dist\\tests\\a.test.js', 'C:\\example repo\\pa\\dist\\tests\\b.test.js'];
    assert.equal(chunkTestFilesByArgv(short).length, 1, 'a short list is one batch');
    assert.deepEqual(chunkTestFilesByArgv([]), [], 'an empty list is zero batches');
  });
});

// --- Leg-C hardening (2026-11-02) ------------------------------------------
// Two CI occurrences of the same windows hang (run 41413249593 was the
// second): the pa suite's node --test finished its tests green and then
// NEVER EXITED (a handle held past suite completion), burning the CI job's
// window with no verdict. Fixes, per plans/2026-11-01-ci-red-triage.md §
// Leg C's standing recommendation: (1) --test-force-exit on every batch
// spawn — fires AFTER tests complete, so TAP + journal verdicts are already
// written; (2) a per-shard wall-clock bound (PA_TEST_SHARD_TIMEOUT_MS,
// default 45 min) that tree-kills a wedged batch with exit 124 + a TAP-tail
// diagnostic. These pins drive the REAL spawn path (buildTestArgs argv +
// spawnTestBatch over throwaway files — the gate-journal lifecycle test
// precedent), never the wrapper's CLI entry.

const RUNNER_URL = pathToFileURL(join(PA_ROOT, 'scripts', 'run-tests.mjs')).href;
const PA_DIST = join(PA_ROOT, 'dist');

type RunnerModule = {
  buildTestArgs: (files: string[], opts?: Record<string, unknown>) => { args: string[]; concurrency: number | null };
  chooseShardTimeoutMs: (env?: Record<string, string | undefined>) => number;
  spawnTestBatch: (files: string[], distDir: string, journalCtx?: unknown) => Promise<{
    code: number; tapBuffer: string; shardTimedOut: boolean; shardMs: number; elapsedMs: number;
  }>;
  prepareFileJournal: (sha: string, dir: string, files: string[]) => Record<string, any>;
  parseFileJournalEvents: (ndjson: string) => Map<string, string>;
  normFilePath: (p: string) => string;
  findDarkFiles: (tap: string, files: string[]) => string[];
};
const runner = (async () => (await import(RUNNER_URL)) as unknown as RunnerModule)();

/** NODE_TEST_CONTEXT from THIS suite's parent darkens a nested node --test
 *  (recursion guard: zero output, exit 0) — strip it for the duration of a
 *  nested spawn. Same recipe as gate-cheap-lane.test.ts. */
function withoutTestContext<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  return fn().finally(() => {
    if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved;
  });
}

const LINGER_FILE =
  "import { test } from 'node:test';\n" +
  "import assert from 'node:assert/strict';\n" +
  "test('passes then lingers', () => {\n" +
  "  assert.ok(true);\n" +
  "  // An un-terminated handle held PAST test completion: the Leg-C hang class.\n" +
  "  // Self-clears after 30s only so the fixture never leaves a permanent\n" +
  "  // orphan on the machine; 30s is far beyond the runner's force-exit + the\n" +
  "  // parent's exit grace (~11s total), so the discriminator below stays real.\n" +
  "  const iv = setInterval(() => {}, 1 << 30);\n" +
  "  setTimeout(() => clearInterval(iv), 30_000);\n" +
  "});\n";

describe('Leg-C hardening: buildTestArgs flag family (pa wrapper)', () => {
  it('always carries the batch files themselves, as the argv TAIL — a file-less spawn means node --test DISCOVERY over the whole dist, and a flag placed after the files is never parsed (both 2026-11-02 first-draft bugs)', async () => {
    const m = await runner;
    const files = [join(PA_DIST, 'tests', 'a.test.js'), join(PA_DIST, 'tests', 'b.test.js')];
    const { args } = m.buildTestArgs(files, { distDir: PA_DIST, freememBytes: 16 * 1024 ** 3, env: {} });
    assert.equal(args.filter((a) => a === '--test-force-exit').length, 1, 'exactly one force-exit flag');
    assert.ok(args.includes('--test'), 'node --test mode');
    // Files are the LAST entries, in order: node stops parsing its own
    // options at the first positional, so any flag after a file silently
    // becomes a positional (verified 0.3s-vs-hang on the flip).
    assert.ok(args.length >= files.length, 'argv carries the files');
    assert.deepEqual(args.slice(-files.length), files, 'files are the argv tail, in order');
    const flagIdx = args.indexOf('--test-force-exit');
    assert.ok(flagIdx !== -1 && flagIdx < args.length - files.length, 'force-exit precedes the files');
  });

  it('a single-file batch keeps that file on the argv', async () => {
    const m = await runner;
    const { args } = m.buildTestArgs([join(PA_DIST, 'tests', 'x.test.js')], { distDir: PA_DIST, freememBytes: 16 * 1024 ** 3, env: {} });
    assert.ok(args.includes(join(PA_DIST, 'tests', 'x.test.js')), 'the one file is on the argv');
  });

  it('carries the per-test timeout; PA_TEST_TIMEOUT override propagates', async () => {
    const m = await runner;
    const base = m.buildTestArgs(['a.test.js'], { distDir: PA_DIST, freememBytes: 16 * 1024 ** 3, env: {} });
    assert.ok(base.args.includes('--test-timeout=600000'), `default per-test timeout, got ${base.args.join(' ')}`);
    const overridden = m.buildTestArgs(['a.test.js'], { distDir: PA_DIST, freememBytes: 16 * 1024 ** 3, env: { PA_TEST_TIMEOUT: '30000' } });
    assert.ok(overridden.args.includes('--test-timeout=30000'), 'override wins');
  });

  it('concurrency flag follows the chooser; PA_TEST_SHARD_TIMEOUT_MS is a wrapper-side knob, never a node flag', async () => {
    const m = await runner;
    const healthy = m.buildTestArgs(['a.test.js'], { distDir: PA_DIST, freememBytes: 16 * 1024 ** 3, env: {} });
    assert.equal(healthy.concurrency, null, 'healthy memory: no concurrency flag');
    assert.ok(!healthy.args.some((a) => a.startsWith('--test-concurrency')), 'no concurrency flag on the argv');
    assert.ok(!healthy.args.some((a) => a.startsWith('--test-shard')), 'the shard bound is not a node flag');
    const override = m.buildTestArgs(['a.test.js'], { distDir: PA_DIST, freememBytes: 16 * 1024 ** 3, env: { PA_TEST_CONCURRENCY: '3' } });
    assert.ok(override.args.includes('--test-concurrency=3'), 'override adds the flag');
    const tight = m.buildTestArgs(['a.test.js'], { distDir: PA_DIST, freememBytes: 2 * 1024 ** 3, env: {} });
    assert.ok(tight.args.includes('--test-concurrency=1'), 'memory pressure caps at 1');
  });

  it('nonempty batch prepends the test-env-setup --import; empty batch does not', async () => {
    const m = await runner;
    const withFiles = m.buildTestArgs(['a.test.js'], { distDir: PA_DIST, freememBytes: 16 * 1024 ** 3, env: {} });
    assert.equal(withFiles.args[0], '--import');
    assert.match(withFiles.args[1], /test-env-setup\.js$/);
    const empty = m.buildTestArgs([], { distDir: PA_DIST, freememBytes: 16 * 1024 ** 3, env: {} });
    assert.equal(empty.args[0], '--test');
  });

  it('journalCtx adds the file-journal reporter alongside tap', async () => {
    const m = await runner;
    const dir = mkdtempSync(join(tmpdir(), 'legc-args-'));
    try {
      const ctx = m.prepareFileJournal('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', dir, ['a.test.js']);
      const { args } = m.buildTestArgs(['a.test.js'], { distDir: PA_DIST, freememBytes: 16 * 1024 ** 3, env: {}, journalCtx: ctx });
      assert.ok(args.some((a) => a === '--test-reporter=tap'), 'tap reporter kept');
      assert.ok(args.some((a) => a.includes('file-journal-reporter.mjs')), 'journal reporter attached');
      assert.ok(args.some((a) => a === `--test-reporter-destination=${ctx.eventsPath}.sink`), 'sink beside the events path');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Leg-C hardening: chooseShardTimeoutMs (pa wrapper)', () => {
  const DEFAULT_MS = 2_700_000; // 45 min

  // The chooser falls back to process.env when called without an env arg —
  // the no-arg assertions must hold in a CLEAN env, not whatever this suite
  // run inherited (a caller-exported PA_TEST_SHARD_TIMEOUT_MS would break
  // the default pin, not the chooser).
  function withCleanShardEnv<T>(fn: () => T): T {
    const saved = process.env.PA_TEST_SHARD_TIMEOUT_MS;
    delete process.env.PA_TEST_SHARD_TIMEOUT_MS;
    try {
      return fn();
    } finally {
      if (saved !== undefined) process.env.PA_TEST_SHARD_TIMEOUT_MS = saved;
    }
  }

  it('defaults to 45 min when the override is absent, empty or junk (no disable path)', async () => {
    const m = await runner;
    assert.equal(m.chooseShardTimeoutMs({}), DEFAULT_MS);
    assert.equal(m.chooseShardTimeoutMs({ PA_TEST_SHARD_TIMEOUT_MS: '' }), DEFAULT_MS);
    assert.equal(m.chooseShardTimeoutMs({ PA_TEST_SHARD_TIMEOUT_MS: 'abc' }), DEFAULT_MS);
    assert.equal(m.chooseShardTimeoutMs({ PA_TEST_SHARD_TIMEOUT_MS: '0' }), DEFAULT_MS, 'no disable path');
    assert.equal(m.chooseShardTimeoutMs({ PA_TEST_SHARD_TIMEOUT_MS: '-5' }), DEFAULT_MS);
    assert.equal(m.chooseShardTimeoutMs({ PA_TEST_SHARD_TIMEOUT_MS: '2.5' }), DEFAULT_MS);
    assert.equal(withCleanShardEnv(() => m.chooseShardTimeoutMs()), DEFAULT_MS);
  });

  it('PA_TEST_SHARD_TIMEOUT_MS positive integer ms wins', async () => {
    const m = await runner;
    assert.equal(m.chooseShardTimeoutMs({ PA_TEST_SHARD_TIMEOUT_MS: '600000' }), 600_000);
  });
});

describe('Leg-C hardening: force-exit over a REAL batch spawn', () => {
  it('a file that passes and leaves a lingering handle exits 0 promptly, and the journal stays complete', { timeout: 90_000 }, async () => {
    const m = await runner;
    const dir = mkdtempSync(join(tmpdir(), 'legc-forceexit-'));
    try {
      const passPath = join(dir, 'pass-linger.test.mjs');
      const failPath = join(dir, 'fail.test.mjs');
      writeFileSync(passPath, LINGER_FILE);
      writeFileSync(failPath, "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('inner fails', () => assert.equal(1, 2));\n");
      const files = [passPath, failPath];
      const ctx = m.prepareFileJournal('beefdeadbeefdeadbeefdeadbeefdeadbeef', dir, files);

      const startedAt = Date.now();
      const res = await withoutTestContext(() => m.spawnTestBatch(files, PA_DIST, ctx));
      const wallMs = Date.now() - startedAt;

      assert.equal(res.code, 1, 'the failing file fails the batch');
      assert.equal(res.shardTimedOut, false, 'no shard cap breach');
      // ~1s for the child (force-exit kills the lingering handle immediately)
      // + the parent's 10s exit grace for the pipe the orphan holds. A run
      // WITHOUT force-exit would only settle when the fixture's interval
      // self-clears at 30s — the bound below is the discriminator.
      assert.ok(wallMs < 20_000, `force-exit + exit grace must settle well inside 20s (took ${wallMs}ms)`);
      // TAP completeness: both files' subtests reached the stream (node 22
      // hoists top-level tests — file shells never appear; the dark-file
      // detector's inputs are the subtests and file verdicts, which the
      // journal assertions below cover).
      assert.ok(res.tapBuffer.includes('passes then lingers'), 'the linger file ran');
      assert.ok(res.tapBuffer.includes('inner fails'), 'the fail file ran');
      // Journal completeness: the reporter's events survived the forced exit.
      const ndjson = readFileSync(ctx.eventsPath, 'utf8');
      const verdicts = m.parseFileJournalEvents(ndjson);
      assert.deepEqual(
        [...verdicts.entries()].sort(),
        [[m.normFilePath(passPath), 'green'], [m.normFilePath(failPath), 'failed']].sort(),
        `file:done events must survive --test-force-exit, got: ${ndjson}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Leg-C hardening: shard wall-clock guard over a REAL batch spawn', () => {
  it('a batch outliving the bound is tree-killed with 124 and the flag set (can-fail: unguarded it exits 0 at ~5s)', { timeout: 60_000 }, async () => {
    const m = await runner;
    const dir = mkdtempSync(join(tmpdir(), 'legc-shard-'));
    const saved = process.env.PA_TEST_SHARD_TIMEOUT_MS;
    try {
      const slowPath = join(dir, 'slow.test.mjs');
      writeFileSync(
        slowPath,
        "import { test } from 'node:test';\n" +
        "test('actively runs for 5s', async () => { await new Promise((r) => setTimeout(r, 5000)); });\n",
      );
      process.env.PA_TEST_SHARD_TIMEOUT_MS = '1200';
      const startedAt = Date.now();
      const res = await withoutTestContext(() => m.spawnTestBatch([slowPath], PA_DIST, null));
      const wallMs = Date.now() - startedAt;

      assert.equal(res.code, 124, `shard breach exits 124, got ${res.code}`);
      assert.equal(res.shardTimedOut, true, 'the timed-out flag is set');
      assert.ok(wallMs < 4800, `the kill must land before the test body finishes (took ${wallMs}ms)`);
    } finally {
      if (saved === undefined) delete process.env.PA_TEST_SHARD_TIMEOUT_MS;
      else process.env.PA_TEST_SHARD_TIMEOUT_MS = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Reporter independence: the dark-file check parses TAP, so the runner must
// force the TAP reporter itself — node's default (spec on node 24, or any
// non-TTY default that changes) otherwise reads every healthy file as dark.
describe('buildTestArgs forces the TAP reporter without PA_GATE_SHA', () => {
  it('no journalCtx: argv carries --test-reporter=tap to stdout, before the files', async () => {
    const m = await runner;
    const f = join(PA_DIST, 'tests', 'x.test.js');
    const { args } = m.buildTestArgs([f], { distDir: PA_DIST, freememBytes: 16 * 1024 ** 3, env: {} });
    const r = args.indexOf('--test-reporter=tap');
    assert.ok(r !== -1 && r < args.indexOf(f), 'tap reporter flag precedes the files');
    assert.ok(args.includes('--test-reporter-destination=stdout'), 'tap goes to stdout');
  });

  it('end to end: a passing file is not dark, a zero-test file still is (no PA_GATE_SHA)', async () => {
    const m = await runner;
    const dir = mkdtempSync(join(tmpdir(), 'tap-reporter-'));
    try {
      const good = join(dir, 'good.test.js');
      const empty = join(dir, 'empty.test.js');
      writeFileSync(good, "const { test } = require('node:test');\ntest('ok', () => {});\n");
      writeFileSync(empty, '// registers nothing\n');
      const env = { ...process.env } as Record<string, string | undefined>;
      delete env.NODE_TEST_CONTEXT; delete env.PA_GATE_SHA;
      const run = (file: string) => {
        const { args } = m.buildTestArgs([file], { distDir: PA_DIST, freememBytes: 16 * 1024 ** 3, env: {} });
        const r = spawnSync(process.execPath, args, { env: env as NodeJS.ProcessEnv, encoding: 'utf8' });
        return { code: r.status, dark: m.findDarkFiles(r.stdout, [file]) };
      };
      const g = run(good);
      assert.equal(g.code, 0);
      assert.deepEqual(g.dark, [], 'passing file is not reported dark');
      assert.deepEqual(run(empty).dark.map((p) => p.replace(/\\/g, '/')), [empty.replace(/\\/g, '/')], 'zero-test file is still dark');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
