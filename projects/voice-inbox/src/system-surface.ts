/**
 * The unified System surface's data (2026-10-29): GET /api/v1/system/attention
 * and GET /api/v1/system/activity — the two feeds behind the PWA's one System
 * control (topbar glyph + badge). The surface design: everything that is not a
 * conversation lives behind it (Attention → Activity → Settings); infrastructure
 * notifications point here and never enter a conversation.
 *
 * Attention derives ONLY from failures — a lane run `failed`/`escalated`, a
 * maintenance job with consecutiveFailures > 0, a doctor verdict
 * DEGRADED/BLOCKED, or an infra alert the escalation router wrote for an
 * escalation with no operator conversation (no-junk-threads, 2026-10-29: that
 * alert never mints a thread) — so the badge counts what needs attention and
 * nothing else. A failing infrastructure run is always loud (a notification
 * fires on the client diff); a healthy run never appears here.
 *
 * Activity merges what the system ran/decided into one browsable feed:
 * background runs (the async-work registry), the maintenance ledger,
 * the self-improver audit trail, systemic findings, and the last doctor
 * verdict. Read-only, newest first, capped. Every source is tolerant: a
 * missing or corrupt file contributes nothing — zero guesses, the same
 * fail-open rule as every reader in this package.
 *
 * pa/dist import rule (the system-status.ts / identity.ts precedent): the lane
 * registry reader lazily requires pa/dist's readLiveAsyncWork; a fresh
 * worktree without a built pa/dist reads no lanes rather than crashing.
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { paHome } from './config.js';
import type { SystemStatus } from './system-status.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A background run as the surface sees it — the AsyncWorkRow subset read. */
export interface SystemLaneRow {
  laneId: string;
  taskId: string | null;
  brief: string | null;
  state: 'started' | 'running' | 'blocked' | 'done' | 'failed' | 'escalated';
  startedAt: string | null;
  lastTransitionAt: string | null;
  live: boolean;
  note: string;
}

/** One row of the Needs-attention section (and the topbar badge count). */
export interface AttentionItem {
  id: string;
  kind: 'lane-failed' | 'lane-escalated' | 'job-failing' | 'doctor-problem' | 'infra-alert';
  title: string;
  detail: string;
  at: string;
  /** A `vi-` task id — the row deep-links into its conversation. */
  taskId: string | null;
  /** The escalation's ref id — the investigate pointer for infra alerts
   *  (`pa ref <refId>`). Absent for the derived lane/job/doctor rows. */
  refId?: string;
}

/** One infrastructure alert the escalation router wrote for the System
 *  surface (no-junk-threads, 2026-10-29): an escalation with NO operator
 *  conversation behind it never mints a thread — the router records it here
 *  and the Attention derivation renders it. */
export interface InfraAlertRow {
  key: string;
  subject: string;
  body: string;
  refId: string | null;
  laneId: string | null;
  brief: string | null;
  taskId: string | null;
  at: string;
}

/** One row of the Activity feed. */
export interface ActivityItem {
  id: string;
  kind: 'lane' | 'maintenance' | 'improver' | 'finding' | 'doctor';
  title: string;
  detail: string;
  at: string;
  state: string | null;
}

/** Injectable state for the pure derivations (tests build these by hand). */
export interface SystemSurfaceInput {
  lanes: SystemLaneRow[];
  maintenance: MaintenanceJobRow[];
  improver: ImproverAuditRow[];
  findings: SystemicFindingRow[];
  doctor: DoctorVerdictRow | null;
  /** Infra alerts written by pa's async-escalation-router for escalations
   *  with no operator conversation (no-junk-threads, 2026-10-29). Optional —
   *  absent reads as none, so existing fixtures compile unchanged. */
  infraAlerts?: InfraAlertRow[];
  now: number;
}

