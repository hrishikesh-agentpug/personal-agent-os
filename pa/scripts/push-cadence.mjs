#!/usr/bin/env node
// Daily-push cadence wrapper (pushcad wave, 2026-11-18).
//
// Spawned DETACHED by the end-of-day-commit maintenance job's push arm (step
// 8) when `git_workflow.push` is true. It is the nightly trigger's hands — it
// holds NO lock itself; it runs the push SKILL, never a bare git push (R1):
//
//   1. stale-inFlight accounting (a prior run that never completed is paged
//      as a failure) — BEFORE the idempotence check
//   2. idempotence: one dispatch per LOCAL day (a re-spawn same-day exits)
//   3. cheap pre-check (R7): `git ls-remote origin refs/heads/main` vs
//      `git rev-parse HEAD` — equal ⇒ outcome `nothing-to-push`, and the
//      push skill (an LLM run) is NEVER spawned on quiet nights
//   4. otherwise spawn `node pa/dist/bin/pa.js run push` FOREGROUND
//      (the skill's own worktree gate decides — R4), stdout+stderr to
//      <PA_HOME>/push-cadence-last-run.log, wall-clock capped
//   5. post-check: ls-remote again; LANDING IS AUTHORITATIVE (remote tip ===
//      local HEAD ⇒ `pushed` regardless of log text), else classify from the
//      push skill's Step-5 report markers in the log tail
//   6. ladder + ONE page via `pa notify --dedup-key push-cadence-failed`
//      on the failure classes (spec §1 table)
//
// Exit code is ALWAYS 0 — the state file is the sole record (the job's
// spawn-error listeners only cover the cannot-launch class).
//
// STATE: <PA_HOME>/push-cadence-state.json (tmp+rename). Sole writer: this
// wrapper; the job only reads. Schema v1 (version/lastDispatchDay/
// lastDispatchAtMs/inFlight/lastOutcome/consecutiveFailures/lastPushedSha/
// refId/detail) is pinned in plans/2026-11-18-daily-push-cadence-SPEC.md §1
// — THE WP-1↔WP-2 shared contract; do not reshape it here alone.
// Missing/corrupt file ⇒ version-1 default, fail open.
//
// pgsh wave (2026-11-19): the ask classification + schema v2. A failed gate
// night where the push skill ASKED the owning session over the bus reports
// `⚠️ push: asked ...` (Step-5 marker, checked FIRST) ⇒ outcome
// `asked-deferred` (a failure class: ladder increments, one page that names
// the asked session). This wrapper only CLASSIFIES + RECORDS the ask — it
// never asks and never waits. Schema v2: `version: 2` + new `lastAsk`
// (object|null, scanned off the helper's ASK-SENT line in the log tail;
// durable record — nothing reads it this wave). See the §1 Amendment of the
// pinned spec.
//
// pdur wave (2026-11-23): the nightly child is now the DETERMINISTIC RUNNER
// `pa/scripts/push-flow-run.mjs` (DEFAULT_CHILD below — no LLM on the happy
// path; the runner wakes `pa run push` itself, in RESUME MODE, only on a real
// gate red). This wrapper gains `--resume <journalPath>` (RESUME MODE): it
// skips the stale-inFlight accounting, the inFlight belt-and-braces and the
// idempotence check (this IS the in-flight run continuing), baselines the
// landing check on the journal's `pinned.targetSha` (fail-open to a fresh
// rev-parse when the journal is unreadable), APPENDS to the run log (the
// original run's Step-5 markers must survive the tail scan) and passes
// `PA_PUSH_FLOW_RESUME=<journalPath>` to the child so the runner resumes its
// journal (spec §4.6; the runner contract is §4.1–§4.5). Markers, ladder,
// state schema v2 and lastAsk are byte-unchanged. Spec:
// plans/2026-11-23-push-flow-durable-SPEC.md.
//
// TEST-INJECTION SEAMS — test-only env, NEVER set in production (a wrong
// injected command produces a fake push verdict, and PA_PUSH_CADENCE_REPO
// would point the git pre-checks at a foreign repo):
//   PA_PUSH_CADENCE_PUSH_CMD    command run INSTEAD of the real `pa run
//                               push` child (cwd = repoRoot): a shell
//                               command STRING, or a JSON argv ARRAY
//                               driving the exact array shape production
//                               uses (see parsePushCmd)
//   PA_PUSH_CADENCE_STATE       state file path override
//   PA_PUSH_CADENCE_LOG         run-log path override
//   PA_PUSH_CADENCE_REPO        repoRoot override (the wrapper normally
//                               resolves it from its own file location)
//   PA_PUSH_CADENCE_NOTIFY_CMD  shell command run instead of the
//                               `pa notify` page spawn (the notify argv is
//                               appended to it)
// PRODUCTION knob: PA_PUSH_CADENCE_CAP_MS (positive int ms wall-clock cap on
// the push child; default 4h; junk/zero falls to the default — no disable
// path). On breach the child's whole process TREE is killed (Windows
// `taskkill /PID <pid> /T /F`; POSIX `process.kill(-pid)` — the child runs
// detached in its own process group there) and the outcome is `stale-timeout`.
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync, mkdirSync, openSync, readFileSync, realpathSync, readSync,
  renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The job uses the same threshold for its `push-still-in-flight` skip
