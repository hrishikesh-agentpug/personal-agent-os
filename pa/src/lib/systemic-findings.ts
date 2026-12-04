// Operational switch kept on purpose (operator 2026-12-01): self_improver.systemic.enabled. Only rollout safety switches are retired.
/**
 * Self-improver orchestration for the systemic-failure detectors (the 2026-09-28
 * systemic-failure spec, §5.8 / contracts §3.9-§3.12). Owned exclusively by WP-F.
 *
 * `prepareSystemicStage` runs BEFORE gateAndApprove (it feeds `censusProposals`'
 * `systemic` input); `completeSystemicStage` runs AFTER (it needs the report entries
 * gateAndApprove produced, to know which families got a code fix this run). The two
 * halves share the `PreparedSystemic` value the caller threads through unchanged.
 */
import { existsSync } from 'fs';
import { join } from 'path';
import type { AlertCensus, CensusFamily } from './alert-census.js';
import {
  SYSTEMIC_FAMILY,
  type ComplaintCluster,
  type RcaFixClass,
  type SystemicConfig,
  type SystemicProposalInput,
  type SystemicReportItem,
  type SystemicReportSection,
  type SystemicRcaResult,
} from './systemic-types.js';
import {
  consecutiveNights,
  istDateOf,
  pruneSystemicState,
  readSystemicState,
  writeSystemicState,
  type SystemicClusterState,
  type SystemicFamilyState,
  type SystemicState,
} from './systemic-state.js';
import { isReportOnlyPath } from './report-only-paths.js';
import { writeFragment } from './backlog-merge.js';
import { readAuditRecords, type AuditRecord } from './improvement-audit.js';
import {
  analyzeSystemicFailures,
  draftQuotaContractDriftPatches,
  type QuotaDriftDraftOutcome,
} from '../failure-analyzer.js';
import { runWithFailover } from '../workers.js';
import { redactSecrets } from './redact.js';
import { plainDate } from './self-improver-review-text.js';
import { activeGrants, consumeSubsystemGrants, readReviewsStore } from './self-improver-reviews.js';
import type { ReviewsStoreRead } from './self-improver-reviews.js';

export interface SystemicStageDeps {
  paHome: string;
  repoRoot: string;
  nowMs: number;
  config: SystemicConfig;
  runner?: typeof runWithFailover;
  writeFragmentFn?: typeof writeFragment;
  readAuditRecordsFn?: () => Promise<AuditRecord[]>;
  fileExists?: (repoRel: string) => boolean;
  /** Read the reviews store for active subsystem grants (the approval wave's
   *  "Fix tonight" grants). Defaults to the real store reader. */
  readGrantsFn?: (ph: string) => Promise<ReviewsStoreRead>;
  /** Consume subsystem grants (stamp consumption). Defaults to the real store writer. */
  consumeGrantsFn?: (ph: string, consumptions: { family: string; by: string; at: string }[]) => Promise<number>;
  /** Draft quota contract drift patches (AI-413 phase-2). Defaults to failure-analyzer drafter. */
  draftQuotaContractDriftFn?: typeof draftQuotaContractDriftPatches;
}

export interface PreparedSystemic {
  families: CensusFamily[]; // systemic, unsuppressed, count desc
  rca: SystemicRcaResult;
  proposalInput: SystemicProposalInput;
  operatorFamilies: Map<string, string>; // family -> diagnosis, fix_class 'operator'
  state: SystemicState;
  stateCorrupt: boolean;
  /** Families with an active "Fix tonight" grant (family → granted_at ISO) —
   *  unioned into proposalInput.autoApplyFamilies so the proposal stage can
   *  apply the fix the operator approved. Absent/empty ⇒ byte-identical to
   *  pre-approval-wave behaviour. */
  grantedFamilies?: Map<string, string>;
  /** Families the operator declined (family → declined_ts ISO) — the report
   *  renders "report-only: declined <date>" instead of "not allowlisted". */
  declinedFamilies?: Map<string, string>;
  /** Quota contract drift patch drafts (AI-413 phase-2). */
  quotaDriftDrafts?: QuotaDriftDraftOutcome[];
}