export interface MaintenanceJobRow {
  name: string;
  firstSeenAt: string | null;
  lastAttemptAt: string | null;
  lastRunAt: string | null;
  lastOutcome: string | null;
  lastSkipReason: string | null;
  consecutiveFailures: number;
  lastError: string | null;
}

export interface ImproverAuditRow {
  ts: string;
  draft: string;
  action: string;
}

export interface SystemicFindingRow {
  family: string;
  lastSeen: string | null;
  lastDisposition: string | null;
  lastCount: number | null;
}

export interface DoctorVerdictRow {
  finishedAt: string;
  key: string;
  plainSummary: string;
}

export interface SystemSurfaceDeps {
  /** `~/.pa` — overridable for tests (temp dirs). */
  paHomeDir?: string;
  /** Production impl lazily requires pa/dist; tests inject fixtures. */
  readAsyncWorkFn?: (windowMs: number) => Promise<SystemLaneRow[]>;
  /** Tests: the UNCACHED lane read + cold budget that the bounded cache fronts
   *  (readAsyncWorkFn bypasses the cache entirely, so it cannot exercise it). */
  laneRead?: { fetchFn: (windowMs: number) => Promise<SystemLaneRow[]>; coldBudgetMs: number };
  /** Production impl calls doctor.ts's handleDoctorStatus; tests inject. */
  doctorStatusFn?: () => {
    lastRun: { finishedAt: string; key: string; plainSummary: string } | null;
  } | null;
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Readers (all fail-open: missing/corrupt → empty, never a throw)
// ---------------------------------------------------------------------------

const LANE_STATES = ['started', 'running', 'blocked', 'done', 'failed', 'escalated'];

/** The async-work registry (pa's readLiveAsyncWork), lazily required from
 *  pa/dist so the voice-inbox package never hard-depends on a pa build. A row
 *  that does not parse cleanly is dropped, never guessed. */
export function readLaneRows(windowMs: number): Promise<SystemLaneRow[]> {
  return cachedLaneRows(readLaneRowsUncached, windowMs).then((r) => r.rows);
}

/**
 * Bounded, single-flight front for the lane registry read (2026-11-23).
 * pa's readLiveAsyncWork walks a 24 h observations window and, right after a
 * server restart, lazily loads pa/dist first: measured on the real box,
 * GET /system/attention answered in 21 ms at the median but 9.9 s / 39 s on
 * cold calls, and the PWA polls it every 3 s. So: a snapshot younger than
 * LANE_CACHE_FRESH_MS is served as is; an older one (up to LANE_CACHE_MAX_STALE_MS)
 * is served at once while ONE background read refreshes it; only a cold or
 * ancient cache waits, and then for at most `coldBudgetMs` — past that the
 * caller gets the last rows (or none) flagged `partial: true` — "not yet
 * known", never "known empty" — and the read keeps going to fill the cache.
 * `mode: 'full'` (failure detail, opened deliberately) never takes that exit:
 * it awaits the real read. Fail-open like every reader here: a FAILED read
 * (the fetch rejects — e.g. pa/dist did not load) caches nothing and is never
 * an all-clear: the caller gets the last good rows if any were cached, else
 * `partial: true` ("not known"). The handler never throws.
 */
export const LANE_CACHE_FRESH_MS = 5_000;
export const LANE_CACHE_MAX_STALE_MS = 120_000;
export const LANE_COLD_BUDGET_MS = 3_000;

let laneCache: { rows: SystemLaneRow[]; at: number; windowMs: number } | null = null;
/** Resolves true when the read landed in the cache, false when it failed. */
let laneInflight: Promise<boolean> | null = null;

export function __resetLaneRowsCacheForTests(): void {
  laneCache = null;
  laneInflight = null;
}

export function cachedLaneRows(
  fetchFn: (windowMs: number) => Promise<SystemLaneRow[]>,
  windowMs: number,
  nowFn: () => number = Date.now,
  coldBudgetMs: number = LANE_COLD_BUDGET_MS,
  mode: 'bounded' | 'full' = 'bounded',
): Promise<{ rows: SystemLaneRow[]; partial: boolean }> {
  const cache = laneCache && laneCache.windowMs === windowMs ? laneCache : null;
  const age = cache ? nowFn() - cache.at : Infinity;
  if (cache && age < LANE_CACHE_FRESH_MS) return Promise.resolve({ rows: cache.rows, partial: false });
  if (!laneInflight) {
    laneInflight = Promise.resolve()
      .then(() => fetchFn(windowMs))
      .then((rows) => {
        laneCache = { rows, at: nowFn(), windowMs };
        return true;
      }, () => false /* fail-open: keep whatever the cache held, cache nothing new */)
      .finally(() => { laneInflight = null; });
  }
  if (mode === 'bounded' && cache && age < LANE_CACHE_MAX_STALE_MS) return Promise.resolve({ rows: cache.rows, partial: false });
  const pending = laneInflight;
  // A landed read answers its rows; a FAILED one answers the last good cache
  // (any age) or, with none, `partial: true` — never a bare empty all-clear.
  const settled = (ok: boolean): { rows: SystemLaneRow[]; partial: boolean } => {
    const good = laneCache && laneCache.windowMs === windowMs ? laneCache : null;
    if (ok) return { rows: good ? good.rows : [], partial: false };
    return good ? { rows: good.rows, partial: false } : { rows: [], partial: true };
  };
  if (mode === 'full') return pending.then(settled);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ rows: cache ? cache.rows : [], partial: true }), coldBudgetMs);
    timer.unref?.();
    pending.then((ok) => {
      clearTimeout(timer);
      resolve(settled(ok));
    });
  });
}

