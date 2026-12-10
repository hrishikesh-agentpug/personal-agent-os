import { createHash } from 'crypto';
import { parseExpression } from 'cron-parser';
import { listSkills as defaultListSkills } from '../../../skills.js';
import { getLastSuccessfulRun as defaultGetLastSuccessfulRun, getFailureState as defaultGetFailureState } from '../../../logger.js';
import { isTimePinnedCron, PARK_AFTER_CONSECUTIVE_FAILURES } from '../../../scheduler.js';
import { notifyUser } from '../../notify.js';
import { log } from '../../log.js';
import { idleGateEnabled, loadResolvedIdleConfig, resolveSkillDeadlineMs } from '../../idle-gate.js';
import type { ResolvedIdleConfig } from '../../idle-gate.js';
import type { MaintenanceHost, MaintenanceJob, MaintenanceOverrides } from '../types.js';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'fs';
import { randomBytes } from 'crypto';
import { basename, join } from 'path';
import { paHome } from '../../../paths.js';
import { formatArchiveStamp } from '../../archive-files.js';
import { STALL_RECORDS_ARCHIVE_SUFFIX, stallRecordsPath } from '../../stall.js';
import { readLedger as defaultReadLedger, type MaintenanceLedger } from '../state.js';
import { catalogContentHealth, readModelCatalogFile, modelCatalogPath } from '../../model-catalog.js';

const MINUTE = 60_000;
/** The z.ai peak billing window is exactly 4h (Mon-Fri 06:00-10:00 UTC,
 *  scheduler.ts:28-32); cost_tier: off_peak periodic skills defer during it. */
const PEAK_WINDOW_MS = 4 * 3_600_000;

/** Dedup keys whose alert body was already written to the log in this
 *  process. The job runs every minute; the full text rides only the first row
 *  per key, and later rows keep their slim context (2026-12-04 leftover). */
const catalogAlertBodyLogged = new Set<string>();

/** Test seam. */
export function __resetCatalogAlertBodyLogForTests(): void {
  catalogAlertBodyLogged.clear();
}

/** Transition-keyed dedup: the alert fires on a CHANGE of the stale-skill SET,
 *  not on every tick's hours-ago number. Exported so the test can assert
 *  stability/change directly without going through notifyUser (2026-08-23,
 *  the alerts-wave spec). */
export function stalenessDedupKey(names: string[]): string {
  return 'staleness:' + createHash('sha1').update([...names].sort().join('\n')).digest('hex').slice(0, 16);
}

/** A host writes a ledger row for every declared job on every pass, skips
 *  included, so a row older than this means that host's pass is not running
 *  (process down or pass wedged). Flat on purpose: a multiple of each job's own
 *  cadence would leave long-cadence jobs blind for days (2026-09-16). */
export const LEDGER_FRESHNESS_STALE_MS = 15 * MINUTE;

export interface StaleLedgerJob {
  name: string;
  host: MaintenanceHost;
  ageMs: number;
}

/** PURE. Jobs disabled by override, jobs with no ledger row, and jobs whose
 *  host is listed in `excludeHosts` are never stale. `excludeHosts` (channel
 *  wave W5, D9): a bot-host job that cannot run because its host is dead BY
 *  CHANNEL CONFIG is expected-quiet, not a wedged pass — the caller resolves
 *  the bot mode and passes ['bot'] whenever it is not 'full'. */
export function findStaleLedgerJobs(
  ledger: MaintenanceLedger,
  jobs: readonly MaintenanceJob[],
  overrides: MaintenanceOverrides,
  nowMs: number,
  excludeHosts?: readonly MaintenanceHost[],
): StaleLedgerJob[] {
  const stale: StaleLedgerJob[] = [];
  for (const job of jobs) {
    if (excludeHosts !== undefined && excludeHosts.includes(job.host)) continue;
    if (overrides[job.name]?.enabled === false) continue;
    const row = ledger.jobs[job.name];
    if (!row) continue;
    const touched = [row.lastAttemptAt, row.lastSkipAt, row.lastRunAt]
      .map((iso) => (iso ? new Date(iso).getTime() : NaN))
      .filter((ms) => Number.isFinite(ms));
    if (touched.length === 0) continue;
    const ageMs = nowMs - Math.max(...touched);
    if (ageMs > LEDGER_FRESHNESS_STALE_MS) stale.push({ name: job.name, host: job.host, ageMs });
  }
  return stale.sort((a, b) => (a.host === b.host ? a.name.localeCompare(b.name) : a.host.localeCompare(b.host)));
}

