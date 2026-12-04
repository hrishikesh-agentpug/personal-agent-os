// Blast-radius gate E2E (2026-11-26 gate-radius brief). Spawns the REAL
// pa/scripts/gate-push.mjs against a THROWAWAY git repo built in a temp dir —
// no --commands injection, no lane-command fakes: the scoped commands the lane
// plan emits are the commands that run. The fake repo's pa / voice-inbox
// package.json builds are `node -e 0`; each test script is a tiny runner with
// the REAL run-tests.mjs filter contract (matchesFilterName basenames) over
// *.test.ts, so `npm test -- <basenames>` resolves and runs exactly the files
// the lane picked (and logs them, so the E2E can assert an unrelated test did
// NOT run). Base commit on a local branch `localmain`, NO origin remote.
//
// Pinned end to end:
//   C1  PA_GATE_BASE=<ref> replaces origin/main; unset -> byte-identical
//       `no origin/main` path; a non-resolving ref -> full, never a silent
//       fallback; the ref rides the journal doc as `base`.
//   C2  a vi-test phase exists (projects/voice-inbox, `npm test`).
//   C3  voice-inbox src is radius code, vi src/tests a gate test root; the
//       vi lane command scopes to sorted basenames; the code lane's
//       zero-tests rule spans pa AND vi (a vi-only radius is a lane, not full);
//       voice-inbox/public stays out of the radius (full).
//   C4  a failed TEST leg no longer stops the gate: the remaining legs run,
//       the run-order FAILED list prints, the exit is the FIRST failed leg's
//       code — so a pre-existing red pa suite cannot hide a broken vi leg.
//
// The pre-existing-red fixture is deliberate: pa/tests/alpha.test.ts asserts
// alpha === 2 while pa/src/alpha.ts exports 1, so pa-test is red at BASE and
// in every scenario — exactly the "suite red before your change" shape that
// used to mask later legs. The scenario commit touches alpha.ts only by
// comment (the red stays red); its real payload is the bravo.ts value.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

// dist/tests -> repo root (tests run against dist; __dirname is dist/tests).
const REPO = join(__dirname, '..', '..', '..');
const GATE = join(REPO, 'pa', 'scripts', 'gate-push.mjs');

interface PhaseEntry { name: string; status: string; command?: string; reason?: string }
interface GateDoc { lane?: string; base?: string; fallback?: string; phases?: PhaseEntry[] }

