#!/usr/bin/env node
/**
 * push-flow-run.mjs — the deterministic nightly release flow (pdur wave 2026-11-23; rebuilt for the
 * machine-branch / merge-branch flow, branch-merge-flow WP-16, 2026-12-05).
 *
 * Spec: plans/2026-12-05-branch-merge-flow/build-spec.md section 2.8 (the single source for the steps,
 * caps, fix loop, terminal lines, major/minor keys and the degenerate map). Standalone ESM, no pa/src
 * imports, NOT compiled; the only reads of built code are the flow libraries `nights.js` and
 * `protected-paths.js` under pa/dist (the protected-path list lives there and nowhere else).
 *
 * The runner drives the release steps (precheck .. report) and, on a red gate or red CI, the fix loop
 * (fixwt .. fixci, at most 2 attempts). Every git-writing flow action goes through `pa flow ...` /
 * `pa update --from` processes (PA_PUSH_FLOW_PA_CMD seam), never re-implemented here. The last line of
 * stdout is always the terminal line (`RELEASE QUIET|PROMOTED|FIXED-PROMOTED|STOPPED|DEFERRED ...`),
 * except for a crash (`⚠️ push: flow crashed at <step> — ...`). Exit code is ALWAYS 0.
 *
 * DEGENERATE ref map (spec 2.8): today's gated push minus the judge — M is the trunk tip, R is the
 * release branch on the map's remote (origin/main), the privacy step is `scan_verdict.py --regex-only`
 * on M, promote is a plain `git push <remote> M:refs/heads/<branch>`; no ledger, lock, status ref or
 * nights row is written.
 *
 * Arguments: --flow release (the only flow this runner drives; backup is built into push-cadence.mjs),
 * --repo framework|profile, --repo-root <dir>, --resume <journal>, --replay [<journal>], --print-caps.
 *
 * TEST-ONLY env seams (never set in production):
 *   PA_PUSH_FLOW_RESUME / --resume <path>  journal to resume
 *   PA_PUSH_FLOW_REPO, _JOURNAL_DIR, _WT_ROOT, _ENV_PIN, _SINGLE_FLIGHT,
 *   PA_PUSH_FLOW_NOTIFY_CMD / _PA_CMD / _GATE_CMD / _GH_CMD / _POWER_CMD (shell strings, argv appended
 *   except the power command), PA_PUSH_FLOW_CAPS (JSON {step: ms}; extra keys backoffMs, ciPollMs,
 *   ciNoRunMs, statusEveryMs, diskFloorGb), PA_PUSH_FLOW_HEARTBEAT_MS, PA_PUSH_FLOW_LOCK_MAX_AGE_MS.
 *   Clock and disk: PA_FLOW_NOW (ISO time used as the clock), PA_FLOW_DISK_FREE_GB.
 */
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync,
  statfsSync, writeFileSync, writeSync, realpathSync, symlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
const LOCK_MAX_AGE_DEFAULT_MS = 6 * 3600 * 1000;
const FRESH_HEARTBEAT_MS = 600_000;

const MIN = 60_000;
/** Step caps in minutes (spec 2.8). `flow.caps` in config overrides single entries. */
export const BASE_CAPS_MIN = {
  precheck: 2, env: 1, power: 1, disk: 1, lock: 15, status: 1, worktree: 5, install: 15, gate: 120,
  privacy: 120, ci: 30, promote: 5, pullback: 15, report: 2,
};
export const FIX_CAPS_MIN = {
  fixwt: 5, fix: 45, fixcheck: 1, verify: 20, fixcommit: 1, fixgate: 45, fixpublish: 30, fixci: 30,
};
export const WALL_CAP_MIN = 410;
export const DEADLINE_MARGIN_MIN = 10;
export const MAX_FIX_ATTEMPTS = 2;
const toMs = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v * MIN]));
export const STEP_CAPS = { ...toMs(BASE_CAPS_MIN), ...toMs(FIX_CAPS_MIN) };

/** Admission rule of the fix loop: an attempt starts only when the sum of its step caps ends before the
 *  deadline minus the margin (never a reason to stop the WP for arithmetic: no admission = night skipped). */
export function admitFixAttempt(nowMs, deadlineMs, fixSumMs) {
  return nowMs + fixSumMs <= deadlineMs - DEADLINE_MARGIN_MIN * MIN;
}

export function printCaps() {
  return {
    unit: 'minutes', wallCapMin: WALL_CAP_MIN, deadlineMarginMin: DEADLINE_MARGIN_MIN,
    maxFixAttempts: MAX_FIX_ATTEMPTS, base: { ...BASE_CAPS_MIN }, fix: { ...FIX_CAPS_MIN },
  };
}

/** The fix-admission deadline: with a `flow.nightly` block and a run started inside its window, the next
 *  deadline clock time; otherwise (a run started by hand) the run's start plus the wall cap. */
export function nightlyDeadlineMs(startMs, nightly) {
  const wall = startMs + WALL_CAP_MIN * MIN;
  const hm = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const start = hm(nightly && nightly.start);
  const dead = hm(nightly && nightly.deadline);
  if (start === null || dead === null) return wall;
  const d = new Date(startMs);
  const tod = d.getHours() * 60 + d.getMinutes();
  const inWindow = start > dead ? (tod >= start || tod < dead) : (tod >= start && tod < dead);
  if (!inWindow) return wall;
  const t = new Date(startMs);
  t.setHours(Math.floor(dead / 60), dead % 60, 0, 0);
  if (t.getTime() <= startMs) t.setDate(t.getDate() + 1);
  return t.getTime();
}

const RETRIES = { worktree: 2, install: 2, gate: 1, report: 1 };
/** Resume-kill cap: extra interrupted entries a step may accrue (journal attempts persist across
 *  resumes) beyond its in-process retry budget before the flow gives up. Env PA_PUSH_FLOW_RESUME_KILL_CAP
 *  (positive int; junk => 3). promote/ci/pullback/report are exempt: a landed promotion must never be
 *  turned into a failure by the cap. */
const RESUME_KILL_CAP = Number.parseInt(process.env.PA_PUSH_FLOW_RESUME_KILL_CAP || '', 10) > 0
  ? Number.parseInt(process.env.PA_PUSH_FLOW_RESUME_KILL_CAP, 10) : 3;
const RESUME_CAP_EXEMPT = new Set(['push', 'promote', 'ci', 'pullback', 'report']);

/** Control-flow signal for a crash/legacy terminal: the flow ends with this journal status. */
class Stop extends Error {
  constructor(status, marker, lastError = null) {
    super(marker || status);
    this.status = status; this.marker = marker; this.lastError = lastError;
  }
}
/** A planned end of the night: result QUIET|STOPPED|DEFERRED (PROMOTED/FIXED-PROMOTED are built on success). */
class End extends Error {
  constructor(result, cls, reason, { detail = null, marker = null, release = null, alarm = null } = {}) {
    super(`${result} ${reason || ''}`.trim());
    this.result = result; this.cls = cls; this.reason = reason; this.detail = detail;
    this.marker = marker; this.release = release; this.alarm = alarm;
  }
}
/** A real (non-transient) gate red. */
class GateRed extends Error {
  constructor(code, phase, output = '') { super(`gate red (exit ${code}, phase ${phase})`); this.code = code; this.phase = phase; this.output = output; }
}
/** A CI run that ended red. */
class CiRed extends Error {
  constructor(summary, url, sha) { super(`ci red: ${summary}`); this.summary = summary; this.url = url; this.sha = sha; }
}
/** A failed fix attempt (the loop goes on with the next attempt). */
class AttemptFail extends Error {
  constructor(why, rejected = false) { super(why); this.why = why; this.rejected = rejected; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (line) => { process.stdout.write(`${line}\n`); };
const sha12 = (s) => String(s || '').slice(0, 12);
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------- seams ----
export function parseFlowArgs(argv, env = process.env) {
  const args = {
    resume: env.PA_PUSH_FLOW_RESUME || null, replay: Boolean(env.PA_PUSH_FLOW_REPLAY),
    flow: 'release', repo: 'framework', repoRoot: null, printCaps: false,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--resume') args.resume = argv[++i] || null;
    else if (argv[i] === '--replay') {
      args.replay = true;
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) args.resume = argv[++i];
    } else if (argv[i] === '--flow') args.flow = argv[++i] || 'release';
    else if (argv[i] === '--repo') args.repo = argv[++i] || 'framework';
    else if (argv[i] === '--repo-root') args.repoRoot = argv[++i] || null;
    else if (argv[i] === '--print-caps') args.printCaps = true;
  }
  return args;
}

function readCaps(env = process.env, flowCaps = null) {
  const caps = { ...STEP_CAPS, backoffMs: 60_000, ciPollMs: 30_000, ciNoRunMs: 15 * MIN, statusEveryMs: 15 * MIN, diskFloorGb: null };
  if (flowCaps && typeof flowCaps === 'object') {
    for (const [k, v] of Object.entries(flowCaps)) if (typeof v === 'number' && v > 0 && k in STEP_CAPS) caps[k] = v * MIN;
  }
  try {
    const o = JSON.parse(env.PA_PUSH_FLOW_CAPS || '{}');
    for (const [k, v] of Object.entries(o)) if (typeof v === 'number' && v > 0) caps[k] = v;
  } catch { /* junk ⇒ production caps */ }
  return caps;
}

export function resolveSeams(env = process.env, args = {}) {
  const paHome = env.PA_HOME || join(homedir(), '.pa');
  const pair = `${args.repo || 'framework'}.${args.flow || 'release'}`;
  const wtRoot = env.PA_PUSH_FLOW_WT_ROOT || join(paHome, 'flow', 'wt');
  const maxAge = Number.parseInt(env.PA_PUSH_FLOW_LOCK_MAX_AGE_MS || '', 10);
  return {
    paHome,
    pair,
    repoId: args.repo || 'framework',
    repoRoot: env.PA_PUSH_FLOW_REPO || args.repoRoot || resolve(SCRIPT_DIR, '..', '..'),
    journalDir: env.PA_PUSH_FLOW_JOURNAL_DIR || join(paHome, 'push-flow-journal', pair),
    wtRoot,
    wt: `${wtRoot.replace(/[\\/]+$/, '')}/release`,
    pinPath: env.PA_PUSH_FLOW_ENV_PIN || join(paHome, 'push-flow-env.json'),
    lockPath: env.PA_PUSH_FLOW_SINGLE_FLIGHT || join(paHome, `push-flow-single-flight.${pair}.lock`),
    lockMaxAgeMs: Number.isFinite(maxAge) && maxAge > 0 ? maxAge : LOCK_MAX_AGE_DEFAULT_MS,
    heartbeatMs: Number.parseInt(env.PA_PUSH_FLOW_HEARTBEAT_MS || '', 10) > 0
      ? Number.parseInt(env.PA_PUSH_FLOW_HEARTBEAT_MS, 10) : 60_000,
    caps: readCaps(env),
  };
}

// --------------------------------------------------- single-flight (§4.10) --
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}
function syncSleep(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ } }

/** Returns {acquired:true} or {acquired:false, pid}. Never kills by pid. */
export function singleFlight(lockPath, maxAgeMs, nowFn = Date.now) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, atMs: nowFn() }));
      closeSync(fd);
      return { acquired: true };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
    }
    let raw = '';
    // An EMPTY file is a concurrent acquirer between create and write: give it
    // a moment before judging (garbage content is stale immediately).
    for (let i = 0; i < 6; i++) {
      try { raw = readFileSync(lockPath, 'utf8'); } catch { raw = ''; }
      if (raw.trim() !== '') break;
      syncSleep(25);
    }
    let doc = null;
    try { doc = JSON.parse(raw); } catch { doc = null; }
    if (doc && Number.isInteger(doc.pid) && Number.isFinite(doc.atMs)) {
      const young = nowFn() - doc.atMs < maxAgeMs;
      if (young && pidAlive(doc.pid)) return { acquired: false, pid: doc.pid };
    }
    // Verifier pass 1: re-read before removing — a concurrent acquirer may have
    // already replaced the stale file with ITS live lock between our read and
    // this rm (unconditional rm would delete the winner's lock ⇒ both proceed).
    let again = '';
    try { again = readFileSync(lockPath, 'utf8'); } catch { again = ''; }
    if (again !== raw && again.trim() !== '') continue;
    try { rmSync(lockPath, { force: true }); } catch { /* raced */ }
  }
  return { acquired: false, pid: null };
}

/** Release the single-flight lock ONLY when it is still ours (an aged-out
 *  takeover may have replaced it — never delete another runner's lock). */
function releaseLock(lockPath) {
  try {
    const doc = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (doc && doc.pid === process.pid) rmSync(lockPath, { force: true });
  } catch { /* absent/garbage ⇒ nothing of ours to release */ }
}

// ------------------------------------------------- child env (§4.5) --------
function envGet(env, key) {
  const k = Object.keys(env).find((x) => x.toLowerCase() === key.toLowerCase());
  return k === undefined ? undefined : env[k];
}
function envSet(env, key, val) {
  for (const k of Object.keys(env)) if (k.toLowerCase() === key.toLowerCase()) delete env[k];
  env[key] = val;
}

