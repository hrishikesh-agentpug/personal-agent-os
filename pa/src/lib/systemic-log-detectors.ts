/**
 * Log/file-backed systemic detectors (D3, D4, D5, D8, D9) — the 2026-09-28 systemic-failure
 * spec, §4. WP-0 landed compiling stubs; WP-C replaces the bodies with the real
 * implementations. No timers, no now-vs-deadline wall-clock comparisons — detectors read
 * only ctx.untilMs, never the live clock (budget checks go through ctx.overBudget()).
 */
import { stat, readFile, open } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  DetectorFactory, DetectorOutput, Evidence, Finding, LogRow, MinorSignal,
} from './systemic-types.js';
import { SYSTEMIC_FAMILY, MAJOR_RULE, MINOR_SIGNAL, spawnFailedSignal } from './systemic-types.js';
import { DELIVERY_DLQ_FILENAME } from './delivery-dlq.js';
import { TOPIC_LANE_HEALTH_FILENAME, readTopicLaneHealth } from './topic-lane-health.js';
import {
  RATE_LIMIT_UNPARSEABLE_FILENAME,
  readClassificationCatalog,
  evaluateQuotaContractDrift,
  type QuotaContractLedgerRow,
} from './quota-contract-drift.js';

/** Reads a file whole, or (when it exceeds maxBytes) only its final maxBytes with the first
 *  partial line dropped. Returns undefined when the file does not exist. Never locks. */
