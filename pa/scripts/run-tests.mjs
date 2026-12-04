#!/usr/bin/env node
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, renameSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { freemem, homedir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { ensureFreshDist } from './dist-guard.mjs';
import { normalizeJournalKey } from './file-journal-reporter.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '../..');

// Loader for the compiled @build lock helper. Duplicated verbatim across the
// four .mjs entry points (two run-tests.mjs, two build.mjs) — they are
// separate entry points in two packages with no shared module. Only this
// six-line resolver is duplicated; the acquire/release POLICY lives in
// exactly one place: pa/src/lib/build-lock.ts, compiled to
// pa/dist/src/lib/build-lock.js. createRequire is required (not import()) —
// that module is CommonJS (pa/ has no "type":"module").
const requireCjs = createRequire(import.meta.url);
function loadBuildLock(repoRoot) {
  const p = join(repoRoot, 'pa/dist/src/lib/build-lock.js');
  if (!existsSync(p)) return null;
  try { return requireCjs(p); } catch { return null; }
}
async function withBuildLockOrRun(repoRoot, pkg, fn) {
  const bl = loadBuildLock(repoRoot);
  if (!bl) return await fn();
  return await bl.withBuildLock(bl.buildLockLabel(pkg), fn);
}

// Deployment-env scrub (AI-199, 2026-09-03): `pa run` hands every secrets.env
// value to LLM workers, so a suite run from inside a worker shell (the push
// skill's gate) inherits deployment config as process.env — and runtime code
// reads some of it (PA_RICH_MESSAGES=1 rerouted worker replies over
// /sendRichMessage; 12 bot-suite subtests failed on every gate run, never
// locally, never on CI). The policy (variable list + rationale) lives in
// exactly one place: pa/src/lib/test-env-scrub.ts, compiled to
// pa/dist/src/lib/test-env-scrub.js. A missing compiled module (pre-build
// bootstrap) runs unscrubbed — the same fallback policy as the lock loader
// above.
function loadTestEnvScrub(repoRoot) {
  const p = join(repoRoot, 'pa/dist/src/lib/test-env-scrub.js');
  if (!existsSync(p)) return null;
  try { return requireCjs(p); } catch { return null; }
}

function scrubDeploymentEnv(repoRoot, env) {
  const scrub = loadTestEnvScrub(repoRoot);
  if (!scrub) return env;
  return scrub.stripDeploymentEnv(env);
}

// A `<name>` positional filter matches a dist test file's basename if it
// equals `<name>`, `<name>.test.js`, or `<name>` with a trailing `.test.ts`
// rewritten to `.test.js`.
function matchesFilterName(filePath, name) {
  const base = basename(filePath);
  if (base === name) return true;
  if (base === `${name}.test.js`) return true;
  if (base === name.replace(/\.test\.ts$/, '.test.js')) return true;
  return false;
}

function matchesAnyFilterName(filePath, names) {
  return names.some((name) => matchesFilterName(filePath, name));
}

// D17: redirect the SPAWNED CHILD's TMP/TEMP only — never the parent process
// env. PA_TEST_TMP_DIR wins when it is set and exists; otherwise the
// deployment's conventional fast-drive scratch directory is used when it
// exists; with neither present there is no override (a no-op on CI). Never
// creates a directory, never fails when neither candidate exists.
function computeTmpOverride() {
  const candidate = process.env.PA_TEST_TMP_DIR;
  if (candidate && existsSync(candidate)) {
    return { TMP: candidate, TEMP: candidate };
  }
  const fallback = 'C:/wt/tmp';
  if (existsSync(fallback)) {
    return { TMP: fallback, TEMP: fallback };
  }
  return {};
}

// .mjs files cannot carry TypeScript syntax — the original draft's `interface`
// declaration broke `npm test` at parse time (caught by the push gate, 2026-08-18).
function loadManifest(manifestPath) {
  try {
    const content = readFileSync(manifestPath, 'utf-8');
    const parsed = JSON.parse(content);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function listTestFiles(distDir) {
  const testDir = join(distDir, 'tests');
  const entries = readdirSync(testDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.test.js'))
    .map((e) => join(testDir, e.name))
    .sort();
}

// Adaptive test concurrency (2026-10-30, push-gate speed): node --test's
// default file parallelism ignores machine memory pressure — on this 16 GB
// box a full suite under load (often ~4-5 GB free) swaps and stalls. Before
// spawning, read free RAM (os.freemem() — an APPROXIMATION: one instant of
// system-wide free pages, not this process's headroom) and cap the runner's
// file concurrency: 1 under 3 GB free, 2 under 5 GB, otherwise return null
// (caller omits the flag, Node's default). PA_TEST_CONCURRENCY=<positive
// integer> overrides both. Duplicated across the three run-tests.mjs
// wrappers (pa, bot, voice-inbox) under the same no-shared-module rule as
// the lock loader above; pinned by pa/tests/test-runner-concurrency.test.ts,
// which loads all three copies.
export function chooseTestConcurrency(freememBytes, env = process.env) {
  const raw = env.PA_TEST_CONCURRENCY;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) return n;
  }
  const gb = freememBytes / (1024 * 1024 * 1024);
  if (gb < 3) return 1;
  if (gb < 5) return 2;
  return null;
}

// Per-test timeout (2026-10-30 npm-test-speed wave): a hung test file used to
// wedge the whole suite forever — a gate run lost its node --test parent to a
// spinning child for 3+ hours with the worktree torn down around it. With
// --test-timeout, node --test fails a test that exceeds the bound and moves
// on, so a wedge becomes a bounded red instead of a 90-minute stall. Default
// 10 min: the slowest healthy top-level test observed across the 2026-10-05
// full run and the 2026-10-30 gate log is ~3.5 min. PA_TEST_TIMEOUT=<positive
// int ms> overrides; junk/zero falls through to the default (there is no
// disable path — an unbounded hung suite is never a desirable configuration).
// Duplicated across the three run-tests.mjs wrappers under the same
// no-shared-module rule as chooseTestConcurrency; pinned by the same
// pa/tests/test-runner-concurrency.test.ts.
export function chooseTestTimeoutMs(env = process.env) {
  const raw = env.PA_TEST_TIMEOUT;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return 600_000;
}

// Per-BATCH (shard) wall-clock bound (2026-11-02, Leg-C hardening). Two CI
// occurrences of the same failure mode (plans/2026-11-01-ci-red-triage.md
// § Leg C; run 41413249593 was the second): the windows "Test pa orchestrator"
// step's node --test process finished (or wedged past) its tests and then
// NEVER EXITED — a handle/socket/pipe held past suite completion — so the CI
// job burned its whole window (~71 min) with no verdict. --test-force-exit
// (see buildTestArgs) is the primary fix for the completed-but-wont-exit
// class; this bound is the second line for the class force-exit cannot reach
// (a wedge BEFORE completion that --test-timeout also cannot fail, e.g. the
// runner's own bookkeeping stalls between files). On breach the child's whole
// process tree is killed and the batch exits 124 (same convention as the
// gate's phase cap). Default 45 min: the healthy full-suite batch is ~10-12
// min (ubuntu/macos complete the whole ~484-file suite in ~32-35 min), so 45
// is ~4x headroom at the batch level. PA_TEST_SHARD_TIMEOUT_MS=<positive int
// ms> overrides; junk/zero falls through to the default (no disable path —
// an unbounded hung shard is never a desirable configuration). pa wrapper
// only this wave (the Leg-C leg is the pa suite); the bot/vi copies keep
// their existing behavior.
export function chooseShardTimeoutMs(env = process.env) {
  const raw = env.PA_TEST_SHARD_TIMEOUT_MS;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return 2_700_000;
}

// ---------------------------------------------------------------------------
// Per-file gate journal (2026-11-01 gateperf wave). The phase journal in
// gate-push.mjs resumes at PHASE level; this resumes at FILE level: a
// pa-test phase killed at the cap after ~987 green files re-runs only the
// tail, instead of ~17 minutes of already-green serial time (three failed
// gate attempts on 2026-10-30 cost ~7h of repeated green suite time).
//
// Active ONLY when the caller exports PA_GATE_SHA (gate-push.mjs sets it for
// every phase it spawns) and PA_GATE_JOURNAL !== '0'. Interactive/scoped
// runs are untouched. Storage: <PA_HOME>/gate-journal/<sha>.files.json
// (same dir, same tmp+rename discipline as the phase journal), fed by a
// per-file events file (<sha>.events.ndjson) that the custom reporter
// file-journal-reporter.mjs appends to INCREMENTALLY — the events file is
// the durable record of a KILLED run (a tree-kill gives run-tests.mjs no
// close handler; the next run of the same sha harvests its greens before
// truncating it). Per-FILE verdicts are NOT parseable from the default TAP
// on Node 22 (top-level tests hoist; green files appear with no path), so
// the reporter — not TAP parsing — is the producer. Concurrency the files
// ran under is recorded in the doc (`concurrency`; 'node-default' when the
// chooser returned null).
//
// Greens are trusted for the SAME sha ONLY (the filename carries it). Only
// GREEN files skip — a failed file is always re-run.
// ---------------------------------------------------------------------------

/** Canonical journal key for a test-file path — the SAME function the
 *  reporter applies to every event (path.resolve + realpath when the path
 *  exists + forward slashes + lowercase drive letter), so junction/subst
 *  spellings (C:\Users vs D:\Users) and drive-letter case cannot split one
 *  file into two keys. Journal docs are keyed this way. */
export const normFilePath = normalizeJournalKey;

/** Aggregate the reporter's ndjson events into per-file verdicts.
 *
 *  GREEN requires a POSITIVE file-level completion signal: a `file:done`
 *  event with success:true (the reporter forwards node's per-file
 *  `test:summary`; a passing file emits no file-level test:pass on Node 22,
 *  so subtest passes alone prove nothing — a file killed or hung after its
 *  first passing subtest has pass events and no done event, and must re-run).
 *  'failed' when ANY test:fail names the file, by normalized key OR — fail
 *  direction — by basename (a spelling the key normalization could not
 *  unify must never let a failure read green). Files with neither signal are
 *  absent (killed mid-run, dark file — both correctly re-run). */
export function parseFileJournalEvents(ndjson) {
  const fails = new Set();
  const failBases = new Set();
  const done = new Set();
  for (const line of String(ndjson).split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let ev;
    try { ev = JSON.parse(s); } catch { /* torn tail line from a kill — skip */ }
    if (!ev || !ev.file) continue;
    const file = normFilePath(ev.file);
    if (ev.type === 'test:fail') {
      fails.add(file);
      failBases.add(basename(file).toLowerCase());
    } else if (ev.type === 'file:done' && ev.success === true) {
      done.add(file);
    }
  }
  const verdicts = new Map();
  for (const f of new Set([...done, ...fails])) {
    const failed = fails.has(f) || failBases.has(basename(f).toLowerCase());
    if (failed) verdicts.set(f, 'failed');
    else verdicts.set(f, 'green'); // f is in `done` here (fails handled above)
  }
  return verdicts;
}

/** Load a file-journal doc; null when absent/unreadable/malformed. */
export function loadFileJournal(path) {
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    if (doc && typeof doc.sha === 'string' && doc.files && typeof doc.files === 'object') return doc;
  } catch { /* absent or unreadable = empty journal */ }
  return null;
}

/** Tmp+rename write (same crash-safety discipline as gate-push's phase
 *  journal; Windows renameSync refuses an existing destination). */
export function writeFileJournal(path, doc) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2));
  try { rmSync(path, { force: true }); } catch { /* best effort */ }
  renameSync(tmp, path);
}