export function readEnvPin(pinPath) {
  try {
    const o = JSON.parse(readFileSync(pinPath, 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch { return {}; }
}

/** newest %LOCALAPPDATA%\Programs\Python\Python3*\python.exe directory, or null. */
export function resolveProgramsPython(env = process.env) {
  const local = envGet(env, 'LOCALAPPDATA');
  if (!local) return null;
  const base = join(local, 'Programs', 'Python');
  try {
    const dirs = readdirSync(base).filter((d) => /^Python3\d*/i.test(d))
      .sort((a, b) => (parseInt(b.replace(/\D/g, ''), 10) || 0) - (parseInt(a.replace(/\D/g, ''), 10) || 0));
    for (const d of dirs) if (existsSync(join(base, d, 'python.exe'))) return join(base, d);
  } catch { /* none */ }
  return null;
}

function probeOk(cmd, env) {
  const r = spawnSync(cmd, { shell: true, env, windowsHide: true, encoding: 'utf8', timeout: 20_000 });
  return !r.error && r.status === 0;
}

/** Git for Windows install root (dir holding usr\bin), or null. Looks for git.exe on
 *  the given PATH (<root>\cmd or <root>\bin), then `git --exec-path`, then %ProgramFiles%\Git. */
export function resolveGitRoot(pathStr, env = process.env) {
  const ok = (r) => r && existsSync(join(r, 'usr', 'bin')) ? r : null;
  for (const d of String(pathStr || '').split(delimiter).filter(Boolean)) {
    if (!existsSync(join(d, 'git.exe'))) continue;
    const base = basename(d).toLowerCase();
    const r = ok(base === 'cmd' || base === 'bin' ? dirname(d) : null)
      || ok(base === 'mingw64' || base === 'mingw32' ? dirname(d) : null)
      || ok(basename(dirname(d)).toLowerCase().startsWith('mingw') ? dirname(dirname(d)) : null);
    if (r) return r;
  }
  try {
    const r = spawnSync('git --exec-path', { shell: true, env: { ...env, PATH: pathStr }, windowsHide: true, encoding: 'utf8', timeout: 20_000 });
    const ep = !r.error && r.status === 0 ? String(r.stdout).trim() : '';
    if (ep) {
      let d = resolve(ep);
      for (let i = 0; i < 4; i++) { const f = ok(d); if (f) return f; d = dirname(d); }
    }
  } catch { /* fall through */ }
  const pf = envGet(env, 'ProgramFiles') || 'C:\\Program Files';
  return ok(join(pf, 'Git'));
}

export function buildChildEnv(base = process.env, pinPath = null, extra = {}) {
  const env = {};
  const home = homedir();
  // 1. computed defaults
  const paHome = envGet(base, 'PA_HOME') || join(home, '.pa');
  const userprofile = envGet(base, 'USERPROFILE') || home;
  const appdata = envGet(base, 'APPDATA') || join(userprofile, 'AppData', 'Roaming');
  const temp = envGet(base, 'TMP') || envGet(base, 'TEMP') || join(userprofile, 'AppData', 'Local', 'Temp');
  envSet(env, 'PA_HOME', paHome);
  envSet(env, 'USERPROFILE', userprofile);
  envSet(env, 'APPDATA', appdata);
  envSet(env, 'TEMP', temp);
  envSet(env, 'TMP', temp);
  const m = /^([A-Za-z]:)(.*)$/.exec(userprofile);
  if (m) {
    if (envGet(base, 'HOMEDRIVE') === undefined) envSet(env, 'HOMEDRIVE', m[1]);
    if (envGet(base, 'HOMEPATH') === undefined) envSet(env, 'HOMEPATH', m[2] || '\\');
  }
  // 2. inherited (non-empty)
  for (const [k, v] of Object.entries(base)) if (v !== undefined && v !== '') envSet(env, k, v);
  // 3. pin file overrides (PATH from the pin REPLACES the inherited PATH)
  if (pinPath) {
    for (const [k, v] of Object.entries(readEnvPin(pinPath))) if (typeof v === 'string' && v !== '') envSet(env, k, v);
  }
  // 4. PATH augmentation, always prepended, idempotent
  const adds = [dirname(process.execPath), join(envGet(env, 'APPDATA') || appdata, 'npm')];
  const cur = envGet(env, 'PATH') || '';
  const have = new Set(cur.split(delimiter).filter(Boolean).map((p) => p.toLowerCase()));
  const needPy = !probeOk('python --version', { ...env, PATH: cur });
  if (needPy) { const py = resolveProgramsPython(env); if (py) adds.push(py); }
  const prepend = adds.filter((p) => p && !have.has(p.toLowerCase()));
  let parts = [...prepend, ...cur.split(delimiter).filter(Boolean)];
  if (process.platform === 'win32') {
    // Git's bash must outrank the WSL bash.exe in System32 / WindowsApps (detached WMI
    // launches inherit a registry PATH with Git\cmd only).
    const root = resolveGitRoot(parts.join(delimiter), env);
    if (root) {
      const gitDirs = [join(root, 'usr', 'bin'), join(root, 'bin')].filter((d) => existsSync(d));
      const gl = new Set(gitDirs.map((d) => d.toLowerCase()));
      parts = [...gitDirs, ...parts.filter((d) => !gl.has(d.toLowerCase()))];
    }
  }
  envSet(env, 'PATH', parts.join(delimiter));
  // 5. explicit seam overrides + caller extras
  for (const [k, v] of Object.entries(base)) if (k.startsWith('PA_PUSH_FLOW_') && v) envSet(env, k, v);
  for (const [k, v] of Object.entries(extra)) envSet(env, k, v);
  return env;
}

// ------------------------------------------------------ command running ----
function q(a) {
  const s = String(a);
  return /^[\w@%+=:,./\\-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`;
}
const cmdLine = (parts) => parts.map(q).join(' ');

/** seam shell string + appended argv, or the production argv line. */
function seamCmd(seam, production, args) {
  return seam ? `${seam} ${cmdLine(args)}` : cmdLine([...production, ...args]);
}

/** Run one child with a wall-clock cap + tree-kill. Resolves
 *  {code, timedOut, output, error}. tee: file path; relay: mirror to stdout. */
function runCmd(command, { cwd, env, capMs, tee = null, relay = false }) {
  return new Promise((resolveRun) => {
    let out = '';
    let settled = false;
    let timedOut = false;
    let teeFd = null;
    if (tee) { try { mkdirSync(dirname(tee), { recursive: true }); teeFd = openSync(tee, 'a'); } catch { teeFd = null; } }
    const onData = (d) => {
      const s = d.toString('utf8');
      out += s;
      if (out.length > 4_000_000) out = out.slice(-2_000_000);
      if (relay) process.stdout.write(s);
      if (teeFd !== null) { try { writeSync(teeFd, s); } catch { /* best effort */ } }
    };
    let child;
    const done = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (teeFd !== null) { try { closeSync(teeFd); } catch { /* ignore */ } }
      resolveRun({ code, timedOut, output: out, error: error || null });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child && child.pid !== undefined) {
        if (IS_WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }
      }
      setTimeout(() => done(124), 5_000);
    }, capMs);
    try {
      child = spawn(command, {
        shell: true, cwd, env, windowsHide: true, detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) { done(1, e.message); return; }
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => done(1, e.message));
    child.on('close', (code) => done(timedOut ? 124 : code));
  });
}

// -------------------------------------------------------------- journal ----
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
const localNight = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

export function loadJournal(path) {
  try {
    const d = JSON.parse(readFileSync(path, 'utf8'));
    return d && typeof d === 'object' && d.pinned && typeof d.pinned === 'object' ? d : null;
  } catch { return null; }
}

function newJournalDoc() {
  return {
    schemaVersion: 1, runId: `pf-${stamp()}-${randomBytes(2).toString('hex')}`, status: 'running',
    pid: process.pid, startedAtMs: Date.now(), heartbeatAtMs: Date.now(),
    pinned: { targetSha: null, originTipAtStart: null }, attempts: {}, steps: {},
    artifacts: { gateLog: null }, fix: { started: 0, rejected: 0 }, finalSha: null, night: null, mode: null, lastError: null,
  };
}

export function writeJournal(path, doc) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2));
  try { rmSync(path, { force: true }); } catch { /* best effort */ }
  renameSync(tmp, path);
}

async function loadDist(file) {
  try {
    const ns = await import(pathToFileURL(join(SCRIPT_DIR, '..', 'dist', 'src', 'lib', 'flow', file)).href);
    return ns.default && typeof ns.default === 'object' ? { ...ns.default, ...ns } : ns;
  } catch { return null; }
}

const baseStep = (name) => name.replace(/-\d+$/, '');

class Flow {
  constructor(seams, doc, path) {
    this.s = seams; this.doc = doc; this.path = path;
    this.env = null; this.ghOk = true; this.advisories = []; this.currentStep = 'startup';
    this.hb = null; this.cfg = null; this.degenerate = false; this.flowCfg = {}; this.refs = {};
    this.startReal = Date.now(); this.statusOn = false; this.statusTimer = null; this.lockHeld = false;
    this.fixWts = []; this.releaseWtMade = false; this.ciLine = null; this.ciLegs = null; this.ciUrl = null;
    this.frameworkRoot = resolve(SCRIPT_DIR, '..', '..');
  }
  save() { writeJournal(this.path, this.doc); }
  now() {
    const n = process.env.PA_FLOW_NOW ? Date.parse(process.env.PA_FLOW_NOW) : NaN;
    return Number.isFinite(n) ? n + (Date.now() - this.startReal) : Date.now();
  }
  startHeartbeat() {
    this.hb = setInterval(() => { this.doc.heartbeatAtMs = Date.now(); try { this.save(); } catch { /* best effort */ } },
      this.s.heartbeatMs);
  }
  stopHeartbeat() { if (this.hb) clearInterval(this.hb); this.hb = null; }
  setStep(name, patch) {
    this.doc.steps[name] = { status: 'done', completedAtMs: Date.now(), key: null, verdict: null, detail: null,
      ...patch };
    this.save();
  }
  terminal(status, lastError = null) {
    this.doc.status = status; this.doc.lastError = lastError; this.doc.heartbeatAtMs = Date.now();
    this.stopHeartbeat(); this.save();
  }
  get target() { return this.doc.pinned.targetSha; }
  get relTip() { return this.doc.pinned.originTipAtStart; }
  get holder() { return `release:${this.doc.runId}`; }
  cap(name) { return this.s.caps[baseStep(name)]; }
  git(args, cwd = this.s.repoRoot, timeout = 120_000) {
    const r = spawnSync('git', args, { cwd, env: this.env, encoding: 'utf8', windowsHide: true, timeout });
    return { ok: !r.error && r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim(), status: r.status };
  }
  paCmd(args) {
    const own = join(this.s.repoRoot, 'pa', 'dist', 'bin', 'pa.js');
    const entry = existsSync(own) ? own : join(SCRIPT_DIR, '..', 'dist', 'bin', 'pa.js');
    return seamCmd(process.env.PA_PUSH_FLOW_PA_CMD, [process.execPath, entry], args);
  }
  pa(args, opts = {}) { return this.run(this.paCmd(args), { capMs: 120_000, ...opts }); }
  run(command, opts) { return runCmd(command, { cwd: this.s.repoRoot, env: this.env, ...opts }); }
  buildEnv() {
    return buildChildEnv(process.env, this.s.pinPath, {
      GIT_TERMINAL_PROMPT: '0', ...(this.s.repoId === 'framework' ? { PA_FRAMEWORK_ROOT: this.s.repoRoot } : {}),
    });
  }
  get python() { return this.flowCfg.python_bin || (IS_WIN ? 'python' : 'python3'); }
  get machine() { return this.refs.machine || this.refs.machine_branch || 'mac'; }
  /** `pa flow status set` (non-fatal: a status write that fails never ends the night). */
  async pushStatus(phase) {
    if (this.degenerate || !this.cfg) return;
    const args = ['flow', 'status', 'set', '--phase', phase, '--run', this.doc.runId, '--night', this.doc.night || localNight(this.now())];
    try {
      const r = await this.pa(args, { capMs: this.cap('status') });
      if (r.code !== 0) emit(`push-flow: status set ${phase} failed (exit ${r.code})`);
    } catch (e) { emit(`push-flow: status set ${phase} failed (${oneLine(e.message)})`); }
  }
  startStatus() {
    this.statusOn = true;
    this.statusTimer = setInterval(() => { void this.pushStatus(`release-running:${this.currentStep}`); }, this.s.caps.statusEveryMs);
    if (this.statusTimer.unref) this.statusTimer.unref();
  }
  stopStatus() { if (this.statusTimer) clearInterval(this.statusTimer); this.statusTimer = null; this.statusOn = false; }
  /** One page through `pa notify` (or the notify seam). Never throws. */
  async page(subject, body, dedupKey, severity = 'error') {
    const bodyPath = join(this.s.journalDir, `${this.doc.runId}-page-${randomBytes(3).toString('hex')}.txt`);
    try {
      mkdirSync(this.s.journalDir, { recursive: true });
      writeFileSync(bodyPath, `${body}\n`, 'utf8');
      const args = ['--subject', subject, '--body-file', bodyPath, '--dedup-key', dedupKey, '--severity', severity];
      const cmd = seamCmd(process.env.PA_PUSH_FLOW_NOTIFY_CMD,
        [process.execPath, join(this.s.repoRoot, 'pa', 'dist', 'bin', 'pa.js'), 'notify'], args);
      const r = await this.run(cmd, { capMs: 120_000 });
      if (r.code !== 0) emit(`push-flow: page failed (exit ${r.code})`);
    } catch (e) { emit(`push-flow: page failed (${oneLine(e.message)})`); } finally {
      try { rmSync(bodyPath, { force: true }); } catch { /* best effort */ }
    }
  }
}

/** One step with attempts bookkeeping, retries and journal transitions. */
async function runStep(fl, name, fn, { skipKey, canSkip, fail, nonFatal = false } = {}) {
  fl.currentStep = name;
  const base = baseStep(name);
  const retries = RETRIES[base] || 0;
  if (skipKey !== undefined) {
    const prior = fl.doc.steps[name];
    if (prior && prior.status === 'done' && prior.key === skipKey && (!canSkip || canSkip())) {
      prior.detail = 'skipped on resume (key match)';
      fl.save();
      return prior;
    }
  }
  const prevAttempts = fl.doc.attempts[name] || 0;
  if (!RESUME_CAP_EXEMPT.has(base) && prevAttempts >= retries + 1 + RESUME_KILL_CAP) {
    const line = `⚠️ push: local gate run gave up — the ${name} step was interrupted ${prevAttempts} times (the machine kept killing it); nothing was pushed tonight.`;
    throw new Stop('failed', line, `resume-kill cap: ${name} attempts ${prevAttempts}`);
  }
  if (fl.statusOn) await fl.pushStatus(`release-running:${name}`);
  let lastErr = null;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    fl.doc.attempts[name] = (fl.doc.attempts[name] || 0) + 1;
    fl.save();
    try {
      const r = (await fn()) || {};
      fl.setStep(name, { key: r.key ?? null, verdict: r.verdict ?? null, detail: r.detail ?? null });
      return r;
    } catch (e) {
      if (e instanceof Stop || e instanceof End || e instanceof GateRed || e instanceof CiRed || e instanceof AttemptFail) {
        if (e instanceof GateRed) fl.setStep(name, { status: 'failed', verdict: 'red', detail: e.message });
        else if (e instanceof CiRed) fl.setStep(name, { status: 'failed', verdict: 'red', detail: e.message });
        else if (e instanceof AttemptFail) fl.setStep(name, { status: 'failed', verdict: 'attempt-failed', detail: e.why });
        throw e;
      }
      lastErr = e;
      fl.doc.lastError = oneLine(e.message);
      if (attempt <= retries) {
        emit(`push-flow: ${name} attempt ${attempt} failed (${oneLine(e.message).slice(0, 200)}); retrying`);
        await sleep(fl.s.caps.backoffMs);
      }
    }
  }
  fl.setStep(name, { status: 'failed', verdict: 'error', detail: oneLine(lastErr.message) });
  if (nonFatal) {
    emit(`ℹ️ push: ${name} failed — ${oneLine(lastErr.message).slice(0, 200)} (continuing)`);
    return {};
  }
  if (fail) throw fail(oneLine(lastErr.message));
  throw new Stop('crashed', `⚠️ push: flow crashed at ${name} — ${oneLine(lastErr.message).slice(0, 300)}`, oneLine(lastErr.message));
}

// ----------------------------------------------------------------- steps ---
async function loadConfig(fl) {
  const r = await fl.pa(['flow', 'config', '--json'], { capMs: 60_000 });
  let cfg = null;
  const text = (r.output || '').trim();
  try { cfg = JSON.parse(text.slice(text.indexOf('{'))); } catch { cfg = null; }
  if (r.code !== 0 || !cfg || typeof cfg !== 'object' || !cfg.refs) {
    throw new Stop('crashed', `⚠️ push: flow crashed at config — pa flow config --json unreadable (exit ${r.code})`, 'config unreadable');
  }
  fl.cfg = cfg; fl.refs = cfg.refs || {}; fl.flowCfg = cfg.flow || {};
  fl.degenerate = fl.s.repoId !== 'framework' || cfg.degenerate === true;
  fl.s.caps = readCaps(process.env, fl.flowCfg.caps);
}

function degenerateTarget(fl) {
  if (fl.s.repoId !== 'framework') {
    const b = fl.git(['rev-parse', '--abbrev-ref', 'HEAD']);
    return { remote: 'origin', branch: b.ok && b.out && b.out !== 'HEAD' ? b.out : 'main' };
  }
  return { remote: fl.refs.public_remote || 'origin', branch: fl.refs.release_branch || 'main' };
}

function lsRemoteTip(fl, remote, branch) {
  const ls = fl.git(['ls-remote', remote, `refs/heads/${branch}`]);
  if (!ls.ok) return { ok: false, err: ls.err, tip: null };
  return { ok: true, tip: ls.out.split(/\s+/)[0] || null };
}

async function stepPrecheck(fl, resuming) {
  if (fl.degenerate) {
    const head = fl.git(['rev-parse', 'HEAD']);
    if (!head.ok || !head.out) throw new Error(`git rev-parse HEAD failed: ${head.err}`);
    const t = degenerateTarget(fl);
    const ls = lsRemoteTip(fl, t.remote, t.branch);
    if (!ls.ok) throw new Error(`git ls-remote failed: ${ls.err}`);
    const pushDone = Boolean(fl.doc.steps.push && fl.doc.steps.push.status === 'done');
    if (!resuming || !fl.target) fl.doc.pinned = { targetSha: head.out, originTipAtStart: ls.tip };
    else if (!pushDone) fl.doc.pinned.originTipAtStart = ls.tip;
    fl.save();
    if (ls.tip && ls.tip === fl.target && !pushDone) {
      emit(`push-flow: nothing to push (${t.remote} already at ${sha12(ls.tip)})`);
      throw new End('QUIET', 'quiet', null, { release: ls.tip });
    }
    return { verdict: 'pinned', detail: `${sha12(ls.tip)}..${sha12(fl.target)}` };
  }
  const pub = fl.refs.public_remote;
  const mergeBranch = fl.refs.merge_branch;
  const relBranch = fl.refs.release_branch;
  const ls = fl.git(['ls-remote', pub, `refs/heads/${mergeBranch}`, `refs/heads/${relBranch}`], undefined, 90_000);
  if (!ls.ok) throw new Error(`git ls-remote ${pub} failed: ${ls.err}`);
  const tips = {};
  for (const line of ls.out.split(/\r?\n/)) {
    const [sha, ref] = line.split(/\s+/);
    if (sha && ref) tips[ref] = sha;
  }
  const M = tips[`refs/heads/${mergeBranch}`];
  const R = tips[`refs/heads/${relBranch}`];
  if (!M || !R) throw new Error(`public ${!M ? mergeBranch : relBranch} branch not found on ${pub}`);
  const pushDone = Boolean(fl.doc.steps.promote && fl.doc.steps.promote.status === 'done');
  if (!resuming || !fl.target) fl.doc.pinned = { targetSha: M, originTipAtStart: R };
  fl.save();
  if (!resuming && M === R) throw new End('QUIET', 'quiet', null, { release: R });
  if (!pushDone) {
    const f = fl.git(['fetch', pub, `refs/heads/${mergeBranch}`, `refs/heads/${relBranch}`], undefined, 100_000);
    if (!f.ok) throw new Error(`git fetch ${pub} failed: ${f.err}`);
    const anc = fl.git(['merge-base', '--is-ancestor', fl.relTip, fl.target]);
    if (!anc.ok) throw new End('STOPPED', 'major', 'main-not-ancestor');
  }
  // gh readiness (O17): `gh auth status --active`, exit 0 = ready
  const gh = await fl.run(seamCmd(process.env.PA_PUSH_FLOW_GH_CMD, [fl.flowCfg.gh_bin || 'gh'], ['auth', 'status', '--active']), { capMs: 60_000 });
  if (gh.code !== 0) throw new End('DEFERRED', 'minor', 'gh-unavailable');
  // publisher key
  const pc = fl.flowCfg.publisher_clone;
  const key = pc ? fl.git(['-C', pc, 'ls-remote', 'public', 'HEAD'], undefined, 90_000) : { ok: false };
  if (!key.ok) throw new End('STOPPED', 'major', 'publisher-key');
  return { verdict: 'pinned', detail: `${sha12(R)}..${sha12(M)}` };
}

/** Tools that must run under the BUILT env. Returns the failing tool names. */
function probeFlowTools(env, python) {
  const q2 = (p) => (/\s/.test(p) ? `"${p}"` : p);
  const probes = [['node', 'node -e "0"'], ['git', 'git --version'], ['npm', 'npm --version'],
    ['python', `${q2(python)} --version`]];
  return probes.filter(([, c]) => !probeOk(c, env)).map(([n]) => n);
}

async function stepEnv(fl) {
  fl.env = fl.buildEnv();
  const bad = probeFlowTools(fl.env, fl.python);
  if (bad.length > 0) {
    const fatal = bad[0];
    throw new Stop('crashed',
      `⚠️ push: flow crashed at env — ${fatal} not runnable under the built environment (write ${fl.s.paHome}/push-flow-env.json from an interactive session; see plans/2026-11-23-push-flow-durable-SPEC.md §8.2)`,
      `${fatal} not runnable`);
  }
  if (fl.degenerate) {
    fl.ghOk = probeOk(seamCmd(process.env.PA_PUSH_FLOW_GH_CMD, ['gh'], ['--version']), fl.env);
    return { verdict: fl.ghOk ? 'ok' : 'gh-missing' };
  }
  return { verdict: 'ok' };
}

async function stepPower(fl) {
  const seam = process.env.PA_PUSH_FLOW_POWER_CMD;
  if (!seam && process.platform !== 'darwin') return { verdict: 'skipped' };
  const r = await fl.run(seam || 'pmset -g ps', { capMs: fl.cap('power') });
  if (!r.output.includes("Now drawing from 'AC Power'")) throw new End('DEFERRED', 'minor', 'not-on-ac-power');
  if (process.platform === 'darwin' && existsSync('/usr/bin/caffeinate')) {
    try {
      const c = spawn('/usr/bin/caffeinate', ['-i', '-s', '-w', String(process.pid)], { detached: true, stdio: 'ignore' });
      c.on('error', () => { /* best effort */ });
      c.unref();
    } catch { /* best effort */ }
  }
  return { verdict: 'ac' };
}

async function stepDisk(fl) {
  const floor = fl.s.caps.diskFloorGb ?? fl.flowCfg.disk_floor_gb ?? 8;
  let freeGb = Infinity;
  const seam = Number.parseFloat(process.env.PA_FLOW_DISK_FREE_GB || '');
  if (Number.isFinite(seam)) freeGb = seam;
  else {
    let p = fl.s.paHome;
    while (p && !existsSync(p)) { const up = dirname(p); if (up === p) break; p = up; }
    try { const st = statfsSync(p); freeGb = (st.bavail * st.bsize) / 1024 ** 3; } catch { /* unknown ⇒ pass */ }
  }
  if (freeGb < floor) {
    if (fl.degenerate) {
      throw new End('STOPPED', 'major', 'disk-floor', {
        marker: `⚠️ push: disk critically low on space (${freeGb.toFixed(1)}GB) — gate skipped, needs cleanup before a reliable verdict is possible.`,
      });
    }
    throw new End('STOPPED', 'major', 'disk-floor', { detail: `free ${freeGb.toFixed(1)} GiB, floor ${floor} GiB`, alarm: `disk below ${floor} GiB on ${fl.machine}` });
  }
  return { verdict: `${freeGb.toFixed(1)}GB free` };
}

async function stepLock(fl) {
  const r = await fl.pa(['flow', 'lock', 'acquire', '--holder', fl.holder, '--pid', String(process.pid), '--wait-sec', '840'],
    { capMs: fl.cap('lock') });
  if (r.code === 9) throw new End('DEFERRED', 'minor', 'lock-busy');
  if (r.code !== 0) throw new Error(`pa flow lock acquire failed (exit ${r.code}): ${oneLine(r.output).slice(-200)}`);
  fl.lockHeld = true;
  return { verdict: 'acquired' };
}

const normPath = (p) => resolve(p).replace(/\\/g, '/').toLowerCase();

function worktreeIsReady(fl, wt, sha) {
  return existsSync(join(wt, '.git')) && fl.git(['-C', wt, 'rev-parse', 'HEAD']).out === sha && worktreeClean(fl, wt);
}

/** No MODIFIED/STAGED tracked files (untracked build outputs are expected). A
 *  gate over a dirty tree validates bytes that are not the pinned commit. */
function worktreeClean(fl, wt) {
  const st = fl.git(['-C', wt, 'status', '--porcelain', '--untracked-files=no']);
  return st.ok && st.out === '';
}

function removeWorktree(fl, wt) {
  fl.git(['worktree', 'remove', '--force', '--force', wt]);
  if (existsSync(wt)) { try { rmSync(wt, { recursive: true, force: true }); } catch { /* ignore */ } }
  fl.git(['worktree', 'prune']);
}

function addWorktree(fl, wt, sha, reuse) {
  mkdirSync(fl.s.wtRoot, { recursive: true });
  const list = fl.git(['worktree', 'list', '--porcelain']);
  const registered = list.ok && list.out.split(/\r?\n/).some((l) => l.startsWith('worktree ') && normPath(l.slice(9)) === normPath(wt));
  if (registered && reuse && fl.git(['-C', wt, 'checkout', '-f', '--detach', sha]).ok) return 'reused';
  if (registered || existsSync(wt)) removeWorktree(fl, wt);
  const r = fl.git(['worktree', 'add', '--detach', wt, sha]);
  if (!r.ok) throw new Error(`git worktree add failed: ${r.err}`);
  return 'created';
}

async function stepWorktree(fl) {
  const wt = fl.s.wt;
  if (!fl.degenerate) {
    const f = fl.git(['fetch', fl.refs.public_remote, `refs/heads/${fl.refs.merge_branch}`], undefined, 280_000);
    if (!f.ok) throw new Error(`git fetch failed: ${f.err}`);
  }
  const how = addWorktree(fl, wt, fl.target, Boolean(fl.doc.steps.worktree) && fl.doc.steps.worktree.key === fl.target);
  fl.releaseWtMade = true;
  const head = fl.git(['-C', wt, 'rev-parse', 'HEAD']);
  if (head.out !== fl.target) throw new Error(`worktree HEAD ${sha12(head.out)} != pinned ${sha12(fl.target)}`);
  if (!worktreeClean(fl, wt)) throw new Error(`worktree ${wt} has modified tracked files at ${sha12(fl.target)}`);
  return { key: fl.target, verdict: how };
}

async function stepInstall(fl) {
  const wt = fl.s.wt;
  const h = fl.git(['hash-object', 'pa/package-lock.json', 'projects/voice-inbox/package-lock.json'], wt);
  const hashes = h.out.split(/\r?\n/).filter(Boolean);
  if (!h.ok || hashes.length !== 2) throw new Error(`lockfile hash failed: ${h.err}`);
  const key = `${hashes[0]}:${hashes[1]}`;
  const modulesOk = existsSync(join(wt, 'pa', 'node_modules')) && existsSync(join(wt, 'projects', 'voice-inbox', 'node_modules'));
  const prior = fl.doc.steps.install;
  if (modulesOk && prior && prior.status === 'done' && prior.key === key) return { key, verdict: 'skip-journal' };
  for (const dir of [join(wt, 'pa'), join(wt, 'projects', 'voice-inbox')]) {
    const r = await fl.run('npm ci', { cwd: dir, capMs: fl.cap('install') });
    if (r.code !== 0) throw new Error(`npm ci failed in ${basename(dir)} (exit ${r.code}): ${oneLine(r.output).slice(-200)}`);
  }
  return { key, verdict: 'installed' };
}

/** The files red on `sha`, by name — the fixgate input of build-spec 2.8
 *  ("plus the files red on M by name"). Two fail-open sources: the per-file
 *  gate journal's `failed` entries (<paHome>/gate-journal/<sha>.files.json —
 *  greens are never red; pa/vi test files only) and unittest FAIL/ERROR
 *  module names harvested from the run's gate log (python has no per-file
 *  journal; discover's module name maps to pa/scripts/tests/<module>.py).
 *  An absent/unreadable source contributes nothing — the blast-radius lane
 *  still runs regardless. */
export function redFilesOnSha({ paHome, sha, gateLogPath }) {
  const out = new Set();
  if (paHome && sha) {
    try {
      const doc = JSON.parse(readFileSync(join(paHome, 'gate-journal', `${sha}.files.json`), 'utf8'));
      if (doc && doc.sha === sha && doc.files && typeof doc.files === 'object') {
        for (const [name, rec] of Object.entries(doc.files)) {
          if (rec && rec.status === 'failed' && typeof name === 'string' && name) out.add(name);
        }
      }
    } catch { /* absent/unreadable journal = no per-file names */ }
  }
  if (gateLogPath) {
    try {
      for (const line of readFileSync(gateLogPath, 'utf8').split(/\r?\n/)) {
        const m = /^(?:FAIL|ERROR): \S+ \((\w+)\./.exec(line);
        if (m) out.add(`pa/scripts/tests/${m[1]}.py`);
      }
    } catch { /* no log = no python names */ }
  }
  return [...out];
}

/** One gate run in `wt` on exactly `sha`. Throws GateRed on a real red.
 *  `extraTests` (spec 2.8 fixgate): test-file paths red on the base, passed to
 *  the gate as PA_GATE_EXTRA_TESTS for name-level re-runs alongside the lane. */
async function runGateIn(fl, { wt, sha, base = null, full = true, stepName, logSuffix = '', extraTests = [] }) {
  const logPath = join(fl.s.journalDir, `${fl.doc.runId}-gate${logSuffix}.log`);
  fl.doc.artifacts.gateLog = logPath;
  // The gate must validate EXACTLY the pinned sha: verify the worktree HEAD immediately before AND after
  // the gate; any mismatch is terminal (never promotes, never retries into the swapped tree).
  const assertWtPinned = (when) => {
    const head = fl.git(['-C', wt, 'rev-parse', 'HEAD']).out;
    if (head !== sha) {
      throw new Stop('crashed',
        `⚠️ push: flow crashed at gate — worktree HEAD ${sha12(head)} != pinned ${sha12(sha)} ${when} the gate (foreign checkout of ${wt}) — NOT pushed.`,
        'worktree swapped');
    }
  };
  assertWtPinned('before');
  const command = seamCmd(process.env.PA_PUSH_FLOW_GATE_CMD,
    [process.execPath, join(fl.s.repoRoot, 'pa', 'scripts', 'gate-push.mjs')], ['--worktree', wt]);
  const env = { ...fl.env, PA_GATE_SHA: sha, PA_PYTHON: fl.python };
  if (full && !fl.degenerate) env.PA_GATE_FULL = '1';
  if (base) env.PA_GATE_BASE = base;
  if (Array.isArray(extraTests) && extraTests.length > 0) env.PA_GATE_EXTRA_TESTS = JSON.stringify(extraTests);
  const r = await fl.run(command, { cwd: wt, env, capMs: fl.cap(stepName), tee: logPath, relay: true });
  const exits = [...r.output.matchAll(/GATE_EXIT=(\d+)/g)];
  if (exits.length === 0) throw new Error(`gate died without GATE_EXIT (code ${r.code}${r.timedOut ? ', cap' : ''})`);
  assertWtPinned('after');
  const code = Number(exits[exits.length - 1][1]);
  if (code === 0) return { verdict: 'green', detail: logPath };
  const phase = (/^gate: (\S+) (?:FAILED|TIMEOUT)/m.exec(r.output) || [])[1] || 'gate';
  throw new GateRed(code, phase, r.output);
}

async function stepGate(fl) {
  return runGateIn(fl, { wt: fl.s.wt, sha: fl.target, stepName: 'gate' });
}

const gateLine = (red) => `⚠️ push: local ${red.phase} tests failed — NOT pushed. gate exit ${red.code}; see the gate log in the run journal directory.`;
const tailLines = (s, n) => String(s || '').split(/\r?\n/).slice(-n).join('\n');

/** The gate step, re-run once on the same sha when red (the per-file journal re-runs only non-green files). */
async function gateWithRerun(fl) {
  try {
    await runStep(fl, 'gate', () => stepGate(fl));
  } catch (e) {
    if (!(e instanceof GateRed)) throw e;
    emit(`push-flow: gate red (exit ${e.code}, ${e.phase}); re-running once on the same sha`);
    await runStep(fl, 'gate', () => stepGate(fl));
  }
}

async function stepPrivacy(fl, commit = fl.target) {
  if (fl.degenerate) {
    const msg = fl.git(['log', '-1', '--format=%B', fl.target]);
    const dir = join(fl.s.journalDir, `${fl.doc.runId}-privacy`);
    mkdirSync(dir, { recursive: true });
    const msgFile = join(dir, 'message.txt');
    writeFileSync(msgFile, `${msg.out}\n`, 'utf8');
    const script = join(SCRIPT_DIR, 'scan_verdict.py');
    const scanner = IS_WIN ? 'windows' : 'mac';
    const r = await fl.run(cmdLine([fl.python, script, '--repo', fl.s.wt, '--commit', fl.target, '--message-file', msgFile,
      '--scanner', scanner, '--regex-only']), { capMs: fl.cap('privacy') });
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    if (r.code === 0) return { verdict: 'clean' };
    if (r.code === 1) throw new End('STOPPED', 'major', 'privacy-hit', { marker: '⚠️ push: privacy scan found a hit — NOT pushed.' });
    throw new Error(`scan_verdict failed (exit ${r.code})`);
  }
  const r = await fl.pa(['flow', 'privacy-check', '--commit', commit, '--since', fl.relTip], { capMs: fl.cap('privacy') });
  const last = r.output.split(/\r?\n/).filter((l) => l.trim()).pop() || '';
  if (/^FLOW PRIVACY CLEAN/.test(last)) return { verdict: 'clean' };
  if (/^FLOW PRIVACY HIT/.test(last)) throw new End('STOPPED', 'major', 'privacy-hit');
  if (/^FLOW PRIVACY UNEXPLAINED/.test(last)) throw new End('STOPPED', 'major', 'unexplained-public-commit');
  throw new Error(`pa flow privacy-check gave no verdict (exit ${r.code}): ${oneLine(last).slice(0, 200)}`);
}

function repoSlug(fl) {
  if (fl.flowCfg.public_repo && !fl.degenerate) return fl.flowCfg.public_repo;
  const t = degenerateTarget(fl);
  const u = fl.git(['remote', 'get-url', t.remote]).out;
  const m = /github\.com[:/]+([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(u);
  return m ? m[1] : null;
}

/** CI step on `sha`: every run must end success or skipped; a cancelled run is re-run once; no run at all
 *  after ciNoRunMs is red; a billing-blocked run is an information line, never a red. Throws CiRed. */
async function stepCi(fl, sha) {
  const started = Date.now();
  const capMs = fl.cap('ci');
  const slug = repoSlug(fl);
  const unverified = () => {
    const line = `ℹ️ push: CI still running after ${Math.round((Date.now() - started) / 1000)}s — landed ${sha12(sha)}; CI verdict unverified tonight.`;
    emit(line);
    fl.ciLine = line;
    return { verdict: 'unverified' };
  };
  if (fl.degenerate && !fl.ghOk) return unverified();
  const R = slug ? ['-R', slug] : [];
  const gh = (args) => fl.run(seamCmd(process.env.PA_PUSH_FLOW_GH_CMD, [fl.flowCfg.gh_bin || 'gh'], args), { capMs: 60_000 });
  const ok = (c) => ['success', 'skipped', 'neutral'].includes(c);
  const reran = new Set();
  const url = (id) => (slug ? `https://github.com/${slug}/actions/runs/${id}` : `actions run ${id}`);
  while (Date.now() - started < capMs) {
    const l = await gh(['run', 'list', ...R, '--commit', sha, '--limit', '100', '--json', 'name,status,conclusion,databaseId']);
    let rows = null;
    if (l.code === 0) { try { rows = JSON.parse(l.output); } catch { rows = null; } }
    if (!Array.isArray(rows)) {
      if (fl.degenerate) return unverified();
      await sleep(fl.s.caps.ciPollMs);
      continue;
    }
    if (rows.length === 0) {
      if (Date.now() - started >= fl.s.caps.ciNoRunMs) {
        if (fl.degenerate) return unverified();
        throw new CiRed('no CI run appeared', null, sha);
      }
      await sleep(fl.s.caps.ciPollMs);
      continue;
    }
    if (rows.some((x) => x && x.status !== 'completed')) { await sleep(fl.s.caps.ciPollMs); continue; }
    const cancelled = rows.filter((x) => x && x.conclusion === 'cancelled' && !reran.has(x.databaseId));
    if (cancelled.length > 0) {
      for (const c of cancelled) { reran.add(c.databaseId); await gh(['run', 'rerun', String(c.databaseId), ...R]); }
      await sleep(fl.s.caps.ciPollMs);
      continue;
    }
    const failed = rows.filter((x) => x && !ok(x.conclusion));
    if (failed.length === 0) {
      fl.ciLegs = rows.length; fl.ciUrl = url(rows[0].databaseId);
      return { verdict: 'green', detail: `${rows.length} runs` };
    }
    // billing-blocked: every failed run has jobs without steps and a billing annotation
    let billing = 0;
    for (const f of failed) {
      const v = await gh(['run', 'view', String(f.databaseId), ...R, '--json', 'jobs']);
      let jobs = [];
      try { jobs = JSON.parse(v.output).jobs || []; } catch { jobs = []; }
      const bad = jobs.filter((j) => j && !ok(j.conclusion));
      if (bad.length > 0 && bad.every((j) => !Array.isArray(j.steps) || j.steps.length === 0) && slug) {
        for (const j of bad) {
          if (!j.databaseId) continue;
          const a = await gh(['api', `repos/${slug}/check-runs/${j.databaseId}/annotations`, '--jq', '[.[].message] | join("\\n")']);
          if (a.code === 0 && /payments have failed|spending limit|billing/i.test(a.output || '')) { billing++; break; }
        }
      }
    }
    if (billing === failed.length) {
      const line = `ℹ️ push: landed ${sha12(sha)}; CI did not run — GitHub Actions is blocked by account billing (payments failed or spending limit). ${url(failed[0].databaseId)}`;
      emit(line);
      fl.ciLine = line;
      return { verdict: 'billing-blocked' };
    }
    const bad = failed[0];
    throw new CiRed(`${bad.name || 'unknown run'}: ${bad.conclusion || 'failed'}`, url(bad.databaseId), sha);
  }
  if (fl.degenerate) return unverified();
  throw new End('DEFERRED', 'minor', 'ci-timeout');
}

/** Degenerate promote: the plain pinned push of M and the ls-remote read-back. */
async function stepPush(fl) {
  const sha = fl.target;
  const t = degenerateTarget(fl);
  const r = await fl.run(cmdLine(['git', 'push', t.remote, `${sha}:refs/heads/${t.branch}`]), { capMs: fl.cap('promote') });
  if (r.code !== 0) {
    if (/rejected|non-fast-forward|fetch first|diverged/i.test(r.output)) {
      throw new End('STOPPED', 'major', 'main-not-ancestor', { marker: '⚠️ push: rejected — remote has diverged. Needs manual resolution.' });
    }
    throw new Error(`git push failed (exit ${r.code}): ${oneLine(r.output).slice(-200)}`);
  }
  const remote = lsRemoteTip(fl, t.remote, t.branch).tip || '';
  if (remote !== sha) {
    const anc = remote && fl.git(['merge-base', '--is-ancestor', remote, sha]).ok;
    emit(`ℹ️ push: ${t.remote} tip ${sha12(remote)} ${anc ? 'is' : 'is NOT'} an ancestor of the pinned sha`);
    throw new End('STOPPED', 'major', 'main-not-ancestor', {
      marker: `⚠️ push: ls-remote mismatch — ${t.remote} still at ${sha12(remote)} (local ${sha12(sha)}). Push did NOT land.` });
  }
  return { verdict: 'landed' };
}

/** Non-degenerate promote through `pa flow promote`. */
async function stepPromote(fl, to) {
  const r = await fl.pa(['flow', 'promote', '--to', to, '--expect', fl.relTip, '--lock-holder', fl.holder], { capMs: fl.cap('promote') });
  const last = r.output.split(/\r?\n/).filter((l) => l.trim()).pop() || '';
  if (/^FLOW PROMOTE PROMOTED/.test(last)) return { verdict: 'promoted', key: to };
  const m = /^FLOW PROMOTE REFUSED reason=(\S+)/.exec(last);
  if (m) {
    if (m[1] === 'push-rejected') throw new End('DEFERRED', 'minor', 'push-timeout', { detail: 'promote push-rejected' });
    throw new End('STOPPED', 'major', 'main-not-ancestor', { detail: `promote refused: ${m[1]}` });
  }
  throw new Error(`pa flow promote gave no verdict (exit ${r.code}): ${oneLine(last).slice(0, 200)}`);
}

async function stepPullback(fl) {
  const r = await fl.pa(['update', '--from', 'release'], { capMs: fl.cap('pullback') });
  const last = r.output.split(/\r?\n/).filter((l) => /^UPDATE FROM release /.test(l)).pop() || '';
  let state = 'overlap';
  if (/ (DONE|UP-TO-DATE)$/.test(last) && r.code === 0) state = 'done';
  else if (/ CONFLICT$/.test(last)) state = 'conflict';
  fl.pullback = state;
  if (state === 'conflict') {
    await fl.page('Release flow alarm: pullback-conflict',
      `check: pullback\nnight: ${fl.doc.night}\nreason: pullback-conflict\nlog: ${fl.doc.artifacts.gateLog || fl.s.journalDir}`,
      `flow:alarm:pullback-conflict:${fl.doc.night}`);
  }
  return { verdict: state, key: state };
}

// ------------------------------------------------------------- fix loop ----
function fixWtPath(fl, n) { return `${fl.s.wtRoot.replace(/[\\/]+$/, '')}/fix-${n}`; }

async function stepFixWt(fl, n) {
  const wt = fixWtPath(fl, n);
  fl.fixWts.push(wt);
  addWorktree(fl, wt, fl.target, false);
  // The fix never installs: it shares the release worktree's installed modules (spec 2.8 fixgate runs the gate there).
  for (const rel of ['pa', join('projects', 'voice-inbox')]) {
    const src = join(fl.s.wt, rel, 'node_modules');
    const dst = join(wt, rel, 'node_modules');
    if (existsSync(src) && !existsSync(dst)) { try { symlinkSync(src, dst, 'dir'); } catch { /* best effort */ } }
  }
  return { verdict: 'created', detail: wt };
}

const lastLine = (s) => String(s || '').split(/\r?\n/).filter((l) => l.trim()).pop() || '';

async function stepFix(fl, n, failureFile) {
  const wt = fixWtPath(fl, n);
  const r = await fl.pa(['run', 'release-fix', '--', '--worktree', wt, '--failure', failureFile, '--base', fl.relTip, '--head', fl.target],
    { capMs: fl.cap('fix'), cwd: fl.s.repoRoot });
  const last = lastLine(r.output);
  if (r.timedOut) throw new AttemptFail('fixer-timeout');
  if (/^FIX DONE/.test(last)) return { verdict: 'done' };
  if (/^FIX GAVE-UP/.test(last)) throw new AttemptFail('fixer-gave-up');
  if (/usage limit|rate.?limit|quota/i.test(r.output)) throw new End('DEFERRED', 'minor', 'usage-limit');
  throw new End('DEFERRED', 'minor', 'fixer-unavailable', { detail: `release-fix exit ${r.code}` });
}

/** Changed paths of a fix worktree: [{path, status, from}] — the fixer's own .release-fix/ notes excluded. */
function changedPaths(fl, wt) {
  const st = spawnSync('git', ['-C', wt, 'status', '--porcelain', '-z', '--untracked-files=all'], { env: fl.env, encoding: 'utf8', windowsHide: true });
  const toks = String(st.stdout || '').split('\0').filter((x) => x !== '');
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const xy = t.slice(0, 2);
    const path = t.slice(3);
    let from = null;
    if (xy[0] === 'R' || xy[0] === 'C') from = toks[++i];
    if (path.startsWith('.release-fix/') || path.endsWith('node_modules') || path.includes('/node_modules/')) continue;
    const status = xy === '??' || xy[0] === 'A' ? 'A' : (xy.includes('D') ? 'D' : (xy[0] === 'R' ? 'R' : 'M'));
    out.push({ path, status, from });
  }
  return out;
}

async function stepFixCheck(fl, n) {
  const wt = fixWtPath(fl, n);
  const changes = changedPaths(fl, wt);
  if (changes.length === 0) throw new AttemptFail('no-change');
  const pp = await loadDist('protected-paths.js');
  if (!pp || typeof pp.protectedHits !== 'function' || typeof pp.testWeakening !== 'function') {
    throw new Error('protected-paths library not built (pa/dist/src/lib/flow/protected-paths.js)');
  }
  const all = changes.flatMap((c) => (c.from ? [c.path, c.from] : [c.path]));
  const hits = pp.protectedHits(all);
  if (hits.length > 0) throw new End('STOPPED', 'major', 'protected-path', { detail: `fix attempt ${n} touched ${hits.length} protected path(s)` });
  const files = changes.map((c) => {
    const o = { path: c.path, status: c.status };
    if (c.status === 'M' || c.status === 'D') {
      const b = fl.git(['show', `${fl.target}:${c.path}`], wt);
      if (b.ok) o.before = spawnSync('git', ['show', `${fl.target}:${c.path}`], { cwd: wt, env: fl.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout;
    }
    if (c.status === 'M') { try { o.after = readFileSync(join(wt, c.path), 'utf8'); } catch { o.after = ''; } }
    return o;
  });
  const weak = pp.testWeakening(files);
  if (weak.length > 0) throw new AttemptFail(`test-weakening ${weak.map((w) => w.why).join(',')}`);
  fl.fixPaths = changes.map((c) => c.path).concat(changes.filter((c) => c.from).map((c) => c.from));
  return { verdict: 'clean', detail: `${changes.length} path(s)` };
}

async function stepVerify(fl, n, failureFile) {
  const wt = fixWtPath(fl, n);
  const r = await fl.pa(['run', 'release-fix-verify', '--', '--worktree', wt, '--failure', failureFile], { capMs: fl.cap('verify'), cwd: fl.s.repoRoot });
  const last = lastLine(r.output);
  if (/^FIX VERDICT: ACCEPT\s*$/.test(last)) return { verdict: 'accept' };
  if (/^FIX VERDICT: REJECT/.test(last)) throw new AttemptFail(`verifier rejected: ${oneLine(last).slice(0, 160)}`, true);
  if (r.timedOut) throw new AttemptFail('verifier-timeout');
  if (/usage limit|rate.?limit|quota/i.test(r.output)) throw new End('DEFERRED', 'minor', 'usage-limit');
  throw new End('DEFERRED', 'minor', 'fixer-unavailable', { detail: `release-fix-verify exit ${r.code}, no verdict line` });
}

async function stepFixCommit(fl, n) {
  const wt = fixWtPath(fl, n);
  const paths = [...new Set(fl.fixPaths || [])];
  if (paths.length === 0) throw new AttemptFail('no-paths');
  const add = fl.git(['-C', wt, 'add', '-A', '--', ...paths], wt);
  if (!add.ok) throw new Error(`git add failed: ${add.err}`);
  const id = fl.flowCfg.public_identity || {};
  const msg = `Fix the red nightly release check on ${sha12(fl.target)}\n\nAutomated fix attempt ${n} of the nightly release flow.`;
  const c = fl.git(['-c', `user.name=${id.name || 'release-flow'}`, '-c', `user.email=${id.email || 'release-flow@example.invalid'}`,
    '-c', 'commit.gpgsign=false', '-C', wt, 'commit', '--no-verify', '-q', '-m', msg], wt);
  if (!c.ok) throw new Error(`git commit failed: ${c.err}`);
  const F = fl.git(['-C', wt, 'rev-parse', 'HEAD']).out;
  const parents = fl.git(['rev-list', '--parents', '-n', '1', F]).out.split(/\s+/).slice(1);
  if (parents.length !== 1 || parents[0] !== fl.target) throw new AttemptFail('fix-parent-not-merge-tip');
  return { verdict: 'committed', detail: sha12(F), sha: F };
}

async function stepFixGate(fl, n, F) {
  // Spec 2.8 fixgate: blast-radius lane on F (PA_GATE_BASE=M) PLUS the files
  // red on M by name. The names come from M's per-file journal + M's gate log
  // (both still pointed at by the journal doc — this step runs before any
  // other gate sets artifacts.gateLog).
  const extras = redFilesOnSha({
    paHome: fl.s.paHome,
    sha: fl.target,
    gateLogPath: fl.doc.artifacts.gateLog || '',
  });
  if (extras.length) emit(`push-flow: fix gate re-runs ${extras.length} file(s) red on ${sha12(fl.target)}`);
  try {
    return await runGateIn(fl, { wt: fixWtPath(fl, n), sha: F, base: fl.target, full: false, stepName: 'fixgate', logSuffix: `-fix${n}`, extraTests: extras });
  } catch (e) {
    if (e instanceof GateRed) throw new AttemptFail(`fix gate red (${e.phase})`);
    throw e;
  }
}

async function stepFixPublish(fl, n, F) {
  const d = (fl.doc.night || localNight(fl.now())).replace(/-/g, '');
  const msgFile = join(fl.s.journalDir, `${fl.doc.runId}-fix-${n}-message.txt`);
  writeFileSync(msgFile, `Fix the red nightly release check on ${sha12(fl.target)}\n\nAutomated fix attempt ${n} of the nightly release flow.\n`, 'utf8');
  const h = await fl.pa(['flow', 'handover', '--fix', '--commit', F, '--branch', `fix/${d}-${n}`, '--message-file', msgFile], { capMs: 5 * MIN });
  const hl = h.output.split(/\r?\n/);
  const tag = (hl.find((l) => l.startsWith('APPROVAL: ')) || '').slice('APPROVAL: '.length).trim();
  if (!tag || !/^FLOW HANDOVER OK/.test(lastLine(h.output))) {
    throw new End('DEFERRED', 'minor', 'push-timeout', { detail: `fix handover: ${oneLine(lastLine(h.output)).slice(0, 120)}` });
  }
  const p = await fl.pa(['flow', 'publish', '--approval', tag, '--wait-min', '25', '--lock-holder', fl.holder], { capMs: fl.cap('fixpublish') });
  const last = lastLine(p.output);
  if (/^FLOW PUBLISH PUBLISHED/.test(last)) return { verdict: 'published', detail: tag };
  if (/^FLOW PUBLISH QUEUED/.test(last)) throw new End('DEFERRED', 'minor', 'windows-unavailable');
  const m = /^FLOW PUBLISH REFUSED approval=\S+ reason=(\S+)/.exec(last);
  if (m && m[1] === 'privacy') throw new End('STOPPED', 'major', 'privacy-hit');
  throw new End('DEFERRED', 'minor', 'push-timeout', { detail: `fix publish: ${oneLine(last).slice(0, 120)}` });
}

async function fixAttempt(fl, n, failure) {
  const failureFile = join(fl.s.journalDir, `${fl.doc.runId}-failure-${n}.txt`);
  mkdirSync(fl.s.journalDir, { recursive: true });
  writeFileSync(failureFile, `${failure.text}\n`, 'utf8');
  await runStep(fl, `fixwt-${n}`, () => stepFixWt(fl, n));
  await runStep(fl, `fix-${n}`, () => stepFix(fl, n, failureFile));
  await runStep(fl, `fixcheck-${n}`, () => stepFixCheck(fl, n));
  await runStep(fl, `verify-${n}`, () => stepVerify(fl, n, failureFile));
  const c = await runStep(fl, `fixcommit-${n}`, () => stepFixCommit(fl, n));
  const F = c.sha;
  await runStep(fl, `fixgate-${n}`, () => stepFixGate(fl, n, F));
  await runStep(fl, `fixpublish-${n}`, () => stepFixPublish(fl, n, F));
  try {
    await runStep(fl, `fixci-${n}`, () => stepCi(fl, F));
  } catch (e) {
    if (e instanceof CiRed) throw new End('STOPPED', 'major', 'red-after-fixes', { detail: `attempts=${n}; the published fix ${sha12(F)} is red in CI` });
    throw e;
  }
  return F;
}

async function fixLoop(fl, failure) {
  // An admitted attempt must also leave room for the privacy read of the fixed commit before promotion.
  const fixSumMs = Object.keys(FIX_CAPS_MIN).reduce((a, k) => a + fl.s.caps[k], 0) + fl.s.caps.privacy;
  const startNow = fl.now() - (Date.now() - fl.doc.startedAtMs);
  const deadline = nightlyDeadlineMs(startNow, fl.flowCfg.nightly);
  let rejected = fl.doc.fix.rejected || 0;
  let ran = fl.doc.fix.started || 0;
  while (ran < MAX_FIX_ATTEMPTS) {
    if (!admitFixAttempt(fl.now(), deadline, fixSumMs)) {
      emit(`push-flow: no further fix attempt fits before the deadline (attempts=${ran})`);
      break;
    }
    const n = ran + 1;
    fl.doc.fix.started = n;
    fl.save();
    try {
      return await fixAttempt(fl, n, failure);
    } catch (e) {
      if (!(e instanceof AttemptFail)) throw e;
      ran = n;
      if (e.rejected) rejected++;
      fl.doc.fix.rejected = rejected;
      emit(`push-flow: fix attempt ${n} failed (${e.why})`);
      fl.save();
    }
  }
  if (ran >= MAX_FIX_ATTEMPTS && rejected === ran) throw new End('STOPPED', 'major', 'verifier-rejected-all', { detail: `attempts=${ran}` });
  throw new End('STOPPED', 'major', 'red-after-fixes', { detail: `attempts=${ran}` });
}

// ---------------------------------------------------------------- report ---
const RESULT_CLASS = { QUIET: 'quiet', PROMOTED: 'ok', 'FIXED-PROMOTED': 'ok', STOPPED: 'major', DEFERRED: 'minor' };

function terminalLine(o) {
  const r12 = sha12(o.release || '');
  switch (o.result) {
    case 'QUIET': return `RELEASE QUIET release=${r12}`;
    case 'PROMOTED': return `RELEASE PROMOTED release=${r12}..${sha12(o.sha)} pullback=${o.pullback || 'none'}`;
    case 'FIXED-PROMOTED': return `RELEASE FIXED-PROMOTED release=${r12}..${sha12(o.sha)} fix=${sha12(o.sha)} pullback=${o.pullback || 'none'}`;
    case 'STOPPED': return `RELEASE STOPPED reason=${o.reason}`;
    default: return `RELEASE DEFERRED reason=${o.reason}`;
  }
}

async function reportNonDegenerate(fl, o) {
  const night = fl.doc.night;
  const nights = await loadDist('nights.js');
  let prior = null;
  if (nights && typeof nights.readNights === 'function') {
    try {
      const rows = nights.readNights(fl.s.paHome).filter((r) => r.event === 'terminal' && r.runId !== fl.doc.runId);
      prior = rows.length ? rows[rows.length - 1] : null;
    } catch { prior = null; }
  }
  if (nights && typeof nights.appendNight === 'function') {
    try {
      nights.appendNight(fl.s.paHome, {
        v: 1, night, event: 'terminal', at: new Date(fl.now()).toISOString(), runId: fl.doc.runId, result: o.result,
        class: o.cls, reason: o.reason || null, detail: o.detail || null,
      });
    } catch (e) { emit(`push-flow: nights row failed (${oneLine(e.message)})`); }
  }
  const log = fl.doc.artifacts.gateLog || fl.s.journalDir;
  const body = (extra) => `check: nightly release\nnight: ${night}\nreason: ${o.reason}\n${extra ? `${extra}\n` : ''}log: ${log}`;
  if (o.result === 'STOPPED') {
    await fl.page(`Nightly release stopped: ${o.reason}`, body(o.detail), `flow:stopped:${night}`);
    if (o.alarm) await fl.page(`Release flow alarm: ${o.alarm}`, body(o.detail), `flow:alarm:disk:${night}`);
  }
  if (o.result === 'DEFERRED' && prior && prior.class === 'minor') {
    const y = new Date(`${night}T12:00:00`);
    y.setDate(y.getDate() - 1);
    if (prior.night === localNight(y.getTime())) {
      await fl.page(`Nightly release skipped two nights: ${o.reason}`, body(`previous night: ${prior.reason || 'minor'}`), `flow:skipped2:${night}`);
    }
  }
  await fl.pushStatus(`release-done:${o.result}`);
}

/** The finally path: report, release the lock, remove worktrees; the terminal line is printed LAST. */
async function finalizeRun(fl, o) {
  fl.stopStatus();
  if (!fl.degenerate && fl.cfg) {
    try { await reportNonDegenerate(fl, o); } catch (e) { emit(`push-flow: report failed (${oneLine(e.message)})`); }
  }
  if (fl.lockHeld) {
    try { await fl.pa(['flow', 'lock', 'release', '--holder', fl.holder], { capMs: 60_000 }); } catch { /* best effort */ }
    fl.lockHeld = false;
  }
  for (const wt of [...fl.fixWts, ...(fl.releaseWtMade ? [fl.s.wt] : [])]) {
    try { removeWorktree(fl, wt); } catch { /* best effort */ }
  }
  fl.doc.artifacts.terminal = terminalLine(o);
}

async function stepReportDegenerate(fl) {
  const sha = fl.target;
  const subject = fl.git(['log', '-1', '--format=%s', sha]).out;
  const headline = fl.ciLine
    || `✅ push: pushed ${sha12(sha)} ("${subject}"), CI green on all ${fl.ciLegs ?? 0} legs. ${fl.ciUrl || ''}`.trim();
  if (!fl.ciLine) emit(headline);
  const lines = [headline];
  const dirty = fl.git(['status', '--porcelain']).out.split(/\r?\n/).filter(Boolean).length;
  if (dirty > 0) lines.push(`ℹ️ push: ${dirty} uncommitted change(s) in the working tree (not part of this push).`);
  lines.push(...fl.advisories);
  lines.push(`_Ref: s-${randomBytes(6).toString('hex')}_`);
  const bodyPath = join(fl.s.journalDir, `${fl.doc.runId}-report.txt`);
  writeFileSync(bodyPath, `${lines.join('\n')}\n`, 'utf8');
  try {
    const args = ['--subject', `Nightly push landed ${sha12(sha)}`, '--body-file', bodyPath,
      '--dedup-key', 'push-flow-report', '--severity', 'info'];
    const cmd = seamCmd(process.env.PA_PUSH_FLOW_NOTIFY_CMD,
      [process.execPath, join(fl.s.repoRoot, 'pa', 'dist', 'bin', 'pa.js'), 'notify'], args);
    const r = await fl.run(cmd, { capMs: fl.cap('report') });
    if (r.code !== 0) throw new Error(`notify failed (exit ${r.code})`);
  } finally {
    try { rmSync(bodyPath, { force: true }); } catch { /* best effort */ }
  }
  return { verdict: 'card-sent' };
}

// ------------------------------------------------------------------ flow ---
function ciFailureText(e) {
  return `The CI run for ${sha12(e.sha)} ended red: ${e.summary}${e.url ? `\n${e.url}` : ''}`;
}

/** The degenerate flow: today's gated push minus the judge. Returns the terminal outcome. */
async function flowDegenerate(fl, resuming) {
  await runStep(fl, 'precheck', () => stepPrecheck(fl, resuming));
  await runStep(fl, 'env', () => stepEnv(fl));
  await runStep(fl, 'disk', () => stepDisk(fl));
  const pushDone = Boolean(fl.doc.steps.push && fl.doc.steps.push.status === 'done');
  if (!pushDone) {
    await runStep(fl, 'worktree', () => stepWorktree(fl), { skipKey: fl.target, canSkip: () => worktreeIsReady(fl, fl.s.wt, fl.target) });
    await runStep(fl, 'install', () => stepInstall(fl));
    try {
      await gateWithRerun(fl);
    } catch (e) {
      if (e instanceof GateRed) throw new End('STOPPED', 'major', 'red-after-fixes', { marker: gateLine(e), detail: 'attempts=0' });
      throw e;
    }
    await runStep(fl, 'privacy', () => stepPrivacy(fl));
    await runStep(fl, 'push', () => stepPush(fl));
  }
  try {
    await runStep(fl, 'ci', () => stepCi(fl, fl.target));
  } catch (e) {
    if (e instanceof CiRed) {
      throw new End('STOPPED', 'major', 'red-after-fixes', {
        marker: `⚠️ push: pushed ${sha12(e.sha)}, but CI failed — ${e.summary}. ${e.url || ''}`.trim(), detail: 'attempts=0' });
    }
    throw e;
  }
  await runStep(fl, 'report', () => stepReportDegenerate(fl), { nonFatal: true });
  return { result: 'PROMOTED', cls: 'ok', release: fl.relTip, sha: fl.target, pullback: 'none' };
}

/** The non-degenerate release flow. Returns the terminal outcome. */
async function flowRelease(fl, resuming) {
  await runStep(fl, 'precheck', () => stepPrecheck(fl, resuming));
  await runStep(fl, 'env', () => stepEnv(fl));
  await runStep(fl, 'power', () => stepPower(fl));
  await runStep(fl, 'disk', () => stepDisk(fl));
  await runStep(fl, 'lock', () => stepLock(fl));
  fl.startStatus();
  await runStep(fl, 'status', () => ({ verdict: 'set' }));
  const promoteDone = Boolean(fl.doc.steps.promote && fl.doc.steps.promote.status === 'done');
  let finalSha = fl.doc.finalSha || fl.target;
  if (!promoteDone) {
    await runStep(fl, 'worktree', () => stepWorktree(fl), { skipKey: fl.target, canSkip: () => worktreeIsReady(fl, fl.s.wt, fl.target) });
    await runStep(fl, 'install', () => stepInstall(fl));
    let failure = null;
    try {
      await gateWithRerun(fl);
    } catch (e) {
      if (!(e instanceof GateRed)) throw e;
      failure = { kind: 'gate', text: `The full gate is red on ${sha12(fl.target)} (phase ${e.phase}, exit ${e.code}). Last gate output:\n${tailLines(e.output, 200)}` };
    }
    if (!failure) {
      await runStep(fl, 'privacy', () => stepPrivacy(fl));
      try {
        await runStep(fl, 'ci', () => stepCi(fl, fl.target));
      } catch (e) {
        if (!(e instanceof CiRed)) throw e;
        failure = { kind: 'ci', text: ciFailureText(e) };
      }
    }
    if (failure) {
      finalSha = await fixLoop(fl, failure);
      fl.doc.finalSha = finalSha;
      fl.save();
      // The one privacy read gates every move to main (operator decision 2026-12-10), a repaired night
      // included: a red gate never reached the base privacy step, and a red CI read the pre-fix commit only.
      await runStep(fl, 'fixprivacy', () => stepPrivacy(fl, finalSha));
    }
    await runStep(fl, 'promote', () => stepPromote(fl, finalSha));
  }
  const pb = await runStep(fl, 'pullback', () => stepPullback(fl), { nonFatal: true });
  const pullback = fl.pullback || (pb && pb.key) || 'overlap';
  const fixed = finalSha !== fl.target;
  return { result: fixed ? 'FIXED-PROMOTED' : 'PROMOTED', cls: 'ok', release: fl.relTip, sha: finalSha, pullback };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseFlowArgs(argv);
  if (args.printCaps) { process.stdout.write(`${JSON.stringify(printCaps())}\n`); return; }
  if (args.flow !== 'release') { emit(`push-flow: unsupported flow ${args.flow} (the runner drives the release flow only)`); return; }
  const seams = resolveSeams(process.env, args);
  const lock = singleFlight(seams.lockPath, seams.lockMaxAgeMs);
  if (!lock.acquired) {
    if (lock.pid !== null) emit(`single-flight: run already active (pid ${lock.pid})`);
    return;
  }
  let fl = null;
  let outcome = null;
  try {
    let doc = null;
    let resuming = false;
    if (args.resume) {
      doc = loadJournal(args.resume);
      const resumable = ['running', 'judgment', 'rerun'];
      if (args.replay) resumable.push('failed', 'crashed');
      if (doc && !resumable.includes(doc.status)) {
        emit(`push-flow: journal ${doc.runId} already ${doc.status}; nothing to resume`);
        return;
      }
      if (doc && doc.pid !== process.pid && pidAlive(doc.pid) && Date.now() - (doc.heartbeatAtMs || 0) < FRESH_HEARTBEAT_MS) {
        return; // double-spawn guard: another live runner owns it — silent
      }
      resuming = Boolean(doc);
    }
    const path = resuming ? args.resume : null;
    if (!doc) doc = newJournalDoc();
    fl = new Flow(seams, doc, path || join(seams.journalDir, `${doc.runId}.json`));
    doc.status = 'running'; doc.pid = process.pid; doc.heartbeatAtMs = Date.now();
    doc.attempts = doc.attempts || {}; doc.steps = doc.steps || {};
    doc.artifacts = doc.artifacts || { gateLog: null };
    doc.fix = doc.fix || { started: 0, rejected: 0 };
    doc.night = doc.night || localNight(fl.now());
    fl.env = fl.buildEnv(); // usable by config + precheck git; the `env` step re-builds + probes
    fl.save();
    fl.startHeartbeat();
    if (resuming) emit(`push-flow: resuming ${doc.runId} (pinned ${sha12(doc.pinned.targetSha)})`);
    try {
      await loadConfig(fl);
      doc.mode = fl.degenerate ? 'degenerate' : 'release';
      fl.save();
      outcome = fl.degenerate ? await flowDegenerate(fl, resuming) : await flowRelease(fl, resuming);
    } catch (e) {
      if (e instanceof End) {
        outcome = { result: e.result, cls: e.cls, reason: e.reason, detail: e.detail, alarm: e.alarm, release: e.release || fl.relTip, marker: e.marker };
        if (e.marker) emit(e.marker);
      } else { throw e; }
    }
    if (outcome) {
      outcome.cls = RESULT_CLASS[outcome.result] || outcome.cls;
      await finalizeRun(fl, outcome);
      fl.terminal(outcome.result === 'STOPPED' ? 'failed' : 'succeeded');
      emit(terminalLine(outcome));
    }
  } catch (e) {
    if (fl && e instanceof Stop) {
      if (e.marker) emit(e.marker);
      try { await finalizeRun(fl, { result: 'STOPPED', cls: 'major', reason: 'crashed', detail: e.lastError }); } catch { /* best effort */ }
      fl.terminal(e.status, e.lastError);
    } else {
      const msg = oneLine(e && e.message);
      emit(`⚠️ push: flow crashed at ${fl ? fl.currentStep : 'startup'} — ${msg}`);
      if (fl) {
        try { await finalizeRun(fl, { result: 'STOPPED', cls: 'major', reason: 'crashed', detail: msg }); } catch { /* best effort */ }
        try { fl.terminal('crashed', msg); } catch { /* best effort */ }
      }
    }
  } finally {
    if (fl) { fl.stopHeartbeat(); fl.stopStatus(); }
    releaseLock(seams.lockPath);
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url
      || pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url;
  } catch { return false; }
}

if (invokedDirectly()) {
  main().then(() => process.exit(0), (e) => { console.error(e); process.exit(0); });
}