async function readMaybeTail(path: string, maxBytes: number): Promise<{ text: string; partial: boolean } | undefined> {
  let st;
  try {
    st = await stat(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  if (st.size <= maxBytes) {
    return { text: await readFile(path, 'utf8'), partial: false };
  }
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    await fh.read(buf, 0, maxBytes, st.size - maxBytes);
    let text = buf.toString('utf8');
    const nl = text.indexOf('\n');
    text = nl >= 0 ? text.slice(nl + 1) : '';
    return { text, partial: true };
  } finally {
    await fh.close();
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

// ---------------------------------------------------------------------------
// D3 — router fail-open
// ---------------------------------------------------------------------------

const D3_MAJOR_SHADOW_REASONS = new Set(['classify-failed', 'nothing-available', 'error', 'fallback-empty']);
const D3_SHADOW_TAIL_BYTES = 4 * 1024 * 1024;

export const detectD3: DetectorFactory = (ctx) => {
  const stats = {
    routedTurns: 0, classifyFailed: 0, nothingAvailable: 0, error: 0, fallbackEmpty: 0,
    fallbackSpawn: 0, fallbackSuppressed: 0, typesafeTimeouts: 0, typesafeOther: 0, routerFailOpenLog: 0,
  };
  const logEvidence: Evidence[] = [];

  return {
    id: 'D3',
    onLine(row: LogRow, tsMs, where) {
      const module = str(row.module);
      const message = str(row.message) ?? '';
      if (module === 'typesafe' && message.startsWith('typesafe call failed (model-router)')) {
        if (message.endsWith(': timeout')) stats.typesafeTimeouts++;
        else stats.typesafeOther++;
        if (logEvidence.length < 10) {
          logEvidence.push({
            kind: 'log-line',
            ref: str(row.refId) ?? `${where.shard}:${where.line}`,
            at: new Date(tsMs).toISOString(),
            excerpt: message.slice(0, 200),
          });
        }
      } else if (module === 'model-router' && message.startsWith('router fail-open')) {
        stats.routerFailOpenLog++;
      }
    },
    async finish(): Promise<DetectorOutput> {
      let partial = false;
      const shadowEvidence: Evidence[] = [];
      let majorCount = 0;
      let firstSeen: string | undefined;
      let lastSeen: string | undefined;

      const read = await readMaybeTail(ctx.shadowPath, D3_SHADOW_TAIL_BYTES);
      if (read) {
        partial = read.partial;
        const lines = read.text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (i > 0 && i % 256 === 0 && ctx.overBudget()) {
            partial = true;
            break;
          }
          const line = lines[i];
          if (!line.trim()) continue;
          let row: LogRow;
          try {
            row = JSON.parse(line) as LogRow;
          } catch {
            continue;
          }
          const at = str(row.at);
          if (!at) continue;
          const ms = Date.parse(at);
          if (!Number.isFinite(ms) || ms < ctx.sinceMs || ms > ctx.untilMs) continue;
          const reason = str(row.reason) ?? '';
          if (!reason.startsWith('fallback-')) stats.routedTurns++;
          if (reason === 'classify-failed') stats.classifyFailed++;
          else if (reason === 'nothing-available') stats.nothingAvailable++;
          else if (reason === 'error') stats.error++;
          else if (reason === 'fallback-empty') stats.fallbackEmpty++;
          else if (reason.startsWith('fallback-spawn')) stats.fallbackSpawn++;
          else if (reason === 'fallback-suppressed') stats.fallbackSuppressed++;

          if (D3_MAJOR_SHADOW_REASONS.has(reason)) {
            majorCount++;
            if (!firstSeen || at < firstSeen) firstSeen = at;
            if (!lastSeen || at > lastSeen) lastSeen = at;
            if (shadowEvidence.length < 10) {
              shadowEvidence.push({
                kind: 'shadow-line',
                ref: at,
                at,
                excerpt: `${reason} tier=${str(row.tier) ?? '-'} store=${str(row.store) ?? '-'}`,
              });
            }
          }
        }
      }

      const findings: Finding[] = [];
      if (majorCount > 0) {
        findings.push({
          detector: 'D3',
          family: SYSTEMIC_FAMILY.routerFailOpen,
          mode: 'new',
          owner: 'model-router',
          majorRule: MAJOR_RULE.routerFailOpen,
          count: majorCount,
          firstSeen: firstSeen!,
          lastSeen: lastSeen!,
          severity: 'warn',
          evidence: [...shadowEvidence, ...logEvidence].slice(0, 10),
          stats: { ...stats },
          ...(partial ? { partial: true } : {}),
        });
      }

      const minor: MinorSignal[] = [];
      if (stats.fallbackSpawn > 0) minor.push({ signal: MINOR_SIGNAL.routerFallbackSpawn, owner: 'model-router', count: stats.fallbackSpawn });
      if (stats.fallbackSuppressed > 0) minor.push({ signal: MINOR_SIGNAL.routerFallbackSuppressed, owner: 'model-router', count: stats.fallbackSuppressed });

      return { findings, minor, ...(partial ? { partial: true } : {}) };
    },
  };
};

// ---------------------------------------------------------------------------
// D4 — typed-route timeout/failure
// ---------------------------------------------------------------------------

const D4_MAJOR_WHY = /^(attempt-deadline|threw|malformed-outcome|cancelled-by-drain-deadline|script-exit-\d+|typesafe-unavailable:.*)$/;

export const detectD4: DetectorFactory = () => {
  const majorTaskIds = new Set<string>();
  let majorNoTaskCount = 0;
  const evidence: Evidence[] = [];
  let firstSeen: string | undefined;
  let lastSeen: string | undefined;
  const stats = { attemptDeadline: 0, scriptExit: 0, typesafeUnavailable: 0, threw: 0, otherMajor: 0 };
  let benignCount = 0;

  function categorize(action: string, why: string | undefined): keyof typeof stats {
    if (action === 'typed-route-script-failed') return 'scriptExit';
    if (why === 'attempt-deadline') return 'attemptDeadline';
    if (why !== undefined && why.startsWith('typesafe-unavailable:')) return 'typesafeUnavailable';
    if (why === 'threw') return 'threw';
    if (why !== undefined && /^script-exit-\d+$/.test(why)) return 'scriptExit';
    return 'otherMajor';
  }

  function recordMajor(row: LogRow, tsMs: number, where: { shard: string; line: number }, action: string, why: string | undefined) {
    const taskId = str(row.taskId);
    if (taskId) majorTaskIds.add(taskId);
    else majorNoTaskCount++;
    const at = new Date(tsMs).toISOString();
    if (!firstSeen || at < firstSeen) firstSeen = at;
    if (!lastSeen || at > lastSeen) lastSeen = at;
    stats[categorize(action, why)]++;
    if (evidence.length < 10) {
      evidence.push({
        kind: 'log-line',
        ref: str(row.refId) ?? `${where.shard}:${where.line}`,
        at,
        excerpt: `${action} why=${why ?? '-'} task=${taskId ?? '-'}`,
      });
    }
  }

  return {
    id: 'D4',
    onLine(row: LogRow, tsMs, where) {
      const module = str(row.module);
      const action = str(row.action);
      const why = str(row.why);
      if (module === 'voice-inbox-typed-route' && action === 'typed-route-escalated') {
        if (why !== undefined && D4_MAJOR_WHY.test(why)) recordMajor(row, tsMs, where, action, why);
        else benignCount++;
      } else if (module === 'voice-inbox-typed-route' && action === 'typed-route-script-failed') {
        recordMajor(row, tsMs, where, action, why);
      } else if (module === 'voice-inbox-fallback' && action === 'typed-route-fell-back') {
        if (why !== undefined && D4_MAJOR_WHY.test(why)) recordMajor(row, tsMs, where, action, why);
      }
    },
    async finish(): Promise<DetectorOutput> {
      const count = majorTaskIds.size + majorNoTaskCount;
      const findings: Finding[] = [];
      if (count > 0) {
        findings.push({
          detector: 'D4',
          family: SYSTEMIC_FAMILY.typedRouteFailed,
          mode: 'new',
          owner: 'voice-inbox-typed-route',
          majorRule: MAJOR_RULE.typedRouteFailure,
          count,
          firstSeen: firstSeen!,
          lastSeen: lastSeen!,
          severity: 'warn',
          evidence,
          stats: { ...stats },
        });
      }
      const minor: MinorSignal[] = [];
      if (benignCount > 0) minor.push({ signal: MINOR_SIGNAL.typedRouteBenign, owner: 'voice-inbox-typed-route', count: benignCount });
      return { findings, minor };
    },
  };
};

// ---------------------------------------------------------------------------
// D5 — delivery DLQ
// ---------------------------------------------------------------------------

export const detectD5: DetectorFactory = (ctx) => ({
  id: 'D5',
  async finish(): Promise<DetectorOutput> {
    const path = join(ctx.paHome, 'voice-inbox', DELIVERY_DLQ_FILENAME);
    const read = await readMaybeTail(path, ctx.config.dlqTailBytes);
    if (!read) return { findings: [], minor: [] };
    let partial = read.partial;

    const groups = new Map<string, { count: number; subject: string; skill: string | undefined }>();
    let total = 0;
    let quarantined = 0;
    let firstAll: string | undefined;
    let lastAll: string | undefined;
    let firstQ: string | undefined;
    let lastQ: string | undefined;
    const quarantinedEvidence: Evidence[] = [];
    const groupSamples = new Map<string, Evidence[]>();
    let partialFromBudget = false;

    const lines = read.text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i > 0 && i % 256 === 0 && ctx.overBudget()) {
        partialFromBudget = true;
        break;
      }
      const line = lines[i];
      if (!line.trim()) continue;
      let row: LogRow;
      try {
        row = JSON.parse(line) as LogRow;
      } catch {
        continue;
      }
      if (typeof row !== 'object' || row === null) continue;
      const ts = str(row.ts);
      if (!ts) continue;
      const ms = Date.parse(ts);
      if (!Number.isFinite(ms)) continue;
      const subject = str(row.subject);
      const refId = str(row.ref_id);
      if (subject === undefined || refId === undefined) continue;
      if (ms < ctx.sinceMs || ms > ctx.untilMs) continue;

      total++;
      if (!firstAll || ts < firstAll) firstAll = ts;
      if (!lastAll || ts > lastAll) lastAll = ts;
      const skill = str(row.skill);
      const key = `${skill ?? '-'}\u0000${subject}`;
      const g = groups.get(key) ?? { count: 0, subject, skill };
      g.count++;
      groups.set(key, g);
      const samples = groupSamples.get(key) ?? [];
      if (samples.length < 9) {
        const reason = str(row.reason) ?? '-';
        const attempts = typeof row.attempts === 'number' ? row.attempts : 0;
        samples.push({
          kind: 'dlq-line',
          ref: str(row.q_id) ?? refId,
          at: ts,
          excerpt: `${reason} ${skill ?? '-'} "${subject.slice(0, 60)}" attempts=${attempts}`.slice(0, 200),
        });
        groupSamples.set(key, samples);
      }

      if (row.quarantined === true) {
        quarantined++;
        if (!firstQ || ts < firstQ) firstQ = ts;
        if (!lastQ || ts > lastQ) lastQ = ts;
        if (quarantinedEvidence.length < 10) {
          const reason = str(row.reason) ?? '-';
          const attempts = typeof row.attempts === 'number' ? row.attempts : 0;
          quarantinedEvidence.push({
            kind: 'dlq-line',
            ref: str(row.q_id) ?? refId,
            at: ts,
            excerpt: `${reason} ${skill ?? '-'} "${subject.slice(0, 60)}" attempts=${attempts}`.slice(0, 200),
          });
        }
      }
    }
    partial = partial || partialFromBudget;

    const findings: Finding[] = [];
    if (quarantined > 0) {
      findings.push({
        detector: 'D5',
        family: SYSTEMIC_FAMILY.dlqQuarantined,
        mode: 'enrich',
        owner: 'operator-output',
        majorRule: MAJOR_RULE.dlqQuarantine,
        count: quarantined,
        firstSeen: firstQ!,
        lastSeen: lastQ!,
        severity: 'warn',
        evidence: quarantinedEvidence,
        ...(partial ? { partial: true } : {}),
      });
    }

    let maxGroup = 0;
    let maxSubject = '';
    let maxSkill: string | undefined;
    let maxKey: string | undefined;
    for (const [key, g] of groups) {
      if (g.count > maxGroup) {
        maxGroup = g.count;
        maxSubject = g.subject;
        maxSkill = g.skill;
        maxKey = key;
      }
    }

    const minor: MinorSignal[] = [];
    if (total > 0) {
      if (maxGroup >= 20 || total >= 200) {
        const majorRule = maxGroup >= 20 ? MAJOR_RULE.dlqSubjectChurn : MAJOR_RULE.dlqVolume;
        findings.push({
          detector: 'D5',
          family: SYSTEMIC_FAMILY.dlqChurn,
          mode: 'new',
          owner: 'operator-output',
          majorRule,
          count: total,
          firstSeen: firstAll!,
          lastSeen: lastAll!,
          severity: 'error',
          evidence: ([
            {
              kind: 'file',
              ref: 'voice-inbox/delivery-dlq.jsonl',
              at: lastAll!,
              excerpt: `${maxGroup}× "${maxSubject.slice(0, 60)}" (${maxSkill ?? '-'})`.slice(0, 200),
            } satisfies Evidence,
            ...((maxKey !== undefined ? groupSamples.get(maxKey) : undefined) ?? []),
          ] as Evidence[]).slice(0, 10),
          stats: { total, quarantined, maxSubjectRepeat: maxGroup, distinctSubjects: groups.size },
          ...(partial ? { partial: true } : {}),
        });
      } else {
        minor.push({ signal: MINOR_SIGNAL.dlqEntries, owner: 'operator-output', count: total });
      }
    }

    return { findings, minor, ...(partial ? { partial: true } : {}) };
  },
});