async function readLaneRowsUncached(windowMs: number): Promise<SystemLaneRow[]> {
  // A failed read THROWS (cachedLaneRows treats it as a failure, never as an
  // empty success): a transient pa/dist load error must not read as all-clear.
  const req = createRequire(import.meta.url);
  const mod = req('../../../pa/dist/src/lib/observations.js') as {
    readLiveAsyncWork?: (now: number, opts: { windowMs: number }) => Promise<unknown>;
  };
  if (typeof mod.readLiveAsyncWork !== 'function') throw new Error('readLiveAsyncWork missing from pa/dist');
  const rows = await mod.readLiveAsyncWork(Date.now(), { windowMs });
  if (!Array.isArray(rows)) throw new Error('readLiveAsyncWork returned a non-array');
  const out: SystemLaneRow[] = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const laneId = typeof o.laneId === 'string' ? o.laneId : '';
    if (!laneId) continue;
    const state = String(o.state ?? '');
    if (!LANE_STATES.includes(state)) continue;
    out.push({
      laneId,
      taskId: typeof o.taskId === 'string' ? o.taskId : null,
      brief: typeof o.brief === 'string' ? o.brief : null,
      state: state as SystemLaneRow['state'],
      startedAt: typeof o.startedAt === 'string' ? o.startedAt : null,
      lastTransitionAt: typeof o.lastTransitionAt === 'string' ? o.lastTransitionAt : null,
      live: o.live === true,
      note: typeof o.note === 'string' ? o.note : '',
    });
  }
  return out;
}

