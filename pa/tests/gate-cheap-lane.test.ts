// Cheap-push lane + per-file gate journal (2026-11-01 gateperf wave).
// gate-push.mjs / run-tests.mjs are plain scripts; the lane classifier, plan
// builder and file-journal helpers are EXPORTED from them (CLI mains are
// import-guarded) and driven here. The ndjson fed to parseFileJournalEvents
// comes from a REAL node --test run with file-journal-reporter.mjs attached
// (spawned live on throwaway .mjs files), so the parser is pinned to the
// producer's actual output, not a hand-drawn approximation. require(esm)
// precedent: test-runner-concurrency.test.ts.
// CLI-level lane behavior (real git ranges, real skip/journal semantics) is
// pinned in pa/scripts/tests/test_gate_push_journal.py.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

// dist/tests -> repo root (tests run against dist; __dirname is dist/tests).
const REPO = join(__dirname, '..', '..', '..');
const GATE = join(REPO, 'pa', 'scripts', 'gate-push.mjs');
const RUNNER = join(REPO, 'pa', 'scripts', 'run-tests.mjs');
// The interpreter of the py-test phase is the gate's own rule (build spec 2.8, gate-push.mjs):
// PA_PYTHON when it is set and not blank, else a bare `python`; quoted when the path holds a space.
const PY_BIN = (process.env.PA_PYTHON ?? '').trim() || 'python';
const PY = /\s/.test(PY_BIN) && !/^".*"$/.test(PY_BIN) ? `"${PY_BIN}"` : PY_BIN;

const gateRequire = createRequire(__filename)(GATE);
const runnerRequire = createRequire(__filename)(RUNNER);

describe('cheap-push lane classification ladder', () => {
  const classify = gateRequire.classifyChangedFiles as (files: string[]) => string;

  it('exports classifyChangedFiles / buildLanePlan / blastRadiusTestFiles', () => {
    assert.equal(typeof classify, 'function');
    assert.equal(typeof gateRequire.buildLanePlan, 'function');
    assert.equal(typeof gateRequire.blastRadiusTestFiles, 'function');
  });

  it('never-read-docs-only diff (plans/, backlog/, root README) -> docs; other markdown -> docs-read', () => {
    assert.equal(classify(['README.md']), 'docs');
    assert.equal(classify(['backlog/open-x.md', 'plans/2026-11-01-x.md']), 'docs');
    assert.equal(classify(['docs/foo.md', 'plans/2026-11-01-x.md', 'a/b.markdown']), 'docs-read');
  });

  it('CAN-FAIL: a code file in the diff must never classify docs or tests', () => {
    assert.equal(classify(['README.md', 'pa/src/lib/auth.ts']), 'code-small');
    assert.notEqual(classify(['docs/x.md', 'pa/src/lib/auth.ts']), 'docs');
    assert.notEqual(classify(['pa/tests/auth.test.ts', 'pa/src/lib/auth.ts']), 'docs');
    assert.notEqual(classify(['pa/tests/auth.test.ts', 'pa/src/lib/auth.ts']), 'tests');
  });

  it('tests-only diff -> tests; mixed docs+tests (no code) stays tests', () => {
    assert.equal(classify(['pa/tests/auth.test.ts']), 'tests');
    // 2026-11-26 gate-radius re-anchor: vi src/tests became a gate test root
    // (WP-4 pinned this 'full' when the gate had no vi-test phase).
    assert.equal(classify(['pa/tests/auth.test.ts', 'projects/voice-inbox/src/tests/x.test.ts']), 'tests');
    assert.equal(classify(['README.md', 'pa/tests/auth.test.ts']), 'tests');
    assert.equal(classify(['pa/scripts/tests/test_gate_push_journal.py']), 'tests');
  });

  it('CAN-FAIL: a helper inside a tests/ dir (no .test. suffix) escalates to full', () => {
    assert.equal(classify(['pa/tests/auth.test.ts', 'pa/tests/helpers/db.ts']), 'full');
    assert.equal(classify(['pa/scripts/tests/conftest-ish.py']), 'full');
  });

  it('dependency manifests, tsconfig, CI workflows -> full', () => {
    assert.equal(classify(['pa/package-lock.json']), 'full');
    assert.equal(classify(['docs/x.md', 'pa/package.json']), 'full');
    assert.equal(classify(['pa/tsconfig.json']), 'full');
    assert.equal(classify(['.github/workflows/ci.yml']), 'full');
  });

  it('small code change -> code-small; > SMALL_CODE_MAX_FILES -> full', () => {
    const five = ['pa/src/a.ts', 'pa/src/b.ts', 'pa/src/c.ts', 'pa/src/d.ts', 'pa/src/e.ts'];
    assert.equal(classify(five), 'code-small');
    assert.equal(classify([...five, 'pa/src/f.ts']), 'full');
  });

  it('empty diff classifies full (an unexpectedly empty range is uncertainty, not a skip)', () => {
    assert.equal(classify([]), 'full');
  });
});

