#!/usr/bin/env node
/**
 * opencode free-model dispatcher.
 *
 * opencode's free models have SEPARATE allowances (live matrix 2026-10-24),
 * and only the catalogue knows which of them are live today. opencode 2 reports a
 * typed `provider.free-limit` error on stdout with `retryAfterMs`, so this
 * wrapper can remember each model's own window and never treat one model's
 * exhaustion as "opencode is down".
 *
 * Usage (pa passes the opencode argv through):
 *   node opencode-free-models.js run --standalone --format json --auto @prompt [-s ses_x]
 *
 * - The free-model roster comes ONLY from ~/.pa/model-catalog.json (operator
 *   2026-12-04, one source of truth): this wrapper no longer probes
 *   `opencode models` and keeps no roster cache. It owns only the
 *   healthiest-first ordering and the per-model cooldowns.
 * - A caller-supplied `--model` wins outright (the pa `model` tunable): one
 *   attempt, no ladder.
 * - Otherwise: free models whose window has passed are tried healthiest-first;
 *   a model that returns a free-limit error is recorded with its exact
 *   `retryAfterMs` and skipped until then.
 * - When every model is cooling, the wrapper exits 1 with the EARLIEST reset in
 *   `retryAfterMs`, so pa benches opencode only until the first model returns.
 * - Attempts are capped (3) so a dispatch never spends minutes laddering; the
 *   winner's stdout is replayed verbatim, so pa's dialect sees normal events.
 */
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = 60_000;

const paHome = process.env.PA_HOME || path.join(os.homedir(), '.pa');
const healthPath = path.join(paHome, 'opencode-model-health.json');

function readHealth() {
  try {
    const h = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
    return { models: h.models && typeof h.models === 'object' ? h.models : {} };
  } catch {
    return { models: {} };
  }
}

function writeHealth(h) {
  try {
    fs.mkdirSync(path.dirname(healthPath), { recursive: true });
    const tmp = `${healthPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(h, null, 2), 'utf8');
    fs.renameSync(tmp, healthPath);
  } catch {
    // best effort — the dispatcher still works without persistence
  }
}

function catalogFreeModels() {
  try {
    const catalog = JSON.parse(fs.readFileSync(path.join(paHome, 'model-catalog.json'), 'utf8'));
    const live = catalog && catalog.workers && catalog.workers.opencode && catalog.workers.opencode.live;
    if (!Array.isArray(live)) return [];
    return live.filter((m) => typeof m === 'string' && /^opencode\/.+free$/.test(m));
  } catch {
    return [];
  }
}

function stripModel(args) {
  const out = [];
  let pin;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--model' || a === '-m') {
      pin = args[i + 1];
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

function recordModel(h, model, outcome, retryAfterMs) {
  const now = Date.now();
  const entry = h.models[model] || { fails: 0 };
  if (outcome === 'ok') {
    entry.nextOkAt = 0;
    entry.lastOkAt = new Date(now).toISOString();
    entry.fails = 0;
  } else {
    entry.fails = (entry.fails || 0) + 1;
    entry.lastLimitAt = new Date(now).toISOString();
    entry.nextOkAt = now + (typeof retryAfterMs === 'number' && retryAfterMs > 0 ? retryAfterMs : 15 * 60 * 1000);
  }
  h.models[model] = entry;
  writeHealth(h);
}

function candidates(h, models) {
  const now = Date.now();
  const ready = models.filter((m) => (h.models[m]?.nextOkAt || 0) <= now);
  ready.sort((a, b) => {
    const la = h.models[a]?.lastOkAt ? Date.parse(h.models[a].lastOkAt) : 0;
    const lb = h.models[b]?.lastOkAt ? Date.parse(h.models[b].lastOkAt) : 0;
    if (la !== lb) return lb - la;
    return (h.models[a]?.fails || 0) - (h.models[b]?.fails || 0);
  });
  return ready;
}

function parseFreeLimit(stdout) {
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev && ev.type === 'error' && ev.error && /free\s*usage\s*limit|freeusagelimiterror/i.test(String(ev.error.message || ev.error.type || ''))) {
      return typeof ev.error.retryAfterMs === 'number' ? ev.error.retryAfterMs : 0;
    }
  }
  return undefined;
}

function runAttempt(model, args) {
  return new Promise((resolve) => {
    // Heartbeat: pa's NDJSON parser ignores unknown types, and the line keeps
    // the first-output deadline and idle timer satisfied while we buffer.
    try { process.stdout.write(JSON.stringify({ type: 'free-model-attempt', model }) + '\n'); } catch {}
    const child = spawn('opencode', [...args, '--model', model], {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
      windowsHide: true,
    });
    let out = '';
    let err = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }, ATTEMPT_TIMEOUT_MS);
    child.on('error', () => { clearTimeout(timer); resolve({ code: 1, out, err, timedOut }); });
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out, err, timedOut }); });
  });
}

(async () => {
  const { args, pin } = stripModel(process.argv.slice(2));
  if (args.length === 0) {
    process.stderr.write('opencode-free-models: missing opencode args\n');
    process.exit(2);
  }

  const h = readHealth();
  const models = pin ? [pin] : catalogFreeModels();
  if (models.length === 0) {
    process.stderr.write('opencode-free-models: the catalogue (~/.pa/model-catalog.json) has no live free opencode models\n');
    process.exit(2);
  }

  const queue = pin ? models : candidates(h, models);
  if (queue.length === 0) {
    const earliest = models
      .map((m) => h.models[m]?.nextOkAt || 0)
      .filter((t) => t > Date.now())
      .sort((a, b) => a - b)[0];
    const retry = earliest ? earliest - Date.now() : 15 * 60 * 1000;
    process.stderr.write(`Free usage limit reached (opencode free tier: every model cooling). retryAfterMs=${retry}\n`);
    process.exit(1);
  }

  for (const model of queue.slice(0, MAX_ATTEMPTS)) {
    const { code, out, err, timedOut } = await runAttempt(model, args);
    if (code === 0) {
      process.stdout.write(out);
      recordModel(h, model, 'ok');
      process.exit(0);
    }
    const retryMs = parseFreeLimit(out);
    if (retryMs !== undefined) {
      recordModel(h, model, 'limited', retryMs);
      continue; // this model is cooling; try the next one
    }
    if (timedOut) {
      recordModel(h, model, 'limited', 5 * 60 * 1000);
      continue;
    }
    // A non-quota failure (auth, bad flag, crash) is not fixed by another model.
    process.stderr.write(err || out || `opencode-free-models: ${model} failed (exit ${code})\n`);
    process.exit(code);
  }

  // Every attempted model was cooling: report the earliest recovery we know.
  const earliest = models
    .map((m) => h.models[m]?.nextOkAt || 0)
    .filter((t) => t > Date.now())
    .sort((a, b) => a - b)[0];
  process.stderr.write(`Free usage limit reached (opencode free tier: all attempted models cooling). retryAfterMs=${earliest ? earliest - Date.now() : 900000}\n`);
  process.exit(1);
})().catch((err) => {
  process.stderr.write(`opencode-free-models: ${err && err.message ? err.message : String(err)}\n`);
  process.exit(1);
});