/** The catalogue is written daily; two missed days means the job is broken,
 *  disabled, or its host has not run — every model consumer is then reading a
 *  stale lineup. 48h is deliberately generous: one missed idle-gated run is
 *  not an incident, two in a row is. */
export const MODEL_CATALOG_STALE_MS = 48 * 3_600_000;

export type CatalogFreshnessStatus = 'fresh' | 'stale' | 'missing' | 'unreadable';

export interface CatalogFreshness {
  status: CatalogFreshnessStatus;
  /** Age of `generatedAt`; null when the file is absent or unreadable. */
  ageMs: number | null;
}

/**
 * PURE. Classify the catalogue file's freshness.
 *  - `exists === false`                      => 'missing'
 *  - `catalog === null` or bad generatedAt   => 'unreadable'
 *  - age > MODEL_CATALOG_STALE_MS            => 'stale'
 *  - else                                    => 'fresh'
 * A future `generatedAt` (clock skew) counts as fresh (age 0).
 */
export function catalogFreshness(
  catalog: { generatedAt: string } | null,
  exists: boolean,
  nowMs: number,
): CatalogFreshness {
  if (!exists) return { status: 'missing', ageMs: null };
  if (!catalog) return { status: 'unreadable', ageMs: null };
  const at = Date.parse(catalog.generatedAt);
  if (!Number.isFinite(at)) return { status: 'unreadable', ageMs: null };
  const ageMs = Math.max(0, nowMs - at);
  return { status: ageMs > MODEL_CATALOG_STALE_MS ? 'stale' : 'fresh', ageMs };
}

/** Transition-keyed like stalenessDedupKey: changes only when the stale SET changes. */
export function ledgerFreshnessDedupKey(stale: ReadonlyArray<{ name: string; host: string }>): string {
  return 'maintenance-freshness:' + createHash('sha1').update(stale.map((s) => `${s.host}/${s.name}`).sort().join('\n')).digest('hex').slice(0, 16);
}

/** Stable body (no ages) so a persisting condition escalates its dedup window. */
export function formatLedgerFreshnessBody(stale: ReadonlyArray<{ name: string; host: string }>): string {
  const hosts = [...new Set(stale.map((s) => s.host))].sort();
  const lines = hosts.map((host) => `${host}: ${stale.filter((s) => s.host === host).map((s) => s.name).sort().join(', ')}`);
  return `No attempt or skip recorded for over 15 min:\n${lines.join('\n')}\nThat host's maintenance pass is not running: the process is down or its pass is wedged.`;
}

export interface StallDrainResult {
  drained: number;
  unparseable: number;
  archivedTo: string | null;
}

/** Moves ~/.pa/stall-records.jsonl into ~/.pa/archive/ (pruned by archive-prune after
 *  90 days) and logs one error line per record with a ref-id. A rename that fails
 *  because a writer holds the file open is retried on the next run. Never throws. */
