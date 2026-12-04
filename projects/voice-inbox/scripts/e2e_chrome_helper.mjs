// Shared harness for the live-pane real-Chrome E2Es
// (screencast_scroll_e2e.test.mjs, screencast_drag_e2e.test.mjs).
//
// Owns ONLY: finding the Chrome binary, picking a per-run CDP port, spawning
// Chrome with a temp profile, the tiny CDP WebSocket client, the io adapter
// the bridge's injectOneCommand expects, http listen helpers, orphan reaping
// and reaping the browser by PID. Importing it never starts anything —
// pure exports.
//
// Zombie-hardening contract (wp-chrome-hardening, 2026-10-25):
//   * every run uses a FRESH ephemeral port (env pin is debug-only) so a
//     zombie can never poison the next run's bind;
//   * before the suite connects, <profile>/DevToolsActivePort must name OUR
//     port — connecting to a foreign browser is a hard fail;
//   * stale test-profile chromes are reaped at startup (age-guarded);
//   * the spawned Chrome dies with the parent: exit/SIGINT/SIGTERM/
//     uncaughtException all funnel into the same reaper;
//   * cleanup() removes the mkdtemp profile and is idempotent.
//
// The operator's real Chrome on port 9222 is never touched: reaping only
// ever targets captured PIDs and chrome processes whose --user-data-dir is
// a mkdtemp dir under os.tmpdir() with a known test prefix.

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createServer as createNetServer } from 'node:net';

export const CHROME_CANDIDATES = [
  process.env.PA_CHROME,
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Users/user/.cache/puppeteer/chrome/win64-150.0.7871.24/chrome-win64/chrome.exe',
];

// Temp-profile prefixes this harness creates (mkdtempSync appends random
// chars). The orphan sweeper only ever matches these — never a bare
// 'chrome.exe' name, never a path outside os.tmpdir().
export const STALE_PROFILE_PREFIXES = ['wp-scroll-chrome-', 'wp-drag-chrome-', 'test-chrome-'];

export function findChrome() {
  for (const c of CHROME_CANDIDATES) {
    if (c && existsSync(c)) return c;
  }
  return null;
}

// --- a tiny CDP client ------------------------------------------------------

export class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1000;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method) this.events.push(msg);
    });
  }

  static async connect(url, timeoutMs = 15000) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP socket timeout')), timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP socket error')); }, { once: true });
    });
    return new Cdp(ws);
  }

  send(method, params = {}, timeoutMs = 5000, id = null) {
    const msgId = id === null ? ++this.nextId : id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(msgId);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(msgId, {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id: msgId, method, params }));
    });
  }

  close() {
    try { this.ws.close(); } catch { /* already gone */ }
  }
}

export async function fetchJson(url, timeoutMs = 15000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return res.json();
}

// --- per-run CDP port ---------------------------------------------------------

// Picks a port that was free an instant ago: bind :0, read the assigned port,
// close. A collision afterwards is still possible in principle — that is what
// the DevToolsActivePort assertion is for. Env pinning stays available for
// debugging via the caller (PA_SCROLL_E2E_CDP_PORT / PA_DRAG_E2E_CDP_PORT).
export function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// Fails fast if something is ALREADY answering the CDP port — a zombie from a
// crashed earlier run would otherwise be driven instead of our own Chrome.
export async function ensurePortFree(port, timeoutMs = 1500) {
  try {
    const targets = await fetchJson(`http://127.0.0.1:${port}/json`, timeoutMs);
    throw new Error(
      `CDP port ${port} already serves ${Array.isArray(targets) ? targets.length : '?'} targets — ` +
        'a stale Chrome is squatting it; kill it by PID after verifying its command line'
    );
  } catch (e) {
    if (e && e.message && e.message.includes('already serves')) throw e;
    // connection refused / timeout = port is free, as expected
  }
}

// Polls /json until a target matching `predicate` appears.
export async function waitForCdpTarget(port, predicate, timeoutMs = 20000) {
  const start = Date.now();
  for (;;) {
    try {
      const targets = await fetchJson(`http://127.0.0.1:${port}/json`, 5000);
      const hit = targets.find(predicate);
      if (hit) return hit;
    } catch { /* not up yet */ }
    if (Date.now() - start > timeoutMs) throw new Error('CDP target never appeared');
    await new Promise((r) => setTimeout(r, 150));
  }
}

