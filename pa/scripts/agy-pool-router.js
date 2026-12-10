#!/usr/bin/env node
/**
 * agy pool router — ONE pa worker, TWO quota pools.
 *
 * Antigravity serves two model families with SEPARATE allowances: the Gemini
 * models and the Claude/GPT ("3p") models. They used to be two pa workers
 * (agy, agyc) purely because of that split, which meant the router could not
 * see that "agy is out of quota" often still had a full claude/gpt allowance.
 * Since 2026-10-26 they are one worker and this wrapper owns the split:
 *
 *   - the pinned `--model` decides the pool (gemini-* → gemini, else 3p);
 *   - a pool that just answered RESOURCE_EXHAUSTED is marked dead for 15
 *     minutes in `<PA_HOME>/agy-model-health.json`;
 *   - a pool's fallback default comes from the LIVE roster in
 *     `<PA_HOME>/model-catalog.json`, never a hardcoded name — a family the
 *     CLI no longer offers is UNUSABLE, not a fallback target (2026-12-04
 *     incident: the hardcoded `claude-sonnet-4-6` had been retired, so every
 *     spent-gemini dispatch swapped to it and died on "invalid model
 *     selection" — a plain crash pa never classified as a quota wall, so no
 *     cooldown was ever recorded and the same dead dispatch replayed forever);
 *   - if the pinned pool is dead and the other one is alive, the model is
 *     swapped BEFORE the attempt (never waste a dispatch on a known-dead pool);
 *   - when NO pool can answer, the router reports the provider quota wall
 *     (`RESOURCE_EXHAUSTED` + `QUOTA_EXHAUSTED` retry delay) instead of
 *     spawning a doomed attempt, so pa benches the worker until its reset;
 *   - an instant quota failure falls back ONCE to the other pool's default,
 *     so pa sees a normal successful turn instead of a dead worker.
 *
 * Mirrors `opencode-free-models.js`: argv passthrough, health json under
 * PA_HOME, instant-fail detection, verbatim replay, bounded attempts.
 *
 * The shim (<shim-dir>\agy.cmd) is OPERATOR-OWNED and is treated as a
 * black box: it owns env, token refresh and the AGY_TEE_OUT tee branch.
 *
 * Attempt 1 is BUFFERED so pa never sees the losing attempt's quota text: a
 * heartbeat line keeps pa's first-output deadline and idle timer satisfied
 * while it runs, and the winner's bytes are replayed verbatim.
 */
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const COOLDOWN_DEFAULT_MS = 15 * 60 * 1000;
// Retry delay pa caps at 1440 min (rate-limits-gemini Rule 4): a longer reset
// is re-proven by the next dispatch, which is the point — never a guessed
// window, always the provider's own reset.
const MAX_BENCH_MS = 1440 * 60 * 1000;
// The shim's location is deployment-specific: AGY_SHIM_PATH (env or config)
// names the operator-owned shim; PATH lookup is the fallback and runs ONLY
// when the configured location has no file.
function resolveShim() {
  const configured = process.env.AGY_SHIM_PATH;
  if (configured && fs.existsSync(configured)) return configured;
  return process.platform === 'win32' ? 'agy.cmd' : 'agy';
}
const SHIM = resolveShim();
const PA_HOME = process.env.PA_HOME || path.join(os.homedir(), '.pa');
const HEALTH = path.join(PA_HOME, 'agy-model-health.json');
// The quota-poll job's file for this worker. Pool-stamped windows let the
// router skip a family the provider itself says is spent, instead of paying a
// three-minute rejection before the health mark exists.
const QUOTA = path.join(PA_HOME, 'quota-state', 'agy.json');
const QUOTA_FRESH_MS = 60 * 60 * 1000;
// The same catalog the router and the Models page read. It is the ONLY source
// of a pool's fallback model: a hardcoded name outlives its roster and turns
// every pool swap into "invalid model selection" (2026-12-04).
const CATALOG = path.join(PA_HOME, 'model-catalog.json');

// pa kills a silent worker at 120 s (first output) and 300 s (idle); a real
// agent turn can run for an hour, so the buffer must never look silent.
const HEARTBEAT_MS = 30 * 1000;
// A buffered attempt that has produced ZERO bytes (stdout AND stderr) for this
// long never started: the shim's token refresh is ~1 s and a healthy agy.exe
// streams its first event well under a minute (live-verified 2026-11-14), so
// past this threshold the attempt is a dead generation — fail it fast and fall
// through to the other pool instead of hanging to pa's 45-min ceiling.
const ZEROBYTE_FAIL_DEFAULT_MS = 180 * 1000;
// Poll cadence of the zero-byte watchdog (not the threshold itself).
const ZEROBYTE_POLL_MS = 1000;

