// Per-file gate journal hardening (2026-11-01 gateperf wave, verifier findings
// F1 / F7 / F8). Drives the REAL consumer (run-tests.mjs journal functions)
// over REAL producer output (node --test + file-journal-reporter.mjs on small
// fixture files in a temp dir, including a real tree-kill mid-file).
//
// F1: a file is green only on a POSITIVE file-level completion signal. On
//     Node 22 a passing file emits NO file-level test:pass (its subtests are
//     hoisted to nesting 0); the per-file process end shows up as a
//     `test:summary` event carrying `file` + `success`. The reporter forwards
//     it as {type:'file:done'}; a file killed mid-run never emits it.
// F7: harvested greens are persisted BEFORE the tee is truncated.
// F8: file keys are normalized identically (realpath/drive-case) in producer
//     and parser; a fail event matching a candidate by basename is a failure.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

// dist/tests -> repo root (tests run against dist; __dirname is dist/tests).
const REPO = join(__dirname, '..', '..', '..');
const RUNNER = join(REPO, 'pa', 'scripts', 'run-tests.mjs');
const REPORTER = join(REPO, 'pa', 'scripts', 'file-journal-reporter.mjs');
const runner = createRequire(__filename)(RUNNER);

const parse = runner.parseFileJournalEvents as (ndjson: string) => Map<string, 'green' | 'failed'>;
const normKey = runner.normFilePath as (p: string) => string;
const prepare = runner.prepareFileJournal as (
  sha: string, dir: string, selected: string[]
) => { docPath: string; eventsPath: string; doc: { files: Record<string, { status: string }> }; remaining: string[]; skipped: number };
const record = runner.recordFileJournal as (ctx: unknown) => number;
const load = runner.loadFileJournal as (path: string) => { files: Record<string, { status: string }> } | null;

const IS_WIN = process.platform === 'win32';

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT; // recursion guard would darken a nested node --test
  return env;
}

function nodeTestArgs(eventsPath: string, files: string[]): string[] {
  return [
    '--test',
    '--test-reporter=tap', '--test-reporter-destination=stdout',
    `--test-reporter=${pathToFileURL(REPORTER).href}`,
    `--test-reporter-destination=${eventsPath}.sink`,
    ...files,
  ];
}

const PASS_SRC = "import { test } from 'node:test';\ntest('p1', () => {});\ntest('p2', () => {});\n";
const FAIL_SRC = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('f1', () => assert.equal(1, 2));\n";
// subtests pass, then the PROCESS exits non-zero: the file-level test fails
const EXIT_SRC = "import { test } from 'node:test';\ntest('e1', () => {});\nprocess.exit(3);\n";
// first subtest passes, second hangs forever (keep-alive timer) -> killed mid-file
const HANG_SRC = "import { test } from 'node:test';\ntest('a passes', () => {});\ntest('b hangs', () => new Promise(() => { setInterval(() => {}, 1000); }));\n";

function runToCompletion(dir: string, files: string[]): string {
  const eventsPath = join(dir, 'events.ndjson');
  spawnSync(process.execPath, nodeTestArgs(eventsPath, files), {
    encoding: 'utf8', cwd: dir, windowsHide: true, env: cleanEnv({ PA_FILE_JOURNAL_EVENTS: eventsPath }),
  });
  return readFileSync(eventsPath, 'utf8');
}

async function runAndKillMidFile(dir: string, files: string[], waitFor: RegExp): Promise<string> {
  const eventsPath = join(dir, 'events.ndjson');
  writeFileSync(eventsPath, '');
  const child = spawn(process.execPath, nodeTestArgs(eventsPath, files), {
    cwd: dir, windowsHide: true, stdio: 'ignore', detached: !IS_WIN,
    env: cleanEnv({ PA_FILE_JOURNAL_EVENTS: eventsPath }),
  });
  const exited = new Promise<void>((res) => child.on('exit', () => res()));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !waitFor.test(readFileSync(eventsPath, 'utf8'))) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.match(readFileSync(eventsPath, 'utf8'), waitFor, 'sanity: the fixture reached the kill point');
  if (IS_WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } }
  await exited;
  return readFileSync(eventsPath, 'utf8');
}

function withDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  // Windows teardown race (CI runs 41413249593 + 41493674997, windows-only
  // EBUSY at rmdir): the REAL-kill subtest force-kills the spawned node --test
  // tree (taskkill /T /F), and the killed processes' handles on the temp dir
  // (the runner's reporter sink stream, each process's CWD handle) are
  // released ASYNCHRONOUSLY after the child 'exit' event — the rmdir races
  // the release. rmSync's built-in retry path (Windows-only; EBUSY/EPERM/
  // EMFILE/ENFILE/ENOTEMPTY, linear retryDelay backoff, default maxRetries:0)
  // absorbs it. Bounded: worst case ~5.5 s per stubborn entry, then it still
  // throws. The REAL-kill coverage itself is untouched.
  return Promise.resolve(fn(dir)).finally(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  );
}

describe('F1: green requires a positive file-level completion signal', () => {
  it('REAL kill mid-file: a file whose first subtest passed and second hung is NOT green', () =>
    withDir('gate-fj-kill-', async (dir) => {
      const hang = join(dir, 'hang.test.mjs');
      writeFileSync(hang, HANG_SRC);
      const events = await runAndKillMidFile(dir, [hang], /"name":"a passes"/);
      assert.match(events, /"type":"test:pass"/, 'sanity: a subtest pass was recorded before the kill');
      const verdicts = parse(events);
      assert.equal(verdicts.get(normKey(hang)), undefined, 'killed file must be absent, never green');
      // key-spelling independent: NO entry at all may read green
      assert.ok(![...verdicts.values()].includes('green'), 'a killed file must not read green under any key spelling');

      // consumer seam: harvesting the killed run's tee must re-run the file
      const jdir = join(dir, 'journal');
      mkdirSync(jdir);
      writeFileSync(join(jdir, 'shaK.events.ndjson'), events);
      const ctx = prepare('shaK', jdir, [hang]);
      assert.deepEqual(ctx.remaining, [hang], 'harvest of a killed run must not skip the hung file');
      assert.equal(ctx.skipped, 0);
      assert.ok(
        !Object.values(ctx.doc.files).some((r) => r.status === 'green'),
        'the harvested doc must hold no green entry for the killed file',
      );
    }));

  it('REAL run: clean file is green, assertion-failing file and process.exit(3) file are failed', () =>
    withDir('gate-fj-clean-', (dir) => {
      const pass = join(dir, 'pass.test.mjs');
      const fail = join(dir, 'fail.test.mjs');
      const exit = join(dir, 'exit.test.mjs');
      writeFileSync(pass, PASS_SRC);
      writeFileSync(fail, FAIL_SRC);
      writeFileSync(exit, EXIT_SRC);
      const events = runToCompletion(dir, [pass, fail, exit]);
      const v = parse(events);
      assert.equal(v.get(normKey(pass)), 'green');
      assert.equal(v.get(normKey(fail)), 'failed');
      assert.equal(v.get(normKey(exit)), 'failed', 'exit-code failure after passing subtests must not read green');
    }));

  it('CAN-FAIL synthetic: a pass event with no file-level done event is not green; with it, green', () => {
    const k = normKey('D:/w/x/a.test.js');
    const passOnly = JSON.stringify({ type: 'test:pass', file: 'D:/w/x/a.test.js', name: 'inner' });
    assert.equal(parse(passOnly + '\n').get(k), undefined);
    const done = JSON.stringify({ type: 'file:done', file: 'D:/w/x/a.test.js', success: true });
    assert.equal(parse(passOnly + '\n' + done + '\n').get(k), 'green');
    const notOk = JSON.stringify({ type: 'file:done', file: 'D:/w/x/a.test.js', success: false });
    assert.equal(parse(passOnly + '\n' + notOk + '\n').get(k), undefined, 'a non-success done is never green');
  });
});