// (spec §1 / WP-1): > 6h old means the prior wrapper died without writing.
const STALE_INFLIGHT_MS = 21_600_000;
const DEFAULT_CAP_MS = 14_400_000; // 4h
const LS_REMOTE_TIMEOUT_MS = 30_000;
const NOTIFY_TIMEOUT_MS = 120_000;
const PAGE_TAIL_LINES = 30;
const CLASSIFY_TAIL_LINES = 50;
const CLASSIFY_TAIL_BYTES = 131_072;

// pdur: this script's own directory — DEFAULT_CHILD's runner path is resolved
// from it (a sibling of push-cadence.mjs), never from cwd.
const scriptsDir = dirname(fileURLToPath(import.meta.url));

// pdur (spec §4.6): the DEFAULT push child is the deterministic runner — an
// argv ARRAY in the exact shape `spawn(file, args)` consumes (the P12 trap).
// A function so callers always get a fresh array; PA_PUSH_CADENCE_PUSH_CMD
// (the seam) overrides it unchanged.
export const DEFAULT_CHILD = () => [
  process.execPath,
  join(scriptsDir, 'push-flow-run.mjs'),
];

export const FAILURE_OUTCOMES = [
  'gate-failed', 'diverged', 'not-landed', 'ci-failed', 'crashed',
  'stale-timeout', 'precheck-failed',
  'asked-deferred', // pgsh wave: asked + re-run failed OR wait expired
];
export const LADDER_RESET_OUTCOMES = ['pushed', 'nothing-to-push'];
export const NEUTRAL_OUTCOMES = ['lock-skipped', 'dispatch-error'];

// Spec §1 classification markers — from the push skill's own Step-5 report
// strings (`~/.pa/skills/push/SKILL.md`). First match wins, in this order.
// pgsh: the asked marker is FIRST — asked+failed/expired beats the bare
// gate marker, and asked+landed is decided by the LANDING check (pushed)
// before markers are ever consulted.
const MARKERS = [
  { marker: '⚠️ push: asked', outcome: 'asked-deferred' },
  { marker: '⚠️ push: local', outcome: 'gate-failed' },
  { marker: '⚠️ push: rejected', outcome: 'diverged' },
  { marker: '⚠️ push: ls-remote mismatch', outcome: 'not-landed' },
  { marker: '⚠️ push: pushed', outcome: 'ci-failed' },
  { marker: 'Skipped: another skill holding exclusive_resource', outcome: 'lock-skipped' },
  // pdur §4.6/§4.10 (verifier pass 1): the runner's single-flight skip line —
  // a forced/duplicate dispatch against a live runner is NEUTRAL, never a
  // false failure page. LAST: every existing marker keeps precedence.
  { marker: 'single-flight: run already active', outcome: 'lock-skipped' },
];

// Extracted from `⚠️ push: pushed <sha>, but CI failed — ...` when the
// ci-failed marker wins: the push DID land (per the skill) even though the
// landing check disagreed; the sha rides the marker line.
const CI_SHA_RE = /⚠️ push: pushed ([0-9a-fA-F]{7,40}), but CI failed/;