/** Tolerant positive-int override, COOLDOWN-style: unset/empty/0/junk falls
 *  back to the default; only a positive integer wins. */
function zeroByteFailMs() {
  const raw = process.env.PA_AGY_ZEROBYTE_FAIL_MS;
  if (raw === undefined || raw === '') return ZEROBYTE_FAIL_DEFAULT_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : ZEROBYTE_FAIL_DEFAULT_MS;
}
// Past this much buffered stdout the child is clearly streaming a real turn,
// so a failure is a mid-turn death, not an instant quota rejection.
const STREAM_STARTED_BYTES = 8 * 1024 * 1024;
const QUOTA_RE = /resource_exhausted|429|quota|rate limit/i;

function poolOf(model) {
  if (typeof model !== 'string' || model === '') return undefined;
  return model.startsWith('gemini-') ? 'gemini' : '3p';
}

function otherPool(pool) {
  return pool === 'gemini' ? '3p' : 'gemini';
}

/** Live models per pool from the catalog, or undefined when the roster is
 *  unknown (missing/unreadable/stale catalog). Undefined means "do not gate":
 *  an unreadable catalog must never take a pool out on its own. */
function livePools() {
  let live;
  try {
    live = JSON.parse(fs.readFileSync(CATALOG, 'utf8')).workers.agy.live;
  } catch {
    return undefined;
  }
  if (!Array.isArray(live) || live.length === 0) return undefined;
  const out = { gemini: [], '3p': [] };
  for (const id of live) {
    const pool = poolOf(id);
    if (pool !== undefined) out[pool].push(id);
  }
  return out;
}

/** The pool's fallback model: the first LIVE model of that family. Undefined
 *  when the CLI no longer offers the family — there is nothing to swap to. */
function poolDefault(live, pool) {
  const ids = live && live[pool];
  return Array.isArray(ids) && ids.length > 0 ? ids[0] : undefined;
}

// ── health ──────────────────────────────────────────────────────────────────

function emptyHealth() {
  return { pools: { gemini: emptyPoolEntry(), '3p': emptyPoolEntry() }, at: new Date().toISOString() };
}

function emptyPoolEntry() {
  return { fails: 0, lastLimitAt: null, nextOkAt: 0, lastErrorText: '' };
}

/** Bounded one-line diagnostic for a pool death: newlines collapse to spaces,
 *  trimmed, hard cap 500 chars. Never holds secrets-shaped bytes by
 *  construction — it is the shim's own quota-rejection text. */
function clampErrorText(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\r?\n/g, ' ').trim().slice(0, 500);
}

function readHealth() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(HEALTH, 'utf8'));
  } catch {
    return emptyHealth();
  }
  const base = emptyHealth();
  if (!parsed || typeof parsed !== 'object' || typeof parsed.pools !== 'object' || parsed.pools === null) return base;
  for (const pool of ['gemini', '3p']) {
    const entry = parsed.pools[pool];
    if (!entry || typeof entry !== 'object') continue;
    base.pools[pool] = {
      fails: typeof entry.fails === 'number' && Number.isFinite(entry.fails) ? entry.fails : 0,
      lastLimitAt: typeof entry.lastLimitAt === 'string' ? entry.lastLimitAt : null,
      nextOkAt: typeof entry.nextOkAt === 'number' && Number.isFinite(entry.nextOkAt) ? entry.nextOkAt : 0,
      lastErrorText: typeof entry.lastErrorText === 'string' ? entry.lastErrorText : '',
    };
  }
  return base;
}