export type StageEntry = {
  name: string; family?: string; targetSkill?: string; outcome: string; detail?: string;
  /** Structured commit hash for an 'applied-code-fix' entry (2026-09-28, WP-F deep-recheck)
   *  — preferred over regex-parsing `detail`; see the field's doc on self-improver.ts's
   *  ReportEntry, whose values flow into this type structurally. */
  commitHash?: string;
};

const COOLDOWN_MS = 3 * 86_400_000;
const FAMILY_REFILE_MS = 14 * 86_400_000;

/** Collapses runs of whitespace (including newlines) to a single space and trims. */
function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function defaultFileExists(repoRoot: string): (repoRel: string) => boolean {
  return (p: string) => existsSync(join(repoRoot, p));
}

export async function prepareSystemicStage(census: AlertCensus, deps: SystemicStageDeps): Promise<PreparedSystemic> {
  const {
    paHome: ph,
    repoRoot,
    nowMs,
    config,
    runner = runWithFailover,
    readAuditRecordsFn = readAuditRecords,
    fileExists = defaultFileExists(repoRoot),
    readGrantsFn = (ph: string) => readReviewsStore(ph),
    draftQuotaContractDriftFn = draftQuotaContractDriftPatches,
  } = deps;

  const families = census.families
    .filter((f) => f.classification === 'systemic' && !f.suppressedBy)
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0));

  const windowHours = census.detectorWindow
    ? Math.round((Date.parse(census.detectorWindow.until) - Date.parse(census.detectorWindow.since)) / 3_600_000)
    : config.windowHours;

  const rca: SystemicRcaResult = !config.enabled
    ? { status: 'disabled', rows: new Map(), capped: [] }
    : await analyzeSystemicFailures(families, windowHours, runner);

  // Drop a code_target that no longer exists on disk — censusProposals also checks this
  // (jobFileExists), but dispositionFor and the backlog-filing text need the same nulled
  // value BEFORE the proposal stage runs, so it is applied once here.
  for (const row of rca.rows.values()) {
    if (row.code_target !== null && !fileExists(row.code_target)) {
      row.code_target = null;
    }
  }

  // Quota contract drift self-heal draft step (AI-413 phase-2): runs when the
  // RCA diagnosed quota-contract-drift as a code defect with an extant code_target.
  const quotaDriftRow = rca.rows.get(SYSTEMIC_FAMILY.quotaContractDrift);
  let quotaDriftDrafts: QuotaDriftDraftOutcome[] | undefined = undefined;
  if (quotaDriftRow && quotaDriftRow.fix_class === 'code' && quotaDriftRow.code_target !== null) {
    try {
      const sinceMs = census.detectorWindow ? Date.parse(census.detectorWindow.since) : nowMs - windowHours * 3_600_000;
      const untilMs = census.detectorWindow ? Date.parse(census.detectorWindow.until) : nowMs;
      quotaDriftDrafts = await draftQuotaContractDriftFn({
        paHome: ph,
        sinceMs: Number.isFinite(sinceMs) ? sinceMs : nowMs - windowHours * 3_600_000,
        untilMs: Number.isFinite(untilMs) ? untilMs : nowMs,
        runner,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      quotaDriftDrafts = [{
        status: 'failed',
        error: (redactSecrets(msg) as string).slice(0, 200),
      }];
    }
  }

  const auditRecords = await readAuditRecordsFn();
  const recentSubsystemTargets = new Set<string>();
  for (const r of auditRecords) {
    if (r.target_kind !== 'subsystem') continue;
    if (r.action !== 'applied-code-fix' && r.action !== 'rolled-back') continue;
    if (!r.target_skill) continue;
    const ts = Date.parse(r.ts);
    if (!Number.isFinite(ts) || ts < nowMs - COOLDOWN_MS) continue;
    recentSubsystemTargets.add(r.target_skill);
  }

  // Approval-wave grants (2026-09-28): an active "Fix tonight" grant whose RCA
  // row is a code fix on the granted target (or on any target when the grant
  // carried none) makes the family decidable TONIGHT — it is unioned into
  // proposalInput.autoApplyFamilies so the proposal stage applies it. A
  // "Not now" decline within 14 days is carried for dispositionFor's report
  // line. No grants/declines ⇒ the maps stay empty and every downstream
  // output is byte-identical to pre-approval-wave behaviour.
  const grantedFamilies = new Map<string, string>();
  const declinedFamilies = new Map<string, string>();
  const grantsRead = await readGrantsFn(ph).catch(() => undefined);
  if (grantsRead && !grantsRead.corrupt) {
    for (const grant of activeGrants(grantsRead.store, nowMs)) {
      const row = rca.rows.get(grant.family);
      if (row && row.fix_class === 'code' && row.code_target !== null
        && (grant.code_target_at_grant === null || row.code_target === grant.code_target_at_grant)) {
        grantedFamilies.set(grant.family, grant.granted_at);
      }
    }
  }
  const declinedCutoffMs = nowMs - 14 * 86_400_000;
  for (const r of auditRecords) {
    if (r.action !== 'operator-declined-subsystem') continue;
    if (!r.item_key) continue;
    const ts = Date.parse(r.ts);
    if (!Number.isFinite(ts) || ts < declinedCutoffMs) continue;
    // A decline carrying a code_target matches only that target; a decline
    // without one matches the family's current target.
    const row = rca.rows.get(r.item_key);
    if (r.code_target && row?.code_target !== r.code_target) continue;
    declinedFamilies.set(r.item_key, r.ts);
  }

  const operatorFamilies = new Map<string, string>();
  for (const row of rca.rows.values()) {
    if (row.fix_class === 'operator') operatorFamilies.set(row.family, row.diagnosis);
  }

  const { state, corrupt } = await readSystemicState(ph);

  return {
    families,
    rca,
    proposalInput: {
      rcaByFamily: rca.rows,
      autoApplyFamilies: [...config.autoApplyFamilies, ...grantedFamilies.keys()],
      reportOnlyExtra: config.reportOnlyPaths,
      recentSubsystemTargets,
    },
    operatorFamilies,
    state,
    stateCorrupt: corrupt,
    grantedFamilies,
    declinedFamilies,
    ...(quotaDriftDrafts !== undefined ? { quotaDriftDrafts } : {}),
  };
}

/** §3.12 table, exact strings; `filed` (when passed) appends the "; filed <…>" suffix. */
export function dispositionFor(
  f: CensusFamily,
  p: PreparedSystemic,
  entries: StageEntry[],
  cfg: SystemicConfig,
  filed?: { stem?: string; filedAt?: string },
): string {
  let base: string;

  const appliedEntry = entries.find((e) => e.family === f.family && e.outcome === 'applied-code-fix');
  const otherCodeFixEntry = !appliedEntry
    ? entries.find((e) => e.family === f.family && e.outcome !== 'applied-code-fix'
        && (e.outcome === 'code-fix-reverted' || e.outcome.startsWith('code-fix-')))
    : undefined;

  if (appliedEntry) {
    // Prefer the structured field; fall back to regex-parsing the free-text `detail` for
    // callers that only set `detail` (back-compat with the pre-2026-09-28 shape — the hex
    // commit-hash pattern code-fixer.ts's success reason has always used).
    const hash = appliedEntry.commitHash ?? /\(commit ([0-9a-f]+)\)/i.exec(appliedEntry.detail ?? '')?.[1];
    base = `applied ${hash ? hash.slice(0, 7) : 'unknown'}`;
  } else if (otherCodeFixEntry) {
    base = `attempted: ${otherCodeFixEntry.outcome}`;
  } else if (p.rca.status === 'failed') {
    base = 'report-only: RCA unavailable';
    } else {
      const row = p.rca.rows.get(f.family);
      if (p.rca.capped.includes(f.family) || !row) {
        base = 'report-only: no diagnosis';
      } else if (row.fix_class !== 'code') {
        base = `report-only: fix class ${row.fix_class}`;
      } else if (row.code_target === null) {
        base = 'report-only: no code target';
      } else {
        const roClass = isReportOnlyPath(row.code_target, cfg.reportOnlyPaths);
        if (roClass) {
          // A report-only path class is NEVER lifted by a grant — the grant
          // only makes a real code target decidable.
          base = `report-only: ${roClass}`;
        } else if (f.owner && p.proposalInput.recentSubsystemTargets.has(f.owner)) {
          base = 'cooldown';
        } else if (p.grantedFamilies?.has(f.family) && !cfg.autoApplyFamilies.includes(f.family)) {
          base = `approved by you on ${plainDate(p.grantedFamilies.get(f.family)!)}`;
        } else if (!cfg.autoApplyFamilies.includes(f.family)) {
          base = p.declinedFamilies?.has(f.family)
            ? `report-only: declined ${plainDate(p.declinedFamilies.get(f.family)!)}`
            : 'report-only: not allowlisted';
        } else {
          base = 'proposed';
        }
      }
    }

  if (filed?.stem) return `${base}; filed ${filed.stem}`;
  if (filed?.filedAt) return `${base}; filed ${filed.filedAt.slice(0, 10)}`;
  return base;
}

function filedInfoFor(
  family: string,
  filedThisRun: Map<string, { stem: string; filedAt: string }>,
  state: SystemicState,
  nowMs: number,
): { stem?: string; filedAt?: string } | undefined {
  const thisRun = filedThisRun.get(family);
  if (thisRun) return { stem: thisRun.stem };
  const existing = state.families[family]?.filedAt;
  if (existing !== undefined) {
    const ms = Date.parse(existing);
    if (Number.isFinite(ms) && nowMs - ms < FAMILY_REFILE_MS) return { filedAt: existing };
  }
  return undefined;
}

function rcaNoteFor(f: CensusFamily, p: PreparedSystemic): string | undefined {
  if (p.rca.status === 'failed') return `(RCA unavailable: ${(p.rca.error ?? 'unknown').slice(0, 80)})`;
  if (p.rca.capped.includes(f.family)) return '(RCA skipped: over the 12-family cap)';
  if (!p.rca.rows.has(f.family)) return '(no RCA row)';
  return undefined;
}

function buildUnsent(census: AlertCensus): Array<{ family: string; other: number; reasons: Record<string, number> }> {
  const sinceMs = census.detectorWindow ? Date.parse(census.detectorWindow.since) : -Infinity;
  return census.families
    .filter((f) => f.other > 0 && f.other >= f.sent && Date.parse(f.lastSeen) >= sinceMs)
    .map((f) => ({ family: f.family, other: f.other, reasons: f.otherReasons ?? {} }));
}

/** AI-407 (2026-10-10): the 'bugs' section slug is retired with
 *  backlog/open-bugs.md. Filing routes on the finding's STRUCTURED subsystem
 *  field (CensusFamily.owner — never text keywords); unknown/unmapped owners
 *  and complaint clusters (which carry no structured subsystem at all) default
 *  to the bugs-misc catch-all. Never returns 'bugs'. */
export function bugSectionForOwner(owner: string | undefined): string {
  if (owner) {
    if (owner.startsWith('voice-inbox')) return 'bugs-voice-inbox';
    if (owner === 'model-router') return 'bugs-routing';
    if (owner === 'lane-watchdog' || owner === 'operator-output') return 'bugs-bot';
    if (owner === 'worker-exec') return 'bugs-infra';
  }
  return 'bugs-misc';
}

function clusterBody(c: ComplaintCluster, diagnosis: string | undefined): string {
  const oldest = c.complaints[c.complaints.length - 1] ?? c.complaints[0];
  const title = `Operator complaint unresolved: ${oneLine(oldest?.text ?? '').slice(0, 60)}`;
  const body = `Bug / P2 / OPEN — Filed by the self-improver (systemic detector D10). `
    + `${c.complaintIds.length} complaint(s) in ${c.threads} thread(s) about conversation ${c.key}, `
    + `first ${c.firstComplaintAt}, last ${c.lastComplaintAt}, open (${c.openReason}). `
    + c.complaints.map((s) => `${s.taskId} [${s.state}] "${s.text.slice(0, 120)}" → ${s.answer ? `"${s.answer.slice(0, 120)}"` : 'no answer'}`).join('; ')
    + `. RCA: ${diagnosis ? diagnosis.slice(0, 300) : 'unavailable'}.`;
  return oneLine(body).slice(0, 2000);
}

function familyBody(f: CensusFamily, nights: number, windowHours: number, diagnosis: string | undefined, fixClass: RcaFixClass | undefined, codeTarget: string | null | undefined, disposition: string): string {
  const body = `Bug / P2 / OPEN — Filed by the self-improver: ${f.family} was detected on ${nights} consecutive nights `
    + `(${f.count ?? 0} in the last ${windowHours}h, rule ${f.majorRule ?? 'unknown'}). Diagnosis: ${diagnosis ? diagnosis.slice(0, 300) : 'unavailable'} `
    + `[${fixClass ?? 'unknown'}${codeTarget ? `, ${codeTarget}` : ''}]. Disposition: ${disposition}. `
    + `Evidence: ${(f.evidence ?? []).slice(0, 3).map((e) => e.ref).join(', ') || 'none'}.`;
  return oneLine(body).slice(0, 2000);
}

export async function completeSystemicStage(
  census: AlertCensus,
  p: PreparedSystemic,
  entries: StageEntry[],
  deps: SystemicStageDeps,
): Promise<SystemicReportSection> {
  const { paHome: ph, repoRoot, nowMs, config: cfg, writeFragmentFn = writeFragment } = deps;

  const windowSince = census.detectorWindow?.since ?? new Date(nowMs).toISOString();
  const windowUntil = census.detectorWindow?.until ?? new Date(nowMs).toISOString();
  const windowHours = Math.round((Date.parse(windowUntil) - Date.parse(windowSince)) / 3_600_000);

  const detectorIssues: string[] = [];
  for (const e of census.detectorErrors ?? []) detectorIssues.push(`${e.detector} error: ${e.error.slice(0, 80)}`);
  for (const d of census.detectorPartial ?? []) detectorIssues.push(`${d} partial`);

  // Consume the operator's "Fix tonight" grants BEFORE the stateCorrupt early
  // return — a code fix this run consumes the grant even when the state file
  // is unreadable (the grant is gone either way; the operator may re-approve).
  // A granted family is consumed by its first code-fix outcome: applied,
  // reverted, or any transient skip (budget/lock/concurrency — OD-S3).
  if (p.grantedFamilies && p.grantedFamilies.size > 0) {
    const consumptions: { family: string; by: string; at: string }[] = [];
    for (const family of p.grantedFamilies.keys()) {
      const consumed = entries.some((e) => e.family === family
        && (e.outcome === 'applied-code-fix' || e.outcome === 'code-fix-reverted' || e.outcome.startsWith('code-fix-skipped-')));
      if (consumed) {
        consumptions.push({ family, by: 'self-improver', at: new Date(nowMs).toISOString() });
      }
    }
    if (consumptions.length > 0) {
      await (deps.consumeGrantsFn ?? consumeSubsystemGrants)(ph, consumptions);
    }
  }

  if (p.stateCorrupt) {
    detectorIssues.push('systemic-findings.json unreadable — nights and filing skipped this run');
    const items: SystemicReportItem[] = p.families.map((f) => ({
      family: f.family, owner: f.owner ?? 'unknown', count: f.count ?? 0,
      firstSeen: f.firstSeen, lastSeen: f.lastSeen,
      disposition: dispositionFor(f, p, entries, cfg),
      diagnosis: p.rca.rows.get(f.family)?.diagnosis,
      fixClass: p.rca.rows.get(f.family)?.fix_class,
      rcaNote: rcaNoteFor(f, p),
      evidenceRefs: (f.evidence ?? []).slice(0, 3).map((e) => e.ref),
      regressedAfterFix: f.regressedAfterFix, fixedAt: f.fixedAt,
    }));
    return { windowSince, windowUntil, items, minor: census.minorSignals ?? [], unsent: buildUnsent(census), detectorIssues, filed: [] };
  }

  const state: SystemicState = {
    version: 1,
    lastWindowUntil: p.state.lastWindowUntil,
    families: { ...p.state.families },
    clusters: { ...p.state.clusters },
  };
  const todayIst = istDateOf(nowMs);

  for (const f of p.families) {
    const existing: SystemicFamilyState | undefined = state.families[f.family];
    const nights = existing ? [...existing.nights] : [];
    if (!nights.includes(todayIst)) nights.push(todayIst);
    nights.sort();
    state.families[f.family] = {
      ...existing,
      firstSeen: existing?.firstSeen !== undefined && Date.parse(existing.firstSeen) <= Date.parse(f.firstSeen) ? existing.firstSeen : f.firstSeen,
      lastSeen: existing?.lastSeen !== undefined && Date.parse(existing.lastSeen) >= Date.parse(f.lastSeen) ? existing.lastSeen : f.lastSeen,
      nights: nights.slice(-14),
      lastCount: f.count,
      lastDisposition: dispositionFor(f, p, entries, cfg),
    };
  }

  const filed: Array<{ stem: string; title: string }> = [];
  const filedFamiliesThisRun = new Map<string, { stem: string; filedAt: string }>();
  let remaining = cfg.backlogMaxPerNight;
  let filingFailed = false;

  // 1. Clusters (D10's sys-complaint-open family) — oldest firstComplaintAt first.
  const complaintFamily = p.families.find((f) => f.family === SYSTEMIC_FAMILY.complaintOpen);
  const openClusters = (complaintFamily?.complaintClusters ?? [])
    .filter((c) => c.disposition === 'open')
    .filter((c) => !state.clusters[c.key]?.filedAt)
    .filter((c) => nowMs - Date.parse(c.firstComplaintAt) >= cfg.complaints.fileAfterHours * 3_600_000)
    .filter((c) => cfg.complaints.baselineAfter === undefined || Date.parse(c.firstEverComplaintAt) >= Date.parse(cfg.complaints.baselineAfter))
    .sort((a, b) => Date.parse(a.firstComplaintAt) - Date.parse(b.firstComplaintAt));

  const complaintDiagnosis = complaintFamily ? p.rca.rows.get(complaintFamily.family)?.diagnosis : undefined;

  for (const c of openClusters) {
    if (remaining <= 0 || filingFailed) break;
    const title = `Operator complaint unresolved: ${oneLine(c.complaints[c.complaints.length - 1]?.text ?? c.complaints[0]?.text ?? '').slice(0, 60)}`.slice(0, 200);
    const body = clusterBody(c, complaintDiagnosis);
    try {
      const stem = await writeFragmentFn(repoRoot, { verb: 'add', section: bugSectionForOwner(undefined), title, body }, 'self-improver');
      const filedAt = new Date(nowMs).toISOString();
      const existing: SystemicClusterState | undefined = state.clusters[c.key];
      state.clusters[c.key] = { firstComplaintAt: existing?.firstComplaintAt ?? c.firstComplaintAt, filedAt, stem };
      filed.push({ stem, title });
      remaining--;
      await writeSystemicState(ph, state);
    } catch (err: unknown) {
      filingFailed = true;
      detectorIssues.push(`backlog filing failed: ${String((err as { message?: string })?.message ?? err).slice(0, 80)}`);
    }
  }

  // 2. Families other than sys-complaint-open — count desc.
  if (!filingFailed) {
    const eligible = p.families
      .filter((f) => f.family !== SYSTEMIC_FAMILY.complaintOpen)
      .filter((f) => consecutiveNights(state.families[f.family]?.nights ?? [], todayIst) >= 2)
      .filter((f) => !f.fixedAt)
      .filter((f) => !entries.some((e) => e.family === f.family && e.outcome === 'applied-code-fix'))
      .filter((f) => {
        const filedAt = state.families[f.family]?.filedAt;
        if (filedAt === undefined) return true;
        const ms = Date.parse(filedAt);
        return !Number.isFinite(ms) || nowMs - ms >= FAMILY_REFILE_MS;
      })
      .sort((a, b) => (b.count ?? 0) - (a.count ?? 0));

    for (const f of eligible) {
      if (remaining <= 0 || filingFailed) break;
      const row = p.rca.rows.get(f.family);
      const nights = state.families[f.family]?.nights.length ?? 0;
      const disposition = state.families[f.family]?.lastDisposition ?? dispositionFor(f, p, entries, cfg);
      const title = `Systemic failure: ${f.family} (${f.owner ?? 'unknown'})`.slice(0, 200);
      const body = familyBody(f, nights, windowHours, row?.diagnosis, row?.fix_class, row?.code_target, disposition);
      try {
        const stem = await writeFragmentFn(repoRoot, { verb: 'add', section: bugSectionForOwner(f.owner), title, body }, 'self-improver');
        const filedAt = new Date(nowMs).toISOString();
        state.families[f.family] = { ...state.families[f.family], nights: state.families[f.family]?.nights ?? [], filedAt, stem };
        filedFamiliesThisRun.set(f.family, { stem, filedAt });
        filed.push({ stem, title });
        remaining--;
        await writeSystemicState(ph, state);
      } catch (err: unknown) {
        filingFailed = true;
        detectorIssues.push(`backlog filing failed: ${String((err as { message?: string })?.message ?? err).slice(0, 80)}`);
      }
    }
  }

  const pruned = pruneSystemicState(state, nowMs);
  await writeSystemicState(ph, pruned);

  const items: SystemicReportItem[] = p.families.map((f) => {
    const row = p.rca.rows.get(f.family);
    const filedInfo = filedInfoFor(f.family, filedFamiliesThisRun, pruned, nowMs);
    return {
      family: f.family, owner: f.owner ?? 'unknown', count: f.count ?? 0,
      firstSeen: f.firstSeen, lastSeen: f.lastSeen,
      disposition: dispositionFor(f, p, entries, cfg, filedInfo),
      diagnosis: row?.diagnosis, fixClass: row?.fix_class,
      rcaNote: rcaNoteFor(f, p),
      evidenceRefs: (f.evidence ?? []).slice(0, 3).map((e) => e.ref),
      regressedAfterFix: f.regressedAfterFix, fixedAt: f.fixedAt,
    };
  });

  return { windowSince, windowUntil, items, minor: census.minorSignals ?? [], unsent: buildUnsent(census), detectorIssues, filed };
}

/** Advances `lastWindowUntil` — called ONLY after the nightly report notify succeeds
 *  (`result.sent === true`); a failed send re-covers this window on the next run. */
export async function commitSystemicWindow(paHome: string, untilIso: string): Promise<void> {
  const { state } = await readSystemicState(paHome);
  await writeSystemicState(paHome, { ...state, lastWindowUntil: untilIso });
}

/**
 * Builds the minimal report section main() falls back to when prepareSystemicStage or
 * completeSystemicStage itself throws (coordinator follow-up, 2026-09-28) — the "never abort
 * the run" contract must still surface the failure as a "Detector issues:" report line naming
 * the failed stage, not swallow it behind a bare console.error the way the first WP-F pass
 * did. `census.detectorWindow` is reused for windowSince/Until when available (same window
 * the run was actually working with); falls back to `nowMs` when there is no census at all.
 */
export function systemicStageFailureSection(
  stage: 'prepareSystemicStage' | 'completeSystemicStage',
  err: unknown,
  census: AlertCensus | undefined,
  nowMs: number,
): SystemicReportSection {
  const nowIso = new Date(nowMs).toISOString();
  const windowSince = census?.detectorWindow?.since ?? nowIso;
  const windowUntil = census?.detectorWindow?.until ?? nowIso;
  const msg = err instanceof Error ? err.message : String(err);
  const detail = (redactSecrets(msg) as string).slice(0, 160);
  return {
    windowSince, windowUntil, items: [], minor: [], unsent: [],
    detectorIssues: [`${stage} failed: ${detail}`],
    filed: [],
  };
}