// ---------------------------------------------------------------------------
// D8 — lane stall
// ---------------------------------------------------------------------------

export const detectD8: DetectorFactory = (ctx) => {
  const logEvidence: Evidence[] = [];
  let logCount = 0;
  let logFirst: string | undefined;
  let logLast: string | undefined;

  return {
    id: 'D8',
    onLine(row: LogRow, tsMs, where) {
      if (str(row.module) === 'lane-watchdog' && str(row.message) === 'lane turn stalled — lane released') {
        logCount++;
        const at = new Date(tsMs).toISOString();
        if (!logFirst || at < logFirst) logFirst = at;
        if (!logLast || at > logLast) logLast = at;
        if (logEvidence.length < 10) {
          const stage = str(row.stage) ?? '-';
          const stageMs = typeof row.stageMs === 'number' ? row.stageMs : '-';
          logEvidence.push({
            kind: 'log-line',
            ref: str(row.refId) ?? `${where.shard}:${where.line}`,
            at,
            excerpt: `stage=${stage} stageMs=${stageMs}`,
          });
        }
      }
    },
    async finish(): Promise<DetectorOutput> {
      const path = join(ctx.paHome, TOPIC_LANE_HEALTH_FILENAME);
      const health = readTopicLaneHealth(path);
      let fileCount = 0;
      let maxAbandonments = 0;
      let fileFirst: string | undefined;
      let fileLast: string | undefined;
      const fileEvidence: Evidence[] = [];

      for (const stall of Object.values(health.lanes)) {
        const ms = Date.parse(stall.stalledAt);
        if (!Number.isFinite(ms) || ms < ctx.sinceMs || ms > ctx.untilMs) continue;
        fileCount++;
        if (stall.abandonments > maxAbandonments) maxAbandonments = stall.abandonments;
        if (!fileFirst || stall.stalledAt < fileFirst) fileFirst = stall.stalledAt;
        if (!fileLast || stall.stalledAt > fileLast) fileLast = stall.stalledAt;
        if (fileEvidence.length < 10) {
          fileEvidence.push({
            kind: 'file',
            ref: TOPIC_LANE_HEALTH_FILENAME,
            at: stall.stalledAt,
            excerpt: `stage=${stall.stage} abandonments=${stall.abandonments}`,
          });
        }
      }

      const count = Math.max(logCount, fileCount);
      const findings: Finding[] = [];
      if (count > 0) {
        const times = [logFirst, logLast, fileFirst, fileLast].filter((x): x is string => x !== undefined);
        const firstSeen = times.reduce((a, b) => (a < b ? a : b));
        const lastSeen = times.reduce((a, b) => (a > b ? a : b));
        findings.push({
          detector: 'D8',
          family: SYSTEMIC_FAMILY.laneStalled,
          mode: 'enrich',
          owner: 'lane-watchdog',
          majorRule: MAJOR_RULE.laneStall,
          count,
          firstSeen,
          lastSeen,
          severity: 'error',
          evidence: [...logEvidence, ...fileEvidence].slice(0, 10),
          ...(maxAbandonments > 0 ? { stats: { maxAbandonments } } : {}),
        });
      }
      return { findings, minor: [] };
    },
  };
};