// pgsh: the bus address of the asked session, extracted from the §4.C M1/M2
// marker line (`⚠️ push: asked <addr> to fix ...`) so the asked-deferred
// page/detail can name it.
export const ASK_ADDR_RE = /⚠️ push: asked (\S+) to fix/;

// pgsh: the push-ask-wait helper prints `ASK-SENT: {json}` on stdout, which
// lands in the run log (the helper runs INSIDE the push child). The wrapper
// scans the tail for it to fill state.lastAsk (schema v2). Malformed /
// absent ⇒ null — fail-safe, never crashes classification.
export const ASK_SENT_PREFIX = 'ASK-SENT: ';

/** Last ASK-SENT line in the tail → {to, from, token, deadline, refId,
 *  recordedAt} (strings; recordedAt = now ISO, wrapper-stamped). Absent or
 *  malformed ⇒ null. */
export function extractAskFromTail(tail) {
  let found = null;
  for (const line of String(tail || '').split(/\r?\n/)) {
    if (!line.startsWith(ASK_SENT_PREFIX)) continue;
    let doc;
    try {
      doc = JSON.parse(line.slice(ASK_SENT_PREFIX.length));
    } catch {
      continue; // malformed line — ignored, classification unaffected (P15)
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
    found = {
      to: typeof doc.to === 'string' ? doc.to : null,
      from: typeof doc.from === 'string' ? doc.from : null,
      token: typeof doc.token === 'string' ? doc.token : null,
      deadline: typeof doc.deadline === 'string' ? doc.deadline : null,
      refId: typeof doc.refId === 'string' ? doc.refId : null,
      recordedAt: new Date().toISOString(),
    };
  }
  return found;
}

export function capMs(env = process.env) {
  const raw = env.PA_PUSH_CADENCE_CAP_MS;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return DEFAULT_CAP_MS;
}

/** PA_PUSH_CADENCE_PUSH_CMD seam value: a JSON argv ARRAY (e.g. taken from
 *  the exact array main() builds for production) drives the array code path;
 *  any other string is a shell command string. Junk that looks like an array
 *  but does not parse (or is not an array of strings) falls back to the
 *  shell-string shape. */
export function parsePushCmd(raw) {
  if (typeof raw === 'string' && raw.trimStart().startsWith('[')) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length > 0 && arr.every((a) => typeof a === 'string')) {
        return arr;
      }
    } catch { /* fall through: treat as a shell string */ }
  }
  return raw;
}

/** pdur: CLI args. Only `--resume <journalPath>` exists today; absent ⇒ the
 *  fresh-dispatch flow, byte-identical to pre-pdur. */
export function parseArgs(argv = []) {
  const args = { resume: null, force: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--force') args.force = true;
    if (argv[i] === '--resume') {
      const val = argv[i + 1];
      if (val && !val.startsWith('--')) {
        args.resume = val;
        i++;
      }
    }
  }
  return args;
}

/** pdur: tolerant journal read for the resume baseline (spec §4.6) —
 *  missing/corrupt/not-an-object ⇒ null ⇒ fresh rev-parse, no crash. */
function loadJournalTolerant(path) {
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
    return doc;
  } catch {
    return null;
  }
}

export function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function defaultState() {
  return {
    version: 2, // pgsh wave (schema v2: + lastAsk)
    lastDispatchDay: null,
    lastDispatchAtMs: 0,
    inFlight: false,
    lastOutcome: null,
    consecutiveFailures: 0,
    lastPushedSha: null,
    refId: null,
    detail: '',
    lastAsk: null,
  };
}

export function classifyFromLog(tail) {
  for (const { marker, outcome } of MARKERS) {
    if (tail.includes(marker)) return outcome;
  }
  return 'crashed';
}

export function isFailureOutcome(outcome) {
  return FAILURE_OUTCOMES.includes(outcome);
}

// Subject/severity for a page, from the ladder count AFTER increment.
export function pageForCount(n) {
  return n >= 2
    ? { subject: `Daily push failed ${n} nights in a row`, severity: 'error' }
    : { subject: 'Daily push failed', severity: 'warn' };
}

