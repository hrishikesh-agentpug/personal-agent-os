#!/usr/bin/env node
// Push-gate runner with a resume journal (2026-10-30).
//
// WHY: the push skill's Step-2.3 gate used to run as ONE indivisible shell
// one-liner. A worker killed at the run ceiling (2026-10-30: a legitimate
// 90-minute gate killed) lost ALL gate progress, and the retry re-ran every
// phase from zero — 40-90+ minutes under memory pressure, twice.
//
// This script runs the SAME phases in the SAME order (the order mirrors
// CI's DAG in .github/workflows/ci.yml — pa build -> voice-inbox build ->
// pa tests -> voice-inbox tests -> python; do NOT reorder; the bot
// build/test phases died with projects/telegram-bot at WP-12), but records
// each phase result in a JOURNAL and, on a re-run of the same commit, skips
// the phases already green there.
//
// RUN EVERY LEG (2026-11-26 gate-radius wave): a failed or timed-out TEST
// phase (pa-test / vi-test / py-test) no longer stops the gate — earlier
// full gates stopped at the first red leg, so a suite that was already red
// at the base masked every later regression. The remaining legs run, the
// failures are journaled, `gate: FAILED phases: <run order>` prints after
// the loop, the lockfile-hash store is skipped, and the exit is the FIRST
// failed leg's code (124 if that one timed out). A failed BUILD phase
// (pa-build / vi-build) still stops immediately: tests over a broken build
// prove nothing.
//
// JOURNAL: <PA_HOME>/gate-journal/<headSha>.json where headSha is the
// worktree's `git rev-parse HEAD`. It lives OUTSIDE the worktree for the same
// reason the lockfile-hash store does (skill Step 2.2): the worktree is
// deleted after every gate, so anything inside it could never survive.
// Writes are tmp+rename (crash-safe; a mid-phase kill leaves the previous
// state intact). Greens are trusted for the SAME sha ONLY — a new commit
// starts from an empty journal by construction (different filename).
//
// ESCAPE HATCH: PA_GATE_JOURNAL=0 disables journal reads AND writes (a clean
// full re-run). The lockfile-hash store (skill Step 2.2/2.3 lock-skip) is
// INDEPENDENT of the journal and behaves exactly as before.
//
// CHEAP-PUSH LANE (2026-11-01 gateperf wave; vi radius 2026-11-26): before
// the phases run, the pending diff (`git diff --name-only --no-renames -z
// <base>...HEAD` in the worktree, where <base> is PA_GATE_BASE when set and
// resolving, else <public_remote>/<release_branch>, origin/main when unknown) is classified: only docs NO test reads
// (plans/, backlog/, root README/LICENSE, scratch md) -> the test suites are
// SKIPPED (builds still run); other markdown -> 'docs-read': each phase runs
// only the tests whose source reads docs/CLAUDE.md/SKILL.md/inventory/etc;
// tests-only -> each test phase runs ONLY the touched test files; a small
// code change (<= SMALL_CODE_MAX_FILES files, all under pa/src or
// voice-inbox src) -> each test phase runs its BLAST RADIUS: test files in
// ALL gate test roots (pa/tests, pa/scripts/tests, voice-inbox src/tests —
// a pa/src change pulls in vi tests that mention it and vice versa) whose
// source mentions the stem of a changed module or of any module that
// mentions it (one hop, > ONE_HOP_MAX_MODULES -> full) — substring match,
// over-matches by design; anything else (or ANY uncertainty: no base ref,
// git failure, an empty diff, a changed test-dir helper, a test outside the
// gate test roots, a plan that would run zero tests) -> the FULL stack,
// byte-identical to pre-lane behavior. PA_GATE_FULL=1 forces full. A journal
// green is honored only under the SAME command (journalEntryHonored).
//
// BASE OVERRIDE (2026-11-26): `PA_GATE_BASE=<ref>` points the lane at any
// ref instead of origin/main (phase work is never pushed, so the lane fell
// back to full on every unpushed branch). It must resolve: a non-resolving
// PA_GATE_BASE is a full gate, never a silent fallback to origin/main. The
// ref is logged (`cheap-lane: base <ref> (PA_GATE_BASE)`) and recorded in
// the journal's lane info as `base`.
// Fail direction is ALWAYS toward full: a cheap lane that under-verifies is
// worse than a slow gate. The lane chosen is recorded in the journal's
// `lane` field; skipped phases are journaled `status: 'skipped'` with the
// reason. Every phase also gets PA_GATE_SHA in its env so run-tests.mjs can
// do per-file journaling (see run-tests.mjs).
//
// EXTRA TESTS ON BASE (branch-merge-flow WP-16 verify, spec 2.8 fixgate): the
// runner sets PA_GATE_EXTRA_TESTS = JSON array of test-file paths that were
// red on the gate's base ("plus the files red on M by name"). Applied ONLY
// when a cheap lane is active: the names are appended to the lane's scoped
// test-phase command, or run alone when the lane would skip the phase (the
// red files must re-run even under a docs/tests skip). A FULL gate already
// runs every file — no injection. --commands test injection stays
// authoritative (a test-injected phase is never rewritten). Malformed or
// absent values are ignored (fail-safe: the gate runs exactly as before).
//
// CLI: node pa/scripts/gate-push.mjs --worktree <path> [--json]
//   --worktree <path>   the detached HEAD worktree to gate (required)
//   --json              print the final journal document as JSON before exit
//   --commands <file>   TEST INJECTION ONLY: name-keyed {cwd, command}
//                       overrides for the phase commands; never use in a real
//                       gate (a wrong injected command produces a fake verdict)
//   --journal-dir <p>   TEST INJECTION ONLY: journal directory override
//
// The final stdout line is always `GATE_EXIT=<n>` so the skill's poll
// (`grep -c GATE_EXIT gate-run.log`) keeps working unchanged.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The python interpreter of the py-test phase (branch-merge-flow WP-16): PA_PYTHON when set, else a bare
// `python` as before. Quoted when the path holds a space.
function pythonBin(env = process.env) {
  const p = env.PA_PYTHON && env.PA_PYTHON.trim() !== '' ? env.PA_PYTHON.trim() : 'python';
  return /\s/.test(p) && !/^".*"$/.test(p) ? `"${p}"` : p;
}