// Polls an arbitrary async condition (used for beacon-driven waits: the
// cross-origin frame reports its own state, the parent cannot read it).
export async function waitFor(cond, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    try {
      if (await cond()) return;
    } catch { /* keep polling */ }
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// --- process enumeration -----------------------------------------------------

// ONE snapshot of every chrome.exe pid + command line, capped at `timeoutMs`.
// Returns [] on any failure — the sweeps must degrade, never hang a suite.
function chromeProcesses(timeoutMs = 20000) {
  return new Promise((resolve) => {
    const script =
      `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" ` +
      `| Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`;
    let child;
    try {
      child = spawn('powershell', ['-NoProfile', '-Command', script], { windowsHide: true });
    } catch {
      return resolve([]);
    }
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      resolve([]);
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.on('exit', () => {
      clearTimeout(timer);
      try {
        const v = JSON.parse(out.trim() || '[]');
        resolve((Array.isArray(v) ? v : [v]).filter((r) => r && r.ProcessId));
      } catch {
        resolve([]);
      }
    });
    child.on('error', () => { clearTimeout(timer); resolve([]); });
  });
}

// Extracts the --user-data-dir value from a command line. Handles the
// `--user-data-dir=<path>` and quoted `--user-data-dir "<path>"` spellings.
function userDataDirOf(commandLine) {
  if (!commandLine) return null;
  let m = commandLine.match(/--user-data-dir[ =]"([^"]+)"/);
  if (m) return m[1];
  m = commandLine.match(/--user-data-dir[ =](\S+)/);
  return m ? m[1] : null;
}

const normDir = (p) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

// Every chrome.exe whose --user-data-dir sits under os.tmpdir() with one of
// the STALE_PROFILE_PREFIXES. Map: profileDir -> Set(pid).
async function testChromePidsByProfile(prefixes = STALE_PROFILE_PREFIXES, timeoutMs = 20000) {
  const byProfile = new Map();
  const tmpPrefix = normDir(tmpdir()) + '\\';
  for (const proc of await chromeProcesses(timeoutMs)) {
    const dir = userDataDirOf(proc.CommandLine);
    if (!dir) continue;
    const norm = normDir(dir);
    if (!norm.startsWith(tmpPrefix)) continue;
    const base = basename(norm);
    if (!prefixes.some((pfx) => base.startsWith(pfx))) continue;
    if (!byProfile.has(dir)) byProfile.set(dir, new Set());
    byProfile.get(dir).add(proc.ProcessId);
  }
  return byProfile;
}

// --- orphan reaping at startup -------------------------------------------------

// Sweeps leftovers from PREVIOUS crashed runs before this run spawns anything.
// Two targets:
//   1. live chrome.exe processes carrying a stale test profile (killed by PID);
//   2. stale test profile directories with no process (removed).
// `maxAgeMs` guards a CONCURRENTLY RUNNING sibling test from being reaped:
// only chromes/profiles older than it count as orphans. Pass 0 to reap all.
// Returns { killed: number[], removedProfiles: string[] } — callers should log it.
export async function reapStaleTestChromes({ maxAgeMs = 10 * 60 * 1000, prefixes = STALE_PROFILE_PREFIXES } = {}) {
  const killed = [];
  const removedProfiles = [];
  const now = Date.now();
  const claimed = new Set();

  const byProfile = await testChromePidsByProfile(prefixes);
  for (const [dir, pids] of byProfile) {
    claimed.add(normDir(dir));
    let age = Infinity;
    try { age = now - statSync(dir).birthtimeMs; } catch { /* unreadable => treat as stale */ }
    if (age < maxAgeMs) continue; // a plausibly-live sibling — hands off
    for (const pid of pids) {
      await killPidTree(pid);
      killed.push(pid);
    }
  }

  // Profile dirs with no surviving chrome — same age guard, then rm.
  let entries = [];
  try { entries = readdirSync(tmpdir()); } catch { /* tmp unreadable */ }
  for (const name of entries) {
    if (!prefixes.some((pfx) => name.startsWith(pfx))) continue;
    const dir = join(tmpdir(), name);
    if (claimed.has(normDir(dir))) continue; // already handled above (kills done, rm below)
    let age = Infinity;
    try { age = now - statSync(dir).birthtimeMs; } catch { /* treat as stale */ }
    if (age < maxAgeMs) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
      removedProfiles.push(dir);
    } catch { /* best effort */ }
  }
  // Profiles we just killed out of: remove them too.
  for (const [dir, pids] of byProfile) {
    if (killed.length && [...pids].some((p) => killed.includes(p))) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
        removedProfiles.push(dir);
      } catch { /* best effort */ }
    }
  }
  return { killed, removedProfiles };
}