function loadState(path) {
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return defaultState();
    return { ...defaultState(), ...doc };
  } catch {
    return defaultState(); // missing/corrupt ⇒ fail open, never crash
  }
}

function writeState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  // Windows renameSync refuses an existing destination — clear it first.
  try { rmSync(path, { force: true }); } catch { /* best effort */ }
  renameSync(tmp, path);
}

function mintRef() {
  return 's-' + randomBytes(6).toString('hex'); // 12 hex, Ref-ID standard
}

function gitOut(args, cwd, timeoutMs) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: timeoutMs });
  if (r.status !== 0) return { ok: false, out: '' };
  return { ok: true, out: (r.stdout || '').trim() };
}

/** ls-remote origin refs/heads/main → { ok, tip } (tip = 40-hex or null when
 *  the ref does not exist on the remote yet). */
function lsRemoteTip(repoRoot) {
  const r = gitOut(['ls-remote', 'origin', 'refs/heads/main'], repoRoot, LS_REMOTE_TIMEOUT_MS);
  if (!r.ok) return { ok: false, tip: null };
  const line = r.out.split(/\r?\n/)[0] || '';
  return { ok: true, tip: (line.split(/\s/)[0] || '') || null };
}

/** `git merge-base --is-ancestor <a> <b>` — exit 0 ⇒ true; any error ⇒ false
 *  (fail toward the marker classification, never toward a false `pushed`). */
function isAncestor(repoRoot, a, b) {
  const r = spawnSync('git', ['merge-base', '--is-ancestor', a, b],
    { cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: LS_REMOTE_TIMEOUT_MS });
  return r.status === 0;
}

function revParseHead(repoRoot) {
  const r = gitOut(['rev-parse', 'HEAD'], repoRoot, LS_REMOTE_TIMEOUT_MS);
  return r.ok ? r.out.split(/\r?\n/)[0].trim() : null;
}

/** Last ≤maxLines lines of a file, reading only its tail (a gate log can be
 *  tens of MB — never slurp it whole). */
export function logTail(path, maxLines, maxBytes = CLASSIFY_TAIL_BYTES) {
  let buf;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const chunk = Buffer.alloc(len);
    const fd = openSync(path, 'r');
    try {
      readSync(fd, chunk, 0, len, start);
    } finally {
      closeSync(fd);
    }
    buf = chunk.toString('utf8');
  } catch {
    return '';
  }
  const lines = buf.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop(); // trailing newline
  return lines.slice(-maxLines).join('\n');
}

function detailFor(outcome, extra) {
  switch (outcome) {
    case 'pushed': return `pushed ${extra || ''} to origin/main`.trim();
    case 'nothing-to-push': return 'origin is already at the local HEAD';
    case 'precheck-failed': return 'the origin pre-check (git ls-remote) failed';
    case 'gate-failed': return 'the push skill reported a failed local gate; nothing was pushed';
    case 'diverged': return 'the remote has diverged; the push was rejected';
    case 'not-landed': return 'the push reported success but the remote tip did not match';
    case 'ci-failed': return 'the push landed but CI failed';
    case 'stale-timeout': return 'the push run exceeded its wall-clock cap and was stopped';
    case 'asked-deferred': return `asked ${extra || 'the owning session'} to fix the gate failure; nothing was pushed`;
    case 'lock-skipped': return 'another skill held the git-workflow lock; the push was skipped';
    default: return extra || 'the push run ended without landing';
  }
}

function buildPageBody(outcome, detail, tail, refId) {
  return [
    `The nightly push did not succeed tonight (result: ${outcome}).`,
    detail,
    '',
    'Last lines of the push run log:',
    tail,
    '',
    `_Ref: ${refId}_`,
  ].join('\n');
}

/** The page is best-effort: a notify failure logs but never crashes the
 *  state write. Goes through `pa notify` (deliverOperatorOutput — the single
 *  door), never a direct card write. */