/** `~/.pa/maintenance-state.json` — the maintenance ledger's per-job rows. */
export function readMaintenanceJobs(dir?: string): MaintenanceJobRow[] {
  const base = dir ?? paHome();
  let raw: string;
  try {
    raw = readFileSync(join(base, 'maintenance-state.json'), 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as { jobs?: Record<string, Record<string, unknown>> };
    const jobs = parsed?.jobs;
    if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) return [];
    return Object.entries(jobs).map(([name, j]) => ({
      name,
      firstSeenAt: typeof j.firstSeenAt === 'string' ? j.firstSeenAt : null,
      lastAttemptAt: typeof j.lastAttemptAt === 'string' ? j.lastAttemptAt : null,
      lastRunAt: typeof j.lastRunAt === 'string' ? j.lastRunAt : null,
      lastOutcome: typeof j.lastOutcome === 'string' ? j.lastOutcome : null,
      lastSkipReason: typeof j.lastSkipReason === 'string' ? j.lastSkipReason : null,
      consecutiveFailures: typeof j.consecutiveFailures === 'number' ? j.consecutiveFailures : 0,
      lastError: typeof j.lastError === 'string' ? j.lastError : null,
    }));
  } catch {
    return [];
  }
}

/** Tail of `~/.pa/self-improver-audit.jsonl` — the improvement decisions. The
 *  file can grow unbounded, so read only the last `tailBytes` and keep the
 *  newest `cap` parseable rows. */
export function readImproverAudit(dir?: string, tailBytes = 65536, cap = 40): ImproverAuditRow[] {
  const base = dir ?? paHome();
  const file = join(base, 'self-improver-audit.jsonl');
  let raw = '';
  try {
    const st = statSyncOf(file);
    if (!st) return [];
    raw = readFileSync(file, 'utf8');
    if (raw.length > tailBytes) raw = raw.slice(-tailBytes);
  } catch {
    return [];
  }
  const out: ImproverAuditRow[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t) as Record<string, unknown>;
      const ts = typeof o.ts === 'string' ? o.ts : '';
      const draft = typeof o.draft === 'string' ? o.draft : '';
      const action = typeof o.action === 'string' ? o.action : '';
      if (!ts || Number.isNaN(Date.parse(ts)) || !draft || !action) continue;
      out.push({ ts, draft, action });
    } catch {
      // malformed line — skipped, never fatal
    }
  }
  return out.slice(-cap);
}

// node:fs statSync under a tolerant alias so a missing file reads as absent.
function statSyncOf(file: string): { size: number } | null {
  try {
    const st = statSync(file);
    return { size: st.size };
  } catch {
    return null;
  }
}