// --- Chrome -----------------------------------------------------------------

// headless=new is the default: the 2026-10-23 verify run showed a headed
// window placed off-screen gets occlusion-throttled and Page.navigate stalls;
// headless removes the whole window-occlusion class while keeping the real
// input pipeline (Input.dispatchMouseEvent hit-tests into OOPIFs the same).
export async function startChrome({ port, profilePrefix, width = 1000, height = 800, extraArgs = [] }) {
  const chromePath = findChrome();
  if (!chromePath) throw new Error('no Chrome binary found');
  const profile = mkdtempSync(join(tmpdir(), profilePrefix));
  const proc = spawn(
    chromePath,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--headless=new',
      `--window-size=${width},${height}`,
      // Chrome re-executes itself when spawned elevated and the pid spawn()
      // returns becomes a corpse (the 2026-10-25 zombie mechanism). With this
      // flag the captured pid IS the real browser; harmless when not elevated.
      '--do-not-de-elevate',
      // kill-orphaned profiles must not come back as "restore pages" UI
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
      // defense-in-depth against any backgrounding throttle that remains
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
      ...extraArgs,
      'about:blank',
    ],
    { windowsHide: true, stdio: 'ignore' }
  );
  const chrome = { proc, profile, chromePath, cleaned: false };
  installExitGuard(chrome);
  return chrome;
}

// The pid LISTENING on a TCP port, or null. netstat -ano is one cheap call;
// used to prove the browser answering the CDP port is ours.
function cdpListenerPid(port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true });
    } catch {
      return resolve(null);
    }
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      resolve(null);
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.on('exit', () => {
      clearTimeout(timer);
      const suffix = `:${port}`;
      for (const line of out.split(/\r?\n/)) {
        if (!/LISTENING/i.test(line)) continue;
        const cols = line.trim().split(/\s+/);
        // TCP  <local>  <foreign>  LISTENING  <pid> — local may be v4 or
        // bracketed v6 ([::1]:port); endsWith matches either.
        if (cols.length >= 5 && cols[1] && cols[1].endsWith(suffix)) {
          const pid = Number(cols[cols.length - 1]);
          return resolve(Number.isFinite(pid) ? pid : null);
        }
      }
      resolve(null);
    });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
  });
}

// The --user-data-dir of a specific pid, or null when the pid is not a
// chrome.exe we can attribute (foreign listener, race, non-chrome process).
async function profileDirOfPid(pid) {
  for (const proc of await chromeProcesses()) {
    if (proc.ProcessId === pid) return userDataDirOf(proc.CommandLine);
  }
  return null;
}