function sendPage(paHome, repoRoot, distEntry, subject, severity, body, refId) {
  let bodyPath;
  try {
    bodyPath = join(dirname(paHome), `push-cadence-page-${refId}.txt`);
    writeFileSync(bodyPath, body, 'utf8');
  } catch (e) {
    console.error(`push-cadence: could not write page body (${e.message}); page skipped`);
    return;
  }
  const argStr = `--subject "${subject}" --body-file "${bodyPath}" --dedup-key push-cadence-failed --severity ${severity}`;
  const command = process.env.PA_PUSH_CADENCE_NOTIFY_CMD
    ? `${process.env.PA_PUSH_CADENCE_NOTIFY_CMD} ${argStr}`
    : `"${process.execPath}" "${distEntry}" notify ${argStr}`;
  try {
    const r = spawnSync(command, {
      shell: true, cwd: repoRoot, windowsHide: true, stdio: 'ignore',
      timeout: NOTIFY_TIMEOUT_MS,
    });
    if (r.error || (r.status !== 0 && r.status !== null)) {
      console.error(`push-cadence: page send failed (status ${r.status}) — continuing`);
    }
  } catch (e) {
    console.error(`push-cadence: page send failed (${e.message}) — continuing`);
  } finally {
    try { rmSync(bodyPath, { force: true }); } catch { /* best effort */ }
  }
}

/** Spawn the push child FOREGROUND with the wall-clock cap. Mirrors
 *  gate-push.mjs's runPhaseCapped kill-tree discipline. Resolves
 *  { timedOut }. `logMode` is the run-log open mode: 'w' on fresh dispatches,
 *  'a' (append) under --resume — the original run's markers must survive the
 *  tail scan (pdur §4.6). `childEnv` (pdur) replaces the inherited env for
 *  the spawn when non-null (PA_PUSH_FLOW_RESUME rides it); null ⇒ inherit. */
function runPushChild(childArgv, repoRoot, logPath, cap, { logMode = 'w', childEnv = null } = {}) {
  return new Promise((resolveRun) => {
    mkdirSync(dirname(logPath), { recursive: true });
    let logFd;
    try {
      logFd = openSync(logPath, logMode);
    } catch (e) {
      console.error(`push-cadence: cannot open run log ${logPath} (${e.message})`);
      logFd = null;
    }
    const useShell = typeof childArgv === 'string';
    let settled = false;
    let killedByCap = false;
    let fdClosed = false;
    let timer = null;
    const closeLog = () => {
      if (fdClosed || logFd === null) return;
      fdClosed = true;
      try { closeSync(logFd); } catch { /* already closed */ }
    };
    const writeLog = (d) => {
      if (logFd === null || fdClosed) return;
      try { writeSync(logFd, d); } catch { /* best effort */ }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      closeLog();
      resolveRun({ timedOut: killedByCap });
    };
    // spawn's `file` argument must be a STRING. The production command is an
    // argv ARRAY ([node, pa.js, 'run', 'push']) — destructure it into
    // spawn(file, args); only a seam-supplied shell STRING goes through
    // shell:true. (First real run crashed here — ERR_INVALID_ARG_TYPE, file
    // received an Array, 2026-11-19; P12 pins the array shape.)
    let child;
    try {
      const spawnOpts = {
        cwd: repoRoot,
        windowsHide: true,
        shell: useShell,
        env: childEnv || undefined, // null ⇒ spawn's default (inherit)
        // POSIX: own process group in BOTH shapes (array + string shim) so the
        // cap's `process.kill(-pid)` tree-kill exists to fire — a non-group-leader
        // pid makes kill(-pid) ESRCH (swallowed) and the cap silently leaks the
        // child. Windows is taskkill /T /F either way. stdio pipes are fd
        // inheritance — unaffected by detachment.
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      };
      child = useShell
        ? spawn(childArgv, spawnOpts)
        : spawn(childArgv[0], childArgv.slice(1), spawnOpts);
    } catch (e) {
      // A synchronous launch failure (bad argv shape, missing executable)
      // must settle the run — never hang the wrapper or escape as an
      // unhandled rejection. The post-check then classifies from the
      // (unchanged) landing and the log.
      console.error(`push-cadence: push child could not launch: ${e.message}`);
      finish();
      return;
    }
    child.stdout.on('data', writeLog);
    child.stderr.on('data', writeLog);
    const killTree = () => {
      if (child.pid === undefined) return;
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    };
    timer = setTimeout(() => {
      // Attribute FIRST — the force-killed child's 'close' races this handler.
      killedByCap = true;
      killTree();
      setTimeout(finish, 5_000); // backstop: a grandchild holding stdio
    }, cap);
    child.on('error', (err) => {
      console.error(`push-cadence: push child failed to launch: ${err.message}`);
      finish();
    });
    child.on('close', () => finish());
  });
}