/** `~/.pa/systemic-findings.json` — detector-census families, newest first. */
export function readFindings(dir?: string, cap = 20): SystemicFindingRow[] {
  const base = dir ?? paHome();
  let raw: string;
  try {
    raw = readFileSync(join(base, 'systemic-findings.json'), 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as { families?: Record<string, Record<string, unknown>> };
    const families = parsed?.families;
    if (!families || typeof families !== 'object' || Array.isArray(families)) return [];
    const rows: SystemicFindingRow[] = [];
    for (const [family, f] of Object.entries(families)) {
      rows.push({
        family,
        lastSeen: typeof f.lastSeen === 'string' ? f.lastSeen : null,
        lastDisposition: typeof f.lastDisposition === 'string' ? f.lastDisposition : null,
        lastCount: typeof f.lastCount === 'number' ? f.lastCount : null,
      });
    }
    rows.sort((a, b) => tsMs(b.lastSeen) - tsMs(a.lastSeen));
    return rows.slice(0, cap);
  } catch {
    return [];
  }
}

/** ISO-or-null → epoch ms (NaN-safe). */
function tsMs(iso: string | null): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/** `~/.pa/infra-alerts.json` — infrastructure alerts pa's escalation router
 *  wrote INSTEAD of minting a thread (no-junk-threads, 2026-10-29). Flat map,
 *  dedup key → record. Tolerant: a missing or corrupt file contributes
 *  nothing — zero guesses, the same fail-open rule as every reader here. */
export function readInfraAlerts(dir?: string): InfraAlertRow[] {
  const base = dir ?? paHome();
  let raw: string;
  try {
    raw = readFileSync(join(base, 'infra-alerts.json'), 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw.replace(/^﻿/, '')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const rows: InfraAlertRow[] = [];
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const o = value as Record<string, unknown>;
      const subject = typeof o.subject === 'string' ? o.subject : '';
      const body = typeof o.body === 'string' ? o.body : '';
      const at = typeof o.at === 'string' ? o.at : '';
      if (!key || !subject || !body || !Number.isFinite(Date.parse(at))) continue;
      rows.push({
        key,
        subject,
        body,
        refId: typeof o.refId === 'string' && o.refId !== '' ? o.refId : null,
        laneId: typeof o.laneId === 'string' && o.laneId !== '' ? o.laneId : null,
        brief: typeof o.brief === 'string' && o.brief !== '' ? o.brief : null,
        taskId: typeof o.taskId === 'string' && o.taskId !== '' ? o.taskId : null,
        at,
      });
    }
    return rows;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Derivations (PURE — the can-fail proof sites)
// ---------------------------------------------------------------------------

/** Doctor verdicts older than this no longer need attention. */
export const DOCTOR_ATTENTION_MAX_AGE_MS = 24 * 60 * 60_000;

/** Infra alerts (no-junk-threads) age out on the same 24 h bound as the
 *  router's own dedup/retention window — the alert is gone when its
 *  escalation is deliverable again. */
export const INFRA_ALERT_ATTENTION_MAX_AGE_MS = 24 * 60 * 60_000;

/** The Needs-attention list: failures only, never healthy runs. A failing
 *  infrastructure run MUST land here (the badge and the notification diff read
 *  this); a healthy one must never. */
export function deriveAttention(input: SystemSurfaceInput): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const lane of input.lanes) {
    if (lane.state === 'failed' || lane.state === 'escalated') {
      items.push({
        id: 'lane-' + lane.laneId,
        kind: lane.state === 'failed' ? 'lane-failed' : 'lane-escalated',
        title: lane.brief
          ? 'Background run ' + lane.brief + ' didn’t finish'
          : 'A background run didn’t finish',
        detail: lane.note || 'It needs a decision before its work continues.',
        at: lane.lastTransitionAt || lane.startedAt || new Date(input.now).toISOString(),
        taskId: lane.taskId,
      });
    }
  }
  for (const job of input.maintenance) {
    if (job.consecutiveFailures > 0) {
      items.push({
        id: 'job-' + job.name,
        kind: 'job-failing',
        title: 'Job ' + job.name + ' keeps failing',
        detail: (job.consecutiveFailures === 1 ? '1 failed attempt' : job.consecutiveFailures + ' failed attempts') +
          (job.lastAttemptAt ? ' — last at ' + job.lastAttemptAt : ''),
        at: job.lastAttemptAt || job.lastRunAt || new Date(input.now).toISOString(),
        taskId: null,
      });
    }
  }
  if (input.doctor && input.doctor.key !== 'HEALTHY' && input.doctor.key !== 'FIXED') {
    const age = input.now - (Date.parse(input.doctor.finishedAt) || 0);
    if (age >= 0 && age <= DOCTOR_ATTENTION_MAX_AGE_MS) {
      items.push({
        id: 'doctor-' + input.doctor.finishedAt,
        kind: 'doctor-problem',
        title: 'Health check reports ' + input.doctor.key,
        detail: input.doctor.plainSummary || 'Open the Health section for the report.',
        at: input.doctor.finishedAt,
        taskId: null,
      });
    }
  }
  // Infra alerts (no-junk-threads): the router's own record of an escalation
  // that had NO operator conversation behind it — the thread was never minted,
  // so this row is where the operator sees it. Failures stay loud: the client
  // notification diff reads this same list.
  for (const alert of input.infraAlerts ?? []) {
    const at = Date.parse(alert.at);
    if (!Number.isFinite(at)) continue;
    const age = input.now - at;
    if (age < 0 || age > INFRA_ALERT_ATTENTION_MAX_AGE_MS) continue;
    items.push({
      id: 'alert-' + slug(alert.key),
      kind: 'infra-alert',
      title: alert.subject,
      detail: alert.body,
      at: alert.at,
      taskId: alert.taskId,
      ...(alert.refId ? { refId: alert.refId } : {}),
    });
  }
  return items;
}

/** The failure detail behind one attention id: 'job-<name>' | 'lane-<laneId>' | 'doctor-<ts>'.
 *  Unknown/malformed ids and missing sources return null — the caller answers 404, never a guessed shape (zero-guess rule). */
export function deriveFailureDetail(
  input: SystemSurfaceInput,
  id: string
): Record<string, unknown> | null {
  // job-<name>
  if (id.startsWith('job-')) {
    const name = id.slice(4);
    const job = input.maintenance.find((j) => j.name === name);
    if (!job) return null;
    return {
      id: 'job-' + job.name,
      kind: 'job',
      name: job.name,
      title: 'Job ' + job.name,
      attempts: job.consecutiveFailures,
      firstSeenAt: job.firstSeenAt,
      lastAttemptAt: job.lastAttemptAt,
      lastRunAt: job.lastRunAt,
      lastOutcome: job.lastOutcome,
      lastSkipReason: job.lastSkipReason,
      lastError: job.lastError ? job.lastError.trim() : null,
    } as Record<string, unknown>;
  }
  // lane-<laneId>
  if (id.startsWith('lane-')) {
    const laneId = id.slice(5);
    const lane = input.lanes.find((l) => l.laneId === laneId);
    if (!lane) return null;
    return {
      id: 'lane-' + lane.laneId,
      kind: 'lane',
      laneId: lane.laneId,
      taskId: lane.taskId,
      brief: lane.brief,
      state: lane.state,
      note: lane.note,
      startedAt: lane.startedAt,
      lastTransitionAt: lane.lastTransitionAt,
    } as Record<string, unknown>;
  }
  // doctor-<ts>
  if (id.startsWith('doctor-')) {
    const ts = id.slice(7);
    if (input.doctor && input.doctor.key && input.doctor.finishedAt === ts) {
      const finishedAt = Date.parse(ts);
      if (isFinite(finishedAt)) {
        return {
          id: 'doctor-' + ts,
          kind: 'doctor',
          finishedAt: input.doctor.finishedAt,
          key: input.doctor.key,
          plainSummary: input.doctor.plainSummary,
        } as Record<string, unknown>;
      }
    }
    return null;
  }
  // alert-<slug(key)> — an infra alert the escalation router wrote instead of
  // minting a thread (no-junk-threads). The slug is the same one that built
  // the attention id, so a deep link resolves.
  if (id.startsWith('alert-')) {
    const alert = (input.infraAlerts ?? []).find((a) => 'alert-' + slug(a.key) === id);
    if (!alert) return null;
    return {
      id,
      kind: 'infra-alert',
      laneId: alert.laneId,
      brief: alert.brief,
      taskId: alert.taskId,
      refId: alert.refId,
      title: alert.subject,
      detail: alert.body,
      at: alert.at,
    } as Record<string, unknown>;
  }
  // unknown/malformed id
  return null;
}

/** The Activity feed: what ran, when, what it decided. Read-only, newest
 *  first, capped at ACTIVITY_CAP rows. */
export const ACTIVITY_CAP = 80;

export function deriveActivity(input: SystemSurfaceInput): ActivityItem[] {
  const items: ActivityItem[] = [];
  for (const lane of input.lanes) {
    // Audit-fix wave AF-15: escalated is the one state that asks the operator;
    // an unlisted state reads 'unknown', never a claim that the operator is
    // needed. readLaneRows admits only the six LANE_STATES today, so the last
    // arm guards future readers.
    const word = lane.state === 'started' ? 'starting'
      : lane.state === 'running' ? 'working'
      : lane.state === 'blocked' ? 'blocked'
      : lane.state === 'done' ? 'done'
      : lane.state === 'failed' ? 'failed'
      : lane.state === 'escalated' ? 'needs you'
      : 'unknown';
    items.push({
      id: 'lane-' + lane.laneId,
      kind: 'lane',
      title: lane.brief ? 'Background run ' + lane.brief : 'Background run',
      detail: lane.note,
      at: lane.lastTransitionAt || lane.startedAt || new Date(input.now).toISOString(),
      state: word,
    });
  }
  for (const job of input.maintenance) {
    items.push({
      id: 'job-' + job.name,
      kind: 'maintenance',
      title: 'Job ' + job.name,
      detail: job.lastOutcome === 'skipped' && job.lastSkipReason
        ? 'skipped — ' + job.lastSkipReason
        : (job.lastOutcome || 'no run yet'),
      at: job.lastAttemptAt || job.lastRunAt || new Date(input.now).toISOString(),
      state: job.lastOutcome,
    });
  }
  for (const a of input.improver) {
    items.push({
      id: 'improver-' + a.ts + '-' + slug(a.draft),
      kind: 'improver',
      title: 'Improvement: ' + a.draft,
      detail: a.action,
      at: a.ts,
      state: a.action,
    });
  }
  for (const f of input.findings) {
    items.push({
      id: 'finding-' + slug(f.family),
      kind: 'finding',
      title: 'Finding: ' + f.family,
      detail: (f.lastCount != null ? f.lastCount + ' occurrence(s) — ' : '') + (f.lastDisposition || ''),
      at: f.lastSeen || new Date(input.now).toISOString(),
      state: f.lastDisposition,
    });
  }
  if (input.doctor) {
    items.push({
      id: 'doctor-' + input.doctor.finishedAt,
      kind: 'doctor',
      title: 'Health check',
      detail: input.doctor.plainSummary,
      at: input.doctor.finishedAt,
      state: input.doctor.key,
    });
  }
  items.sort((a, b) => tsMs(b.at) - tsMs(a.at));
  return items.slice(0, ACTIVITY_CAP);
}

/** Lowercase, non-alphanumeric runs → '-', trimmed, ≤48 chars — stable ids. */
function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

// ---------------------------------------------------------------------------
// Handlers (mounted in routes.ts; deps injectable for tests)
// ---------------------------------------------------------------------------

/** 24 h lane window: failures stay visible until the registry prunes them. */
const LANE_WINDOW_MS = 24 * 60 * 60_000;

/** Boot warm-up (server.ts, once at listen): loads pa/dist and fills the lane
 *  cache so the first System open after a restart is not the cold read. */
export function prewarmLaneRows(): void {
  readLaneRows(LANE_WINDOW_MS).catch(() => {});
}

function assembleInput(
  deps: SystemSurfaceDeps,
  mode: 'bounded' | 'full' = 'bounded',
): Promise<{ input: SystemSurfaceInput; partial: boolean }> {
  const dir = deps.paHomeDir;
  const now = deps.now ? deps.now() : Date.now();
  const readLanes: Promise<{ rows: SystemLaneRow[]; partial: boolean }> = deps.readAsyncWorkFn
    ? deps.readAsyncWorkFn(LANE_WINDOW_MS).then((rows) => ({ rows, partial: false }))
    : cachedLaneRows(
      deps.laneRead?.fetchFn ?? readLaneRowsUncached, LANE_WINDOW_MS, Date.now,
      deps.laneRead?.coldBudgetMs ?? LANE_COLD_BUDGET_MS, mode,
    );
  return readLanes.then(({ rows: lanes, partial }) => {
    const doctorStatus = deps.doctorStatusFn ? deps.doctorStatusFn() : null;
    const lastRun = doctorStatus && typeof doctorStatus === 'object' ? doctorStatus.lastRun : null;
    const doctor = lastRun
      ? { finishedAt: lastRun.finishedAt, key: lastRun.key, plainSummary: lastRun.plainSummary }
      : null;
    const input = {
      lanes,
      maintenance: readMaintenanceJobs(dir),
      improver: readImproverAudit(dir),
      findings: readFindings(dir),
      doctor,
      infraAlerts: readInfraAlerts(dir),
      now,
    } as SystemSurfaceInput;
    return { input, partial };
  });
}

export async function handleSystemAttention(
  deps: SystemSurfaceDeps = {},
): Promise<{ status: number; body: { ok: true; attention: AttentionItem[]; partial?: true } }> {
  const { input, partial } = await assembleInput(deps);
  // `partial: true` = the lane registry read overran its budget, so a real lane
  // failure may be missing: the client must treat it as not-yet-loaded, never
  // as an all-clear.
  return { status: 200, body: { ok: true, attention: deriveAttention(input), ...(partial ? { partial: true as const } : {}) } };
}

export async function handleSystemActivity(
  deps: SystemSurfaceDeps = {},
): Promise<{ status: number; body: { ok: true; activity: ActivityItem[] } }> {
  const { input } = await assembleInput(deps);
  return { status: 200, body: { ok: true, activity: deriveActivity(input) } };
}

export async function handleSystemFailure(
  id: string | null,
  deps: SystemSurfaceDeps = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!id) {
    return { status: 400, body: { ok: false, error: 'missing id' } };
  }
  // Opened deliberately: await the real read (a few seconds is fine) so a real
  // lane failure never 404s off a budget-capped empty answer.
  const { input } = await assembleInput(deps, 'full');
  const detail = deriveFailureDetail(input, id);
  if (!detail) {
    return { status: 404, body: { ok: false, error: 'not found' } };
  }
  return { status: 200, body: { ok: true, failure: detail } };
}