// Prove the browser answering `port` is OUR chrome before ever connecting.
// Two pieces of evidence, in order of strength on this Chrome version:
//   1. LISTENER OWNERSHIP (primary): the pid listening on the port must be a
//      chrome.exe whose --user-data-dir is exactly our temp profile. The
//      unique profile path is inherited by every child of our spawn, so it
//      is the one membership marker a foreign browser cannot share.
//   2. DevToolsActivePort (secondary): Chrome <profile>/DevToolsActivePort
//      names the bound port — but Chrome 154+ no longer writes the file at
//      all (verified 2026-10-25 on 154.0.8037.93, headed and headless), so
//      it is checked only when present, and a WRONG value still fails.
// A KNOWN-foreign listener fails immediately (an exclusive bind means our
// chrome could never have taken the port); an un-attributable listener is
// polled until timeout because our chrome's command line may only just have
// become visible to WMI. On failure we kill our spawned pid + every chrome
// carrying our profile, then throw naming the squatted port — the suite
// never drives a foreign browser.
export async function assertChromeIsOurs(chrome, port, timeoutMs = 15000) {
  const file = join(chrome.profile, 'DevToolsActivePort');
  const ours = normDir(chrome.profile);
  const start = Date.now();
  for (;;) {
    let filePort = null;
    try { filePort = readFileSync(file, 'utf8').split(/\r?\n/, 1)[0].trim(); } catch { /* not written */ }
    if (filePort !== null && filePort !== String(port)) {
      await killChromeByProfile(chrome);
      throw new Error(
        `Chrome on CDP port ${port} is NOT ours — ${file} names port ${filePort}; ` +
          'refusing to connect (killed our spawned pid + profile pids)'
      );
    }

    const ownerPid = await cdpListenerPid(port);
    if (ownerPid !== null) {
      const ownerDir = await profileDirOfPid(ownerPid);
      if (ownerDir && normDir(ownerDir) === ours) return; // the listener is ours
      if (ownerDir) {
        await killChromeByProfile(chrome);
        throw new Error(
          `Chrome on CDP port ${port} is NOT ours — listener pid ${ownerPid} ` +
            `uses --user-data-dir ${ownerDir}; a foreign browser is squatting the port ` +
            '(killed our spawned pid + profile pids, refusing to connect)'
        );
      }
      // unattributable listener (non-chrome, or cmdline not yet visible) — poll
    }
    if (Date.now() - start > timeoutMs) {
      await killChromeByProfile(chrome);
      throw new Error(
        `no chrome carrying our profile ever bound CDP port ${port} — ` +
          'refusing to connect (killed our spawned pid + profile pids)'
      );
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

export function killTree(pid) {
  return killPidTree(pid);
}

function killPidTree(pid) {
  return new Promise((resolve) => {
    try {
      const p = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      p.on('exit', () => resolve());
      p.on('error', () => resolve());
    } catch {
      resolve();
    }
  });
}

// Chrome re-executes itself when spawned from an elevated parent
// (--do-not-de-elevate above prevents it, but stay belt-and-suspenders): the
// pid spawn() returns may exit at once and the REAL browser is an orphan —
// killing the captured pid reaps nothing. The only reliable membership
// marker is the unique --user-data-dir in the command line (every child
// inherits it), so after the pid kill we enumerate chrome processes by
// profile path and kill each tree by PID.
// Every chrome.exe pid whose --user-data-dir is EXACTLY this profile (the
// prefix filter that guards the startup sweep must not apply here).
async function chromePidsForProfile(profile, timeoutMs = 20000) {
  const norm = normDir(profile);
  const pids = new Set();
  for (const proc of await chromeProcesses(timeoutMs)) {
    const dir = userDataDirOf(proc.CommandLine);
    if (dir && normDir(dir) === norm) pids.add(proc.ProcessId);
  }
  return [...pids];
}

async function waitForPortDead(port, timeoutMs = 8000) {
  const start = Date.now();
  for (;;) {
    try {
      await fetchJson(`http://127.0.0.1:${port}/json`, 1000);
    } catch {
      return; // nothing answers — fully reaped
    }
    if (Date.now() - start > timeoutMs) return;
    await new Promise((r) => setTimeout(r, 150));
  }
}

// Kills the captured pid AND every chrome.exe still carrying this chrome's
// profile — used by the foreign-port refusal and the exit reaper.
export async function killChromeByProfile(chrome) {
  if (!chrome) return;
  if (chrome.proc && chrome.proc.pid) await killPidTree(chrome.proc.pid);
  const pids = await chromePidsForProfile(chrome.profile);
  for (const pid of pids) await killPidTree(pid);
}

// Kill a Chrome spawned by startChrome: captured pid first, then every
// chrome.exe still carrying this test's temp profile in its command line —
// re-enumerating after each kill round because a dying parent can still be
// spawning children — then wait for the port to go quiet.
export async function stopChrome(chrome, port) {
  if (!chrome) return;
  await killChromeByProfile(chrome);
  for (let round = 0; round < 3; round++) {
    const stragglers = await chromePidsForProfile(chrome.profile);
    if (!stragglers.length) break;
    for (const pid of stragglers) await killPidTree(pid);
    await new Promise((r) => setTimeout(r, 400));
  }
  await waitForPortDead(port);
}

// Idempotent full teardown: mark, kill the browser, remove the temp profile.
// Safe to call from after() AND the exit handler — second call is a no-op.
export async function cleanupChrome(chrome, port) {
  if (!chrome || chrome.cleaned) return;
  chrome.cleaned = true;
  await stopChrome(chrome, port);
  try {
    rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  } catch { /* best effort */ }
}

// --- die-with-parent ----------------------------------------------------------

// Everything below is SYNCHRONOUS-ONLY. Verified on this machine
// (2026-10-25): a detached async spawn inside process.on('exit') may never
// create the process — the event loop is already torn down — while
// spawnSync and sync fs calls DO run. So the whole reaper is sync:
// profile-matching pids via one bounded spawnSync powershell snapshot,
// taskkill via spawnSync, profile removal via rmSync (its retry loop gives
// dying chrome time to release locks).
function chromePidsForProfileSync(profile, timeoutMs = 15000) {
  try {
    const script =
      `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" ` +
      `| Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`;
    const r = spawnSync('powershell', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    const v = JSON.parse((r.stdout || '').trim() || '[]');
    const rows = Array.isArray(v) ? v : [v];
    const norm = normDir(profile);
    const pids = [];
    for (const p of rows) {
      const dir = userDataDirOf(p && p.CommandLine);
      if (dir && normDir(dir) === norm && p.ProcessId) pids.push(p.ProcessId);
    }
    return pids;
  } catch {
    return [];
  }
}

function reapChromeSync(chrome, why) {
  if (!chrome || chrome.cleaned) return;
  chrome.cleaned = true; // stops after()'s async path doubling the work
  const pids = new Set();
  if (chrome.proc && chrome.proc.pid) pids.add(chrome.proc.pid);
  for (const p of chromePidsForProfileSync(chrome.profile)) pids.add(p);
  for (const pid of pids) {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 10000,
      });
    } catch { /* best effort */ }
  }
  try {
    process.stderr.write(`[e2e-chrome] reaped chrome pid(s) ${[...pids].join(',') || 'none'} via ${why}\n`);
  } catch { /* ignore */ }
  try {
    rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 400 });
  } catch { /* best effort */ }
}