async function main() {
  // pdur: the only argv surface. --resume <journalPath> enters RESUME MODE.
  const args = parseArgs(process.argv.slice(2));
  const resumePath = args.resume;
  const resumeMode = Boolean(resumePath);

  const paHome = process.env.PA_HOME || join(homedir(), '.pa');
  const repoRoot = process.env.PA_PUSH_CADENCE_REPO
    || resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const distEntry = join(repoRoot, 'pa', 'dist', 'bin', 'pa.js');
  const statePath = process.env.PA_PUSH_CADENCE_STATE || join(paHome, 'push-cadence-state.json');
  const logPath = process.env.PA_PUSH_CADENCE_LOG || join(paHome, 'push-cadence-last-run.log');

  // pdur resume baseline (spec §4.6): the journal's pinned.targetSha IS the
  // landing baseline when the journal parses; an unreadable journal fails
  // open to a fresh rev-parse AND runs the child WITHOUT PA_PUSH_FLOW_RESUME
  // (nothing to resume — P19). Everything downstream (pre-check, post-check)
  // consumes localHead unchanged.
  let journalDoc = null;
  if (resumeMode) journalDoc = loadJournalTolerant(resumePath);
  const journalBaseline = journalDoc
    && typeof journalDoc.pinned === 'object' && journalDoc.pinned !== null
    && typeof journalDoc.pinned.targetSha === 'string'
    ? journalDoc.pinned.targetSha
    : null;

  const state = loadState(statePath);
  const refId = mintRef();
  state.refId = refId;
  const today = localDate();

  if (!resumeMode) {
    // Step 3 — stale-inFlight accounting BEFORE idempotence (spec §1 fixed
    // order): a prior run that never completed is a failure tonight's run
    // must account (increment + page), then tonight's run proceeds.
    // pdur: SKIPPED in resume mode — this IS the in-flight run continuing.
    if (state.inFlight && Date.now() - (state.lastDispatchAtMs || 0) > STALE_INFLIGHT_MS) {
      state.consecutiveFailures = (state.consecutiveFailures || 0) + 1;
      const { subject, severity } = pageForCount(state.consecutiveFailures);
      const detail = 'previous run never completed';
      const body = buildPageBody('crashed', detail, logTail(logPath, PAGE_TAIL_LINES), refId);
      sendPage(paHome, repoRoot, distEntry, subject, severity, body, refId);
    } else if (state.inFlight) {
      return; // fresh inFlight — belt-and-braces; the job already guards
    }

    // Step 4 — idempotence: one dispatch per LOCAL day.
    // pdur §4.6: `--force` bypasses ONLY this day-check (stale-inFlight
    // accounting + the fresh-inFlight return above stay) — the operator's
    // escape for a hand-rewound state; the runner's single-flight guard is
    // the real double-dispatch protection.
    if (state.lastDispatchDay === today && !args.force) return;
  }

  // Step 5 — stamp the dispatch, THEN do the work (a crash after this point
  // leaves an inFlight row the next night accounts).
  // pdur (verifier pass 1): a RESUME continues the original night's run — it
  // must not re-stamp the day (a post-midnight resume would otherwise make the
  // next night's dispatch read `already dispatched today` and skip a night).
  if (!resumeMode) state.lastDispatchDay = today;
  state.lastDispatchAtMs = Date.now();
  state.inFlight = true;
  try {
    writeState(statePath, state);
  } catch (e) {
    // dispatch-error: state unwritable — nothing durable to record; exit.
    console.error(`push-cadence: cannot write state ${statePath} (${e.message})`);
    state.lastOutcome = 'dispatch-error';
    state.inFlight = false;
    return;
  }

  // Step 6 — cheap pre-check (R7): no push skill (LLM run) on quiet nights.
  // pdur: in resume mode the baseline is the journal's pinned targetSha
  // (fail-open fresh rev-parse when unreadable); fresh dispatches are
  // unchanged.
  const localHead = resumeMode
    ? (journalBaseline || revParseHead(repoRoot))
    : revParseHead(repoRoot);
  const before = lsRemoteTip(repoRoot);
  if (localHead === null || !before.ok) {
    state.lastOutcome = 'precheck-failed';
    state.detail = detailFor('precheck-failed');
    state.consecutiveFailures = (state.consecutiveFailures || 0) + 1;
    const { subject, severity } = pageForCount(state.consecutiveFailures);
    sendPage(paHome, repoRoot, distEntry, subject, severity,
      buildPageBody('precheck-failed', state.detail, logTail(logPath, PAGE_TAIL_LINES), refId), refId);
    state.inFlight = false;
    try { writeState(statePath, state); } catch { /* best effort */ }
    return;
  }
  if (before.tip === localHead) {
    state.lastOutcome = 'nothing-to-push';
    state.detail = detailFor('nothing-to-push');
    state.consecutiveFailures = 0;
    state.inFlight = false;
    try { writeState(statePath, state); } catch { /* best effort */ }
    return; // NO `pa run push` spawn (R7)
  }

  // Step 7 — the push child, foreground, capped, logged. pdur: the default
  // child is the deterministic runner (`DEFAULT_CHILD`); in resume mode the
  // run log is APPENDED and the runner gets PA_PUSH_FLOW_RESUME (only when
  // the journal parsed — an unreadable journal starts a fresh flow, P19).
  const childArgv = process.env.PA_PUSH_CADENCE_PUSH_CMD
    ? parsePushCmd(process.env.PA_PUSH_CADENCE_PUSH_CMD)
    : DEFAULT_CHILD();
  const childEnv = resumeMode && journalDoc
    ? { ...process.env, PA_PUSH_FLOW_RESUME: resumePath }
    : null;
  const { timedOut } = await runPushChild(childArgv, repoRoot, logPath, capMs(), {
    logMode: resumeMode ? 'a' : 'w',
    childEnv,
  });

  // Step 8 — post-check; LANDING IS AUTHORITATIVE over markers.
  // The tail is read for ALL outcomes of a real child run: classification,
  // the asked-deferred address (pgsh) and the lastAsk scan (schema v2) all
  // consume it. Early branches (no child spawned) never touch lastAsk.
  let outcome;
  const tail = logTail(logPath, CLASSIFY_TAIL_LINES);
  if (timedOut) {
    outcome = 'stale-timeout';
  } else {
    const after = lsRemoteTip(repoRoot);
    // pdur (verifier pass 1): the runner may legitimately push a sha OTHER than
    // this wrapper's dispatch-time localHead — the post-judgment re-pin ships
    // the fix commit's HEAD, and shared-tree HEAD can move between the
    // wrapper's rev-parse and the runner's pin. "Landed" therefore means
    // localHead is now ON origin: the tip advanced past the pre-check tip AND
    // contains localHead (tip === localHead is the trivial case).
    const landed = after.ok && after.tip
      && (after.tip === localHead
        || (after.tip !== before.tip && isAncestor(repoRoot, localHead, after.tip)));
    if (landed) {
      outcome = 'pushed';
      state.lastPushedSha = (after.tip === localHead ? localHead : after.tip).slice(0, 12);
      // A landed push whose CI went red is a failure class (pushcad spec §1:
      // "ci-failed means the push DID land but CI is red — it increments and
      // pages"); landing-authoritative must not swallow it. Only the runner's
      // exact CI-failed line naming the landed sha counts.
      const ci = tail.match(CI_SHA_RE);
      if (ci && after.tip.startsWith(ci[1].toLowerCase())) {
        outcome = 'ci-failed';
        state.lastPushedSha = ci[1].slice(0, 12);
      }
    } else {
      outcome = classifyFromLog(tail);
      if (outcome === 'ci-failed') {
        const m = tail.match(CI_SHA_RE);
        if (m) state.lastPushedSha = m[1].slice(0, 12);
      }
    }
  }
  state.lastOutcome = outcome;
  // pgsh: durable record of the most recent ask (null when none/malformed).
  state.lastAsk = extractAskFromTail(tail);
  // The sha extra is only meaningful for `pushed`, the asked address for
  // `asked-deferred` (detailFor's fixed texts cover every named outcome; the
  // default branch would otherwise print a PREVIOUS night's lastPushedSha —
  // loadState keeps it across runs — as a bare detail).
  let detailExtra;
  if (outcome === 'pushed') detailExtra = state.lastPushedSha;
  else if (outcome === 'asked-deferred') {
    const m = tail.match(ASK_ADDR_RE);
    detailExtra = m ? m[1] : undefined;
  }
  state.detail = detailFor(outcome, detailExtra);

  // Step 9 — ladder + ONE page on the failure classes (spec §1 table).
  if (isFailureOutcome(outcome)) {
    state.consecutiveFailures = (state.consecutiveFailures || 0) + 1;
    const { subject, severity } = pageForCount(state.consecutiveFailures);
    sendPage(paHome, repoRoot, distEntry, subject, severity,
      buildPageBody(outcome, state.detail, logTail(logPath, PAGE_TAIL_LINES), refId), refId);
  } else if (LADDER_RESET_OUTCOMES.includes(outcome)) {
    state.consecutiveFailures = 0;
  }
  // lock-skipped / dispatch-error: neutral — neither increments nor resets.

  // Step 10 — clear inFlight, final write; exit 0 ALWAYS.
  state.inFlight = false;
  try {
    writeState(statePath, state);
  } catch (e) {
    console.error(`push-cadence: final state write failed (${e.message})`);
  }
}