describe('blast radius', () => {
  const radius = gateRequire.blastRadiusTestFiles as (
    changed: string[], sources: Map<string, string>
  ) => string[];

  it('matches test sources mentioning a changed module stem (substring: over-matches by design)', () => {
    const sources = new Map<string, string>([
      ['pa/tests/auth.test.ts', "import { login } from '../src/lib/auth.js';"],
      ['pa/tests/redact.test.ts', "import { redactSecrets } from '../src/lib/redact.js';"],
      ['pa/tests/unrelated.test.ts', "import { bus } from '../src/lib/bus-queue.js';"],
    ]);
    // 'redact' must hit redactSecrets — a word-boundary match would under-match here.
    assert.deepEqual(radius(['pa/src/lib/redact.ts'], sources), ['pa/tests/redact.test.ts']);
    assert.deepEqual(radius(['pa/src/lib/auth.ts'], sources), ['pa/tests/auth.test.ts']);
    // short stem over-matches — accepted direction
    assert.deepEqual(
      radius(['pa/src/lib/bus.ts'], sources).sort(),
      ['pa/tests/unrelated.test.ts'],
    );
  });

  it('no source mentions -> empty radius (caller escalates to full)', () => {
    assert.deepEqual(radius(['pa/src/lib/zzz.ts'], new Map()), []);
  });
});

describe('buildLanePlan', () => {
  const plan = gateRequire.buildLanePlan as (
    cls: string, files: string[], radius?: { pa: string[]; vi?: string[]; bot?: string[]; py: string[] }
  ) => { lane: string; commands?: Record<string, { cwd: string; command: string }>; skip?: Record<string, string>; fallback?: string };

  it('docs lane skips exactly the three test suites, runs the builds', () => {
    const p = plan('docs', ['README.md']);
    assert.equal(p.lane, 'docs');
    // 2026-11-26 gate-radius re-anchor: vi-test joined the skipped suites
    // (WP-4/2026-11-17 pinned ['pa-test', 'py-test'] — the gate then had no
    // vi-test phase to skip).
    assert.deepEqual(Object.keys(p.skip || {}).sort(), ['pa-test', 'py-test', 'vi-test']);
    assert.equal(p.commands, undefined);
  });

  it('CAN-FAIL: tests-only lane scopes pa-test to EXACTLY the touched file', () => {
    const p = plan('tests', ['pa/tests/auth.test.ts', 'pa/tests/zzz.test.ts']);
    assert.equal(p.lane, 'tests');
    assert.equal(p.commands!['pa-test'].command, 'npm test -- auth.test.ts zzz.test.ts');
    assert.equal(p.commands!['pa-test'].cwd, 'pa');
    assert.ok(p.skip!['py-test']);
  });

  it('tests-only lane chains python discover per file', () => {
    const p = plan('tests', ['pa/scripts/tests/test_gate_push_journal.py', 'pa/scripts/tests/test_pii_guard.py']);
    assert.equal(
      p.commands!['py-test'].command,
      `${PY} -m unittest discover -s pa/scripts/tests -p "test_gate_push_journal.py" && `
      + `${PY} -m unittest discover -s pa/scripts/tests -p "test_pii_guard.py"`,
    );
  });

  it('CAN-FAIL: a voice-inbox test is a gate root now — the tests lane scopes vi-test to it (2026-11-26 re-anchor; pinned full before the vi-test phase)', () => {
    const p = plan('tests', ['projects/voice-inbox/src/tests/foo.test.ts']);
    assert.equal(p.lane, 'tests');
    assert.equal(p.commands!['vi-test'].command, 'npm test -- foo.test.ts');
    assert.equal(p.commands!['vi-test'].cwd, 'projects/voice-inbox');
    assert.ok(p.skip!['pa-test']);
    assert.ok(p.skip!['py-test']);
    // the CAN-FAIL direction survives: a test the gate has no phase for still escalates
    const stray = plan('tests', ['projects/reading-list-manager/tests/foo.test.ts']);
    assert.equal(stray.lane, 'full');
    assert.ok(stray.fallback);
  });

  it('code-small: touched + radius, py skipped when scripts untouched', () => {
    const p = plan('code-small', ['pa/src/lib/auth.ts'], { pa: ['auth.test.ts', 'bus.test.ts'], bot: [], py: [] });
    assert.equal(p.lane, 'code-small');
    assert.equal(p.commands!['pa-test'].command, 'npm test -- auth.test.ts bus.test.ts');
    assert.ok(p.skip!['py-test']);
    // the bot-test lane is gone entirely (WP-4 deleted the telegram-bot wrapper)
    assert.equal(p.commands!['bot-test'], undefined);
    assert.equal(p.skip!['bot-test'], undefined);
  });

  it('code-small CAN-FAIL: an empty pa AND vi blast radius escalates to full', () => {
    const p = plan('code-small', ['pa/src/lib/auth.ts'], { pa: [], vi: [], bot: [], py: [] });
    assert.equal(p.lane, 'full');
    // 2026-11-26 gate-radius re-anchor: the zero-tests rule spans both JS
    // suites — 'empty pa blast radius' (pa-set-empty alone) became
    // 'empty blast radius' (pa AND vi sets empty).
    assert.match(p.fallback || '', /^empty blast radius$/);
  });

  it('code-small: a vi-only radius is a lane — pa-test skipped, vi-test scoped (2026-11-26)', () => {
    const p = plan('code-small', ['projects/voice-inbox/src/bravo.ts'], { pa: [], vi: ['bravo.test.ts'], bot: [], py: [] });
    assert.equal(p.lane, 'code-small');
    assert.equal(p.skip!['pa-test'], 'code lane (no pa test mentions a changed module)');
    assert.equal(p.commands!['vi-test'].command, 'npm test -- bravo.test.ts');
    assert.equal(p.commands!['vi-test'].cwd, 'projects/voice-inbox');
    assert.equal(p.skip!['vi-test'], undefined);
  });

  it('code-small with scripts change scopes py-test to the radius', () => {
    const p = plan('code-small', ['pa/scripts/gate-push.mjs'], { pa: ['x.test.ts'], bot: [], py: ['test_gate_push_journal.py'] });
    assert.equal(
      p.commands!['py-test'].command,
      `${PY} -m unittest discover -s pa/scripts/tests -p "test_gate_push_journal.py"`,
    );
  });

  it('full classification yields a bare full plan', () => {
    assert.deepEqual(plan('full', ['pa/src/a.ts']), { lane: 'full' });
  });
});