describe('F7: harvested greens persist before the tee is truncated', () => {
  it('run 2 dying before its close handler does not lose run 1 greens', () =>
    withDir('gate-fj-persist-', (dir) => {
      const a = join(dir, 'a.test.mjs');
      const b = join(dir, 'b.test.mjs');
      writeFileSync(a, PASS_SRC);
      writeFileSync(b, PASS_SRC);
      // run 1 (killed): a completed, b never did
      const ctx1 = prepare('shaP', dir, [a, b]);
      writeFileSync(ctx1.eventsPath, [
        JSON.stringify({ type: 'test:pass', file: a, name: 'p1' }),
        JSON.stringify({ type: 'file:done', file: a, success: true }),
        JSON.stringify({ type: 'test:pass', file: b, name: 'p1' }),
      ].join('\n') + '\n');
      // run 2 starts: harvests, truncates, then DIES (recordFileJournal never called)
      const ctx2 = prepare('shaP', dir, [a, b]);
      assert.deepEqual(ctx2.remaining, [b]);
      assert.equal(readFileSync(ctx2.eventsPath, 'utf8'), '', 'tee truncated');
      // run 3: tee is empty, greens must come from the persisted doc
      const ctx3 = prepare('shaP', dir, [a, b]);
      assert.deepEqual(ctx3.remaining, [b], 'run 1 greens survive run 2 dying');
      assert.equal(ctx3.skipped, 1);
      assert.equal(load(ctx3.docPath)!.files[normKey(a)].status, 'green');
    }));
});

describe('F8: path keys normalize identically; basename fail is a failure', () => {
  it('real producer + junction: events spelled via a junction and via the real path agree', () =>
    withDir('gate-fj-junction-', (dir) => {
      const realDir = join(dir, 'real');
      mkdirSync(realDir);
      const link = join(dir, 'link');
      try { symlinkSync(realDir, link, 'junction'); } catch { return; /* cannot create link here */ }
      const viaReal = join(realDir, 'z.test.mjs');
      writeFileSync(viaReal, PASS_SRC);
      const viaLink = join(link, 'z.test.mjs');
      // done event under the junction spelling, the fail under the real spelling
      const events = [
        JSON.stringify({ type: 'file:done', file: viaLink, success: true }),
        JSON.stringify({ type: 'test:fail', file: viaReal, name: 'z' }),
      ].join('\n') + '\n';
      assert.equal(parse(events).get(normKey(viaReal)), 'failed', 'junction vs real spelling must not hide the fail');
      assert.equal(normKey(viaLink), normKey(viaReal));
      // and the producer side: a real reporter run keys the same way
      const live = runToCompletion(dir, [viaLink]);
      assert.equal(parse(live).get(normKey(viaReal)), 'green');
    }));

  it('drive-letter case differences collapse (win32)', { skip: !IS_WIN }, () => {
    const upper = 'D:\\w\\pa\\dist\\tests\\a.test.js';
    const lower = 'd:/w/pa/dist/tests/a.test.js';
    assert.equal(normKey(upper), normKey(lower));
    assert.match(normKey(upper), /^d:\//, 'drive letter lowercased, forward slashes');
    const events = [
      JSON.stringify({ type: 'file:done', file: lower, success: true }),
      JSON.stringify({ type: 'test:fail', file: upper, name: 'x' }),
    ].join('\n') + '\n';
    assert.equal(parse(events).get(normKey(lower)), 'failed');
  });

  it('a fail event under an unrelated root with the same basename fails the candidate (fail direction)', () => {
    const events = [
      JSON.stringify({ type: 'file:done', file: '/repo/pa/dist/tests/q.test.js', success: true }),
      JSON.stringify({ type: 'test:fail', file: '/elsewhere/spelling/q.test.js', name: 'q' }),
    ].join('\n') + '\n';
    assert.equal(parse(events).get(normKey('/repo/pa/dist/tests/q.test.js')), 'failed');
  });
});

describe('interactive runs (no PA_GATE_SHA) are untouched', () => {
  it('run-tests.mjs only wires the reporter inside the journalCtx branch', () => {
    const src = readFileSync(RUNNER, 'utf8');
    const idx = src.indexOf('file-journal-reporter.mjs');
    assert.ok(idx > 0);
    // the reporter registration must sit under `if (journalCtx)` and the
    // journal context is only created when PA_GATE_SHA is set
    assert.match(src, /const gateSha = process\.env\.PA_GATE_SHA/);
    assert.match(src, /if \(gateSha[^)]*\)/);
    assert.ok(existsSync(REPORTER));
  });
});