// Order mirrors CI's DAG — see the header comment. Do NOT reorder.
// (The bot-build/bot-test phases died with projects/telegram-bot at WP-12.)
const PHASES = [
  { name: 'pa-build', cwd: 'pa', command: 'npm run build' },
  { name: 'vi-build', cwd: 'projects/voice-inbox', command: 'npm run build' },
  { name: 'pa-test', cwd: 'pa', command: 'npm test' },
  { name: 'vi-test', cwd: 'projects/voice-inbox', command: 'npm test' },
  { name: 'py-test', cwd: '.', command: `${pythonBin()} -m unittest discover -s pa/scripts/tests -p "test_*.py"` },
];

const LOCK_HASH_FILES = [
  'pa/package-lock.json',
  'projects/voice-inbox/package-lock.json',
];

// Per-phase wall-clock cap (2026-10-31, npm-test-speed wave). Two gates on
// 2026-10-30 wedged the same way: the pa-test phase's node --test parent spun
// at ~100% of a core for 3+ hours while its last-started child sat blocked on
// a full stdout pipe (the worktree was torn down around one of them; both
// logs went silent the moment that child spawned). Nothing bounded a phase,
// so a wedge lost the whole night. `spawnSync`'s own `timeout` is NOT enough:
// it kills only the direct child (cmd.exe), and the real work — npm → node →
// node --test → test children — survives as the tree below it. This cap
// kills the phase's whole process tree, records the phase failed, and exits
// 124 so the skill's GATE_EXIT poll terminates. Default 60 min: generous
// enough that a legitimately slow pa-test under load never false-fails (the
// slowest healthy full pa suite observed is ~70 min at PA_TEST_CONCURRENCY=2
// under load, but a gate phase that truly needs more than an hour is already
// a night-loser), tight enough that a spin-wedge becomes a bounded red.
// PA_GATE_PHASE_TIMEOUT_MS=<positive int ms> overrides; junk/zero falls to
// the default (no disable path — an unbounded phase is never desirable).
// A capped-failed phase is journaled `failed` (never `green`), so a re-run
// of the same sha re-runs it; the journal-skip contract is untouched.
const DEFAULT_PHASE_TIMEOUT_MS = 3_600_000;

export function phaseTimeoutMs(env = process.env) {
  const raw = env.PA_GATE_PHASE_TIMEOUT_MS;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return DEFAULT_PHASE_TIMEOUT_MS;
}

// ---------------------------------------------------------------------------
// Cheap-push lane (2026-11-01 gateperf wave). Classification ladder:
// docs-only -> skip test suites; tests-only -> touched test files only;
// small code change -> blast radius; anything uncertain -> full. The fail
// direction is ALWAYS toward full (see header comment).
// ---------------------------------------------------------------------------

/** A doc path: markdown anywhere. A NON-markdown file under docs/ (a
 *  generator script, a json) is CODE, not a doc -- it can change what tests
 *  read, and nothing here knows how. */
export function isDocPath(p) {
  const n = String(p).replace(/\\/g, '/');
  return n.endsWith('.md') || n.endsWith('.markdown');
}

/** Docs NO gate test ever reads: plans/**, backlog/**, root README.md/LICENSE,
 *  and markdown under scratch/. Only a diff made entirely of these may skip
 *  all three suites -- docs-lint/docs-crossref tests read docs/, CLAUDE.md
 *  budgets, SKILL.md and inventory/. */
export function isNeverReadDocPath(p) {
  const n = String(p).replace(/\\/g, '/');
  return n.startsWith('plans/') || n.startsWith('backlog/')
    || n === 'README.md' || n === 'LICENSE'
    || (n.startsWith('scratch/') && isDocPath(n));
}

/** Any test-looking file, wherever it lives. */
export function isTestPath(p) {
  const n = String(p).replace(/\\/g, '/');
  return /(^|\/)tests\/[^/]+\.test\.(ts|js|mts|mjs)$/.test(n)
    || /\.test\.(ts|js|mts|mjs)$/.test(n)
    || /(^|\/)test_[^/]+\.py$/.test(n)
    || /_test\.py$/.test(n);
}

/** A test file one of the gate's phases can actually run:
 *  pa/tests/*.test.*, pa/scripts/tests/test_*.py, and (2026-11-26 gate-radius
 *  wave, vi-test phase) projects/voice-inbox/src/tests/*.test.ts. A test
 *  anywhere else (other projects, a stray test_x.py) has no gate phase --
 *  never lane on one. */
export function isGateTestPath(p) {
  const n = String(p).replace(/\\/g, '/');
  return /^pa\/tests\/[^/]+\.test\.(ts|js|mts|mjs)$/.test(n)
    || /^pa\/scripts\/tests\/test_[^/]+\.py$/.test(n)
    || /^projects\/voice-inbox\/src\/tests\/[^/]+\.test\.(ts|js|mts|mjs)$/.test(n);
}

/** Paths whose change invalidates the whole dependency graph — dependency
 *  manifests, TS configs, CI workflows. Always a full gate. */
export function isAlwaysFullPath(p) {
  const n = String(p).replace(/\\/g, '/');
  return /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json)$/.test(n)
    || /(^|\/)tsconfig[^/]*\.json$/.test(n)
    || n.startsWith('.github/');
}

