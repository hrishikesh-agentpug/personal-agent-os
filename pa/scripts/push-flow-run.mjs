#!/usr/bin/env node
/**
 * push-flow-run.mjs — the deterministic nightly push flow (pdur wave, 2026-11-23).
 *
 * Spec: plans/2026-11-23-push-flow-durable-SPEC.md (§4 is the single source for
 * the journal, step table, marker lines, env construction and single-flight).
 * Standalone ESM, no pa/src imports, NOT compiled (no rebuild needed).
 *
 * The happy path touches zero LLM tokens. An LLM wakes ONLY as the `judge`
 * step's resume-mode `pa run push` child on a real gate red. The runner never
 * holds skill-exclusive:git-workflow and never writes the cadence state file
 * (the push-cadence.mjs wrapper is its sole writer). Exit code is ALWAYS 0.
 *
 * TEST-ONLY env seams (never set in production) — spec §4.3:
 *   PA_PUSH_FLOW_RESUME / --resume <path>  journal to resume
 *   PA_PUSH_FLOW_JOURNAL                   runner -> judge child: journal path
 *   PA_PUSH_FLOW_REPO, _JOURNAL_DIR, _WT_ROOT, _ENV_PIN, _SINGLE_FLIGHT,
 *   PA_PUSH_FLOW_NOTIFY_CMD / _PA_CMD / _GATE_CMD / _GH_CMD (shell strings,
 *   argv appended), PA_PUSH_FLOW_CAPS (JSON {step: ms}; test-only extra keys
 *   backoffMs, ciPollMs, diskFloorGb), PA_PUSH_FLOW_HEARTBEAT_MS,
 *   PA_PUSH_FLOW_LOCK_MAX_AGE_MS.
 */
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync,
  statfsSync, writeFileSync, writeSync, appendFileSync, realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
const DISK_FLOOR_GB = 3;
const LOCK_MAX_AGE_DEFAULT_MS = 6 * 3600 * 1000;
const FRESH_HEARTBEAT_MS = 600_000;

const MIN = 60_000;
export const STEP_CAPS = {
  precheck: MIN, env: MIN, disk: 30_000, 'drift-range': 20 * MIN, 'drift-live': 20 * MIN,
  worktree: 10 * MIN, install: 30 * MIN, gate: 240 * MIN, judge: 90 * MIN, refresh: 15 * MIN,
  push: 30 * MIN, ci: 45 * MIN, report: 2 * MIN,
};
const RETRIES = { 'drift-range': 2, 'drift-live': 2, worktree: 2, install: 2, gate: 1, refresh: 1, report: 1 };
/** Resume-kill cap: extra interrupted entries a step may accrue (journal attempts persist across
 *  resumes) beyond its in-process retry budget before the flow gives up. Env PA_PUSH_FLOW_RESUME_KILL_CAP
 *  (positive int; junk => 3). push/ci/report are exempt: they run in seconds and a landed push must never
 *  be turned into a failure by the cap. */
const RESUME_KILL_CAP = Number.parseInt(process.env.PA_PUSH_FLOW_RESUME_KILL_CAP || '', 10) > 0
  ? Number.parseInt(process.env.PA_PUSH_FLOW_RESUME_KILL_CAP, 10) : 3;
const RESUME_CAP_EXEMPT = new Set(['push', 'ci', 'report']);

/** Control-flow signal: the flow ends with this terminal status. */
class Stop extends Error {
  constructor(status, marker, lastError = null) {
    super(marker || status);
    this.status = status; this.marker = marker; this.lastError = lastError;
  }
}
/** A real (non-transient) gate red. */
class GateRed extends Error {
  constructor(code, phase) { super(`gate red (exit ${code}, phase ${phase})`); this.code = code; this.phase = phase; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (line) => { process.stdout.write(`${line}\n`); };
const sha12 = (s) => String(s || '').slice(0, 12);
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------- seams ----
export function parseFlowArgs(argv, env = process.env) {
  const args = { resume: env.PA_PUSH_FLOW_RESUME || null, replay: Boolean(env.PA_PUSH_FLOW_REPLAY) };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--resume') args.resume = argv[++i] || null;
    else if (argv[i] === '--replay') {
      args.replay = true;
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) args.resume = argv[++i];
    }
  }
  return args;
}

