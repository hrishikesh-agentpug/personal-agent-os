/**
 * model-router-cooldown-normalize — daily housekeeping for the model-router wave.
 *
 * Two duties, one declared job (AI-100):
 *  1. Cooldown expiry hygiene — since availability-unification WP-B
 *     (2026-11-13) the availability VERDICT never gates on expired entries
 *     (read-time expiry), so the daily sweep is pure hygiene: it retires
 *     entries expired >24h (any classification — including terminal/unknown
 *     bookkeeping the old sweep kept: those entries are verdict-inert, and
 *     LIVE terminal/unknown entries are still only retired by a real success
 *     or an operator action, never by 'expiry'). The old self-healing-only
 *     sweep + its kept_terminal/kept_unknown bookkeeping retired with the
 *     duty; the retirement authority (lib/worker-availability.ts retireNegative)
 *     is the one funnel, and its audit line is the record.
 *  2. Shadow + telemetry prune — both model-router JSONL files (the shadow
 *     would-have-chosen routing lines and the per-dispatch worker telemetry
 *     lines) age out at 90 days, per-line, atomically. Same retention, same
 *     mechanism: the telemetry file grows one line per successful stream-json
 *     dispatch, so without a target it is unbounded (the wave shipped the
 *     shadow target and missed this one; deep-recheck 2026-09-19).
 *
 * All cooldown writes go through the retirement authority
 * (lib/worker-availability.ts retireNegative, kind 'expiry'), which carries
 * the bounded queue + cross-process file lock — this job is NOT a second
 * independent writer to rate-limit-state.json.
 */
import { readFile, rename, stat, writeFile } from 'fs/promises';
import { randomBytes } from 'crypto';
import { join } from 'path';
import { paHome } from '../../../paths.js';
import { expiredCooldownKeys, retireNegative } from '../../../lib/worker-availability.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SHADOW_RETENTION_MS = 90 * DAY_MS;
/** A cooldown this far past its own end is stale residue, not a live cooldown. */
const STALE_COOLDOWN_AFTER_MS = DAY_MS;

export const modelRouterCooldownNormalizeJob: MaintenanceJob = {
  name: 'model-router-cooldown-normalize',
  host: 'pa',
  everyMs: DAY_MS,
  description:
    'Daily: retire rate-limit entries expired >24h (hygiene sweep — availability never gates on expired entries; the retirement authority is the one funnel) and prune model-router shadow + telemetry JSONL lines older than 90 days.',
  destructive: true,
  shedWhenDegraded: true,
  targets: [
    {
      resolve: () => join(paHome(), 'model-router-shadow.jsonl'),
      match: /model-router-shadow\.jsonl$/,
      maxAgeMs: SHADOW_RETENTION_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence: 'shadow JSONL retention, model-router wave 2026-09-18 (AI-100)',
      note: 'Selection is PER-LINE inside the shadow file: lines whose `at` is older than 90d are dropped and the file is rewritten atomically (tmp+rename). The file-level dry-run preview (by mtime) therefore understates what is removed.',
    },
    {
      resolve: () => join(paHome(), 'model-router-telemetry.jsonl'),
      match: /model-router-telemetry\.jsonl$/,
      maxAgeMs: SHADOW_RETENTION_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence: 'worker telemetry JSONL retention, model-router wave 2026-09-18 (AI-100; telemetry target added by the 2026-09-19 deep-recheck — the writer shipped with no retention)',
      note: 'Same per-line atomic rewrite as the shadow target: telemetry lines whose `at` is older than 90d are dropped.',
    },
  ],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    const sweptResult = await sweepExpired(ctx);
    const prunedShadow = await pruneJsonlLines(join(paHome(), 'model-router-shadow.jsonl'), ctx);
    const prunedTelemetry = await pruneJsonlLines(join(paHome(), 'model-router-telemetry.jsonl'), ctx);
    return {
      touched: sweptResult.touched + prunedShadow.touched + prunedTelemetry.touched,
      detail: { cooldowns: sweptResult.detail, shadow: prunedShadow.detail, telemetry: prunedTelemetry.detail },
    };
  },
};

/** Duty 1 — expiry hygiene sweep. Keys come from the module's lock-free
 *  expiredCooldownKeys at the >24h residue cadence (the bot evictor owns
 *  fresh expiry); each retires through the authority kind 'expiry', which
 *  refuses live entries and unparseable timestamps (fail closed). */
async function sweepExpired(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
  let keys: string[];
  try {
    keys = await expiredCooldownKeys(ctx.now - STALE_COOLDOWN_AFTER_MS);
  } catch {
    return { touched: 0, detail: { error: 'cooldown state unreadable' } };
  }
  const swept: string[] = [];
  for (const key of keys) {
    try {
      const r = await retireNegative({ key }, 'expiry', { source: 'model-router-cooldown-normalize' });
      if (r.retired.includes(key)) swept.push(key);
    } catch {
      // lock contention or write failure — leave the entry; next pass retries
    }
  }
  return {
    touched: swept.length,
    detail: { swept: swept.sort() },
  };
}

/** Duty 2 — drop JSONL lines whose `at` is older than 90d, atomically. Shared
 *  by the shadow and telemetry files (same `at`-keyed schema, same retention). */
async function pruneJsonlLines(path: string, ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return { touched: 0 }; // no file yet — nothing to prune
  }
  const lines = raw.split('\n');
  const kept: string[] = [];
  let dropped = 0;
  for (const line of lines) {
    if (line === '') continue; // preserve-structure: rejoin adds the trailing newline
    let drop = false;
    try {
      const parsed = JSON.parse(line) as { at?: string };
      if (typeof parsed.at === 'string') {
        const atMs = new Date(parsed.at).getTime();
        if (!Number.isNaN(atMs) && atMs < ctx.now - SHADOW_RETENTION_MS) drop = true;
      }
    } catch {
      // unparseable line — fail closed, keep it
    }
    if (drop) dropped++;
    else kept.push(line);
  }
  if (dropped === 0) return { touched: 0, detail: { dropped: 0 } };
  // Atomic rewrite, unique per-write tmp name (rate-limits saveState idiom —
  // a fixed tmp path races concurrent writers on Windows).
  const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  await writeFile(tmp, kept.length > 0 ? kept.join('\n') + '\n' : '', 'utf8');
  await rename(tmp, path);
  try {
    await stat(path); // read-back verify the rename landed
  } catch {
    return { touched: dropped, detail: { dropped, verify: 'rename-target-missing' } };
  }
  return { touched: dropped, detail: { dropped } };
}