// --- per-file gate journal -------------------------------------------------

function spawnEnvWithoutTestContext(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

describe('parseFileJournalEvents over REAL node --test reporter output', () => {
  const parse = runnerRequire.parseFileJournalEvents as (
    ndjson: string
  ) => Map<string, 'green' | 'failed'>;

  // Feeds the REAL producer (node --test with file-journal-reporter.mjs
  // attached) over throwaway test files and parses what it wrote — the
  // parser is pinned to the reporter's actual output, not a hand-drawn shape.
  function runWithReporter(dir: string, files: string[]): string {
    const eventsPath = join(dir, 'events.ndjson');
    const reporterPath = join(REPO, 'pa', 'scripts', 'file-journal-reporter.mjs');
    const res = spawnSync(process.execPath, [
      '--test',
      '--test-reporter=tap', '--test-reporter-destination=stdout',
      `--test-reporter=${pathToFileURL(reporterPath).href}`,
      `--test-reporter-destination=${eventsPath}.sink`,
      ...files,
    ], {
      encoding: 'utf8',
      cwd: dir,
      // NODE_TEST_CONTEXT from THIS run's parent darkens a nested node
      // --test (recursion guard: zero output, exit 0) — strip it.
      env: { ...spawnEnvWithoutTestContext(), PA_FILE_JOURNAL_EVENTS: eventsPath },
    });
    assert.equal(res.status, 1, `sanity: the spawn ran (fail file expected): ${res.stderr}`);
    return readFileSync(eventsPath, 'utf8');
  }

  it('classifies pass/fail files from live reporter events', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-lane-tap-'));
    try {
      const passPath = join(dir, 'pass.test.mjs');
      const failPath = join(dir, 'fail.test.mjs');
      writeFileSync(passPath, "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('inner passes', () => assert.ok(true));\ntest('another pass', () => assert.ok(true));\n");
      writeFileSync(failPath, "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('inner fails', () => assert.equal(1, 2));\n");
      const ndjson = runWithReporter(dir, [passPath, failPath]);
      assert.match(ndjson, /"type":"test:pass"/, 'sanity: reporter wrote events');
      const verdicts = parse(ndjson);
      assert.deepEqual(
        [...verdicts.entries()].sort(),
        [[norm(passPath), 'green'], [norm(failPath), 'failed']].sort(),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function norm(p: string): string {
    return runnerRequire.normFilePath(p);
  }

  it('a file with no events is absent (killed mid-run); torn tail lines are skipped', () => {
    const verdicts = parse('{"type":"file:done","file":"D:/x/a.test.js","success":true}\n{"type":"test:pa');
    assert.deepEqual([...verdicts.entries()], [[runnerRequire.normFilePath('D:/x/a.test.js'), 'green']]);
  });
});

describe('file journal lifecycle', () => {
  const prepare = runnerRequire.prepareFileJournal as (
    sha: string, dir: string, selected: string[]
  ) => { docPath: string; eventsPath: string; doc: { files: Record<string, { status: string }> }; remaining: string[]; skipped: number };
  const record = runnerRequire.recordFileJournal as (ctx: unknown) => number;
  const load = runnerRequire.loadFileJournal as (path: string) => { sha: string; concurrency: unknown; files: Record<string, { status: string }> } | null;

  const FILES = ['D:/w/pa/dist/tests/a.test.js', 'D:/w/pa/dist/tests/b.test.js', 'D:/w/pa/dist/tests/c.test.js'];

  function writeEvents(ctx: { eventsPath: string }, lines: string[]) {
    writeFileSync(ctx.eventsPath, lines.join('\n') + '\n');
  }

  it('greens recorded by one run are skipped by the next; deleting an entry re-runs the file (CAN-FAIL)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-lane-journal-'));
    try {
      // run 1: a green, b failed, c absent (killed mid-run)
      const ctx = prepare('sha1', dir, FILES);
      assert.equal(ctx.remaining.length, 3, 'empty journal skips nothing');
      writeEvents(ctx, [
        JSON.stringify({ type: 'file:done', file: 'D:/w/pa/dist/tests/a.test.js', success: true }),
        JSON.stringify({ type: 'test:fail', file: 'D:/w/pa/dist/tests/b.test.js' }),
      ]);
      record(ctx);
      const after1 = load(ctx.docPath);
      assert.equal(after1!.files[runnerRequire.normFilePath('D:/w/pa/dist/tests/a.test.js')].status, 'green');

      const ctx2 = prepare('sha1', dir, FILES);
      assert.deepEqual(ctx2.remaining, ['D:/w/pa/dist/tests/b.test.js', 'D:/w/pa/dist/tests/c.test.js']);
      assert.equal(ctx2.skipped, 1, 'a.test.js is green-journaled and skipped');

      // CAN-FAIL: delete the a entry -> a re-runs
      const doc = JSON.parse(readFileSync(ctx.docPath, 'utf8'));
      delete doc.files[runnerRequire.normFilePath('D:/w/pa/dist/tests/a.test.js')];
      writeFileSync(ctx.docPath, JSON.stringify(doc));
      const ctx3 = prepare('sha1', dir, FILES);
      assert.equal(ctx3.skipped, 0, 'deleted entry must re-run');
      assert.deepEqual(ctx3.remaining, FILES);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('harvests greens from a killed run events file, then truncates it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-lane-tee-'));
    try {
      mkdirSync(dir, { recursive: true });
      const eventsPath = join(dir, 'sha2.events.ndjson');
      writeFileSync(eventsPath, JSON.stringify({ type: 'file:done', file: 'D:/w/pa/dist/tests/a.test.js', success: true }) + '\n{"type":"test:pa');
      const ctx = prepare('sha2', dir, FILES);
      assert.deepEqual(ctx.remaining, ['D:/w/pa/dist/tests/b.test.js', 'D:/w/pa/dist/tests/c.test.js']);
      assert.equal(readFileSync(eventsPath, 'utf8'), '', 'events file truncated for this run');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records the concurrency it ran under; a different sha never inherits greens', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-lane-conc-'));
    try {
      const ctx = prepare('sha3', dir, FILES);
      writeEvents(ctx, [JSON.stringify({ type: 'file:done', file: 'D:/w/pa/dist/tests/a.test.js', success: true })]);
      (ctx as unknown as { concurrency: number | null }).concurrency = 2;
      record(ctx);
      const doc = load(ctx.docPath)!;
      assert.equal(doc.concurrency, 2);
      assert.equal(doc.sha, 'sha3');

      const ctx4 = prepare('shaOTHER', dir, FILES);
      assert.equal(ctx4.remaining.length, 3, 'another sha starts from an empty journal');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