// Run as CLI only when executed directly — an import must not start a push.
// pdur (2026-11-23, P21 can-fail): compare REALPATHS — node canonicalizes
// import.meta.url through realpath, so a non-canonical argv[1] spelling (a
// junction/symlink temp path) never matched textually and main() silently
// never ran (exit 0, zero output — the gate-push.mjs/run-tests.mjs guard
// convention; push-cadence.mjs had missed that fix). Fallback arm: an
// unreadable path falls back to the old textual compare.
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    let p;
    try { p = realpathSync(process.argv[1]); } catch { p = resolve(process.argv[1]); }
    return pathToFileURL(p).href === import.meta.url;
  } catch {
    return false;
  }
}

/** Catch-all (2026-11-19, first-real-run crash): an unexpected error must
 *  NEVER leave `inFlight: true` stuck in the state file — record the `crashed`
 *  outcome per spec §1 (a failure class: ladder increments, page once,
 *  best-effort), clear inFlight, and exit 0 ALWAYS. */
function crashRecord(statePath, logPath, err) {
  try {
    const state = loadState(statePath);
    state.lastOutcome = 'crashed';
    state.inFlight = false;
    state.consecutiveFailures = (state.consecutiveFailures || 0) + 1;
    state.detail = String((err && err.message) || err).replace(/\s+/g, ' ').slice(0, 200);
    writeState(statePath, state);
    return state;
  } catch (e) {
    console.error(`push-cadence: crash record write failed (${e.message})`);
    return null;
  }
}

if (invokedDirectly()) {
  main().catch((e) => {
    console.error(e);
    const paHome = process.env.PA_HOME || join(homedir(), '.pa');
    const repoRoot = process.env.PA_PUSH_CADENCE_REPO
      || resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const distEntry = join(repoRoot, 'pa', 'dist', 'bin', 'pa.js');
    const statePath = process.env.PA_PUSH_CADENCE_STATE || join(paHome, 'push-cadence-state.json');
    const logPath = process.env.PA_PUSH_CADENCE_LOG || join(paHome, 'push-cadence-last-run.log');
    const st = crashRecord(statePath, logPath, e);
    if (st) {
      try {
        const refId = st.refId || 's-000000000000';
        const { subject, severity } = pageForCount(st.consecutiveFailures);
        sendPage(paHome, repoRoot, distEntry, subject, severity,
          buildPageBody('crashed', st.detail, logTail(logPath, PAGE_TAIL_LINES), refId), refId);
      } catch { /* best-effort: the state write above is the durable record */ }
    }
    process.exitCode = 0; // exit 0 ALWAYS — the state file is the sole record
  });
}