// Max changed non-doc non-test source files that still qualifies as a "small
// code change" (blast-radius lane). Above this, the blast radius is likely to
// approach the whole suite anyway, so classify full honestly. Judgment call
// (2026-11-01): the spec left the threshold open; 5 chosen conservatively —
// see the wave report.
export const SMALL_CODE_MAX_FILES = 5;

// One-hop expansion cap (F5c): if the modules that import/mention a changed
// module number more than this, the radius is effectively the suite -> full.
export const ONE_HOP_MAX_MODULES = 25;

/** Code the blast-radius lane can reason about: the packages whose src the
 *  radius scan reads — pa/src, and (2026-11-26 gate-radius wave) voice-inbox
 *  src EXCLUDING its test files (a vi test change is a gate test, not code; a
 *  non-test helper under src/tests is caught by the tests-dir-helper
 *  escalation instead). Everything else (pa/scripts, examples, voice-inbox
 *  public/scripts and python, other projects, root files, skills) is out of
 *  its reach -> full. (The projects/telegram-bot/src arm died with the bot
 *  at WP-12.) */
function isRadiusCodePath(p) {
  const n = String(p).replace(/\\/g, '/');
  if (n.startsWith('pa/src/')) return true;
  return n.startsWith('projects/voice-inbox/src/') && !isTestPath(n);
}

/** The classification ladder. `files` = repo-relative changed paths from
 *  `git diff --name-only --no-renames -z <base>...HEAD` (<base> = PA_GATE_BASE
 *  when set and resolving, else origin/main). Returns 'docs' |
 *  'docs-read' | 'tests' | 'code-small' | 'full'. Empty diff = 'full'. */
export function classifyChangedFiles(files) {
  if (!Array.isArray(files) || files.length === 0) return 'full';
  if (files.some(isAlwaysFullPath)) return 'full';
  if (files.every(isNeverReadDocPath)) return 'docs';
  // A non-test file inside a tests/ directory is a helper — blast radius
  // unknown, escalate. Checked on EVERY path, not just the code branch: a
  // tests-only diff that includes a helper is exactly the dangerous case.
  if (files.some(isTestHelperPath)) return 'full';
  // A test the gate has no phase for (voice-inbox, other projects, stray
  // test_x.py) could never be verified by a scoped lane.
  if (files.some((p) => isTestPath(p) && !isGateTestPath(p))) return 'full';
  if (files.every((p) => isDocPath(p) || isGateTestPath(p) || isNeverReadDocPath(p))) {
    return files.some((p) => isDocPath(p) && !isNeverReadDocPath(p)) ? 'docs-read' : 'tests';
  }
  const code = files.filter((p) => !isNeverReadDocPath(p) && !isGateTestPath(p));
  // A doc a test reads, mixed with code: no radius covers the doc readers.
  if (code.some(isDocPath)) return 'full';
  if (!code.every(isRadiusCodePath)) return 'full';
  if (code.length <= SMALL_CODE_MAX_FILES) return 'code-small';
  return 'full';
}

function isTestHelperPath(p) {
  const n = String(p).replace(/\\/g, '/');
  return /(^|\/)tests\/.+/.test(n) && !isTestPath(n) && !n.endsWith('.md');
}

function stemOf(p) {
  const base = basename(String(p).replace(/\\/g, '/'));
  const m = base.match(/^(.+)\.[^.]+$/);
  return m ? m[1] : base;
}

/** Blast radius: the test files (from `testSources`: Map<repoRelPath, text>)
 *  whose source text mentions the stem of ANY changed module. Substring match,
 *  case-sensitive, OVER-matches by design (a short stem like `bus` matches
 *  many files — running extra green tests costs a minute; skipping a broken
 *  one costs a night). Returns sorted repo-relative test paths. */
export function blastRadiusTestFiles(changedFiles, testSources) {
  const stems = new Set(changedFiles.map(stemOf).filter(Boolean));
  const hits = [];
  for (const [path, text] of testSources) {
    if (typeof text !== 'string') continue;
    let matched = false;
    for (const stem of stems) {
      if (text.includes(stem)) { matched = true; break; }
    }
    if (matched) hits.push(path);
  }
  return hits.sort();
}

function dedupeSorted(arr) {
  return [...new Set(arr)].sort();
}

function pyDiscoverChain(filenames) {
  return filenames
    .map((f) => `${pythonBin()} -m unittest discover -s pa/scripts/tests -p "${f}"`)
    .join(' && ');
}

/** Build the lane plan from a classification. `radius` = precomputed radii:
 *  { pa: [testFileBasenames], vi: [vi test basenames], py: [test_*.py
 *  basenames] } -- the blast radius for 'code-small', the doc-reader sets
 *  for 'docs-read'. (The bot radius died with the bot at WP-12.)
 *  Returns { lane, commands?: {phase: {cwd, command}}, skip?: {phase: reason},
 *  fallback? } — or { lane: 'full', fallback } when any conservative escape
 *  fires (an empty pa AND vi blast radius, a test with no gate phase to run
 *  it, a plan that would run nothing). */