function readCaps(env = process.env) {
  const caps = { ...STEP_CAPS, backoffMs: 60_000, ciPollMs: 30_000, diskFloorGb: DISK_FLOOR_GB };
  try {
    const o = JSON.parse(env.PA_PUSH_FLOW_CAPS || '{}');
    for (const [k, v] of Object.entries(o)) if (typeof v === 'number' && v > 0) caps[k] = v;
  } catch { /* junk ⇒ production caps */ }
  return caps;
}

export function resolveSeams(env = process.env) {
  const paHome = env.PA_HOME || join(homedir(), '.pa');
  const wtRoot = env.PA_PUSH_FLOW_WT_ROOT || 'C:/wt';
  const maxAge = Number.parseInt(env.PA_PUSH_FLOW_LOCK_MAX_AGE_MS || '', 10);
  return {
    paHome,
    repoRoot: env.PA_PUSH_FLOW_REPO || resolve(SCRIPT_DIR, '..', '..'),
    journalDir: env.PA_PUSH_FLOW_JOURNAL_DIR || join(paHome, 'push-flow-journal'),
    wtRoot,
    wt: `${wtRoot.replace(/[\\/]+$/, '')}/gate-push`,
    pinPath: env.PA_PUSH_FLOW_ENV_PIN || join(paHome, 'push-flow-env.json'),
    lockPath: env.PA_PUSH_FLOW_SINGLE_FLIGHT || join(paHome, 'push-flow-single-flight.lock'),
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

/** Tools that must run under the BUILT env. Returns the failing tool names. */
export function probeTools(env) {
  const probes = [['node', 'node -e "0"'], ['git', 'git --version'], ['npm', 'npm --version'],
    ['python', 'python --version'], ['gh', 'gh --version']];
  return probes.filter(([, c]) => !probeOk(c, env)).map(([n]) => n);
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
    pinned: { targetSha: null, originTipAtStart: null }, rerunUsed: false, attempts: {}, steps: {},
    ask: null, artifacts: { gateLog: null, judgeLog: null }, lastError: null,
  };
}

export function writeJournal(path, doc) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2));
  try { rmSync(path, { force: true }); } catch { /* best effort */ }
  renameSync(tmp, path);
}

class Flow {
  constructor(seams, doc, path) {
    this.s = seams; this.doc = doc; this.path = path;
    this.env = null; this.ghOk = true; this.advisories = []; this.currentStep = 'startup';
    this.hb = null;
  }
  save() { writeJournal(this.path, this.doc); }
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
  cap(name) { return this.s.caps[name]; }
  git(args, cwd = this.s.repoRoot, timeout = 120_000) {
    const r = spawnSync('git', args, { cwd, env: this.env, encoding: 'utf8', windowsHide: true, timeout });
    return { ok: !r.error && r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim(), status: r.status };
  }
  paCmd(args) {
    return seamCmd(process.env.PA_PUSH_FLOW_PA_CMD, [process.execPath, join(this.s.repoRoot, 'pa', 'dist', 'bin', 'pa.js')], args);
  }
  run(command, opts) { return runCmd(command, { cwd: this.s.repoRoot, env: this.env, ...opts }); }
}