function git(dir: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return { status: res.status as number, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function commitAll(dir: string, msg: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=fixture', 'commit', '-q', '-m', msg]);
}

function write(root: string, rel: string, content: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

// Tiny stand-in for a project run-tests.mjs: the REAL filter contract, a
// marker line per file actually run, then node --test over the picked files.
// --experimental-strip-types lets node run the erasable-syntax .ts fixtures
// on nodes where stripping is not yet the default (a known flag on 22.x, and
// a no-op where stripping is already on).
function runnerSource(testsDir: string, label: string): string {
  const body = String.raw`import { readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Same filter contract as the real run-tests.mjs matchesFilterName.
function matchesFilterName(filePath, name) {
  const base = basename(filePath);
  if (base === name) return true;
  if (base === name + '.test.js') return true;
  if (base === name.replace(/\.test\.ts$/, '.test.js')) return true;
  return false;
}
const here = dirname(fileURLToPath(import.meta.url));
const testsDir = join(here, TESTS_DIR);
const names = process.argv.slice(2);
const all = readdirSync(testsDir).filter((n) => n.endsWith('.test.ts')).sort();
let picked = all;
if (names.length > 0) {
  picked = all.filter((t) => names.some((n) => matchesFilterName(t, n)));
  if (picked.length === 0) {
    console.log('No test files matched: ' + names.join(', '));
    process.exit(1);
  }
}
for (const t of picked) console.log(LABEL + '-run: ' + t);
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT; // a nested node --test under node:test darkens otherwise
const res = spawnSync(process.execPath, ['--test', '--experimental-strip-types', ...picked.map((t) => join(testsDir, t))], { stdio: 'inherit', env });
process.exit(res.status === null ? 1 : res.status);
`;
  return body.replace('TESTS_DIR', JSON.stringify(testsDir)).replace('LABEL', JSON.stringify(label));
}

// --- fixture contents -------------------------------------------------------

const PA_PKG = JSON.stringify({
  name: 'fixture-pa', private: true, type: 'module',
  scripts: { build: 'node -e 0', test: 'node runner.mjs' },
}, null, 2) + '\n';
const VI_PKG = JSON.stringify({
  name: 'fixture-vi', private: true, type: 'module',
  scripts: { build: 'node -e 0', test: 'node runner.mjs' },
}, null, 2) + '\n';

const BASE_ALPHA = 'export const alpha = 1;\n';
const TWEAKED_ALPHA = 'export const alpha = 1; // touched by the scenario commit\n';
// Pre-existing red: asserts a value the base module never had.
const ALPHA_TEST = "import { test } from 'node:test';\n"
  + "import assert from 'node:assert/strict';\n"
  + "import { alpha } from '../src/alpha.ts';\n"
  + "test('alpha value', () => assert.equal(alpha, 2));\n";
const PA_UNRELATED = "import { test } from 'node:test';\n"
  + "import assert from 'node:assert/strict';\n"
  + "test('pa unrelated passes', () => assert.equal(2 + 2, 4));\n";
const BRAVO_GOOD = 'export const bravo = 1;\n';
const BRAVO_BAD = 'export const bravo = 2;\n';
const BRAVO_GOOD_TWEAK = 'export const bravo = 1; // touched, still the good value\n';
const BRAVO_TEST = "import { test } from 'node:test';\n"
  + "import assert from 'node:assert/strict';\n"
  + "import { bravo } from '../bravo.ts';\n"
  + "test('bravo value', () => assert.equal(bravo, 1));\n";
const VI_UNRELATED = "import { test } from 'node:test';\n"
  + "import assert from 'node:assert/strict';\n"
  + "test('vi unrelated passes', () => assert.equal(3 + 3, 6));\n";
const PY_TEST = 'import unittest\n\n\n'
  + 'class TestFixtureOk(unittest.TestCase):\n'
  + '    def test_ok(self):\n'
  + '        self.assertEqual(1 + 1, 2)\n'
  + '\n\n'
  + 'if __name__ == "__main__":\n'
  + '    unittest.main()\n';
const APP_JS = "console.log('app');\n";
const APP_JS_V2 = "console.log('app v2');\n";
// This machine has no bare `python`; CI does. A fixture-local shim keeps the
// py leg meaningful here without touching the gate under test.
const PY_SHIM = '#!/bin/sh\nexec python3 "$@"\n';

function buildFixture(root: string): void {
  write(root, 'pa/package.json', PA_PKG);
  write(root, 'pa/runner.mjs', runnerSource('tests', 'pa'));
  write(root, 'pa/src/alpha.ts', BASE_ALPHA);
  write(root, 'pa/tests/alpha.test.ts', ALPHA_TEST);
  write(root, 'pa/tests/unrelated.test.ts', PA_UNRELATED);
  write(root, 'pa/scripts/tests/test_fixture_ok.py', PY_TEST);
  write(root, 'projects/voice-inbox/package.json', VI_PKG);
  write(root, 'projects/voice-inbox/runner.mjs', runnerSource('src/tests', 'vi'));
  write(root, 'projects/voice-inbox/src/bravo.ts', BRAVO_GOOD);
  write(root, 'projects/voice-inbox/src/tests/bravo.test.ts', BRAVO_TEST);
  write(root, 'projects/voice-inbox/src/tests/charlie.test.ts', VI_UNRELATED);
  write(root, 'projects/voice-inbox/public/app.js', APP_JS);
}

// The scenario payload: alpha.ts touched (stem enters the diff, its red test
// stays red) + bravo.ts set to the value under test.
function scenarioCommit(root: string, bravo: string, msg: string): void {
  write(root, 'pa/src/alpha.ts', TWEAKED_ALPHA);
  write(root, 'projects/voice-inbox/src/bravo.ts', bravo);
  commitAll(root, msg);
}

// --- gate spawn -------------------------------------------------------------

interface GateRun { status: number | null; stdout: string; doc: GateDoc }

// Hard per-gate bound (observed worst fixture gate ~6s; 30x margin). The gate
// spawn must never wedge the suite: the child (and its process group) is
// force-killed and the test fails LOUDLY instead. This replaced spawnSync
// after the flagged runner combo twice wedged a spawnSync past 9 CPU-minutes;
// an async pipe reader also cannot stall on a fixed pipe buffer the way
// spawnSync can if a detached descendant outlives the gate holding the fd.
const GATE_TIMEOUT_MS = 180_000;

function runGate(worktree: string, journalDir: string, paGateBase?: string): Promise<GateRun> {
  mkdirSync(journalDir, { recursive: true });
  const home = mkdtempSync(join(tmpdir(), 'gate-radius-e2e-home-'));
  const shim = mkdtempSync(join(tmpdir(), 'gate-radius-e2e-shim-'));
  writeFileSync(join(shim, 'python'), PY_SHIM, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PA_HOME: home,
    PATH: `${shim}:${process.env.PATH ?? ''}`,
  };
  delete env.NODE_TEST_CONTEXT; // the gate's nested node --test runs must not be darkened
  delete env.PA_GATE_FULL; // never inherit a forced-full from the outer run
  if (paGateBase === undefined) delete env.PA_GATE_BASE;
  else env.PA_GATE_BASE = paGateBase;
  const run = new Promise<GateRun>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [GATE, '--worktree', worktree, '--json', '--journal-dir', journalDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let stderrTail = '';
    child.stdout!.on('data', (c: Buffer) => chunks.push(c));
    child.stderr!.on('data', (c: Buffer) => { stderrTail = (stderrTail + c.toString()).slice(-800); });
    const killer = setTimeout(() => {
      if (child.pid === undefined) return;
      if (process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      } else {
        child.kill('SIGKILL');
      }
    }, GATE_TIMEOUT_MS);
    child.on('error', (err) => { clearTimeout(killer); rejectRun(err); });
    child.on('close', (code) => {
      clearTimeout(killer);
      const stdout = Buffer.concat(chunks).toString('utf8');
      const cut = stdout.lastIndexOf('\nGATE_EXIT=');
      if (cut < 0) {
        rejectRun(new Error(`gate produced no GATE_EXIT within ${GATE_TIMEOUT_MS}ms — killed? (stderr tail: ${stderrTail})`));
        return;
      }
      // The --json doc is printed after ALL phase output; JSON.stringify(doc, null, 2)
      // puts the doc's braces at column 0 — the only such braces in the log. The
      // doc's trailing newline is the one GATE_EXIT was cut on, so the body ends
      // at `}`.
      const body = stdout.slice(0, cut);
      const m = body.match(/\n\{\n[\s\S]*\n\}$/);
      if (!m) {
        rejectRun(new Error(`gate printed no --json doc before GATE_EXIT (stdout tail: ${body.slice(-400)})`));
        return;
      }
      try {
        resolveRun({ status: code, stdout, doc: JSON.parse(m[0].slice(1)) as GateDoc });
      } catch (e) {
        rejectRun(e as Error);
      }
    });
  });
  return run.finally(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(shim, { recursive: true, force: true });
  });
}

async function withFixture(fn: (root: string, journalDir: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gate-radius-e2e-'));
  const journalDir = join(root, 'gate-journal');
  try {
    git(root, ['init', '-q', '-b', 'localmain']);
    buildFixture(root);
    commitAll(root, 'base');
    // The gate diffs <base>...HEAD: like the real gate worktree (detached
    // HEAD), scenario commits must NOT advance localmain, or the range is
    // empty and every diff classifies full.
    git(root, ['checkout', '-q', '--detach']);
    await fn(root, journalDir);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function phaseOf(doc: GateDoc, name: string): PhaseEntry {
  const p = (doc.phases ?? []).find((e) => e.name === name);
  assert.ok(p, `journal has no ${name} phase`);
  return p as PhaseEntry;
}

describe('gate blast-radius E2E (real gate-push.mjs, throwaway repo)', () => {

  it('scenario 1: known-bad vi change — the red pa leg does not hide the red vi leg', async () => {
await withFixture(async (root, journalDir) => {
      scenarioCommit(root, BRAVO_BAD, 'break bravo, touch alpha');
      const r = await runGate(root, journalDir, 'localmain');
      assert.match(r.stdout, /^cheap-lane: base localmain \(PA_GATE_BASE\)$/m);
      assert.equal(r.doc.lane, 'code-small');
      assert.equal(r.doc.base, 'localmain');
      // C3: the radius split routes each stem's tests to their own phase and
      // nothing else.
      assert.match(r.stdout, /^gate: pa-test :: npm test -- alpha\.test\.ts$/m);
      assert.match(r.stdout, /^gate: vi-test :: npm test -- bravo\.test\.ts$/m);
      // py has no stem hit -> scoped skip; pa/vi both RUN (that is the C4 proof shape)
      assert.match(r.stdout, /^gate: py-test SKIPPED \(code lane \(no python test mentions a changed module\)\)$/m);
      assert.doesNotMatch(r.stdout, /vi-run: charlie\.test\.ts/);
      assert.doesNotMatch(r.stdout, /pa-run: unrelated\.test\.ts/);
      // C4: the pre-existing red pa leg must not stop the gate before vi-test.
      assert.match(r.stdout, /^gate: pa-test FAILED \(exit 1\) — continuing remaining phases$/m);
      assert.match(r.stdout, /^gate: vi-test FAILED \(exit 1\) — continuing remaining phases$/m);
      assert.match(r.stdout, /^gate: FAILED phases: pa-test, vi-test$/m);
      assert.match(r.stdout, /GATE_EXIT=1\n$/);
      assert.doesNotMatch(r.stdout, /remaining phases skipped/);
      assert.match(r.stdout, /vi-run: bravo\.test\.ts/);
      // Journal: a test phase ran BEFORE vi-test and BOTH are failed entries.
      const pa = phaseOf(r.doc, 'pa-test');
      const vi = phaseOf(r.doc, 'vi-test');
      const py = phaseOf(r.doc, 'py-test');
      assert.equal(pa.status, 'failed');
      assert.equal(vi.status, 'failed');
      assert.equal(vi.command, 'npm test -- bravo.test.ts');
      assert.equal(py.status, 'skipped');
      const phases = r.doc.phases ?? [];
      assert.ok(phases.indexOf(pa) < phases.indexOf(vi), 'a test phase must be journaled before vi-test');
    });
  });

  it('scenario 2: same shape with bravo fixed — vi-test green, unrelated vi test not in the command', async () => {
await withFixture(async (root, journalDir) => {
      scenarioCommit(root, BRAVO_GOOD_TWEAK, 'fix bravo value, touch alpha');
      const r = await runGate(root, journalDir, 'localmain');
      assert.match(r.stdout, /^cheap-lane: base localmain \(PA_GATE_BASE\)$/m);
      assert.match(r.stdout, /^gate: vi-test :: npm test -- bravo\.test\.ts$/m);
      assert.doesNotMatch(r.stdout, /vi-run: charlie\.test\.ts/);
      const pa = phaseOf(r.doc, 'pa-test');
      const vi = phaseOf(r.doc, 'vi-test');
      assert.equal(pa.status, 'failed');
      assert.equal(vi.status, 'green');
      assert.equal(vi.command, 'npm test -- bravo.test.ts');
      assert.match(r.stdout, /^gate: FAILED phases: pa-test$/m);
      assert.match(r.stdout, /GATE_EXIT=1\n$/);
    });
  });

  it('scenario 3: PA_GATE_BASE unset keeps the byte-identical no-origin/main path', async () => {
await withFixture(async (root, journalDir) => {
      const r = await runGate(root, journalDir);
      assert.match(r.stdout, /^cheap-lane: no origin\/main ref — full gate$/m);
      assert.doesNotMatch(r.stdout, /^cheap-lane: base /m);
      assert.equal(r.doc.lane, 'full');
      assert.equal(r.doc.base, undefined);
      // full gate: the unscoped commands run
      assert.match(r.stdout, /^gate: pa-test :: npm test$/m);
      assert.match(r.stdout, /^gate: vi-test :: npm test$/m);
    });
  });

  it('scenario 4: PA_GATE_BASE that does not resolve falls to full, never to origin/main', async () => {
await withFixture(async (root, journalDir) => {
      const r = await runGate(root, journalDir, 'nope');
      assert.match(r.stdout, /^cheap-lane: PA_GATE_BASE=nope does not resolve — full gate$/m);
      assert.doesNotMatch(r.stdout, /^cheap-lane: base /m);
      assert.doesNotMatch(r.stdout, /^cheap-lane: no origin\/main ref/m);
      assert.equal(r.doc.lane, 'full');
      assert.equal(r.doc.base, 'nope');
    });
  });

  it('scenario 5: a voice-inbox/public change is outside the radius -> full gate', async () => {
await withFixture(async (root, journalDir) => {
      write(root, 'projects/voice-inbox/public/app.js', APP_JS_V2);
      commitAll(root, 'touch public asset');
      const r = await runGate(root, journalDir, 'localmain');
      assert.match(r.stdout, /^cheap-lane: full gate \(1 changed file\(s\)\)$/m);
      assert.doesNotMatch(r.stdout, /^cheap-lane: code-small/m);
      assert.equal(r.doc.lane, 'full');
      assert.match(r.stdout, /^gate: pa-test :: npm test$/m);
    });
  });

});