export function buildLanePlan(classification, changedFiles, radius = { pa: [], py: [], vi: [] }) {
  const rel = (p) => String(p).replace(/\\/g, '/');
  const radiusVi = radius.vi ?? [];
  const touched = {
    paTests: dedupeSorted(changedFiles.filter((p) => isGateTestPath(p) && rel(p).startsWith('pa/tests/')).map((p) => basename(p))),
    viTests: dedupeSorted(changedFiles.filter((p) => isGateTestPath(p) && rel(p).startsWith('projects/voice-inbox/src/tests/')).map((p) => basename(p))),
    pyTests: dedupeSorted(changedFiles.filter((p) => isGateTestPath(p) && rel(p).endsWith('.py')).map((p) => basename(p))),
    paSrc: changedFiles.some((p) => rel(p).startsWith('pa/src/')),
    strayTests: changedFiles.some((p) => isTestPath(p) && !isGateTestPath(p)),
  };

  if (classification === 'docs') {
    return {
      lane: 'docs',
      skip: {
        'pa-test': 'docs-only lane',
        'vi-test': 'docs-only lane',
        'py-test': 'docs-only lane',
      },
    };
  }

  if (classification === 'tests' || classification === 'docs-read') {
    // A changed test the gate has NO phase for (other projects, stray
    // test_x.py) could not be verified by any scoped lane.
    if (touched.strayTests) return { lane: 'full', fallback: 'test file outside the gate test roots (no gate phase runs it)' };
    const label = classification === 'tests' ? 'tests-only lane' : 'docs-read lane';
    const sets = classification === 'tests'
      ? { pa: touched.paTests, vi: touched.viTests, py: touched.pyTests }
      : {
        pa: dedupeSorted([...touched.paTests, ...radius.pa]),
        vi: dedupeSorted([...touched.viTests, ...radiusVi]),
        py: dedupeSorted([...touched.pyTests, ...radius.py]),
      };
    const commands = {};
    const skip = {};
    if (sets.pa.length) commands['pa-test'] = { cwd: 'pa', command: `npm test -- ${sets.pa.join(' ')}` };
    else skip['pa-test'] = `${label} (no pa test files to run)`;
    if (sets.vi.length) commands['vi-test'] = { cwd: 'projects/voice-inbox', command: `npm test -- ${sets.vi.join(' ')}` };
    else skip['vi-test'] = `${label} (no voice-inbox test files to run)`;
    if (sets.py.length) commands['py-test'] = { cwd: '.', command: pyDiscoverChain(sets.py) };
    else skip['py-test'] = `${label} (no python test files to run)`;
    // A plan that runs nothing verifies nothing: never trade the suite for that.
    if (Object.keys(commands).length === 0) return { lane: 'full', fallback: `${label} would run zero tests` };
    return { lane: classification, commands, skip };
  }

  if (classification === 'code-small') {
    const commands = {};
    const skip = {};
    const paNames = dedupeSorted([...touched.paTests, ...radius.pa]);
    const viNames = dedupeSorted([...touched.viTests, ...radiusVi]);
    const pyNames = dedupeSorted([...touched.pyTests, ...radius.py]);
    // The zero-tests rule spans BOTH JS suites (2026-11-26): a plan whose pa
    // AND vi sets are empty verifies nothing -> full. A vi-only change with
    // no pa test mention no longer falls to full merely for that (and vice
    // versa): an empty set in ONE suite is a scoped skip, not an escape.
    if (!paNames.length && !viNames.length) return { lane: 'full', fallback: 'empty blast radius' };

    if (paNames.length) commands['pa-test'] = { cwd: 'pa', command: `npm test -- ${paNames.join(' ')}` };
    else skip['pa-test'] = 'code lane (no pa test mentions a changed module)';
    if (viNames.length) commands['vi-test'] = { cwd: 'projects/voice-inbox', command: `npm test -- ${viNames.join(' ')}` };
    else skip['vi-test'] = 'code lane (no voice-inbox test mentions a changed module)';

    if (pyNames.length) commands['py-test'] = { cwd: '.', command: pyDiscoverChain(pyNames) };
    else skip['py-test'] = 'code lane (no python test mentions a changed module)';

    return { lane: 'code-small', commands, skip };
  }

  return { lane: 'full' };
}

/** Read the gate-scannable test sources from the worktree into
 *  Map<repoRelPath, text>: pa/tests/*.test.ts, pa/scripts/tests/test_*.py,
 *  and (2026-11-26) projects/voice-inbox/src/tests/*.test.ts.
 *  (The bot src/tests scan died with the bot at WP-12.) */
function readTestSources(worktree) {
  const sources = new Map();
  const scans = [
    { dir: join(worktree, 'pa', 'tests'), relPrefix: 'pa/tests/', filter: (n) => n.endsWith('.test.ts') },
    { dir: join(worktree, 'pa', 'scripts', 'tests'), relPrefix: 'pa/scripts/tests/', filter: (n) => /^test_.+\.py$/.test(n) },
    { dir: join(worktree, 'projects', 'voice-inbox', 'src', 'tests'), relPrefix: 'projects/voice-inbox/src/tests/', filter: (n) => n.endsWith('.test.ts') },
  ];
  for (const scan of scans) {
    if (!existsSync(scan.dir)) continue;
    for (const entry of readdirSync(scan.dir, { withFileTypes: true })) {
      if (!entry.isFile() || !scan.filter(entry.name)) continue;
      const abs = join(scan.dir, entry.name);
      try {
        sources.set(scan.relPrefix + entry.name, readFileSync(abs, 'utf8'));
      } catch { /* unreadable source = simply not in the radius */ }
    }
  }
  return sources;
}

/** Read every pa/src and voice-inbox src module (recursively, excluding
 *  tests dirs) into Map<repoRelPath, text> for the one-hop importer scan —
 *  a stem from either package matches test files in ALL gate test roots.
 *  (The bot src walk died with the bot at WP-12.) */
function readSrcSources(worktree) {
  const sources = new Map();
  const walk = (absDir, relDir) => {
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'tests') continue;
        walk(join(absDir, entry.name), rel);
      } else if (entry.isFile() && /\.(ts|mts|js|mjs)$/.test(entry.name)) {
        try { sources.set(rel, readFileSync(join(absDir, entry.name), 'utf8')); } catch { /* skip */ }
      }
    }
  };
  walk(join(worktree, 'pa', 'src'), 'pa/src');
  walk(join(worktree, 'projects', 'voice-inbox', 'src'), 'projects/voice-inbox/src');
  return sources;
}