export function drainStallRecords(nowMs: number = Date.now()): StallDrainResult {
  const source = stallRecordsPath();
  try {
    if (!existsSync(source) || statSync(source).size === 0) return { drained: 0, unparseable: 0, archivedTo: null };
    const archiveDir = join(paHome(), 'archive');
    mkdirSync(archiveDir, { recursive: true });
    const target = join(archiveDir, `${formatArchiveStamp(new Date(nowMs))}-${randomBytes(2).toString('hex')}${STALL_RECORDS_ARCHIVE_SUFFIX}`);
    renameSync(source, target);
    let drained = 0;
    let unparseable = 0;
    for (const line of readFileSync(target, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        unparseable++;
        continue;
      }
      drained++;
      const refId = typeof record.refId === 'string' ? record.refId : `s-${randomBytes(6).toString('hex')}`;
      const message = record.host === 'launcher'
        ? `catchup launcher restarted a stalled loop: ${String(record.cause ?? 'unknown cause')}`
        : `store stall: ${String(record.store ?? 'unknown')}${record.target ? ` (${String(record.target)})` : ''} in ${String(record.host ?? 'unknown host')}`;
      log('error', 'stall', message, { ...record, refId, archivedTo: basename(target) });
    }
    if (unparseable > 0) log('warn', 'stall', `${unparseable} unparseable stall record line(s)`, { archivedTo: basename(target) });
    return { drained, unparseable, archivedTo: target };
  } catch {
    return { drained: 0, unparseable: 0, archivedTo: null };
  }
}

