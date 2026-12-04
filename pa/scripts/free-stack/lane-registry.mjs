#!/usr/bin/env node
// lane-registry.mjs -- the free-stack runner's SELF-REGISTRATION into <PA_HOME>/lane-launches.json
// (2026-11-09). The record schema is the one launch-lane.ps1 writes and lane-silence-watchdog reads:
//   label, briefs, queue, laneTaskId, conversationId, pid, statusFile, initialLines,
//   launchedAt, relaunchCount, state
// Called by lane-register.sh (sourced by lane.sh / lane-v2.sh) UNDER the registry lock; all input
// rides env vars (no shell quoting of paths with spaces):
//   node lane-registry.mjs register   -> upsert the run's record (state 'healthy': the runner is
//                                        executing, which is the liveness proof 'pending' waits for)
//   node lane-registry.mjs finish     -> mark the record terminal (never relaunched): state 'done', or
//                                        'cancelled' when LANE_REG_STATE=cancelled (stopped by a signal)
// Env: LANE_REG_FILE LANE_REG_LABEL LANE_REG_BRIEFS LANE_REG_QUEUE LANE_REG_PID LANE_REG_STATUS
//      LANE_REG_TASK_ID LANE_REG_CONV LANE_REG_OUTCOME LANE_REG_STATE (last two: finish only)
// Exit: 0 ok | 3 registry unreadable/corrupt (left UNTOUCHED, fail open) | 1 other error.
// Never overwrites other labels' records; the write is a temp sibling + rename (UTF-8, no BOM).
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const cmd = process.argv[2];
const env = process.env;
const file = env.LANE_REG_FILE || '';
const label = env.LANE_REG_LABEL || '';
if (!['register', 'finish'].includes(cmd) || !file || !label) {
  console.error('lane-registry: usage error (cmd/LANE_REG_FILE/LANE_REG_LABEL)');
  process.exit(1);
}

/** Same counting launch-lane.ps1 / the watchdog use: a trailing newline adds no line; missing = 0. */
function lineCount(path) {
  try {
    if (!path || !existsSync(path)) return 0;
    const text = readFileSync(path, 'utf8');
    if (text === '') return 0;
    const lines = text.split(/\r?\n/);
    if (lines[lines.length - 1] === '') lines.pop();
    return lines.length;
  } catch {
    return 0;
  }
}

let records = {};
if (existsSync(file)) {
  let text = '';
  try {
    text = readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    console.error(`lane-registry: cannot read ${file}: ${err.message}`);
    process.exit(3);
  }
  if (text.trim() !== '') {
    try {
      const parsed = JSON.parse(text);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
      records = parsed;
    } catch (err) {
      console.error(`lane-registry: ${file} is corrupt (${err.message}); left untouched, run not registered`);
      process.exit(3);
    }
  }
}

const prior = records[label] && typeof records[label] === 'object' ? records[label] : null;
const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

if (cmd === 'register') {
  const pid = Number.parseInt(env.LANE_REG_PID || '0', 10);
  const status = env.LANE_REG_STATUS || '';
  records[label] = {
    label,
    briefs: env.LANE_REG_BRIEFS || '',
    queue: env.LANE_REG_QUEUE || '',
    // The run's own binding wins; else keep what the launcher/previous life recorded, so a
    // watchdog relaunch keeps carrying progress into the SAME operator turn.
    laneTaskId: env.LANE_REG_TASK_ID || (prior && prior.laneTaskId) || '',
    conversationId: env.LANE_REG_CONV || (prior && prior.conversationId) || '',
    pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
    statusFile: status,
    initialLines: lineCount(status),
    launchedAt: nowIso,
    relaunchCount: prior && Number.isFinite(prior.relaunchCount) ? prior.relaunchCount : 0,
    state: 'healthy',
  };
} else {
  if (!prior) process.exit(0); // never registered (skipped/fail-open): nothing to finish
  prior.state = env.LANE_REG_STATE === 'cancelled' ? 'cancelled' : 'done';
  prior.finishedAt = nowIso;
  // LANE_REG_OUTCOME names HOW it ended when that is not a plain finish (e.g. 'halted': a FAIL verdict stopped
  // the queue for the orchestrator). Terminal either way: a deliberate stop must never be relaunched.
  if (env.LANE_REG_OUTCOME) prior.outcome = env.LANE_REG_OUTCOME;
}

try {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw err;
  }
} catch (err) {
  console.error(`lane-registry: write failed: ${err.message}`);
  process.exit(1);
}