const isPaTestSrc = (p) => p.startsWith('pa/tests/');
const isViTestSrc = (p) => p.startsWith('projects/voice-inbox/src/tests/');
const isPyTestSrc = (p) => /^pa\/scripts\/tests\/test_.+\.py$/.test(p);

function splitByRoot(paths) {
  return {
    pa: paths.filter(isPaTestSrc).map((p) => basename(p)),
    vi: paths.filter(isViTestSrc).map((p) => basename(p)),
    py: paths.filter(isPyTestSrc).map((p) => basename(p)),
  };
}

/** Blast radius for a code-small diff (F5). Stems of ALL changed code files
 *  (deleted/renamed-away ones included — the diff lists them) PLUS stems of
 *  every pa/src or voice-inbox src module whose source text mentions a
 *  changed stem (ONE hop) are searched in ALL gate test roots; a hit lands
 *  in the phase that owns that root. `overflow` = the hop added more than
 *  ONE_HOP_MAX_MODULES modules (caller falls back to full). */
export function computeLaneRadius(changedFiles, testSources, srcSources) {
  const rel = (p) => String(p).replace(/\\/g, '/');
  const code = changedFiles.filter((p) => !isDocPath(p) && !isGateTestPath(p) && !isNeverReadDocPath(p)).map(rel);
  const codeSet = new Set(code);
  const stems = new Set(code.map(stemOf).filter(Boolean));
  const expanded = [];
  for (const [path, text] of srcSources || []) {
    if (codeSet.has(path) || typeof text !== 'string') continue;
    for (const stem of stems) {
      if (text.includes(stem)) { expanded.push(path); break; }
    }
  }
  expanded.sort();
  const hits = blastRadiusTestFiles([...code, ...expanded], testSources);
  const split = splitByRoot(hits);
  return {
    pa: dedupeSorted(split.pa), vi: dedupeSorted(split.vi), py: dedupeSorted(split.py),
    expanded,
    overflow: expanded.length > ONE_HOP_MAX_MODULES,
  };
}

// Test sources that read markdown/docs: the spec regex plus quoted path
// segments (`join(root, 'docs')` has no `docs/`) and any `.md` mention.
// Widening only adds extra green tests -- the cheap direction.
const DOC_READER_RE = /CLAUDE\.md|[\\/]docs[\\/]|docs\/|['"`]docs['"`]|inventory|FILE_INVENTORY|SKILL\.md|README|\.claude|\.md\b/;

/** Doc-reader sets for the docs-read lane: every gate test whose source reads
 *  docs/CLAUDE.md/SKILL.md/inventory/README/.claude. */
export function docReaderRadius(testSources) {
  const hits = [];
  for (const [path, text] of testSources) {
    if (typeof text === 'string' && DOC_READER_RE.test(text)) hits.push(path);
  }
  const split = splitByRoot(hits.sort());
  return { pa: dedupeSorted(split.pa), vi: dedupeSorted(split.vi), py: dedupeSorted(split.py) };
}

/** Decide whether a journaled phase entry satisfies the command about to run.
 *  Only a green entry recorded under the SAME effective command counts (a
 *  scoped-lane green must not satisfy a later full run of the same sha). An
 *  entry with no `command` field (pre-2026-11-01 journal) is honored only for
 *  the phase's default full command. */
export function journalEntryHonored(entry, phase, effectiveCommand) {
  if (!entry || entry.status !== 'green') return false;
  if (typeof entry.command === 'string') return entry.command === effectiveCommand;
  return effectiveCommand === phase.command;
}

/** Parse PA_GATE_EXTRA_TESTS (a JSON array of test-file paths — absolute or
 *  repo-relative, from the base run's per-file journal / gate log). Junk,
 *  absent or non-array values yield [] (fail-safe: no injection). */
export function parseExtraTests(env = process.env) {
  const raw = env.PA_GATE_EXTRA_TESTS;
  if (typeof raw !== 'string' || raw === '') return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
  } catch { return []; }
}

/** Split extra test paths into per-phase BASENAMES ({pa, vi, py}). A path is
 *  matched by its owning gate-test root; an unclassifiable path lands in EVERY
 *  test phase (the cheap direction: an npm filter that matches nothing is
 *  silently ignored, a unittest pattern matching nothing runs zero tests). */
export function splitExtrasByPhase(paths) {
  const out = { pa: [], vi: [], py: [] };
  const seen = { pa: new Set(), vi: new Set(), py: new Set() };
  const add = (k, base) => { if (!seen[k].has(base)) { seen[k].add(base); out[k].push(base); } };
  for (const p of paths) {
    const n = String(p).replace(/\\/g, '/');
    const base = basename(n);
    if (n.includes('/pa/scripts/tests/') || n.startsWith('pa/scripts/tests/')) add('py', base);
    else if (n.includes('/pa/tests/') || n.startsWith('pa/tests/')) add('pa', base);
    else if (n.includes('projects/voice-inbox/')) add('vi', base);
    else { add('pa', base); add('vi', base); add('py', base); }
  }
  return out;
}

/** The extras-only command for a lane-skipped test phase (spec 2.8 fixgate:
 *  the red-on-base files re-run even when the lane would skip the phase). */
function extrasOnlyCommand(phase, extras) {
  if (phase.name === 'py-test') return pyDiscoverChain(extras);
  return `npm test -- ${extras.join(' ')}`;
}

/** Append the red-on-base names to a lane-scoped test command (python chains
 *  another unittest discover; npm gains filter tokens). */