export const stalenessCheckJob: MaintenanceJob = {
  name: 'staleness-check',
  host: 'pa',
  everyMs: 1 * MINUTE,
  description: "THE dead-man's switch for scheduled skills: alerts when a skill's last success is older than max(2x its cron interval, 30 min), skipping parked skills and widening for cost_tier: off_peak deferrals and for the idle deadline of run_when: idle skills. (skill-cadence-audit retired 2026-08-23 as a strictly-later duplicate.) Also pages Maintenance ledger stale when a declared job of either host has no ledger attempt or skip for 15 min, and drains stall-records.jsonl into the archive and the log (2026-09-16). Also pages 'Model catalogue is stale' / 'Model catalogue unavailable' when the model catalogue at ~/.pa/model-catalog.json is older than 48h, missing, or unreadable (2026-12-04). Pages 'Model catalogue has no usable lineup' when the file is fresh but no worker's lineup came from a live source, or it lists no worker.",
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx) {
    // Dedup handled by notifyUser via a transition-keyed dedup key (stalenessDedupKey)

    // Use injected functions from context if available (for testing), otherwise use defaults
    const listSkills = (ctx as any).listSkills || defaultListSkills;
    const getLastSuccessfulRun = (ctx as any).getLastSuccessfulRun || defaultGetLastSuccessfulRun;
    const getFailureState = (ctx as any).getFailureState || defaultGetFailureState;

    const skills = await listSkills();
    const now = ctx.now;
    const alerts: string[] = [];
    const alertNames: string[] = [];

    // Idle gate (phase 2): thresholds widen by the resolved idle deadline of
    // run_when: idle skills. Injected via ctx.idleConfig for tests.
    const idleCfg: ResolvedIdleConfig = (ctx as any).idleConfig ?? await loadResolvedIdleConfig();

    for (const skill of skills) {
      if (!skill.frontmatter.cron) continue;
      const lastSuccess = await getLastSuccessfulRun(skill.name);
      if (!lastSuccess) continue; // never succeeded — separate concern

      // Parked skills already page separately (catchup.ts's "Skill parked after
      // repeated failures"); reporting them here too is a third copy of one
      // condition (review §3.3).
      const fs = await getFailureState(skill.name);
      if (fs.consecutiveFailures >= PARK_AFTER_CONSECUTIVE_FAILURES) continue;

      // cost_tier: off_peak periodic (non-time-pinned) skills are deliberately
      // deferred by partitionOverdueByCostTier during the 4h z.ai peak window,
      // so their staleness threshold widens by that same 4h — otherwise a
      // healthy off_peak skill is reported stale on every deferral
      // (rate-limit-retrospective, review §5.5). Time-pinned crons are never
      // deferred for cost_tier (scheduler.ts partitionOverdueByCostTier), so
      // they get no widening.
      const deferredByCostTier = skill.frontmatter.cost_tier === 'off_peak' && !isTimePinnedCron(skill.frontmatter.cron);

      // Idle gate (phase 2): a run_when: idle skill may wait up to its idle deadline after it falls due,
      // so both thresholds widen by that deadline; otherwise a healthy short-interval gated skill reads
      // stale on every normal deferral.
      const idleWidenMs = skill.frontmatter.run_when === 'idle' && idleGateEnabled()
        ? resolveSkillDeadlineMs(skill.frontmatter, idleCfg)
        : 0;

      try {
        const interval = parseExpression(skill.frontmatter.cron, { tz: 'UTC' });
        const next1 = interval.next().toDate();
        const next2 = interval.next().toDate();
        const intervalMs = next2.getTime() - next1.getTime();
        const timeSinceSuccess = now - new Date(lastSuccess.timestamp).getTime();
        // Applied uniformly: stale when >2x interval (+4h if cost_tier-deferred,
        // + idle deadline if run_when: idle)
        // AND at least 30 minutes (+4h if cost_tier-deferred, + idle deadline if run_when: idle) (P2-16, widened 2026-08-23)
        const minMs = (deferredByCostTier ? 30 * 60_000 + PEAK_WINDOW_MS : 30 * 60_000) + idleWidenMs;
        if (timeSinceSuccess > 2 * intervalMs + (deferredByCostTier ? PEAK_WINDOW_MS : 0) + idleWidenMs && timeSinceSuccess > minMs) {
          const hoursAgo = Math.round(timeSinceSuccess / 3600000);
          alerts.push(`${skill.name}: last success ${hoursAgo}h ago (interval: ${Math.round(intervalMs / 3600000)}h)`);
          alertNames.push(skill.name);
        }
      } catch { /* skip invalid cron */ }
    }

    if (alerts.length > 0) {
      const msg = alerts.join('\n');
      log('warn', 'maintenance', `${alerts.length} stale skill(s) detected (dead-man's switch)`, { skills: alerts });
      await notifyUser(
        'Stale Skills Detected',
        msg,
        { dedupKey: stalenessDedupKey(alertNames), severity: 'warn', runbook: 'runbooks/missed-alert-class.md' },
      ).catch(() => {});
    }

    // Phase 2 — ledger freshness (D4, 2026-09-16). (Its real target was the
    // bot host; the bot-host mode-gate and the ['bot'] exclusion died with the
    // bot at WP-12 — every declared job now runs on the pa host.)
    const readLedgerFn: () => Promise<MaintenanceLedger> = (ctx as any).readLedger || defaultReadLedger;
    const declaredJobs: readonly MaintenanceJob[] =
      (ctx as any).declaredJobs || (await import('../registry.js')).MAINTENANCE_JOBS;
    let overrides: MaintenanceOverrides = (ctx as any).maintenanceOverrides ?? {};
    if (!(ctx as any).maintenanceOverrides) {
      try {
        const cfg = await (await import('../../../config.js')).loadConfig();
        overrides = (cfg.maintenance ?? {}) as MaintenanceOverrides;
      } catch {
        overrides = (ctx as any).maintenanceOverrides ? overrides : {};
      }
    }
    const staleJobs = findStaleLedgerJobs(
      await readLedgerFn(), declaredJobs, overrides, now,
    );
    if (staleJobs.length > 0) {
      log('warn', 'maintenance', `${staleJobs.length} declared job(s) with no ledger attempt or skip for 15 min (ledger freshness)`, {
        jobs: staleJobs.map((s) => ({ name: s.name, host: s.host, ageMin: Math.round(s.ageMs / MINUTE) })),
      });
      await notifyUser('Maintenance ledger stale', formatLedgerFreshnessBody(staleJobs), {
        dedupKey: ledgerFreshnessDedupKey(staleJobs),
        severity: 'error',
      }).catch(() => {});
    }

    // Phase 2b — model catalogue freshness (operator directive 2026-12-04): the
    // catalogue is the single source of truth for model metadata; a stopped writer
    // must page, never stay silent.
    const catalogPath = modelCatalogPath();
    const catalogExists: boolean = (ctx as any).catalogExists ?? existsSync(catalogPath);
    const catalogFile = (ctx as any).catalogFile !== undefined
      ? (ctx as any).catalogFile
      : (catalogExists ? readModelCatalogFile(catalogPath) : null);
    const catalogState = catalogFreshness(catalogFile, catalogExists, now);
    if (catalogState.status !== 'fresh') {
      const ageHours = catalogState.ageMs === null ? null : Math.round(catalogState.ageMs / 3_600_000);
      const title = catalogState.status === 'stale' ? 'Model catalogue is stale' : 'Model catalogue unavailable';
      const body = catalogState.status === 'stale'
        ? `The model catalogue has not been rewritten for ${ageHours}h (last written ${catalogFile!.generatedAt}). `
          + 'The daily job `cli-model-catalog` rewrites it; until it runs, every model list that reads it is out of date. '
          + 'Check `pa maintenance status` for `cli-model-catalog`, or run `pa maintenance run cli-model-catalog`.'
        : `The model catalogue is ${catalogState.status} at ${catalogPath}. `
          + 'The daily job `cli-model-catalog` rewrites it. Until it does, each reader uses its own older or built-in list instead: '
          + 'the Models page shows the models declared in config and seen in past runs, the model router its shipped profiles, '
          + 'the free stack its frozen chain floor, the Antigravity judge the CLI\'s own default, '
          + 'and the opencode free-model picker stops with exit code 2. '
          + 'Check `pa maintenance status` for `cli-model-catalog`, or run `pa maintenance run cli-model-catalog`.';
      const catalogKey = 'model-catalog-' + catalogState.status;
      const bodyLogged = !catalogAlertBodyLogged.has(catalogKey);
      if (bodyLogged) catalogAlertBodyLogged.add(catalogKey);
      log('warn', 'maintenance', `model catalogue ${catalogState.status}`, {
        status: catalogState.status,
        ageHours,
        ...(bodyLogged ? { body } : {}),
      });
      await notifyUser(title, body, {
        dedupKey: `model-catalog-${catalogState.status}`,
        severity: 'error',
      }).catch(() => {});
    }

    // Phase 2c — model catalogue content health (2026-12-04): a fresh
    // `generatedAt` only says the job wrote a file. When no worker's lineup
    // came from a live source, or the file lists no worker, the last run
    // produced nothing usable and the JOB must be paged, not the file's age.
    const catalogHealth = catalogState.status === 'fresh' && catalogFile
      ? catalogContentHealth(catalogFile)
      : null;
    if (catalogHealth && catalogHealth.status === 'unusable') {
      const shown = [...catalogHealth.stale, ...catalogHealth.broken];
      const how = shown.length > 0
        ? `no assistant's lineup came from a live source: ${shown.length} (${shown.join(', ')}) still show the last known lineup. `
          + 'Every model list is out of date until the daily job succeeds. '
        : 'it lists no assistant at all. ';
      const body = `Today's model list was rewritten but ${how}`
        + 'Check `pa maintenance status` for the job `cli-model-catalog`, or run `pa maintenance run cli-model-catalog`.';
      const catalogKey = 'model-catalog-unusable';
      const bodyLogged = !catalogAlertBodyLogged.has(catalogKey);
      if (bodyLogged) catalogAlertBodyLogged.add(catalogKey);
      log('warn', 'maintenance', 'model catalogue unusable', {
        stale: catalogHealth.stale, broken: catalogHealth.broken, unverified: catalogHealth.unverified,
        ...(bodyLogged ? { body } : {}),
      });
      await notifyUser('Model catalogue has no usable lineup', body, {
        dedupKey: 'model-catalog-unusable',
        severity: 'error',
      }).catch(() => {});
    }

    // Phase 3 — stall-evidence drain (C5/C11/C12, 2026-09-16).
    const drain = drainStallRecords(now);

    return {
      touched: alerts.length + staleJobs.length + drain.drained,
      detail: {
        skills: alerts,
        staleJobs: staleJobs.map((s) => `${s.host}/${s.name}`),
        stallRecordsDrained: drain.drained,
        catalog: {
          status: catalogState.status,
          ageHours: catalogState.ageMs === null ? null : Math.round(catalogState.ageMs / 3_600_000),
          health: catalogHealth,
        },
      },
    };
  },
};