// ---------------------------------------------------------------------------
// D9 — spawn auth
// ---------------------------------------------------------------------------

// BUGWAVE-RCAFIX B1 (plans/open-bugs-fix-wave/RCA-detectors.md §1): the
// connectors-warning shape was launch noise printed by EVERY headless
// claude/zclaude spawn (live-probed 2026-10-10: all spawns exit 0 printing
// it) — matching it misfiled benign-warning crash rows as this family's
// persistent driver, so the family counted crashes, not auth incidents.
// Dropped. The codex bearer shape is added: 82 rows in the 2026-09-28→10-10
// window matched no alternative and were filed only as the minor
// spawn-failed:codex signal. The agy Google-OAuth and eligibility shapes are
// kept (§1a — real, and self-remediated by the auto-relogin hook).
const D9_AUTH_RE = /authentication failed or timed out|Eligibility check failed|401 Unauthorized: Missing bearer/i;

export const detectD9: DetectorFactory = () => {
  const authByWorker = new Map<string, number>();
  const nonAuthByWorker = new Map<string, number>();
  const authEvidence: Evidence[] = [];
  let firstSeen: string | undefined;
  let lastSeen: string | undefined;

  return {
    id: 'D9',
    onLine(row: LogRow, tsMs, where) {
      if (str(row.module) !== 'worker-exec' || str(row.message) !== 'spawn-failed') return;
      const worker = str(row.worker) ?? '-';
      const stderrExcerpt = str(row.stderr_excerpt) ?? '';
      if (D9_AUTH_RE.test(stderrExcerpt)) {
        authByWorker.set(worker, (authByWorker.get(worker) ?? 0) + 1);
        const at = new Date(tsMs).toISOString();
        if (!firstSeen || at < firstSeen) firstSeen = at;
        if (!lastSeen || at > lastSeen) lastSeen = at;
        if (authEvidence.length < 10) {
          authEvidence.push({
            kind: 'log-line',
            ref: str(row.refId) ?? `${where.shard}:${where.line}`,
            at,
            excerpt: `${worker}: ${stderrExcerpt.slice(0, 160)}`,
          });
        }
      } else {
        nonAuthByWorker.set(worker, (nonAuthByWorker.get(worker) ?? 0) + 1);
      }
    },
    async finish(): Promise<DetectorOutput> {
      const findings: Finding[] = [];
      const authTotal = [...authByWorker.values()].reduce((a, b) => a + b, 0);
      if (authTotal > 0) {
        const stats: Record<string, number> = {};
        for (const [w, c] of authByWorker) stats[`auth:${w}`] = c;
        findings.push({
          detector: 'D9',
          family: SYSTEMIC_FAMILY.spawnAuth,
          mode: 'new',
          owner: 'worker-exec',
          majorRule: MAJOR_RULE.spawnAuth,
          count: authTotal,
          firstSeen: firstSeen!,
          lastSeen: lastSeen!,
          severity: 'warn',
          evidence: authEvidence,
          stats,
        });
      }
      const minor: MinorSignal[] = [];
      for (const [w, c] of nonAuthByWorker) minor.push({ signal: spawnFailedSignal(w), owner: 'worker-exec', count: c });
      return { findings, minor };
    },
  };
};