function appendExtrasCommand(phase, command, extras) {
  if (phase.name === 'py-test') return `${command} && ${pyDiscoverChain(extras)}`;
  return `${command} ${extras.join(' ')}`;
}

/** Resolve the lane for this gate from the worktree's git state. The base
 *  ref is PA_GATE_BASE when set and non-empty (2026-11-26: phase work is
 *  never pushed, so origin/main is usually absent on a working branch); a
 *  non-resolving PA_GATE_BASE is a full gate — NEVER a silent fallback to
 *  origin/main. Returns the plan ({lane, ...}) or null for a FULL gate.
 *  Every git/ref/diff uncertainty logs and falls back to full — the lane is
 *  an optimization, never a risk. */
/** Default lane base (branch-merge-flow WP-16): `<public_remote>/<release_branch>` from `pa flow config --json`
 *  (the PA_PUSH_FLOW_PA_CMD seam first, else this checkout's built pa); `origin/main` when the command is
 *  unavailable or prints anything unexpected. */
export function defaultBaseRef(env = process.env) {
  try {
    const seam = env.PA_PUSH_FLOW_PA_CMD;
    const entry = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'bin', 'pa.js');
    const r = seam
      ? spawnSync(`${seam} flow config --json`, { shell: true, encoding: 'utf8', timeout: 60_000, env })
      : spawnSync(process.execPath, [entry, 'flow', 'config', '--json'], { encoding: 'utf8', timeout: 60_000, env });
    if (r.status !== 0) return 'origin/main';
    const out = String(r.stdout || '');
    const doc = JSON.parse(out.slice(out.indexOf('{')));
    const remote = doc && doc.refs && doc.refs.public_remote;
    const branch = doc && doc.refs && doc.refs.release_branch;
    return typeof remote === 'string' && remote && typeof branch === 'string' && branch ? `${remote}/${branch}` : 'origin/main';
  } catch {
    return 'origin/main';
  }
}

function resolveLane(git, worktree, log) {
  const baseRef = process.env.PA_GATE_BASE;
  const usingBase = typeof baseRef === 'string' && baseRef !== '';
  const ref = usingBase ? baseRef : defaultBaseRef();
  const target = git(['rev-parse', '--verify', '--quiet', ref]);
  if (target.status !== 0) {
    if (usingBase) log(`cheap-lane: PA_GATE_BASE=${baseRef} does not resolve — full gate`);
    else log(`cheap-lane: no ${ref} ref — full gate`);
    return null;
  }
  if (usingBase) log(`cheap-lane: base ${baseRef} (PA_GATE_BASE)`);
  // --no-renames: a rename lists BOTH paths, so the renamed-away module's stem
  // stays in the radius. -z: NUL-separated, unquoted (non-ASCII safe).
  const diff = git(['diff', '--name-only', '--no-renames', '-z', `${ref}...HEAD`]);
  if (diff.status !== 0) {
    log(`cheap-lane: git diff failed (${(diff.stderr || '').trim()}) — full gate`);
    return null;
  }
  const files = diff.stdout.split('\0').filter(Boolean);
  const classification = classifyChangedFiles(files);
  if (classification === 'full') {
    log(`cheap-lane: full gate (${files.length} changed file(s))`);
    return null;
  }
  let radius;
  if (classification === 'code-small') {
    radius = computeLaneRadius(files, readTestSources(worktree), readSrcSources(worktree));
    if (radius.overflow) {
      log(`cheap-lane: full gate — one-hop expansion added ${radius.expanded.length} modules (> ${ONE_HOP_MAX_MODULES})`);
      return null;
    }
  } else if (classification === 'docs-read') {
    radius = docReaderRadius(readTestSources(worktree));
  }
  const plan = buildLanePlan(classification, files, radius);
  if (plan.lane === 'full') {
    log(`cheap-lane: full gate — ${plan.fallback}`);
    return null;
  }
  const parts = [];
  if (plan.commands) for (const [k, v] of Object.entries(plan.commands)) parts.push(`${k}=${v.command}`);
  if (plan.skip) for (const [k, v] of Object.entries(plan.skip)) parts.push(`skip ${k} (${v})`);
  log(`cheap-lane: ${plan.lane} lane, ${files.length} changed file(s): ${parts.join('; ')}`);
  return plan;
}

/** Spawn `command` in `cwd` (shell — phases are npm/shell one-liners, output
 *  streams to the gate log via inherit) and enforce the wall-clock cap by
 *  killing the process TREE. Windows: `taskkill /T /F` (no detached process
 *  groups there). POSIX: kill the negative pid (the phase runs detached in
 *  its own process group). `extraEnv` is merged over process.env for the
 *  child (undefined = inherit untouched). Resolves {status, code,
 *  durationMs, timedOut}. */
function runPhaseCapped(command, cwd, capMs, extraEnv) {
  return new Promise((resolvePhase) => {
    const t0 = Date.now();
    const child = spawn(command, {
      shell: true,
      cwd,
      stdio: 'inherit',
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: extraEnv ? { ...process.env, ...extraEnv } : undefined,
    });
    let settled = false;
    let killedByCap = false;
    const finish = (status, code, timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePhase({ status, code, durationMs: Date.now() - t0, timedOut: timedOut || killedByCap });
    };
    const killTree = () => {
      if (child.pid === undefined) return;
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    };
    const timer = setTimeout(() => {
      // Attribute FIRST — the force-killed child's 'close' (exit 1, often
      // silent) races this handler the moment taskkill lands.
      killedByCap = true;
      killTree();
      // Backstop: if 'close' has not fired within 5s of the tree-kill (a
      // stuck grandchild holding stdio), settle anyway — the phase is over
      // for the gate regardless.
      setTimeout(() => finish('failed', 124, true), 5_000);
    }, capMs);
    child.on('error', (err) => {
      console.error(`gate: spawn failed: ${err.message}`);
      finish('failed', 1, false);
    });
    child.on('close', (code) => {
      finish(killedByCap ? 'failed' : (code === 0 ? 'green' : 'failed'), killedByCap ? 124 : code, killedByCap);
    });
  });
}