function writeHealth(health) {
  try {
    fs.mkdirSync(path.dirname(HEALTH), { recursive: true });
    health.at = new Date().toISOString();
    const tmp = `${HEALTH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(health), 'utf8');
    fs.renameSync(tmp, HEALTH);
  } catch {
    // best effort — routing still works without persistence
  }
}

function isAlive(health, pool) {
  const entry = health.pools[pool];
  return !entry || entry.nextOkAt <= Date.now();
}

function markDead(health, pool, lastErrorText) {
  const entry = health.pools[pool] || emptyPoolEntry();
  entry.fails = (entry.fails || 0) + 1;
  entry.lastLimitAt = new Date().toISOString();
  entry.nextOkAt = Date.now() + COOLDOWN_DEFAULT_MS;
  // The losing attempt's own text, bounded to one line — pool deaths must be
  // diagnosable after the fact ("what was the actual error?").
  entry.lastErrorText = clampErrorText(lastErrorText);
  health.pools[pool] = entry;
}

function markAlive(health, pool) {
  health.pools[pool] = { fails: 0, lastLimitAt: health.pools[pool] ? health.pools[pool].lastLimitAt : null, nextOkAt: 0, lastErrorText: '' };
}

/**
 * Highest live usedPct per pool from the quota file, or undefined when the file
 * is missing, stale, unreadable or not fully pool-stamped (then the router
 * falls back to its own health marks alone).
 */
function quotaPools(nowMs) {
  let file;
  try {
    file = JSON.parse(fs.readFileSync(QUOTA, 'utf8'));
  } catch {
    return undefined;
  }
  if (!file || typeof file !== 'object' || file.schemaVersion !== 1) return undefined;
  if (file.source === 'none') return undefined;
  const at = Date.parse(typeof file.at === 'string' ? file.at : '');
  if (Number.isNaN(at) || nowMs - at > QUOTA_FRESH_MS) return undefined;
  const live = (Array.isArray(file.windows) ? file.windows : []).filter(
    (w) => w && (w.resetsAt == null || Date.parse(w.resetsAt) > nowMs),
  );
  if (live.length === 0) return undefined;
  if (live.some((w) => w.pool !== 'gemini' && w.pool !== '3p')) return undefined;
  // Only pools the provider actually reports a window for. A family with no
  // window is UNKNOWN, never "0% used": the old zero default is what let a
  // retired family read as a healthy fallback target.
  const out = {};
  for (const w of live) {
    if (typeof w.usedPct !== 'number') continue;
    const prev = out[w.pool];
    if (!prev || w.usedPct > prev.usedPct) {
      out[w.pool] = { usedPct: w.usedPct, resetsAt: typeof w.resetsAt === 'string' ? w.resetsAt : null };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function quotaUsed(quota, pool) {
  const entry = quota && quota[pool];
  return entry && typeof entry.usedPct === 'number' ? entry.usedPct : undefined;
}

/** A pool is usable when it still HAS a live model, its own health mark has
 *  expired, AND the measured quota does not already show it spent. */
function poolUsable(health, pool, quota, live) {
  if (live !== undefined && (live[pool] === undefined || live[pool].length === 0)) return false;
  if (!isAlive(health, pool)) return false;
  const used = quotaUsed(quota, pool);
  return !(typeof used === 'number' && used >= 100);
}

/** Provider-stated ms until a pool's window resets, capped at pa's 1440-min
 *  bench ceiling. Undefined when no live window names a reset. */
function poolResetMs(quota, pool, nowMs) {
  const entry = quota && quota[pool];
  if (!entry || typeof entry.resetsAt !== 'string') return undefined;
  const at = Date.parse(entry.resetsAt);
  if (!Number.isFinite(at) || at <= nowMs) return undefined;
  return Math.min(at - nowMs, MAX_BENCH_MS);
}

/** The quota wall pa must see when no pool can answer: the gemini-stderr JSON
 *  shape Rule 4 of rate-limits-gemini classifies as `quota-exhausted` with the
 *  provider's own retry delay (no terminal account alert). */
function quotaWallText(quota, pool, nowMs) {
  const resetsMs = poolResetMs(quota, pool, nowMs) ?? poolResetMs(quota, otherPool(pool), nowMs) ?? MAX_BENCH_MS;
  const resetIso = new Date(nowMs + resetsMs).toISOString();
  return `RESOURCE_EXHAUSTED: no Antigravity pool can answer — ${pool} spent until ${resetIso}, ${otherPool(pool)} unavailable\n`
    + `{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"reason":"QUOTA_EXHAUSTED","retryDelayMs":"${resetsMs}"}]}}\n`;
}

// ── argv ────────────────────────────────────────────────────────────────────

/** Strip every `--model X` / `--model=X` pair; the LAST one is the pin. */
function stripModel(argv) {
  const out = [];
  let pin;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--model' || a === '-m') {
      pin = argv[i + 1];
      i++;
      continue;
    }
    if (a.startsWith('--model=') || a.startsWith('-m=')) {
      pin = a.slice(a.indexOf('=') + 1);
      continue;
    }
    out.push(a);
  }
  return { args: out, pin };
}

/** Strip every `--effort X` / `--effort=X` pair. The flag is valid for the
 *  gemini family but rejected by the claude/gpt (3p) models — without this a
 *  failover to the 3p pool replays a flag the target model refuses and the
 *  fallback dies as a "bad flag" (which is not retried: it is not a quota
 *  rejection). */
function stripEffort(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--effort') {
      i++;
      continue;
    }
    if (a.startsWith('--effort=')) continue;
    out.push(a);
  }
  return out;
}

function withModel(args, model) {
  const clean = poolOf(model) === '3p' ? stripEffort(args) : args;
  return [...clean, '--model', model];
}

// ── attempts ────────────────────────────────────────────────────────────────

/**
 * `cmd /d /s /c <line>` — the shim path and every argument are quoted where
 * they need it, and the whole line is wrapped in one extra pair of quotes
 * because `/s` strips the first and last quote of what it is handed. Without
 * the wrapper a shim path containing a space splits at the space (the real
 * shim sits at <shim-dir>\agy.cmd today, but pa's own temp paths and any
 * future install location may not).
 */
function quoteArg(a) {
  const s = String(a);
  return /[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

function shimArgv(args) {
  // POSIX: the shim is an ordinary executable - spawn it directly (no cmd wrapper exists there).
  if (process.platform !== 'win32') return { cmd: SHIM, args, verbatim: false };
  const comspec = process.env.comspec || process.env.ComSpec || 'cmd.exe';
  const line = [SHIM, ...args].map(quoteArg).join(' ');
  return { cmd: comspec, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

function killTree(child) {
  try { child.kill(); } catch { /* already gone */ }
  if (process.platform === 'win32' && child.pid) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  }
}

/** Attempt 1: buffered, with a heartbeat so pa never sees a silent worker. */
function runBuffered(args) {
  return new Promise((resolve) => {
    const { cmd, args: argv, verbatim } = shimArgv(args);
    const t0 = Date.now();
    const failMs = zeroByteFailMs();
    const child = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: verbatim });
    let out = '';
    let err = '';
    let started = false;
    let settled = false;
    let gotAny = false;
    let zeroByteTimeout = false;

    const heartbeat = setInterval(() => {
      try { process.stdout.write(JSON.stringify({ type: 'agy-pool-attempt', at: new Date().toISOString() }) + '\n'); } catch { /* pa gone */ }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
    // One heartbeat up front: the first-output deadline is 120 s, and a cold
    // shim + token refresh can be slow before the first real event.
    try { process.stdout.write(JSON.stringify({ type: 'agy-pool-attempt', at: new Date().toISOString() }) + '\n'); } catch { /* pa gone */ }

    // Zero-byte watchdog: a hung generation emits nothing on either stream
    // while every pa deadline stays satisfied by the heartbeats — kill it and
    // record why, instead of burning the whole worker-run ceiling.
    const zeroByteWatch = setInterval(() => {
      if (settled || gotAny) return;
      if (Date.now() - t0 < failMs) return;
      zeroByteTimeout = true;
      killTree(child);
      err += `${err ? '\n' : ''}agy-pool-router: attempt produced no output in ${Math.round(failMs / 1000)}s — treating as a dead attempt`;
      finish(1);
    }, ZEROBYTE_POLL_MS);
    zeroByteWatch.unref?.();

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearInterval(heartbeat);
      clearInterval(zeroByteWatch);
      resolve({ code, out, err, started, zeroByteTimeout });
    };

    child.stdout.on('data', (d) => {
      out += d.toString();
      gotAny = true;
      if (out.length > STREAM_STARTED_BYTES) started = true;
    });
    child.stderr.on('data', (d) => { err += d.toString(); gotAny = true; });
    child.on('error', (e) => { err += String(e && e.message ? e.message : e); finish(1); });
    child.on('exit', (code) => finish(code === null ? 1 : code));
  });
}

/** Fallback attempt: straight through — its bytes ARE the turn pa records. */
function runThrough(args) {
  return new Promise((resolve) => {
    const { cmd, args: argv, verbatim } = shimArgv(args);
    const child = spawn(cmd, argv, { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, windowsVerbatimArguments: verbatim });
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code === null ? 1 : code));
  });
}

function truncateTee() {
  const tee = process.env.AGY_TEE_OUT;
  if (!tee) return;
  try {
    if (fs.existsSync(tee)) fs.truncateSync(tee, 0);
  } catch {
    // the tee file is a convenience — never fail the dispatch over it
  }
}

function replay(result) {
  if (result.out) process.stdout.write(result.out);
  if (result.err) process.stderr.write(result.err);
}

function looksLikeQuota(result) {
  return QUOTA_RE.test(`${result.out}\n${result.err}`);
}

// ── main ────────────────────────────────────────────────────────────────────

(async () => {
  const nowMs = Date.now();
  const { args, pin } = stripModel(process.argv.slice(2));
  const health = readHealth();
  const quota = quotaPools(nowMs);
  const live = livePools();

  let model = pin;
  if (model !== undefined) {
    const pool = poolOf(model);
    if (pool !== undefined) {
      const other = otherPool(pool);
      const poolOk = poolUsable(health, pool, quota, live);
      const otherOk = poolUsable(health, other, quota, live);
      if (!poolOk && otherOk) {
        // Pre-empt: the pinned family is spent or known-dead, the other one is
        // not. Cheaper than discovering it with a rejected dispatch.
        model = poolDefault(live, other) ?? model;
      } else if (!poolOk && !otherOk) {
        // No family can answer. Report the provider's quota wall instead of
        // spawning a doomed attempt: pa then benches this worker until the
        // reset, rather than replaying the same dead dispatch on every turn.
        process.stderr.write(quotaWallText(quota, pool, nowMs));
        process.exit(1);
      }
    }
  }

  const first = await runBuffered(model === undefined ? args : withModel(args, model));
  if (first.code === 0) {
    replay(first);
    const usedPool = poolOf(model);
    if (usedPool !== undefined) {
      markAlive(health, usedPool);
      writeHealth(health);
    }
    process.exit(0);
  }

  if (first.started) {
    // A live turn died mid-stream: not retryable, and not proof of exhaustion.
    replay(first);
    process.exit(first.code);
  }

  const failedPool = poolOf(model);

  if (first.zeroByteTimeout) {
    // A hung generation is POOL-SPECIFIC, not quota evidence: a zero-byte
    // attempt must fall through to the other pool exactly like a quota
    // rejection — but it is never proof the failed pool's allowance is spent,
    // so no markDead and no replay (the losing attempt produced nothing).
    if (failedPool === undefined) {
      replay(first);
      process.exit(1);
    }
    truncateTee();
    const targetPool = otherPool(failedPool);
    const targetModel = poolDefault(live, targetPool);
    if (targetModel === undefined) {
      // The other family has no live model: nothing to fall through to.
      replay(first);
      process.exit(1);
    }
    const fallbackCode = await runThrough(withModel(args, targetModel));
    if (fallbackCode === 0) {
      markAlive(health, targetPool);
      writeHealth(health);
      process.exit(0);
    }
    // Nothing was capturable from the losing attempt (runThrough inherits
    // stdio), so pass the target pool's PREVIOUS error snippet through — a
    // bare markDead would clamp it to '' and leave the pool's death
    // undiagnosable after the fact (deep-recheck F6, 2026-11-14). The quota
    // path's contracts (markAlive's wipe; its own markDead shape) stay as-is.
    const prevErrorText = health.pools[targetPool] ? health.pools[targetPool].lastErrorText : undefined;
    markDead(health, targetPool, prevErrorText);
    writeHealth(health);
    process.exit(fallbackCode);
  }

  if (!looksLikeQuota(first)) {
    // Not a quota rejection (bad flag, auth, crash): another model will not fix it.
    replay(first);
    process.exit(first.code);
  }

  if (failedPool === undefined) {
    // No pinned model, so nothing tells us which family ran: fall back to the
    // healthier family's default without marking either pool dead.
    const targetPool = poolUsable(health, 'gemini', quota, live) || !poolUsable(health, '3p', quota, live) ? 'gemini' : '3p';
    const targetModel = poolDefault(live, targetPool);
    truncateTee();
    if (targetModel === undefined) {
      replay(first);
      process.exit(1);
    }
    process.exit(await runThrough(withModel(args, targetModel)));
  }

  markDead(health, failedPool, `${first.out}\n${first.err}`);
  writeHealth(health);

  const targetPool = otherPool(failedPool);
  truncateTee();
  const targetModel = poolDefault(live, targetPool);
  if (targetModel === undefined) {
    replay(first);
    process.exit(1);
  }
  const fallbackCode = await runThrough(withModel(args, targetModel));
  if (fallbackCode === 0) {
    markAlive(health, targetPool);
    writeHealth(health);
    process.exit(0);
  }

  // Both families are out; pa must bench the worker, so report both as dead.
  markDead(health, targetPool);
  writeHealth(health);
  process.exit(fallbackCode);
})().catch((err) => {
  process.stderr.write(`agy-pool-router: ${err && err.message ? err.message : String(err)}\n`);
  process.exit(1);
});