// ---------------------------------------------------------------------------
// Member-class canned shapes (member-tenant leak fence WP-11, spec §3.5)
// ---------------------------------------------------------------------------

/**
 * The canned System status a MEMBER session receives from
 * GET /api/v1/system/status: the same wire shape the operator's collector
 * produces, filled with honest zeros/empties. The real collector spawns
 * `scripts/system_status.py` and reports OPERATOR machine-global state
 * (task ids/titles/topics, worker pids, disks, memory) — a member session
 * gets this zeroed shape instead and the collector is never spawned for her.
 * `generated_at` is fresh so the client never reads the shape as a stale
 * snapshot; every count is zero so the System surface renders its normal
 * empty states.
 */
export function memberSystemStatus(now: number = Date.now()): SystemStatus {
  return {
    generated_at: now,
    threads: {
      running_count: 0,
      queued_count: 0,
      running: [],
      queued: [],
      by_status: {},
      active_topic_count: 0,
      total_topic_count: 0,
    },
    workers: {
      processes: [],
      alive_count: 0,
      slot_used: 0,
      slot_ceiling: 0,
      slot_ceiling_derived: false,
    },
    health: { catchup_pid: null, catchup_alive: false },
    system: {
      cpu_percent: 0,
      cpu_count: null,
      mem_total: 0,
      mem_used: 0,
      mem_percent: 0,
      disks: {},
      boot_time: 0,
      uptime_secs: 0,
    },
    assistant_mem_bytes: 0,
    pa_dir_size: { bytes: 0, files: 0, computed_at: now },
  };
}

/**
 * The canned surface body a MEMBER session receives from
 * GET /api/v1/system/attention and /system/activity: the same
 * `{ok, attention|activity}` wire shape with an empty list — the System
 * surface's normal empty state. Operator briefs, task ids and failure
 * content never reach a member session.
 */
export function memberSystemSurfaceBody(
  kind: 'attention' | 'activity'
): { ok: true; attention?: AttentionItem[]; activity?: ActivityItem[] } {
  return kind === 'attention' ? { ok: true, attention: [] } : { ok: true, activity: [] };
}