function parseArgs(argv) {
  const args = { worktree: null, json: false, commandsFile: null, journalDir: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--worktree') args.worktree = argv[++i];
    else if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--commands') args.commandsFile = argv[++i];
    else if (argv[i] === '--journal-dir') args.journalDir = argv[++i];
  }
  return args;
}

function writeJournal(journalPath, sha, startedAt, phaseEntries, extra) {
  // Canonical phase order regardless of skip/run interleaving.
  const byName = new Map(phaseEntries.map((p) => [p.name, p]));
  const phases = PHASES.map((p) => byName.get(p.name)).filter(Boolean);
  const doc = { sha, startedAt, updatedAt: new Date().toISOString(), ...(extra || {}), phases };
  mkdirSync(dirname(journalPath), { recursive: true });
  const tmp = `${journalPath}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2));
  // Windows renameSync refuses an existing destination — clear it first
  // (single-writer: one gate per worktree per lock-holding session).
  try { rmSync(journalPath, { force: true }); } catch { /* best effort */ }
  renameSync(tmp, journalPath);
  return doc;
}

async function runGate(args) {
  const worktree = resolve(args.worktree);
  if (!existsSync(worktree)) {
    console.error(`gate-push: worktree not found: ${worktree}`);
    return { code: 2, doc: null };
  }
  const git = (gitArgs) => spawnSync('git', gitArgs, { cwd: worktree, encoding: 'utf8' });
  const shaRes = git(['rev-parse', 'HEAD']);
  if (shaRes.status !== 0) {
    console.error(`gate-push: git rev-parse HEAD failed in ${worktree}: ${(shaRes.stderr || '').trim()}`);
    return { code: 2, doc: null };
  }
  const sha = shaRes.stdout.trim();

  const journalEnabled = process.env.PA_GATE_JOURNAL !== '0';
  const journalDir = args.journalDir
    || join(process.env.PA_HOME || join(homedir(), '.pa'), 'gate-journal');
  const journalPath = join(journalDir, `${sha}.json`);
  const startedAt = new Date().toISOString();

  // Load prior greens for THIS sha only.
  let phaseEntries = [];
  if (journalEnabled && existsSync(journalPath)) {
    try {
      const prev = JSON.parse(readFileSync(journalPath, 'utf8'));
      if (prev && prev.sha === sha && Array.isArray(prev.phases)) {
        // Honoring (and its `journal-skip:` line) happens per phase below,
        // against the command about to run.
        phaseEntries = prev.phases.filter((p) => p && p.name && p.status === 'green');
      }
    } catch (e) {
      console.log(`journal unreadable (${e.message}) — running all phases`);
    }
  }

  let overrides = {};
  if (args.commandsFile) {
    overrides = JSON.parse(readFileSync(args.commandsFile, 'utf8'));
  }

  const prevGreen = new Map(phaseEntries.map((p) => [p.name, p]));
  const capMs = phaseTimeoutMs();

  // Cheap-push lane (see header). PA_GATE_FULL=1 forces the full stack. The
  // lane plan supplies per-phase scoped commands and lane skips; explicit
  // --commands overrides still win over lane commands (test injection stays
  // authoritative). A journal-green phase is honored only when it was
  // journaled under the SAME command about to run (see journalEntryHonored).
  const fullForced = process.env.PA_GATE_FULL === '1';
  if (fullForced) console.log('cheap-lane: PA_GATE_FULL=1 — full gate forced');
  const baseRef = process.env.PA_GATE_BASE;
  const lane = fullForced ? null : resolveLane(git, worktree, (m) => console.log(m));
  const laneInfo = { lane: lane ? lane.lane : 'full' };
  // The lane's resolved base ref rides the journal (see resolveLane): set
  // and non-empty PA_GATE_BASE is recorded even when the lane fell back to
  // full, so a journal entry says WHICH range it verified.
  if (typeof baseRef === 'string' && baseRef !== '') laneInfo.base = baseRef;

  // Spec 2.8 fixgate extras (red-on-base files): consumed only under an
  // active lane — a full gate's default command already runs every file.
  const extraTests = parseExtraTests();
  const extrasByPhase = splitExtrasByPhase(extraTests);
  if (extraTests.length > 0) {
    if (lane) laneInfo.extraTests = extraTests.length;
    else console.log(`cheap-lane: full gate — ${extraTests.length} extra test(s) already covered by the full command`);
  }

  // Prior greens are re-admitted one by one as they are honored: the written
  // journal never advertises a green the current run did not (re)establish.
  phaseEntries = [];

  // RUN EVERY LEG (2026-11-26): a failed/timed-out TEST phase is journaled
  // and the loop CONTINUES — the remaining legs still run, so a red leg can
  // no longer hide the legs after it. A failed BUILD phase stops immediately
  // (tests over a broken build prove nothing). After the loop any failures
  // print in run order and the exit is the FIRST failed leg's code.
  const failedPhases = [];
  let firstFailCode = null;

  for (const phase of PHASES) {
    const laneSkip = lane && lane.skip && lane.skip[phase.name];
    const prev = prevGreen.get(phase.name);
    // The fixgate extras for THIS test phase: only under a lane, never over
    // a --commands test injection (test injection stays authoritative).
    const extras = (lane && extraTests.length > 0 && !overrides[phase.name])
      ? (phase.name === 'pa-test' ? extrasByPhase.pa
        : phase.name === 'vi-test' ? extrasByPhase.vi
          : phase.name === 'py-test' ? extrasByPhase.py : [])
      : [];
    const extrasOwns = extras.length > 0 && laneSkip;
    if (laneSkip && !extrasOwns) {
      // A green recorded earlier (any command) is at least as strong as a skip.
      if (prev) {
        console.log(`journal-skip: ${phase.name} (green at ${prev.endedAt})`);
        phaseEntries.push(prev);
        continue;
      }
      console.log(`gate: ${phase.name} SKIPPED (${laneSkip})`);
      phaseEntries.push({ name: phase.name, status: 'skipped', reason: laneSkip, command: `skipped:${laneSkip}`, endedAt: new Date().toISOString() });
      if (journalEnabled) writeJournal(journalPath, sha, startedAt, phaseEntries, laneInfo);
      continue;
    }
    let spec = overrides[phase.name] || (lane && lane.commands && lane.commands[phase.name]) || phase;
    if (extrasOwns) {
      spec = { cwd: spec.cwd || phase.cwd, command: extrasOnlyCommand(phase, extras) };
      console.log(`gate: ${phase.name} EXTRA ${extras.length} file(s) red on base (lane would skip)`);
    } else if (extras.length > 0 && spec.command !== phase.command) {
      spec = { ...spec, command: appendExtrasCommand(phase, spec.command, extras) };
      console.log(`gate: ${phase.name} EXTRA ${extras.length} file(s) red on base`);
    }
    if (journalEntryHonored(prev, phase, spec.command)) {
      console.log(`journal-skip: ${phase.name} (green at ${prev.endedAt})`);
      phaseEntries.push(prev);
      continue;
    }
    const cwd = join(worktree, spec.cwd || '.');
    console.log(`gate: ${phase.name} :: ${spec.command}`);
    const res = await runPhaseCapped(spec.command, cwd, capMs, { PA_GATE_SHA: sha });
    const { durationMs, timedOut } = res;
    const status = res.status === 'green' ? 'green' : 'failed';
    phaseEntries = phaseEntries.filter((p) => p.name !== phase.name);
    const entry = { name: phase.name, status, command: spec.command, endedAt: new Date().toISOString(), durationMs };
    if (timedOut) entry.reason = 'timeout';
    phaseEntries.push(entry);
    if (journalEnabled) writeJournal(journalPath, sha, startedAt, phaseEntries, laneInfo);
    if (status === 'failed') {
      const code = timedOut ? 124 : (res.code === null ? 1 : res.code);
      const isTestPhase = phase.name.endsWith('-test');
      if (isTestPhase) {
        // Test leg red: journal it (done above) and keep going — the legs
        // after it carry regressions the old stop-at-first-red hid.
        if (timedOut) {
          console.log(`gate: ${phase.name} TIMEOUT after ${capMs}ms (PA_GATE_PHASE_TIMEOUT_MS) — process tree killed, continuing remaining phases`);
        } else {
          console.log(`gate: ${phase.name} FAILED (exit ${code}) — continuing remaining phases`);
        }
        if (firstFailCode === null) firstFailCode = code;
        failedPhases.push(phase.name);
        continue;
      }
      // Build leg red: stop immediately with today's message.
      if (timedOut) {
        console.log(`gate: ${phase.name} TIMEOUT after ${capMs}ms (PA_GATE_PHASE_TIMEOUT_MS) — process tree killed, phase recorded failed, remaining phases skipped`);
      } else {
        console.log(`gate: ${phase.name} FAILED (exit ${code}) — journal updated, remaining phases skipped`);
      }
      const doc = { sha, startedAt, updatedAt: new Date().toISOString(), ...laneInfo, phases: phaseEntries };
      return { code, doc };
    }
  }

  // Every leg ran: report the failures together, skip the lockfile-hash
  // store (it certifies a fully green gate), exit with the FIRST failed
  // leg's code.
  if (failedPhases.length > 0) {
    console.log(`gate: FAILED phases: ${failedPhases.join(', ')}`);
    const doc = { sha, startedAt, updatedAt: new Date().toISOString(), ...laneInfo, phases: phaseEntries };
    return { code: firstFailCode, doc };
  }

  // Fully green: store the lockfile hashes exactly like the old Step-2.3
  // one-liner did (`git hash-object <3 lockfiles> | tr '\n' ' '`), enabling
  // Step 2.2's LOCK-SKIP on the next push. Independent of the journal flag —
  // this is gate-verified install state, not resume state.
  const hs = git(['hash-object', ...LOCK_HASH_FILES]);
  const lockHashPath = `${worktree}.lock-hashes.json`;
  if (hs.status === 0) {
    writeFileSync(lockHashPath, hs.stdout.replace(/\n/g, ' '));
    console.log(`gate: lockfile hashes stored -> ${lockHashPath}`);
  } else {
    console.log(`gate: lockfile hash step failed (${(hs.stderr || '').trim()}) — Step 2.2 LOCK-SKIP will not fire next push`);
  }

  const doc = journalEnabled
    ? writeJournal(journalPath, sha, startedAt, phaseEntries, laneInfo)
    : { sha, startedAt, updatedAt: new Date().toISOString(), ...laneInfo, phases: phaseEntries };
  return { code: 0, doc };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.worktree) {
    console.error('usage: node pa/scripts/gate-push.mjs --worktree <path> [--json]');
    process.exitCode = 2;
    return;
  }
  const { code, doc } = await runGate(args);
  if (args.json && doc) console.log(JSON.stringify(doc, null, 2));
  console.log(`GATE_EXIT=${code}`);
  process.exitCode = code;
}

// Run as CLI only when executed directly — a test importing this module must
// not start a gate.
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