const guardedChromes = new Set();
let guardInstalled = false;

// Wires a startChrome() result to die with the parent: process exit, SIGINT,
// SIGTERM and uncaught exceptions all funnel to the same synchronous reaper.
// Registered automatically by startChrome — callers never invoke this.
export function installExitGuard(chrome) {
  guardedChromes.add(chrome);
  if (guardInstalled) return;
  guardInstalled = true;
  const reapAll = (why) => {
    for (const c of guardedChromes) reapChromeSync(c, why);
  };
  process.on('exit', () => reapAll('process exit'));
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      reapAll(sig);
      process.exit(sig === 'SIGINT' ? 130 : 143);
    });
  }
  process.on('uncaughtException', (err) => {
    try { process.stderr.write(`[e2e-chrome] uncaughtException: ${err && err.stack || err}\n`); } catch { /* ignore */ }
    reapAll('uncaughtException');
    process.exit(1);
  });
}

// --- http -------------------------------------------------------------------

// '::' listens on BOTH loopback families (v6 + v4-mapped on Windows), so a
// document fetched as http://localhost:<port>/ reaches the server whether
// Chrome resolves localhost to ::1 or 127.0.0.1.
export function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

// --- the io adapter injectOneCommand expects --------------------------------

// io.send(msg) fires and forgets; io.awaitResponse(msg, ms) sends the SAME
// wire message (with the bridge-minted id) and resolves on its response —
// the bridge hands out ids sequentially, so the Cdp.send id argument must be
// the message's own id.
export function makeIo(cdp) {
  return {
    send: (m) => cdp.ws.send(JSON.stringify(m)),
    awaitResponse: (m, timeoutMs) =>
      cdp.send(m.method, m.params, timeoutMs === undefined ? 10000 : timeoutMs, m.id),
  };
}
