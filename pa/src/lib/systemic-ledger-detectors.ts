/**
 * Ledger-backed systemic detectors (D1, D2, D6, D7, D10) — the 2026-09-28 systemic-failure spec, §4.
 * WP-0 lands compiling stubs; WP-B replaces the bodies with the real implementations.
 */
import type Database from 'better-sqlite3';
import { openSqliteDb } from './sqlite-driver.js';
import { existsSync } from 'fs';
import { join } from 'path';
import type {
  DetectorContext,
  DetectorFactory,
  DetectorOutput,
  Finding,
  MinorSignal,
  Evidence,
  ComplaintCluster,
  ComplaintSample,
} from './systemic-types.js';
import { SYSTEMIC_FAMILY, MAJOR_RULE, MINOR_SIGNAL } from './systemic-types.js';
import { VOICE_INBOX_TERMINAL_STATES } from './voice-inbox-ledger.js';
import { readSystemicState } from './systemic-state.js';
import { readFixLedger } from './fix-ledger.js';

/** Receipt-marker regex — twin of `RECEIPT_MARKER_RE` in
 *  projects/voice-inbox/scripts/task_complete.py and check_routed_work.py (§4 D6). */
export const D6_RECEIPT_MARKER_RE = /Command output|exit 0|\{"ok"/i;

function ledgerPath(ph: string): string {
  return join(ph, 'voice-inbox', 'ledger.sqlite');
}

function openLedger(ph: string): Database.Database | null {
  const p = ledgerPath(ph);
  if (!existsSync(p)) return null;
  const db = openSqliteDb(p, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 3000');
  return db;
}

// C34 (WP-18, 2026-11-26; §3.9.7 item 5): the ledger-text SELECTs filter to
// operator tenants so a member's request/summary text never becomes detector
// evidence. The filter is SQL-level and conditional on the tenants `role`
// column: a ledger without it (older fixtures) keeps the legacy unfiltered
// SELECT byte-identical. A missing tenants table reads as no role column.
const OPERATOR_TENANT_IN = "tenant_id IN (SELECT tenant_id FROM tenants WHERE role = 'operator')";

function tenantsHaveRoleColumn(db: Database.Database): boolean {
  return (db.prepare('PRAGMA table_info(tenants)').all() as Array<{ name: string }>).some((c) => c.name === 'role');
}

function widen(ctx: DetectorContext): { sinceIso: string; untilIso: string } {
  return { sinceIso: new Date(ctx.sinceMs - 1000).toISOString(), untilIso: new Date(ctx.untilMs + 1000).toISOString() };
}

function inWindow(ts: string, ctx: DetectorContext): boolean {
  const ms = Date.parse(ts);
  return Number.isFinite(ms) && ms >= ctx.sinceMs && ms <= ctx.untilMs;
}

function parsePayload(json: string): Record<string, unknown> {
  try {
    const p = JSON.parse(json);
    return typeof p === 'object' && p !== null ? (p as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Runs a prepared statement via .iterate(), checking ctx.overBudget() every 256 rows;
 *  stops early and reports partial when the budget is exceeded (§4 preamble). */
function collectRows<T>(stmt: Database.Statement, params: unknown[], ctx: DetectorContext): { rows: T[]; partial: boolean } {
  const rows: T[] = [];
  let i = 0;
  let partial = false;
  for (const row of stmt.iterate(...params) as IterableIterator<T>) {
    rows.push(row);
    i += 1;
    if (i % 256 === 0 && ctx.overBudget()) {
      partial = true;
      break;
    }
  }
  return { rows, partial };
}

interface EventRow {
  event_id: number;
  task_id: string;
  payload_json: string;
  ts: string;
}

function queryReroutedEvents(db: Database.Database, ctx: DetectorContext): { rows: EventRow[]; partial: boolean } {
  const { sinceIso, untilIso } = widen(ctx);
  const stmt = db.prepare(
    `SELECT event_id, task_id, payload_json, ts FROM events WHERE kind = 'task.rerouted' AND ts >= ? AND ts <= ? ORDER BY event_id`,
  );
  const { rows, partial } = collectRows<EventRow>(stmt, [sinceIso, untilIso], ctx);
  return { rows: rows.filter((r) => inWindow(r.ts, ctx)), partial };
}

// ---------------------------------------------------------------------------
// D1 — route never picked up (§4)
// ---------------------------------------------------------------------------

const D1_CLASSES: Array<[string, RegExp]> = [
  ['noPickup', /without a worker picking up the route/],
  ['noLiveWorker', /minutes running with no live worker process/],
  ['awaitingNoWorker', /minutes awaiting input with no live worker process/],
  ['runKilled', /previous run's worker processes were killed/],
];

function classifyD1(reason: string): string | null {
  for (const [name, re] of D1_CLASSES) {
    if (re.test(reason)) return name;
  }
  return null;
}

function d1ClassLabel(cls: string): string {
  switch (cls) {
    case 'noPickup':
      return 'no-pickup';
    case 'noLiveWorker':
      return 'no-live-worker';
    case 'awaitingNoWorker':
      return 'awaiting-no-worker';
    case 'runKilled':
      return 'run-killed';
    default:
      return cls;
  }
}

function nearestRankPercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(p * sorted.length);
  const idx = Math.min(Math.max(rank - 1, 0), sorted.length - 1);
  return sorted[idx];
}

/** task.routed + non-steer task.progress events in the window — the single query
 *  every routed→progress consumer runs (D1's stats, D12's queue-wait). Steer
 *  markers and landed markers never count as "progress". */
function collectRoutedProgressRows(
  db: Database.Database,
  ctx: DetectorContext,
): { rows: Array<{ task_id: string; kind: string; ts: string }>; partial: boolean } {
  const { sinceIso, untilIso } = widen(ctx);
  const stmt = db.prepare(
    `SELECT task_id, kind, ts FROM events WHERE kind IN ('task.routed','task.progress') AND ts >= ? AND ts <= ?
       AND NOT (kind = 'task.progress' AND (payload_json LIKE '%"steer_outcome"%' OR payload_json LIKE '%"landed"%'))
     ORDER BY event_id`,
  );
  const { rows, partial } = collectRows<{ task_id: string; kind: string; ts: string }>(stmt, [sinceIso, untilIso], ctx);
  return { rows: rows.filter((r) => inWindow(r.ts, ctx)), partial };
}

function computeRoutedProgressStats(db: Database.Database, ctx: DetectorContext): { stats: Record<string, number>; partial: boolean } {
  const { rows, partial } = collectRoutedProgressRows(db, ctx);
  const filtered = rows;
  const firstRouted = new Map<string, string>();
  const firstProgressAfter = new Map<string, string>();
  for (const row of filtered) {
    if (row.kind === 'task.routed') {
      if (!firstRouted.has(row.task_id)) firstRouted.set(row.task_id, row.ts);
    } else if (row.kind === 'task.progress') {
      const routedTs = firstRouted.get(row.task_id);
      if (routedTs !== undefined && !firstProgressAfter.has(row.task_id) && row.ts >= routedTs) {
        firstProgressAfter.set(row.task_id, row.ts);
      }
    }
  }
  const durations: number[] = [];
  let noProgress = 0;
  for (const [taskId, routedTs] of firstRouted) {
    const progressTs = firstProgressAfter.get(taskId);
    if (progressTs === undefined) {
      noProgress += 1;
      continue;
    }
    durations.push((Date.parse(progressTs) - Date.parse(routedTs)) / 1000);
  }
  durations.sort((a, b) => a - b);
  return {
    stats: {
      routedToProgressP50Sec: nearestRankPercentile(durations, 0.5),
      routedToProgressP90Sec: nearestRankPercentile(durations, 0.9),
      routedNoProgress: noProgress,
    },
    partial,
  };
}

export const detectD1: DetectorFactory = (ctx) => ({
  id: 'D1',
  finish: async (): Promise<DetectorOutput> => {
    const db = openLedger(ctx.paHome);
    if (!db) return { findings: [], minor: [] };
    try {
      const { rows, partial: reroutePartial } = queryReroutedEvents(db, ctx);
      const classCounts: Record<string, number> = { noPickup: 0, noLiveWorker: 0, awaitingNoWorker: 0, runKilled: 0 };
      let otherCount = 0;
      let firstSeen: string | undefined;
      let lastSeen: string | undefined;
      const perTask = new Map<string, { classes: Set<string>; laps: number; lastTs: string }>();
      for (const row of rows) {
        const payload = parsePayload(row.payload_json);
        if (payload.parked === true) continue;
        const reason = typeof payload.reason === 'string' ? payload.reason : '';
        const cls = classifyD1(reason);
        if (cls === null) {
          otherCount += 1;
          continue;
        }
        classCounts[cls] += 1;
        const agg = perTask.get(row.task_id) ?? { classes: new Set<string>(), laps: 0, lastTs: row.ts };
        agg.classes.add(cls);
        agg.laps += 1;
        if (row.ts > agg.lastTs) agg.lastTs = row.ts;
        perTask.set(row.task_id, agg);
        if (firstSeen === undefined || row.ts < firstSeen) firstSeen = row.ts;
        if (lastSeen === undefined || row.ts > lastSeen) lastSeen = row.ts;
      }
      const minor: MinorSignal[] =
        otherCount > 0 ? [{ signal: MINOR_SIGNAL.rerouteOther, owner: 'voice-inbox-fallback', count: otherCount }] : [];
      const count = classCounts.noPickup + classCounts.noLiveWorker + classCounts.awaitingNoWorker + classCounts.runKilled;
      if (count === 0) return { findings: [], minor, ...(reroutePartial ? { partial: true } : {}) };
      const maxLapsPerTask = Math.max(...[...perTask.values()].map((a) => a.laps));
      const { stats: progressStats, partial: progressPartial } = computeRoutedProgressStats(db, ctx);
      const evidence: Evidence[] = [...perTask.entries()]
        .sort((a, b) => b[1].laps - a[1].laps || (a[1].lastTs < b[1].lastTs ? 1 : -1))
        .slice(0, 10)
        .map(([taskId, agg]) => ({
          kind: 'ledger-task',
          ref: taskId,
          at: agg.lastTs,
          excerpt: `${agg.laps} reroute(s) in window: ${[...agg.classes].map(d1ClassLabel).join(', ')}`,
        }));
      const partial = reroutePartial || progressPartial;
      const finding: Finding = {
        detector: 'D1',
        family: SYSTEMIC_FAMILY.routeUnpicked,
        mode: 'new',
        owner: 'voice-inbox-fallback',
        majorRule: MAJOR_RULE.rerouteWithoutWorker,
        count,
        firstSeen: firstSeen as string,
        lastSeen: lastSeen as string,
        severity: 'error',
        evidence,
        stats: { ...classCounts, distinctTasks: perTask.size, maxLapsPerTask, ...progressStats },
        ...(partial ? { partial: true } : {}),
      };
      return { findings: [finding], minor, ...(partial ? { partial: true } : {}) };
    } finally {
      db.close();
    }
  },
});

// ---------------------------------------------------------------------------
// D2 — parked (§4)
// ---------------------------------------------------------------------------

export const detectD2: DetectorFactory = (ctx) => ({
  id: 'D2',
  finish: async (): Promise<DetectorOutput> => {
    const db = openLedger(ctx.paHome);
    if (!db) return { findings: [], minor: [] };
    try {
      const { rows, partial } = queryReroutedEvents(db, ctx);
      let firstSeen: string | undefined;
      let lastSeen: string | undefined;
      const evidenceRows: Array<{ taskId: string; laps: unknown; ts: string }> = [];
      for (const row of rows) {
        const payload = parsePayload(row.payload_json);
        if (payload.parked !== true) continue;
        if (firstSeen === undefined || row.ts < firstSeen) firstSeen = row.ts;
        if (lastSeen === undefined || row.ts > lastSeen) lastSeen = row.ts;
        evidenceRows.push({ taskId: row.task_id, laps: payload.laps, ts: row.ts });
      }
      if (evidenceRows.length === 0) return { findings: [], minor: [], ...(partial ? { partial: true } : {}) };
      const evidence: Evidence[] = evidenceRows
        .sort((a, b) => (a.ts < b.ts ? 1 : -1))
        .slice(0, 10)
        .map((r) => ({ kind: 'ledger-task', ref: r.taskId, at: r.ts, excerpt: `parked after ${r.laps ?? '?'} laps` }));
      const finding: Finding = {
        detector: 'D2',
        family: SYSTEMIC_FAMILY.rerouteParked,
        mode: 'enrich',
        owner: 'voice-inbox-fallback',
        majorRule: MAJOR_RULE.taskParked,
        count: evidenceRows.length,
        firstSeen: firstSeen as string,
        lastSeen: lastSeen as string,
        severity: 'error',
        evidence,
        ...(partial ? { partial: true } : {}),
      };
      return { findings: [finding], minor: [], ...(partial ? { partial: true } : {}) };
    } finally {
      db.close();
    }
  },
});

// ---------------------------------------------------------------------------
// D6 — routing-receipt closure (§4), precedence a > c > b
// ---------------------------------------------------------------------------

interface CompletedRow {
  event_id: number;
  task_id: string;
  payload_json: string;
  ts: string;
}
interface DoneTaskRow {
  task_id: string;
  result_summary: string | null;
  updated_at: string;
}

export const detectD6: DetectorFactory = (ctx) => ({
  id: 'D6',
  finish: async (): Promise<DetectorOutput> => {
    const db = openLedger(ctx.paHome);
    if (!db) return { findings: [], minor: [] };
    try {
      const { sinceIso, untilIso } = widen(ctx);

      const completedStmt = db.prepare(
        `SELECT event_id, task_id, payload_json, ts FROM events WHERE kind='task.completed' AND ts >= ? AND ts <= ? ORDER BY event_id`,
      );
      const { rows: completedRowsRaw, partial: completedPartial } = collectRows<CompletedRow>(
        completedStmt,
        [sinceIso, untilIso],
        ctx,
      );
      const completedRows = completedRowsRaw.filter((r) => inWindow(r.ts, ctx));

      const doneStmt = db.prepare(
        `SELECT task_id, result_summary, updated_at FROM tasks WHERE state='done' AND updated_at >= ? AND updated_at <= ?${
          tenantsHaveRoleColumn(db) ? ` AND ${OPERATOR_TENANT_IN}` : ''
        }`,
      );
      const { rows: doneRowsRaw, partial: donePartial } = collectRows<DoneTaskRow>(doneStmt, [sinceIso, untilIso], ctx);
      const doneRows = doneRowsRaw.filter((r) => inWindow(r.updated_at, ctx));

      const latestRoutedStmt = db.prepare(
        `SELECT payload_json FROM events WHERE task_id=? AND kind='task.routed' ORDER BY event_id DESC LIMIT 1`,
      );
      const allCompletedForTaskStmt = db.prepare(
        `SELECT event_id, payload_json FROM events WHERE task_id=? AND kind='task.completed' ORDER BY event_id`,
      );

      // (a) unrepaired self-closure
      const selfClosed = new Map<string, string>(); // task_id -> latest self-closure ts
      for (const row of completedRows) {
        const payload = parsePayload(row.payload_json);
        if (typeof payload.closed_by_dispatch !== 'string' || payload.receipt_replaced === true) continue;
        const routedRow = latestRoutedStmt.get(row.task_id) as { payload_json: string } | undefined;
        if (!routedRow) continue;
        const routedPayload = parsePayload(routedRow.payload_json);
        if (routedPayload.routed_by_dispatch !== payload.closed_by_dispatch) continue;
        const laterRows = allCompletedForTaskStmt.all(row.task_id) as Array<{ event_id: number; payload_json: string }>;
        const repaired = laterRows.some(
          (lr) => lr.event_id > row.event_id && parsePayload(lr.payload_json).receipt_replaced === true,
        );
        if (repaired) continue;
        const existing = selfClosed.get(row.task_id);
        if (existing === undefined || row.ts > existing) selfClosed.set(row.task_id, row.ts);
      }

      // (c) receipt-marker summary (twin of task_complete.py / check_routed_work.py RECEIPT_MARKER_RE)
      const markerTasks = new Map<string, DoneTaskRow>();
      for (const row of doneRows) {
        if (typeof row.result_summary === 'string' && D6_RECEIPT_MARKER_RE.test(row.result_summary)) {
          markerTasks.set(row.task_id, row);
        }
      }

      // (b) receipt_replaced events
      const replacedTasks = new Map<string, string>();
      for (const row of completedRows) {
        const payload = parsePayload(row.payload_json);
        if (payload.receipt_replaced === true) {
          const existing = replacedTasks.get(row.task_id);
          if (existing === undefined || row.ts > existing) replacedTasks.set(row.task_id, row.ts);
        }
      }

      const partial = completedPartial || donePartial;
      let finding: Finding | null = null;

      if (selfClosed.size > 0) {
        const entries = [...selfClosed.entries()];
        const tsValues = entries.map(([, ts]) => ts);
        const evidence: Evidence[] = entries
          .sort((a, b) => (a[1] < b[1] ? 1 : -1))
          .slice(0, 10)
          .map(([taskId, ts]) => ({
            kind: 'ledger-task',
            ref: taskId,
            at: ts,
            excerpt: 'routing receipt self-closed by the same dispatch that routed it',
          }));
        finding = {
          detector: 'D6',
          family: SYSTEMIC_FAMILY.receiptClosed,
          mode: 'new',
          owner: 'voice-inbox-ledger',
          majorRule: MAJOR_RULE.receiptSelfClosed,
          count: selfClosed.size,
          firstSeen: tsValues.reduce((a, b) => (a < b ? a : b)),
          lastSeen: tsValues.reduce((a, b) => (a > b ? a : b)),
          severity: 'error',
          evidence,
          ...(partial ? { partial: true } : {}),
        };
      } else if (markerTasks.size > 0) {
        const rowsArr = [...markerTasks.values()];
        const evidence: Evidence[] = [...rowsArr]
          .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
          .slice(0, 10)
          .map((r) => ({
            kind: 'ledger-task',
            ref: r.task_id,
            at: r.updated_at,
            excerpt: `receipt-shaped summary: ${(r.result_summary ?? '').slice(0, 120)}`,
          }));
        finding = {
          detector: 'D6',
          family: SYSTEMIC_FAMILY.receiptClosed,
          mode: 'new',
          owner: 'voice-inbox-ledger',
          majorRule: MAJOR_RULE.receiptSummary,
          count: markerTasks.size,
          firstSeen: rowsArr.reduce((a, b) => (a.updated_at < b.updated_at ? a : b)).updated_at,
          lastSeen: rowsArr.reduce((a, b) => (a.updated_at > b.updated_at ? a : b)).updated_at,
          severity: 'error',
          evidence,
          ...(partial ? { partial: true } : {}),
        };
      } else if (replacedTasks.size > 0) {
        const entries = [...replacedTasks.entries()];
        const tsValues = entries.map(([, ts]) => ts);
        const evidence: Evidence[] = entries
          .sort((a, b) => (a[1] < b[1] ? 1 : -1))
          .slice(0, 10)
          .map(([taskId, ts]) => ({ kind: 'ledger-task', ref: taskId, at: ts, excerpt: 'routing receipt replaced' }));
        finding = {
          detector: 'D6',
          family: SYSTEMIC_FAMILY.receiptClosed,
          mode: 'new',
          owner: 'voice-inbox-ledger',
          majorRule: MAJOR_RULE.receiptReplaced,
          count: replacedTasks.size,
          firstSeen: tsValues.reduce((a, b) => (a < b ? a : b)),
          lastSeen: tsValues.reduce((a, b) => (a > b ? a : b)),
          severity: 'error',
          evidence,
          ...(partial ? { partial: true } : {}),
        };
      }

      if (!finding) return { findings: [], minor: [], ...(partial ? { partial: true } : {}) };
      return { findings: [finding], minor: [], ...(partial ? { partial: true } : {}) };
    } finally {
      db.close();
    }
  },
});

// ---------------------------------------------------------------------------
// D7 — transcription infra terminal (§4)
// ---------------------------------------------------------------------------

interface TranscribeFailedTaskRow {
  task_id: string;
  updated_at: string;
}
interface FailedEventRow {
  task_id: string;
  payload_json: string;
  ts: string;
}

export const detectD7: DetectorFactory = (ctx) => ({
  id: 'D7',
  finish: async (): Promise<DetectorOutput> => {
    const db = openLedger(ctx.paHome);
    if (!db) return { findings: [], minor: [] };
    try {
      const { sinceIso, untilIso } = widen(ctx);
      const tfStmt = db.prepare(
        `SELECT task_id, updated_at FROM tasks WHERE state='transcribe_failed' AND updated_at >= ? AND updated_at <= ?`,
      );
      const { rows: tfRowsRaw, partial: tfPartial } = collectRows<TranscribeFailedTaskRow>(
        tfStmt,
        [sinceIso, untilIso],
        ctx,
      );
      const tfRows = tfRowsRaw.filter((r) => inWindow(r.updated_at, ctx));

      const latestFailedStmt = db.prepare(
        `SELECT payload_json, ts FROM events WHERE task_id=? AND kind='task.failed' ORDER BY event_id DESC LIMIT 1`,
      );

      const countedTasks = new Set<string>();
      const evidence: Evidence[] = [];
      let firstSeen: string | undefined;
      let lastSeen: string | undefined;
      for (const row of tfRows) {
        const latest = latestFailedStmt.get(row.task_id) as { payload_json: string; ts: string } | undefined;
        if (!latest) continue;
        const payload = parsePayload(latest.payload_json);
        if (payload.code !== 'infra') continue;
        countedTasks.add(row.task_id);
        evidence.push({
          kind: 'ledger-task',
          ref: row.task_id,
          at: row.updated_at,
          excerpt: typeof payload.reason === 'string' ? payload.reason : 'transcription infra failure',
        });
        if (firstSeen === undefined || row.updated_at < firstSeen) firstSeen = row.updated_at;
        if (lastSeen === undefined || row.updated_at > lastSeen) lastSeen = row.updated_at;
      }

      // Minor: in-window task.failed events with code 'infra' whose task isn't counted above.
      const failedStmt = db.prepare(`SELECT task_id, payload_json, ts FROM events WHERE kind='task.failed' AND ts >= ? AND ts <= ?`);
      const { rows: failedRowsRaw, partial: failedPartial } = collectRows<FailedEventRow>(
        failedStmt,
        [sinceIso, untilIso],
        ctx,
      );
      const failedRows = failedRowsRaw.filter((r) => inWindow(r.ts, ctx));
      let minorCount = 0;
      for (const row of failedRows) {
        const payload = parsePayload(row.payload_json);
        if (payload.code === 'infra' && !countedTasks.has(row.task_id)) minorCount += 1;
      }
      const minor: MinorSignal[] =
        minorCount > 0 ? [{ signal: MINOR_SIGNAL.transcribeInfraRetry, owner: 'voice-inbox-transcribe', count: minorCount }] : [];

      const partial = tfPartial || failedPartial;
      if (countedTasks.size === 0) return { findings: [], minor, ...(partial ? { partial: true } : {}) };
      const finding: Finding = {
        detector: 'D7',
        family: SYSTEMIC_FAMILY.transcribeFailed,
        mode: 'enrich',
        owner: 'voice-inbox-transcribe',
        majorRule: MAJOR_RULE.transcribeInfraTerminal,
        count: countedTasks.size,
        firstSeen: firstSeen as string,
        lastSeen: lastSeen as string,
        severity: 'warn',
        evidence: evidence.slice(0, 10),
        ...(partial ? { partial: true } : {}),
      };
      return { findings: [finding], minor, ...(partial ? { partial: true } : {}) };
    } finally {
      db.close();
    }
  },
});

// ---------------------------------------------------------------------------
// D10 — complaints (§3.10, §4)
// ---------------------------------------------------------------------------

interface ComplaintRow {
  task_id: string;
  state: string;
  created_at: string;
  feedback_about: string;
  thread: string;
  text: string | null;
  answer: string | null;
  cluster: string;
}

async function isClusterFixed(paHome: string, key: string, taskIds: string[]): Promise<boolean> {
  const { state } = await readSystemicState(paHome);
  if (state.clusters[key]?.filedAt !== undefined) return true;
  const fixRecords = await readFixLedger(paHome);
  return fixRecords.some((r) => r.note.includes(key) || taskIds.some((id) => r.note.includes(id)));
}

export const detectD10: DetectorFactory = (ctx) => ({
  id: 'D10',
  finish: async (): Promise<DetectorOutput> => {
    const db = openLedger(ctx.paHome);
    if (!db) return { findings: [], minor: [] };
    try {
      const lookbackMs = ctx.config.complaints.lookbackDays * 86_400_000;
      const sinceIso = new Date(ctx.untilMs - lookbackMs).toISOString();
      const stmt = db.prepare(`
        SELECT c.task_id, c.state, c.created_at, c.feedback_about,
               COALESCE(NULLIF(c.conversation_id, ''), c.task_id) AS thread,
               substr(c.request_text, 1, 300) AS text, substr(c.result_short, 1, 300) AS answer,
               COALESCE(NULLIF((SELECT t.conversation_id FROM tasks t WHERE t.task_id = c.feedback_about), ''), c.feedback_about) AS cluster
        FROM tasks c
        WHERE c.feedback_about IS NOT NULL AND c.feedback_about != '' AND c.created_at >= ?${tenantsHaveRoleColumn(db) ? ` AND c.${OPERATOR_TENANT_IN}` : ''}
        ORDER BY c.created_at
      `);
      const { rows, partial } = collectRows<ComplaintRow>(stmt, [sinceIso], ctx);

      const byCluster = new Map<string, ComplaintRow[]>();
      for (const row of rows) {
        const arr = byCluster.get(row.cluster) ?? [];
        arr.push(row);
        byCluster.set(row.cluster, arr);
      }

      const firstEverStmt = db.prepare(`
        SELECT MIN(c.created_at) as m FROM tasks c
        WHERE c.feedback_about IS NOT NULL AND c.feedback_about != ''
          AND COALESCE(NULLIF((SELECT t.conversation_id FROM tasks t WHERE t.task_id = c.feedback_about), ''), c.feedback_about) = ?
      `);

      const TWO_HOURS = 2 * 3_600_000;
      const ONE_HOUR = 3_600_000;
      const ONE_DAY = 24 * 3_600_000;

      const openClusters: ComplaintCluster[] = [];
      let answeredRecentCount = 0;

      for (const [key, clusterRows] of byCluster) {
        const taskIds = clusterRows.map((r) => r.task_id);
        // eslint-disable-next-line no-await-in-loop
        if (await isClusterFixed(ctx.paHome, key, taskIds)) continue;

        const sorted = [...clusterRows].sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
        const complaintIds = sorted.map((r) => r.task_id).slice(0, 20);
        const firstComplaintAt = sorted[0].created_at;
        const lastComplaintAt = sorted[sorted.length - 1].created_at;

        const threadStarts = new Map<string, number>();
        for (const r of clusterRows) {
          const ms = Date.parse(r.created_at);
          const cur = threadStarts.get(r.thread);
          if (cur === undefined || ms < cur) threadStarts.set(r.thread, ms);
        }
        const threads = threadStarts.size;

        let openReason: 'stuck' | 'failed' | 'repeat' | undefined;
        const stuckRow = clusterRows.find(
          (r) => !VOICE_INBOX_TERMINAL_STATES.has(r.state) && ctx.untilMs - Date.parse(r.created_at) > TWO_HOURS,
        );
        if (stuckRow) {
          openReason = 'stuck';
        } else if (clusterRows.some((r) => r.state === 'failed' || r.state === 'transcribe_failed')) {
          openReason = 'failed';
        } else if (threads >= 2) {
          const starts = [...threadStarts.values()];
          const earliest = Math.min(...starts);
          const latest = Math.max(...starts);
          if (latest - earliest >= ONE_HOUR) openReason = 'repeat';
        }

        if (openReason === undefined) {
          if (ctx.untilMs - Date.parse(lastComplaintAt) < ONE_DAY) answeredRecentCount += 1;
          continue;
        }

        const complaints: ComplaintSample[] = [...clusterRows]
          .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
          .slice(0, 5)
          .map((r) => ({ taskId: r.task_id, state: r.state, createdAt: r.created_at, text: r.text ?? '', answer: r.answer ?? null }));

        // eslint-disable-next-line no-await-in-loop
        const firstEverRow = firstEverStmt.get(key) as { m: string | null } | undefined;
        const firstEverComplaintAt = firstEverRow?.m ?? firstComplaintAt;

        openClusters.push({
          key,
          disposition: 'open',
          openReason,
          firstComplaintAt,
          lastComplaintAt,
          firstEverComplaintAt,
          threads,
          complaintIds,
          complaints,
        });
      }

      const minor: MinorSignal[] =
        answeredRecentCount > 0 ? [{ signal: MINOR_SIGNAL.complaintAnswered, owner: 'voice-inbox-ledger', count: answeredRecentCount }] : [];

      if (openClusters.length === 0) return { findings: [], minor, ...(partial ? { partial: true } : {}) };

      openClusters.sort((a, b) => (a.firstComplaintAt < b.firstComplaintAt ? -1 : 1));
      const firstSeenVal = openClusters.map((c) => c.firstComplaintAt).reduce((a, b) => (a < b ? a : b));
      const lastSeenVal = openClusters.map((c) => c.lastComplaintAt).reduce((a, b) => (a > b ? a : b));
      const evidence: Evidence[] = openClusters.map((c) => ({
        kind: 'ledger-task',
        ref: c.complaintIds[0],
        at: c.firstComplaintAt,
        excerpt: `open (${c.openReason}): ${c.complaintIds.length} complaint(s) in ${c.threads} thread(s)`,
      }));
      const complaintClusters = openClusters.slice(0, 10);

      const finding: Finding = {
        detector: 'D10',
        family: SYSTEMIC_FAMILY.complaintOpen,
        mode: 'new',
        owner: 'voice-inbox-ledger',
        majorRule: MAJOR_RULE.complaintOpen,
        count: openClusters.length,
        firstSeen: firstSeenVal,
        lastSeen: lastSeenVal,
        severity: 'warn',
        evidence,
        complaintClusters,
        ...(partial ? { partial: true } : {}),
      };
      return { findings: [finding], minor, ...(partial ? { partial: true } : {}) };
    } finally {
      db.close();
    }
  },
});

// ---------------------------------------------------------------------------
// D12 — invisible wait classes (2026-11-13 steering/glance audit §4b-5 → G-5):
// (a) a routed task that sat >900s before any real progress (or is still
//     silent) — the queue-wait age nothing else measures;
// (b) an operator interrupt pick whose resolved steer outcome is the queued
//     pair (queued / queued-instead) — a realized degrade of an explicit pick.
// ---------------------------------------------------------------------------

/** A routed task's wait crosses into the alertable class at 15 minutes (s). */
export const D12_QUEUE_WAIT_MAJOR_SECS = 900;
const D12_DEGRADED_OUTCOMES: ReadonlySet<string> = new Set(['queued', 'queued-instead']);

export const detectD12: DetectorFactory = (ctx) => ({
  id: 'D12',
  finish: async (): Promise<DetectorOutput> => {
    const db = openLedger(ctx.paHome);
    if (!db) return { findings: [], minor: [] };
    try {
      const findings: Finding[] = [];
      let anyPartial = false;

      // (a) queue-wait — same rows/fold as computeRoutedProgressStats.
      const { rows, partial: waitPartial } = collectRoutedProgressRows(db, ctx);
      anyPartial ||= waitPartial;
      const firstRouted = new Map<string, string>();
      const firstProgressAfter = new Map<string, string>();
      for (const row of rows) {
        if (row.kind === 'task.routed') {
          if (!firstRouted.has(row.task_id)) firstRouted.set(row.task_id, row.ts);
        } else if (row.kind === 'task.progress') {
          const routedTs = firstRouted.get(row.task_id);
          if (routedTs !== undefined && !firstProgressAfter.has(row.task_id) && row.ts >= routedTs) {
            firstProgressAfter.set(row.task_id, row.ts);
          }
        }
      }
      const waits: Array<{ taskId: string; routedTs: string; waitSec: number }> = [];
      for (const [taskId, routedTs] of firstRouted) {
        const progressTs = firstProgressAfter.get(taskId);
        const waitSec = ((progressTs !== undefined ? Date.parse(progressTs) : ctx.untilMs) - Date.parse(routedTs)) / 1000;
        if (waitSec > D12_QUEUE_WAIT_MAJOR_SECS) waits.push({ taskId, routedTs, waitSec });
      }
      if (waits.length > 0) {
        // reroutedSubset: counted tasks that also have an in-window task.rerouted.
        const { rows: rerouteRows, partial: rrPartial } = queryReroutedEvents(db, ctx);
        anyPartial ||= rrPartial;
        const reroutedIds = new Set(rerouteRows.map((r) => r.task_id));
        waits.sort((a, b) => b.waitSec - a.waitSec || (a.taskId < b.taskId ? -1 : 1));
        const secs = waits.map((w) => w.waitSec).sort((a, b) => a - b);
        findings.push({
          detector: 'D12',
          family: SYSTEMIC_FAMILY.queueWait,
          mode: 'new',
          owner: 'voice-inbox-fallback',
          majorRule: MAJOR_RULE.queueWait,
          count: waits.length,
          firstSeen: waits.map((w) => w.routedTs).reduce((a, b) => (a < b ? a : b)),
          lastSeen: waits.map((w) => w.routedTs).reduce((a, b) => (a > b ? a : b)),
          severity: 'warn',
          evidence: waits.slice(0, 10).map((w) => ({
            kind: 'ledger-task',
            ref: w.taskId,
            at: w.routedTs,
            excerpt: `waited ${Math.round(w.waitSec)}s (rerouted: ${reroutedIds.has(w.taskId) ? 'yes' : 'no'})`,
          })),
          stats: {
            waitedOver900: waits.length,
            medianWaitSec: Math.round(nearestRankPercentile(secs, 0.5)),
            maxWaitSec: Math.round(secs[secs.length - 1]),
            reroutedSubset: waits.filter((w) => reroutedIds.has(w.taskId)).length,
          },
        });
      }

      // (b) steer-degrade — operator picked interrupt, realized outcome queued.
      //     tasks.steer_mode predates the column on old ledgers → absent column
      //     means this arm simply has nothing to classify; skip silently.
      const taskCols = (db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
      if (taskCols.includes('steer_mode')) {
        const { sinceIso, untilIso } = widen(ctx);
        const stmt = db.prepare(
          `SELECT e.task_id, e.payload_json, e.ts FROM events e JOIN tasks t ON t.task_id = e.task_id
             WHERE t.steer_mode = 'interrupt' AND e.kind = 'task.progress' AND e.ts >= ? AND e.ts <= ?
               AND e.payload_json LIKE '%"steer_outcome"%'
             ORDER BY e.event_id`,
        );
        const { rows: steerRows, partial: sdPartial } = collectRows<{ task_id: string; payload_json: string; ts: string }>(
          stmt, [sinceIso, untilIso], ctx,
        );
        anyPartial ||= sdPartial;
        const newest = new Map<string, { ts: string; outcome: string }>();
        for (const row of steerRows) {
          if (!inWindow(row.ts, ctx)) continue;
          const payload = parsePayload(row.payload_json);
          if (typeof payload.steer_outcome === 'string') newest.set(row.task_id, { ts: row.ts, outcome: payload.steer_outcome });
        }
        const degraded = [...newest.entries()].filter(([, v]) => D12_DEGRADED_OUTCOMES.has(v.outcome));
        if (degraded.length > 0) {
          degraded.sort((a, b) => (b[1].ts < a[1].ts ? -1 : 1));
          findings.push({
            detector: 'D12',
            family: SYSTEMIC_FAMILY.steerDegraded,
            mode: 'new',
            owner: 'voice-inbox-typed-route',
            majorRule: MAJOR_RULE.steerDegraded,
            count: degraded.length,
            firstSeen: degraded.map(([, v]) => v.ts).reduce((a, b) => (a < b ? a : b)),
            lastSeen: degraded.map(([, v]) => v.ts).reduce((a, b) => (a > b ? a : b)),
            severity: 'warn',
            evidence: degraded.slice(0, 10).map(([taskId, v]) => ({
              kind: 'ledger-task',
              ref: taskId,
              at: v.ts,
              excerpt: `interrupt pick resolved as ${v.outcome}`,
            })),
            stats: {
              queuedInstead: degraded.filter(([, v]) => v.outcome === 'queued-instead').length,
              queued: degraded.filter(([, v]) => v.outcome === 'queued').length,
            },
          });
        }
      }

      return { findings, minor: [], ...(anyPartial ? { partial: true } : {}) };
    } finally {
      db.close();
    }
  },
});

export const LEDGER_DETECTORS: DetectorFactory[] = [detectD1, detectD2, detectD6, detectD7, detectD10, detectD12];