/** The doc's green file set (normalized paths). */
export function greenFilesInJournal(doc) {
  const greens = new Set();
  if (!doc || !doc.files) return greens;
  for (const [name, rec] of Object.entries(doc.files)) {
    if (rec && rec.status === 'green') greens.add(name);
  }
  return greens;
}

/** Prepare this run's file-journal context: load the sha's doc, harvest
 *  greens from a killed prior run's events file, truncate the events file
 *  for this run, and split testsToRun into remaining vs already-green. */
export function prepareFileJournal(gateSha, journalDir, testsToRun) {
  mkdirSync(journalDir, { recursive: true });
  const docPath = join(journalDir, `${gateSha}.files.json`);
  const eventsPath = join(journalDir, `${gateSha}.events.ndjson`);
  let doc = loadFileJournal(docPath);
  if (doc && doc.sha !== gateSha) doc = null;
  // Persist-before-truncate: harvested greens live only in memory and the tee
  // until written to the doc. The doc is written (tmp+rename) BEFORE the tee
  // is truncated, and a failed persist leaves the tee intact — so a run that
  // dies right after this point loses nothing.
  let teeSafeToTruncate = true;
  if (existsSync(eventsPath)) {
    try {
      const harvested = parseFileJournalEvents(readFileSync(eventsPath, 'utf8'));
      doc = doc || { sha: gateSha, files: {} };
      let n = 0;
      for (const [name, status] of harvested) {
        if (status === 'green' && !(doc.files[name] && doc.files[name].status === 'green')) {
          doc.files[name] = { status: 'green', harvestedAt: new Date().toISOString() };
          n++;
        }
      }
      if (n > 0) {
        console.log(`file-journal: harvested ${n} green file(s) from the killed prior run's events`);
        try {
          doc.updatedAt = new Date().toISOString();
          writeFileJournal(docPath, doc);
        } catch { teeSafeToTruncate = false; /* keep the tee: a later run re-harvests */ }
      }
    } catch { /* unreadable events = nothing to harvest */ }
  }
  doc = doc || { sha: gateSha, files: {} };
  const greens = greenFilesInJournal(doc);
  const remaining = testsToRun.filter((t) => !greens.has(normFilePath(t)));
  const skipped = testsToRun.length - remaining.length;
  if (skipped > 0) {
    console.log(`file-journal-skip: ${skipped} file(s) already green for ${gateSha.slice(0, 10)}`);
  }
  // Truncate the events file for THIS run — from here on it accumulates
  // this run's events and is what a kill of THIS run leaves behind.
  if (teeSafeToTruncate) {
    try { writeFileSync(eventsPath, ''); } catch { /* best-effort */ }
  }
  return { sha: gateSha, dir: journalDir, docPath, eventsPath, doc, remaining, skipped, concurrency: null };
}