/** One step with attempts bookkeeping, retries and journal transitions. */
async function runStep(fl, name, fn, { skipKey, canSkip, fail, nonFatal = false } = {}) {
  fl.currentStep = name;
  const retries = RETRIES[name] || 0;
  if (skipKey !== undefined) {
    const prior = fl.doc.steps[name];
    if (prior && prior.status === 'done' && prior.key === skipKey && (!canSkip || canSkip())) {
      prior.detail = 'skipped on resume (key match)';
      fl.save();
      return prior;
    }
  }
  const prevAttempts = fl.doc.attempts[name] || 0;
  if (!RESUME_CAP_EXEMPT.has(name) && prevAttempts >= retries + 1 + RESUME_KILL_CAP) {
    const line = `⚠️ push: local gate run gave up — the ${name} step was interrupted ${prevAttempts} times (the machine kept killing it); nothing was pushed tonight.`;
    throw new Stop('failed', line, `resume-kill cap: ${name} attempts ${prevAttempts}`);
  }
  let lastErr = null;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    fl.doc.attempts[name] = (fl.doc.attempts[name] || 0) + 1;
    fl.save();
    try {
      const r = (await fn()) || {};
      fl.setStep(name, { key: r.key ?? null, verdict: r.verdict ?? null, detail: r.detail ?? null });
      return r;
    } catch (e) {
      if (e instanceof Stop || e instanceof GateRed) {
        if (e instanceof GateRed) {
          fl.setStep(name, { status: 'failed', verdict: 'red', detail: e.message });
        }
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
async function stepPrecheck(fl, resuming) {
  const head = fl.git(['rev-parse', 'HEAD']);
  if (!head.ok || !head.out) throw new Error(`git rev-parse HEAD failed: ${head.err}`);
  const ls = fl.git(['ls-remote', 'origin', 'refs/heads/main']);
  if (!ls.ok) throw new Error(`git ls-remote failed: ${ls.err}`);
  const remote = ls.out.split(/\s+/)[0] || null;
  const pushDone = Boolean(fl.doc.steps.push && fl.doc.steps.push.status === 'done');
  if (!resuming || !fl.target) fl.doc.pinned = { targetSha: head.out, originTipAtStart: remote };
  else if (!pushDone) fl.doc.pinned.originTipAtStart = remote;
  fl.save();
  if (remote && remote === fl.target && !pushDone) {
    emit(`push-flow: nothing to push (origin already at ${sha12(remote)})`);
    throw new Stop('nothing-to-push', null);
  }
  return { verdict: 'pinned', detail: `${sha12(remote)}..${sha12(fl.target)}` };
}

async function stepEnv(fl) {
  fl.env = buildChildEnv(process.env, fl.s.pinPath);
  const bad = probeTools(fl.env);
  const fatal = bad.find((t) => t !== 'gh');
  if (fatal) {
    throw new Stop('crashed',
      `⚠️ push: flow crashed at env — ${fatal} not runnable under the built environment (write ${fl.s.paHome}/push-flow-env.json from an interactive session; see plans/2026-11-23-push-flow-durable-SPEC.md §8.2)`,
      `${fatal} not runnable`);
  }
  fl.ghOk = !bad.includes('gh');
  return { verdict: fl.ghOk ? 'ok' : 'gh-missing' };
}

async function stepDisk(fl) {
  let p = fl.s.wtRoot;
  while (p && !existsSync(p)) { const up = dirname(p); if (up === p) break; p = up; }
  let freeGb = Infinity;
  try { const st = statfsSync(p); freeGb = (st.bavail * st.bsize) / 1024 ** 3; } catch { /* unknown ⇒ pass */ }
  if (freeGb < fl.s.caps.diskFloorGb) {
    throw new Stop('failed',
      `⚠️ push: C: critically low on space (${freeGb.toFixed(1)}GB) — gate skipped, needs cleanup (stale C:/wt/* worktrees, C:/wt/tmp sweep) before a reliable verdict is possible.`,
      'disk');
  }
  return { verdict: `${freeGb.toFixed(1)}GB free` };
}

const reconcileErr = (out) => (/pa reconcile:\s*(.*)/.exec(out) || [])[1] || oneLine(out).slice(-300);

async function stepDriftRange(fl) {
  const r = await fl.run(fl.paCmd(['reconcile', '--check', '--range', 'origin/main', '--max-commits', '50']),
    { capMs: fl.cap('drift-range') });
  if (r.code === 0) return { key: `${fl.doc.pinned.originTipAtStart}..${fl.target}`, verdict: 'PASS' };
  if (/pushed file\(s\) reverted to pre-range history/.test(r.output)) {
    process.stdout.write(r.output.endsWith('\n') ? r.output : `${r.output}\n`);
    throw new Stop('failed', '⚠️ push: drift gate failed — NOT pushed.', 'drift-range FAIL');
  }
  throw new Error(reconcileErr(r.output));
}

async function stepDriftLive(fl) {
  const r = await fl.run(fl.paCmd(['reconcile', '--check']), { capMs: fl.cap('drift-live') });
  if (r.code === 0) return { verdict: 'clean' };
  if (/file\(s\) reverted to an ancestor of HEAD/.test(r.output)) {
    for (const m of r.output.matchAll(/^\s+(\S.*?)\s+\(matches (\w+);/gm)) {
      fl.advisories.push(`ℹ️ push: drift advisory — ${m[1]} (matches ${sha12(m[2])}) looks reverted in the live tree. Not blocking; owning session follows up with pa reconcile --merge/--restore.`);
    }
    return { verdict: 'advisory', detail: `${fl.advisories.length} finding(s)` };
  }
  throw new Error(reconcileErr(r.output));
}

const normPath = (p) => resolve(p).replace(/\\/g, '/').toLowerCase();

function worktreeReady(fl) {
  const wt = fl.s.wt;
  return existsSync(join(wt, '.git')) && fl.git(['-C', wt, 'rev-parse', 'HEAD']).out === fl.target
    && worktreeClean(fl);
}

/** No MODIFIED/STAGED tracked files (untracked build outputs are expected). A
 *  gate over a dirty tree validates bytes that are not the pinned commit. */
function worktreeClean(fl) {
  const st = fl.git(['-C', fl.s.wt, 'status', '--porcelain', '--untracked-files=no']);
  return st.ok && st.out === '';
}

async function stepWorktree(fl) {
  const wt = fl.s.wt;
  mkdirSync(fl.s.wtRoot, { recursive: true });
  const list = fl.git(['worktree', 'list', '--porcelain']);
  const registered = list.ok && list.out.split(/\r?\n/).some((l) => l.startsWith('worktree ') && normPath(l.slice(9)) === normPath(wt));
  const add = () => {
    const r = fl.git(['worktree', 'add', '--detach', wt, fl.target]);
    if (!r.ok) throw new Error(`git worktree add failed: ${r.err}`);
  };
  if (registered) {
    // (w1) reuse; (w3) checkout failure ⇒ remove -f -f + fresh add
    if (!fl.git(['-C', wt, 'checkout', '-f', '--detach', fl.target]).ok) {
      fl.git(['worktree', 'remove', '-f', '-f', wt]);
      try { rmSync(wt, { recursive: true, force: true }); } catch { /* ignore */ }
      fl.git(['worktree', 'prune']);
      add();
    }
  } else {
    if (existsSync(wt)) { // (w2) unregistered leftovers
      rmSync(wt, { recursive: true, force: true });
      fl.git(['worktree', 'prune']);
    }
    add();
  }
  const head = fl.git(['-C', wt, 'rev-parse', 'HEAD']);
  if (head.out !== fl.target) throw new Error(`worktree HEAD ${sha12(head.out)} != pinned ${sha12(fl.target)}`);
  if (!worktreeClean(fl)) throw new Error(`worktree ${wt} has modified tracked files at ${sha12(fl.target)}`);
  return { key: fl.target, verdict: registered ? 'reused' : 'created' };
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
  if (modulesOk) {
    let store = null;
    try { store = readFileSync(`${fl.s.wtRoot.replace(/[\\/]+$/, '')}/gate-push.lock-hashes.json`, 'utf8'); } catch { /* none */ }
    if (store === `${hashes.join(' ')} `) return { key, verdict: 'lock-skip' };
  }
  for (const dir of [join(wt, 'pa'), join(wt, 'projects', 'voice-inbox')]) {
    const r = await fl.run('npm ci', { cwd: dir, capMs: fl.cap('install') });
    if (r.code !== 0) throw new Error(`npm ci failed in ${basename(dir)} (exit ${r.code}): ${oneLine(r.output).slice(-200)}`);
  }
  return { key, verdict: 'installed' };
}

async function stepGate(fl) {
  const logPath = join(fl.s.journalDir, `${fl.doc.runId}-gate.log`);
  fl.doc.artifacts.gateLog = logPath;
  // Verifier pass 2: the gate must validate EXACTLY the pinned sha. C:/wt/gate-push
  // is a well-known path other sessions (and the legacy push skill, which deletes
  // and recreates it) can touch — a foreign checkout/recreate mid-gate would make a
  // GREEN verdict describe a different tree than the one we then push. Verify the
  // worktree HEAD immediately before AND after the gate; any mismatch is terminal
  // (never pushes, never retries into the swapped tree).
  const assertWtPinned = (when) => {
    const head = fl.git(['-C', fl.s.wt, 'rev-parse', 'HEAD']).out;
    if (head !== fl.target) {
      throw new Stop('crashed',
        `⚠️ push: flow crashed at gate — worktree HEAD ${sha12(head)} != pinned ${sha12(fl.target)} ${when} the gate (foreign checkout of ${fl.s.wt}) — NOT pushed.`,
        'worktree swapped');
    }
  };
  assertWtPinned('before');
  const command = seamCmd(process.env.PA_PUSH_FLOW_GATE_CMD,
    [process.execPath, join(fl.s.repoRoot, 'pa', 'scripts', 'gate-push.mjs')], ['--worktree', fl.s.wt]);
  const r = await fl.run(command, { cwd: fl.s.wt, capMs: fl.cap('gate'), tee: logPath, relay: true });
  const exits = [...r.output.matchAll(/GATE_EXIT=(\d+)/g)];
  if (exits.length === 0) throw new Error(`gate died without GATE_EXIT (code ${r.code}${r.timedOut ? ', cap' : ''})`);
  assertWtPinned('after');
  const code = Number(exits[exits.length - 1][1]);
  if (code === 0) return { verdict: 'green', detail: logPath };
  const phase = (/^gate: (\S+) (?:FAILED|TIMEOUT)/m.exec(r.output) || [])[1] || 'gate';
  throw new GateRed(code, phase);
}

const gateLine = (red) => `⚠️ push: local ${red.phase} tests failed — NOT pushed. gate exit ${red.code}; see the gate log in the run journal directory.`;

function redStop(fl, red) {
  const a = fl.doc.ask;
  if (a && a.to) {
    return new Stop('failed',
      `⚠️ push: asked ${a.to} to fix ${a.paths} gate path(s) (deadline ${a.deadline}); the gate re-run still failed — NOT pushed. ${red.phase} exit ${red.code}.`,
      'gate red after rerun');
  }
  return new Stop('failed', gateLine(red), 'gate red');
}

async function stepJudge(fl, red) {
  fl.currentStep = 'judge';
  if ((fl.doc.attempts.judge || 0) > 0) throw new Stop('failed', gateLine(red), 'judge never auto-retried');
  fl.doc.status = 'judgment';
  fl.doc.attempts.judge = 1;
  const logPath = join(fl.s.journalDir, `${fl.doc.runId}-judge.log`);
  fl.doc.artifacts.judgeLog = logPath;
  fl.save();
  const command = fl.paCmd(['run', 'push']);
  const env = { ...fl.env, PA_PUSH_FLOW_JOURNAL: fl.path };
  const r = await runCmd(command, { cwd: fl.s.repoRoot, env, capMs: fl.cap('judge'), tee: logPath, relay: true });
  for (const line of r.output.split(/\r?\n/)) {
    if (line.startsWith('ASK-SENT: ')) { try { fl.doc.ask = JSON.parse(line.slice(10)); } catch { /* ignore */ } }
  }
  fl.setStep('judge', { verdict: r.timedOut ? 'cap' : `exit ${r.code}`, detail: logPath });
  const head = fl.git(['rev-parse', 'HEAD']).out;
  if (head && head !== fl.target) {
    fl.doc.rerunUsed = true;
    fl.doc.pinned.targetSha = head;
    fl.doc.status = 'rerun';
    fl.save();
    return 'rerun';
  }
  const relayed = /⚠️ push:|Skipped:/.test(r.output);
  throw new Stop('failed', relayed ? null : gateLine(red), 'judge made no change');
}

async function stepRefresh(fl) {
  const r = await fl.run('npm run build', { cwd: join(fl.s.repoRoot, 'pa'), capMs: fl.cap('refresh') });
  if (r.code !== 0) throw new Error(`pa build failed (exit ${r.code})`);
  return { verdict: 'built' };
}

async function stepPush(fl) {
  const sha = fl.target;
  const r = await fl.run(cmdLine(['git', 'push', 'origin', `${sha}:refs/heads/main`]), { capMs: fl.cap('push') });
  if (r.code !== 0) {
    if (/rejected|non-fast-forward|fetch first|diverged/i.test(r.output)) {
      throw new Stop('failed', '⚠️ push: rejected — remote has diverged. Needs manual resolution.', 'diverged');
    }
    throw new Error(`git push failed (exit ${r.code}): ${oneLine(r.output).slice(-200)}`);
  }
  const ls = fl.git(['ls-remote', 'origin', 'refs/heads/main']);
  const remote = ls.out.split(/\s+/)[0] || '';
  if (remote !== sha) {
    const anc = remote && fl.git(['merge-base', '--is-ancestor', remote, sha]).ok;
    emit(`ℹ️ push: origin tip ${sha12(remote)} ${anc ? 'is' : 'is NOT'} an ancestor of the pinned sha`);
    throw new Stop('failed', `⚠️ push: ls-remote mismatch — origin still at ${sha12(remote)} (local ${sha12(sha)}). Push did NOT land.`, 'not-landed');
  }
  return { verdict: 'landed' };
}

function repoSlug(fl) {
  const u = fl.git(['remote', 'get-url', 'origin']).out;
  const m = /github\.com[:/]+([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(u);
  return m ? m[1] : null;
}

async function stepCi(fl) {
  const sha = fl.target;
  const started = Date.now();
  const capMs = fl.cap('ci');
  const unverified = () => {
    const line = `ℹ️ push: CI still running after ${Math.round((Date.now() - started) / 1000)}s — landed ${sha12(sha)}; CI verdict unverified tonight.`;
    emit(line);
    fl.ciLine = line;
    return { verdict: 'unverified' };
  };
  if (!fl.ghOk) return unverified();
  const gh = (args) => fl.run(seamCmd(process.env.PA_PUSH_FLOW_GH_CMD, ['gh'], args), { capMs: 60_000 });
  const isSuccessLike = (c) => ['success', 'skipped', 'neutral'].includes(c);
  const seenRunIds = new Map();
  while (Date.now() - started < capMs) {
    // --commit is the literal "every run for this sha" filter: several workflows can
    // share one sha (a conditional PII scan + CI), and the first row is not the verdict.
    const l = await gh(['run', 'list', '--commit', sha, '--limit', '100', '--json', 'headSha,databaseId,status,conclusion,workflowName']);
    if (l.code !== 0) return unverified();
    let rows = [];
    try { rows = JSON.parse(l.output); } catch { return unverified(); }
    const hits = Array.isArray(rows) ? rows.filter((x) => x && x.headSha === sha) : [];
    for (const h of hits) if (h.databaseId) seenRunIds.set(h.databaseId, h.workflowName || null);
    if (seenRunIds.size === 0) {
      await sleep(fl.s.caps.ciPollMs);
      continue;
    }
    const views = [];
    let anyIncomplete = false;
    for (const [runId, workflowName] of seenRunIds) {
      const v = await gh(['run', 'view', String(runId), '--json', 'status,conclusion,jobs']);
      if (v.code !== 0) return unverified();
      let d = null;
      try { d = JSON.parse(v.output); } catch { return unverified(); }
      if (!d || d.status !== 'completed') {
        anyIncomplete = true;
        break;
      }
      const slug = repoSlug(fl);
      const url = slug ? `https://github.com/${slug}/actions/runs/${runId}` : `actions run ${runId}`;
      views.push({
        runId,
        workflowName,
        d,
        jobs: Array.isArray(d.jobs) ? d.jobs : [],
        url,
      });
    }
    if (anyIncomplete) {
      await sleep(fl.s.caps.ciPollMs);
      continue;
    }
    const failedRuns = [];
    for (const item of views) {
      const runFailed = !isSuccessLike(item.d.conclusion)
        || item.jobs.some((j) => j && !isSuccessLike(j.conclusion));
      if (runFailed) failedRuns.push(item);
    }
    if (failedRuns.length === 0) {
      // A sha whose every run so far is skipped has no CI verdict yet (the real workflow
      // may register a poll later) — keep waiting; the cap degrades to "unverified", never green.
      const substantive = views.filter((item) => item.d.conclusion !== 'skipped');
      if (substantive.length === 0) {
        await sleep(fl.s.caps.ciPollMs);
        continue;
      }
      let totalLegs = 0;
      for (const item of substantive) totalLegs += item.jobs.length;
      fl.ciLegs = totalLegs;
      fl.ciUrl = substantive[0].url;
      return { verdict: 'green', detail: `${totalLegs} legs` };
    }
    let billingRun = null;
    const nonBillingFailedRuns = [];
    for (const item of failedRuns) {
      const failedJobs = item.jobs.filter((j) => j && !isSuccessLike(j.conclusion));
      let isBilling = false;
      if (failedJobs.length > 0 && failedJobs.every((j) => !Array.isArray(j.steps) || j.steps.length === 0)) {
        for (const j of failedJobs) {
          if (!j.databaseId) continue;
          const a = await gh(['api', `repos/{owner}/{repo}/check-runs/${j.databaseId}/annotations`,
            '--jq', '[.[].message] | join("\\n")']);
          if (a.code === 0 && /payments have failed|spending limit|billing/i.test(a.output || '')) {
            isBilling = true;
            break;
          }
        }
      }
      if (isBilling) {
        if (!billingRun) billingRun = item;
      } else {
        nonBillingFailedRuns.push(item);
      }
    }
    if (billingRun && nonBillingFailedRuns.length === 0) {
      const line = `ℹ️ push: landed ${sha12(sha)}; CI did not run — GitHub Actions is blocked by account billing (payments failed or spending limit). ${billingRun.url}`;
      emit(line);
      fl.ciLine = line;
      return { verdict: 'billing-blocked' };
    }
    const badRun = nonBillingFailedRuns[0] || failedRuns[0];
    const bad = badRun.jobs.find((j) => j && !isSuccessLike(j.conclusion)) || {};
    const step = (bad.steps || []).find((s) => s && !isSuccessLike(s.conclusion));
    const brief = step ? step.name : (bad.conclusion || badRun.d.conclusion || 'failed');
    throw new Stop('failed', `⚠️ push: pushed ${sha12(sha)}, but CI failed — ${bad.name || badRun.workflowName || 'unknown leg'}: ${brief}. ${badRun.url}`, 'ci failed');
  }
  return unverified();
}

async function stepReport(fl) {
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
async function flow(fl, resuming) {
  await runStep(fl, 'precheck', () => stepPrecheck(fl, resuming));
  await runStep(fl, 'env', () => stepEnv(fl));
  await runStep(fl, 'disk', () => stepDisk(fl));
  const pushDone = Boolean(fl.doc.steps.push && fl.doc.steps.push.status === 'done');
  if (!pushDone) {
    for (;;) {
      await runStep(fl, 'drift-range', () => stepDriftRange(fl), {
        skipKey: `${fl.doc.pinned.originTipAtStart}..${fl.target}`,
        fail: (m) => new Stop('failed', `⚠️ push: drift scan itself failed — ${m} — NOT pushed.`, m),
      });
      await runStep(fl, 'drift-live', () => stepDriftLive(fl), {
        fail: (m) => new Stop('failed', `⚠️ push: drift WARN scan itself failed — ${m} — NOT pushed.`, m),
      });
      await runStep(fl, 'worktree', () => stepWorktree(fl), { skipKey: fl.target, canSkip: () => worktreeReady(fl) });
      await runStep(fl, 'install', () => stepInstall(fl));
      try {
        await runStep(fl, 'gate', () => stepGate(fl));
        break;
      } catch (e) {
        if (!(e instanceof GateRed)) throw e;
        if (fl.doc.rerunUsed) throw redStop(fl, e);
        await stepJudge(fl, e); // returns 'rerun' (re-pinned) or throws a terminal Stop
      }
    }
    await runStep(fl, 'refresh', () => stepRefresh(fl), { nonFatal: true });
    await runStep(fl, 'push', () => stepPush(fl));
  }
  await runStep(fl, 'ci', () => stepCi(fl));
  await runStep(fl, 'report', () => stepReport(fl), { nonFatal: true });
  fl.terminal('succeeded');
}

export async function main(argv = process.argv.slice(2)) {
  const seams = resolveSeams();
  const args = parseFlowArgs(argv);
  const lock = singleFlight(seams.lockPath, seams.lockMaxAgeMs);
  if (!lock.acquired) {
    if (lock.pid !== null) emit(`single-flight: run already active (pid ${lock.pid})`);
    return;
  }
  let fl = null;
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
    doc.artifacts = doc.artifacts || { gateLog: null, judgeLog: null };
    fl.env = buildChildEnv(process.env, seams.pinPath); // usable by precheck git; `env` step re-builds + probes
    fl.save();
    fl.startHeartbeat();
    if (resuming) emit(`push-flow: resuming ${doc.runId} (pinned ${sha12(doc.pinned.targetSha)})`);
    await flow(fl, resuming);
  } catch (e) {
    if (fl && e instanceof Stop) {
      if (e.marker) emit(e.marker);
      fl.terminal(e.status, e.lastError);
    } else {
      const msg = oneLine(e && e.message);
      emit(`⚠️ push: flow crashed at ${fl ? fl.currentStep : 'startup'} — ${msg}`);
      if (fl) { try { fl.terminal('crashed', msg); } catch { /* best effort */ } }
    }
  } finally {
    if (fl) fl.stopHeartbeat();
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