// ---------------------------------------------------------------------------
// D11 — quota contract drift (AI-413, 2026-10-11)
// ---------------------------------------------------------------------------

const D11_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * Fires when a worker's rate-limit parser produced ZERO classifications inside
 * the window for a catalog that previously classified (the classification
 * catalog + the unparseable-miss ledger, both under PA_HOME — see
 * lib/quota-contract-drift.ts). One family finding per window, per-worker
 * counts in stats — the same shape D9 uses.
 */
export const detectD11: DetectorFactory = (ctx) => ({
  id: 'D11',
  async finish(): Promise<DetectorOutput> {
    const read = await readMaybeTail(join(ctx.paHome, RATE_LIMIT_UNPARSEABLE_FILENAME), D11_TAIL_BYTES);
    if (!read) return { findings: [], minor: [] };
    let partial = read.partial;

    const rows: QuotaContractLedgerRow[] = [];
    const lines = read.text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i > 0 && i % 256 === 0 && ctx.overBudget()) {
        partial = true;
        break;
      }
      const line = lines[i];
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line) as QuotaContractLedgerRow);
      } catch {
        continue;
      }
    }

    const catalog = await readClassificationCatalog(ctx.paHome);
    const drifted = evaluateQuotaContractDrift({
      catalog,
      ledgerRows: rows,
      sinceMs: ctx.sinceMs,
      untilMs: ctx.untilMs,
    });
    if (drifted.length === 0) return { findings: [], minor: [], ...(partial ? { partial: true } : {}) };

    const evidence: Evidence[] = [];
    for (const d of drifted) {
      if (evidence.length >= 10) break;
      evidence.push({
        kind: 'file',
        ref: RATE_LIMIT_UNPARSEABLE_FILENAME,
        at: d.lastMiss,
        excerpt: `${d.worker}: ${d.misses} unparseable misses since ${d.lastClassifiedAt}${d.samples[0] ? ` — ${d.samples[0].slice(0, 120)}` : ''}`,
      });
    }
    const stats: Record<string, number> = { driftedWorkers: drifted.length };
    for (const d of drifted) stats[`misses:${d.worker}`] = d.misses;

    const findings: Finding[] = [{
      detector: 'D11',
      family: SYSTEMIC_FAMILY.quotaContractDrift,
      mode: 'new',
      owner: 'rate-limits',
      majorRule: MAJOR_RULE.quotaContractDrift,
      count: drifted.reduce((a, b) => a + b.misses, 0),
      firstSeen: drifted.reduce<string>((a, b) => (a < b.firstMiss ? a : b.firstMiss), drifted[0].firstMiss),
      lastSeen: drifted.reduce<string>((a, b) => (a > b.lastMiss ? a : b.lastMiss), drifted[0].lastMiss),
      severity: 'warn',
      evidence,
      stats,
      ...(partial ? { partial: true } : {}),
    }];
    return { findings, minor: [], ...(partial ? { partial: true } : {}) };
  },
});

export const LOG_DETECTORS: DetectorFactory[] = [detectD3, detectD4, detectD5, detectD8, detectD9, detectD11];