/** Merge this run's per-file verdicts (from the events file the reporter
 *  wrote) into the journal doc and persist. Called in the child's close
 *  handler — but NOT after a tree-kill (no handler runs, which is exactly
 *  why the incremental events file + next-run harvest path exists). */
export function recordFileJournal(ctx) {
  const verdicts = parseFileJournalEvents(readFileSync(ctx.eventsPath, 'utf8'));
  const doc = ctx.doc && ctx.doc.sha === ctx.sha ? ctx.doc : { sha: ctx.sha, files: {} };
  const now = new Date().toISOString();
  for (const [name, status] of verdicts) {
    doc.files[name] = { status, endedAt: now };
  }
  doc.concurrency = ctx.concurrency == null ? 'node-default' : ctx.concurrency;
  doc.updatedAt = now;
  writeFileJournal(ctx.docPath, doc);
  return verdicts.size;
}

async function main() {
  const args = process.argv.slice(2);
  const quarantinedOnly = args.includes('--quarantined');
  const filterNames = args.filter((a) => a !== '--quarantined');

  const distDir = join(repoRoot, 'pa/dist');
  const manifestPath = join(repoRoot, 'pa/tests/quarantine-manifest.json');

  const allTests = listTestFiles(distDir);
  const manifest = loadManifest(manifestPath);
  const quarantinedFiles = new Set(
    manifest.map((e) => {
      const basename = e.file.replace(/\.test\.ts$/, '.test.js');
      return join(distDir, 'tests', basename);
    })
  );

  let testsToRun;
  if (quarantinedOnly) {
    // Run ONLY quarantined tests (non-blocking for investigation)
    testsToRun = allTests.filter((t) => quarantinedFiles.has(t));
    if (testsToRun.length === 0) {
      console.log('No quarantined tests to run');
      process.exitCode = 0;
      return;
    }
    console.log(`Running ${testsToRun.length} quarantined test(s)...`);
  } else {
    // Exclude quarantined tests from main suite
    testsToRun = allTests.filter((t) => !quarantinedFiles.has(t));
    if (manifest.length > 0) {
      console.log(
        `Excluding ${manifest.length} quarantined test(s): ${manifest.map((e) => e.file).join(', ')}`
      );
    }
  }

  // D18: the positional filter applies ON TOP OF the quarantine partition
  // above (a quarantined file is never run by name).
  if (filterNames.length > 0) {
    const filtered = testsToRun.filter((t) => matchesAnyFilterName(t, filterNames));
    if (filtered.length === 0) {
      const quarantinedHits = filterNames.filter((name) =>
        [...quarantinedFiles].some((qf) => matchesFilterName(qf, name))
      );
      const suffix = quarantinedHits.length > 0 ? ` (quarantined: ${quarantinedHits.join(', ')})` : '';
      console.log(`No test files matched: ${filterNames.join(', ')}${suffix}`);
      process.exitCode = 1;
      return;
    }
    testsToRun = filtered;
  }

  // Empty check stays OUTSIDE the @build lock: a run with nothing to do must
  // not acquire the reservation at all.
  if (testsToRun.length === 0) {
    console.log('No tests to run');
    process.exitCode = 0;
    return;
  }

  // Per-file gate journal — see the block comment above
  // prepareFileJournal. Inert unless PA_GATE_SHA is exported (the gate sets
  // it) and PA_GATE_JOURNAL !== '0'.
  const gateSha = process.env.PA_GATE_SHA || null;
  let journalCtx = null;
  if (gateSha && process.env.PA_GATE_JOURNAL !== '0') {
    const journalDir = join(process.env.PA_HOME || join(homedir(), '.pa'), 'gate-journal');
    journalCtx = prepareFileJournal(gateSha, journalDir, testsToRun);
    testsToRun = journalCtx.remaining;
    if (testsToRun.length === 0) {
      console.log('file-journal: every selected file is already green for this sha — nothing to run');
      process.exitCode = 0;
      return;
    }
  }

  // AI-180: refuse to run tests against a dist that does not belong to this
  // checkout (missing stamp, sha drift, or src newer than the last build).
  // EVERY run checks — scoped runs included: PA_BUILD_LOCK=0 bypasses the
  // lock, never the guard. The policy (incl. the PA_ALLOW_STALE_DIST=1
  // warn-and-continue escape hatch) lives in assertDistFresh; a missing
  // compiled module/function (fresh clone, pre-build bootstrap) skips it.
  // AI-255 WP-G: a stale dist gets ONE managed rebuild via the package's own
  // build.mjs (which takes @build itself) before refusing — PA_NO_AUTOBUILD=1
  // restores refuse-fast for callers that manage their own builds.
  const blGuard = loadBuildLock(repoRoot);
  if (blGuard && typeof blGuard.assertDistFresh === 'function') {
    const pkg = 'pa';
    const guardCode = await ensureFreshDist({
      pkg,
      assertFresh: () => blGuard.assertDistFresh({ pkg, repoRoot }),
      buildScript: join(repoRoot, 'pa/scripts/build.mjs'),
      buildCwd: join(repoRoot, 'pa'),
    });
    if (guardCode !== 0) {
      process.exitCode = guardCode;
      return;
    }
  }

  const code = await withBuildLockOrRun(repoRoot, 'pa', () => spawnTests(testsToRun, distDir, journalCtx));
  // exitCode + natural exit, NOT process.exit(): a forced exit truncates this
  // process's own still-pending stdout writes — the child's relayed TAP (and
  // with a fast small file, effectively ALL of it) never reaches the caller.
  // Natural exit flushes pending writes before the process goes away.
  process.exitCode = code;
}

/** Windows CreateProcess caps a single command line at ~32k chars. A CI
 *  checkout (D:\a\<org>\<repo>\...) stretches every absolute test path, and
 *  the full ~480-file list overflows it — spawn dies with ENAMETOOLONG
 *  before a single test runs (CI windows-latest, 2026-11-01). Chunk the file
 *  list by cumulative argv length so every batch stays far under the cap at
 *  any checkout depth; batches run sequentially and their TAP, exit codes
 *  and journal events accumulate, so the dark-file detector and the file
 *  journal each still see the whole run. Exported for the wrapper-contract
 *  pin. */
export function chunkTestFilesByArgv(testFiles, budget = 20_000) {
  const chunks = [];
  let cur = [];
  let len = 0;
  for (const f of testFiles) {
    if (cur.length > 0 && len + f.length + 1 > budget) {
      chunks.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(f);
    len += f.length + 1;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/** Build the node --test argv for one batch. Exported for the
 *  wrapper-contract pins (pa/tests/run-tests-wrapper.test.ts) — the flag
 *  family here is the Leg-C hardening surface and must be provable without
 *  spawning a suite. `opts.freememBytes`/`opts.env` are injectable for the
 *  same reason; undefined freememBytes reads the real machine (the caller's
 *  normal path).
 *
 *  --test-force-exit (2026-11-02 Leg-C hardening): force the runner to exit
 *  once tests complete, even with a lingering event-loop handle. Second CI
 *  occurrence run 41413249593: all tests green, TAP complete, then the
 *  windows step hung ~71 min waiting for a node --test that never exited.
 *  Fires AFTER tests complete, so verdicts (TAP + journal events) are
 *  already written — the blunt option the triage recommends first because
 *  it cannot hang. */
export function buildTestArgs(batchFiles, opts = {}) {
  const env = opts.env ?? process.env;
  // TWO argv contracts, both paid for live (2026-11-02):
  // (1) The file list IS the contract — a spawn without the positional files
  //     makes node --test fall back to DISCOVERY over cwd (the whole dist
  //     tree); the first draft dropped the spread and every scoped run became
  //     the full suite.
  // (2) EVERY option must precede the first positional. node stops parsing
  //     its OWN options (--test-force-exit, --test-timeout) at the first
  //     file path — a core flag placed after the files is silently treated
  //     as a POSITIONAL (another dark file) and never activates; verified
  //     0.3s vs hang on the same command with only the flag order flipped.
  //     The file list is therefore pushed LAST, after every flag.
  const testArgs = [
    '--test',
    '--test-force-exit',
  ];

  // Adaptive concurrency — see chooseTestConcurrency above. Omitted
  // (Node's default) when memory is healthy and no override is set. The
  // effective value is recorded in the file journal (journalCtx), since
  // journal greens are only compared against runs under a recorded
  // concurrency.
  const concurrency = opts.freememBytes === undefined
    ? chooseTestConcurrency(freemem(), env)
    : chooseTestConcurrency(opts.freememBytes, env);
  if (concurrency !== null) {
    testArgs.splice(testArgs.indexOf('--test') + 1, 0, `--test-concurrency=${concurrency}`);
  }

  // Per-test timeout — see chooseTestTimeoutMs above. Always applied: a
  // hung test must fail the run, not stall it.
  testArgs.splice(testArgs.indexOf('--test') + 1, 0, `--test-timeout=${chooseTestTimeoutMs(env)}`);

  // Per-file gate journal: register the custom reporter ALONGSIDE the
  // default TAP (once any --test-reporter is passed, the implicit
  // tap->stdout default is replaced, so both are spelled out). The
  // reporter appends per-file pass/fail events to the sha's ndjson file
  // incrementally — the durable record a tree-killed run leaves behind.
  // Without a journal the dark-file check still parses node's stdout as TAP,
  // so force the TAP reporter explicitly: node's implicit default is not TAP
  // everywhere (spec on node 24), which read every healthy file as dark.
  if (!opts.journalCtx) {
    testArgs.push('--test-reporter=tap', '--test-reporter-destination=stdout');
  }
  if (opts.journalCtx) {
    const reporterUrl = pathToFileURL(join(repoRoot, 'pa/scripts/file-journal-reporter.mjs')).href;
    testArgs.push(
      '--test-reporter=tap', '--test-reporter-destination=stdout',
      // The reporter yields nothing — the .sink file stays empty; the
      // events go to eventsPath via the env var (appendFileSync inside the
      // reporter). Distinct paths so node's own destination handle never
      // touches the ndjson we append to.
      `--test-reporter=${reporterUrl}`, `--test-reporter-destination=${opts.journalCtx.eventsPath}.sink`,
    );
  }

  // Add test-env-setup preload if it exists (use --import with file:// URL for Windows compatibility)
  if (batchFiles.length > 0) {
    testArgs.unshift('--import', pathToFileURL(join(opts.distDir, 'tests/test-env-setup.js')).href);
  }

  // The files go LAST — see the argv-contracts comment above (every option
  // must precede the first positional).
  testArgs.push(...batchFiles);

  return { args: testArgs, concurrency };
}

/** How long a batch that has EXITED may keep its stdio streams open (an
 *  orphaned lingering test process inherits the pipe handles) before the
 *  parent settles on the exit code. See the 'exit' handler in spawnTestBatch. */
const EXIT_GRACE_MS = 10_000;

/** Kill the batch's whole process tree (node --test spawns per-file children;
 *  killing only the parent on Windows orphans them mid-write). Best effort —
 *  the caller treats any surviving descendant as harmless (its own TAP pipe
 *  is dead). */function killTestTree(child) {
  if (process.platform === 'win32' && child.pid) {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } catch { /* best effort — the child.kill() fallback below still fires */ }
  }
  try { child.kill('SIGKILL'); } catch { /* already dead */ }
}

/** Exported for the Leg-C hardening pins (pa/tests/run-tests-wrapper.test.ts):
 *  the pins drive a REAL batch spawn over throwaway files — the gate-journal
 *  lifecycle tests precedent — never the wrapper's own CLI entry (that stays
 *  import-guarded and circular-spawn-free). */
export function spawnTestBatch(batchFiles, distDir, journalCtx) {
  return new Promise((resolve) => {
    const { args: testArgs, concurrency } = buildTestArgs(batchFiles, { distDir, journalCtx });
    if (journalCtx) journalCtx.concurrency = concurrency;

    // Dark-file detector (2026-08-28, bot deep-recheck): on Node 22.14 some
    // test files pass as a file-shell subtest with ZERO suites registered
    // (node:test runner bug; the bot wrapper that held the
    // full writeup is gone). Capture the child's TAP stream and fail the run
    // if any non-allowlisted file contributes no tests, so a silent skip can
    // never read as a pass. Judged ONCE over the combined TAP of all batches
    // (spawnTests below), not per batch.
    let tapBuffer = '';
    const childEnv = scrubDeploymentEnv(repoRoot, { ...process.env, ...computeTmpOverride() });
    if (journalCtx) childEnv.PA_FILE_JOURNAL_EVENTS = journalCtx.eventsPath;
    const child = spawn(process.execPath, testArgs, {
      stdio: ['inherit', 'pipe', 'inherit'],
      cwd: distDir,
      env: childEnv,
      windowsHide: true,
    });
    child.stdout.on('data', (chunk) => { tapBuffer += chunk.toString(); });
    child.stdout.pipe(process.stdout);

    // Per-shard wall-clock bound — see chooseShardTimeoutMs above. Set the
    // timed-out flag BEFORE killing (the force-killed child's close can win
    // the race — the same attribution gotcha the gate's phase cap hit).
    const shardMs = chooseShardTimeoutMs();
    const startedAt = Date.now();
    let shardTimedOut = false;
    const shardTimer = setTimeout(() => {
      shardTimedOut = true;
      killTestTree(child);
    }, shardMs);

    let settled = false;
    let exitGraceTimer = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(shardTimer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      resolve({
        code,
        tapBuffer,
        shardTimedOut,
        shardMs,
        elapsedMs: Date.now() - startedAt,
      });
    };

    // 'close', not 'exit': 'exit' can fire BEFORE the piped stdout has flushed,
    // so an immediate process.exit() truncated both the TAP relayed to our own
    // stdout and (for a fast, small file) the tail of tapBuffer the dark-file
    // detector judges — surfaced by the AI-180 guard test's tiny smoke file.
    // 'close' fires only after the child's stdio streams have fully ended.
    child.on('close', (code) => {
      finish(shardTimedOut ? 124 : (code ?? 1));
    });

    // Leg-C hardening, second layer (2026-11-02): --test-force-exit makes the
    // runner exit after the tests complete, but a test process that lingered
    // past its tests (the Leg-C hang class) INHERITS the runner's pipe write
    // handles — the streams never end, 'close' never fires, and this parent
    // waits forever on a runner that is already gone (run 41413249593: ~71
    // min of CI with no verdict). Every verdict that matters is already
    // written by exit time — the TAP stream data was consumed as it flowed
    // and the journal reporter appends synchronously per event — so after
    // 'exit' give the pipes a short grace to flush, then settle on the exit
    // code with whatever TAP we have. A healthy batch still settles via
    // 'close' long before the grace elapses; the timer is cleared in finish.
    child.on('exit', (code, signal) => {
      if (shardTimedOut || settled) return;
      exitGraceTimer = setTimeout(() => finish(signal ? 1 : (code ?? 1)), EXIT_GRACE_MS);
    });
  });
}

async function spawnTests(testFiles, distDir, journalCtx = null) {
  const chunks = chunkTestFilesByArgv(testFiles);
  let firstBadCode = 0;
  let tapBuffer = '';
  let anyShardTimedOut = false;
  for (const chunk of chunks) {
    const { code, tapBuffer: batchTap, shardTimedOut, shardMs, elapsedMs } =
      await spawnTestBatch(chunk, distDir, journalCtx);
    tapBuffer += batchTap;
    if (code !== 0 && firstBadCode === 0) firstBadCode = code;
    if (shardTimedOut) {
      anyShardTimedOut = true;
      // The diagnostic the triage asked for on breach: which batch, how long,
      // and the last TAP the child managed to write (the live stream above
      // already relayed everything; this tail marks WHERE it stopped).
      const tail = batchTap.split(/\r?\n/).filter((l) => l.trim() !== '').slice(-40);
      console.error(
        `\nSHARD TIMEOUT: a node --test batch of ${chunk.length} file(s) exceeded the ` +
        `per-shard wall-clock bound (${Math.round(shardMs / 1000)}s; PA_TEST_SHARD_TIMEOUT_MS) ` +
        `after ${Math.round(elapsedMs / 1000)}s and was tree-killed (exit 124). ` +
        `Last TAP output before the kill:\n${tail.join('\n')}\n`
      );
    }
  }
  if (journalCtx) {
    try {
      const n = recordFileJournal(journalCtx);
      console.log(`file-journal: ${n} file result(s) recorded -> ${journalCtx.docPath}`);
    } catch (e) {
      console.log(`file-journal: record failed (${e.message}) — a resumed run re-runs this run's files`);
    }
  }
  // A shard kill truncates the TAP by construction — a dark-file verdict over
  // a killed stream is meaningless noise (every unstarted file reads dark).
  // The shard timeout IS the verdict; the journal events written before the
  // kill remain the durable record for the resume path.
  if (anyShardTimedOut) return 124;
  const dark = findDarkFiles(tapBuffer, testFiles);
  if (dark.length > 0) {
    console.error(`\nDARK FILE FAILURE: ${dark.join(', ')} — ran as a file-shell with zero tests (Node 22.14 test-runner bug class). Suite result is NOT trustworthy; see scripts/run-tests.mjs.`);
    return 1;
  }
  return firstBadCode;
}

/** Files allowlisted to contribute zero tests (documented, dated, bounded). */
const DARK_FILE_ALLOWLIST = new Set([]);

/** Parse a node:test TAP stream; return file paths that registered nothing
 *  (their `# Subtest: <file>` entry closes with no nested Subtest before it).
 *  ALSO: a child that ran NOTHING emits no TAP at all — no header, no file
 *  shells (healthy files get NO file shell either, so shell absence alone is
 *  not evidence) — yet still exits 0: the nested `node:test run()`
 *  recursion-guard skip when test-runner env (NODE_TEST_CONTEXT) leaks into a
 *  spawned runner, or a crash before any output. If no expected file appeared
 *  AND the stream has no TAP header, every file is dark. */
export function findDarkFiles(tap, testFiles) {
  const norm = (p) => p.trim().replace(/\\+/g, '/');
  const lines = tap.split(/\r?\n/);
  const normalized = testFiles.map(norm);
  const seenAnyExpectedFile = lines.some((l) => {
    const m = l.match(/^# Subtest: (.+)$/);
    return m ? normalized.includes(norm(m[1])) : false;
  });
  const dark = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^# Subtest: (.+)$/);
    if (!m) continue;
    const name = norm(m[1]);
    if (!normalized.includes(name)) continue;
    let darkFile = true;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].startsWith('# Subtest:')) { darkFile = false; break; }
      if (/^(not )?ok /.test(lines[j])) break;
    }
    if (darkFile && !DARK_FILE_ALLOWLIST.has(name)) dark.push(name);
  }
  if (dark.length === 0 && !seenAnyExpectedFile && !/^TAP version /m.test(tap)) {
    return normalized.filter((name) => !DARK_FILE_ALLOWLIST.has(name));
  }
  return dark;
}

// CLI-only entry: a test importing this module (test-runner-concurrency)
// must not start a suite run.
function invokedDirectly() {
  if (!process.argv[1]) return false;
  const sameHref = (p) => {
    try { return pathToFileURL(p).href === import.meta.url; } catch { return false; }
  };
  try {
    const resolved = resolve(process.argv[1]);
    if (sameHref(resolved)) return true;
    // macos tmpdirs live under /var/folders — a SYMLINK to /private/var.
    // Node canonicalizes import.meta.url through realpath (no
    // --preserve-symlinks), so a non-canonical argv spelling compared
    // textually never matches and the CLI silently no-ops: exit 0, zero
    // output (CI macos 2026-11-01, the AI-180 sandbox runner test). Compare
    // the realpath'd spelling too.
    return sameHref(realpathSync(resolved));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
