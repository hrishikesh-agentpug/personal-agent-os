/**
 * Quota contract-drift self-heal (AI-413, 2026-10-11; spec
 * plans/2026-10-05-quota-contract-drift-selfheal-SPEC.md).
 *
 * Provider contract drift degrades a worker's rate-limit parsing to silent
 * misses (`rate-limit-unparseable.jsonl` rows) — fail-closed and safe, but
 * invisible. This module carries the three pieces of the self-heal loop that
 * stay deterministic:
 *
 *  1. **Catalog** — `rate-limit-classification-catalog.json`, per worker the
 *     last time `classifyRateLimit` produced a REAL classification
 *     (classification !== 'unknown', source !== 'default'). This is the
 *     "previously classified" baseline the drift signal is measured against;
 *     a worker that never classified has no baseline and cannot drift.
 *  2. **Drift evaluation** — a worker DRIFTED when the catalog shows it
 *     classified before the detector window started AND the window holds
 *     >= QUOTA_CONTRACT_DRIFT_MIN_MISSES ledger misses for it (zero
 *     classifications in the window for a catalog that previously
 *     classified). Pure function; the D11 detector in systemic-log-detectors
 *     feeds it the parsed ledger rows.
 *  3. **Draft seam** — `draftQuotaContractPatch` turns a drifted worker plus
 *     an LLM-drafted parser patch into a `DraftProposal` via drafts.ts's
 *     saveDraft, PENDING, target_kind 'subsystem', family
 *     'quota-contract-drift', code_target 'pa/src/rate-limits.ts'. It NEVER
 *     applies anything: subsystem proposals are report-only unless the family
 *     is allowlisted in self-improver `autoApplyFamilies` (empty by default),
 *     and even an allowlisted apply runs the code-fixer's validation floor
 *     (build + scoped suites + revert-on-regression). The LLM drafts; the
 *     deterministic floor commits (spec hard constraint).
 *
 * The nightly live-probe/diff/draft invocation (spec WP-2) wires the
 * self-improver RCA path to `draftQuotaContractPatch`; the detectors and the
 * review flow above it are shared machinery this module does not duplicate.
 */
import { readFile } from 'fs/promises';
import { join } from 'path';
import type { DraftProposal } from '../types.js';
import { uniqueDraftName, saveDraft, isDuplicate } from '../drafts.js';
import { writeJsonAtomic } from './atomic-write.js';

/** Catalog file under PA_HOME — the "previously classified" baseline. */
export const RATE_LIMIT_CLASSIFICATION_CATALOG_FILENAME = 'rate-limit-classification-catalog.json';

/** The miss ledger written by rate-limit-unparseable-log.ts's appendUnparseableRateLimit. */
export const RATE_LIMIT_UNPARSEABLE_FILENAME = 'rate-limit-unparseable.jsonl';

/** Census family key (SYSTEMIC_FAMILY.quotaContractDrift; dispatch contract AI-413). */
export const QUOTA_CONTRACT_DRIFT_FAMILY = 'quota-contract-drift';

/** Misses required inside the window before a stale catalog fires (SPEC WP-1's >=3). */
export const QUOTA_CONTRACT_DRIFT_MIN_MISSES = 3;

export interface ClassificationCatalogEntry {
  last_classified_at: string; // ISO
  last_classification: string;
  classified_total: number;
}

export type ClassificationCatalog = Record<string, ClassificationCatalogEntry>;

export function classificationCatalogPath(paHome: string): string {
  return join(paHome, RATE_LIMIT_CLASSIFICATION_CATALOG_FILENAME);
}

/** Tolerant read: missing OR corrupt catalog = {} (drift detection degrades to
 *  silent, never crashes the detector run). */
export async function readClassificationCatalog(paHome: string): Promise<ClassificationCatalog> {
  try {
    const raw = await readFile(classificationCatalogPath(paHome), 'utf8');
    const parsed = JSON.parse(raw) as ClassificationCatalog;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Record one REAL classification for the worker. Best-effort read-modify-write
 * (no lock): rate-limit events are rare and the catalog is alert metadata, not
 * state of record — a lost update at worst delays drift detection by a window.
 * Never throws (a catalog write failure must not change dispatch behavior).
 */
export async function recordRateLimitClassification(
  paHome: string,
  worker: string,
  classification: string,
  atMs: number = Date.now(),
): Promise<void> {
  try {
    const catalog = await readClassificationCatalog(paHome);
    const prior = catalog[worker];
    catalog[worker] = {
      last_classified_at: new Date(atMs).toISOString(),
      last_classification: classification,
      classified_total: (prior?.classified_total ?? 0) + 1,
    };
    await writeJsonAtomic(classificationCatalogPath(paHome), catalog);
  } catch {
    // best-effort by contract
  }
}

export interface QuotaContractLedgerRow {
  worker?: string;
  timestamp?: string;
  raw?: string;
  reason?: string;
}

export interface DriftCandidate {
  worker: string;
  misses: number;
  firstMiss: string; // ISO
  lastMiss: string; // ISO
  lastClassifiedAt: string; // ISO, from the catalog
  samples: string[]; // ≤5 raw excerpts, oldest first
}

/**
 * Pure drift evaluation. A worker is drifted when:
 *  - the catalog holds a baseline for it (it classified SOMETIME), AND
 *  - its last classification is OLDER than the window start (zero
 *    classifications inside the window), AND
 *  - the window holds >= minMisses ledger rows for it.
 */
export function evaluateQuotaContractDrift(opts: {
  catalog: ClassificationCatalog;
  ledgerRows: QuotaContractLedgerRow[];
  sinceMs: number;
  untilMs: number;
  minMisses?: number;
}): DriftCandidate[] {
  const minMisses = opts.minMisses ?? QUOTA_CONTRACT_DRIFT_MIN_MISSES;
  const inWindow = new Map<string, { count: number; first: string; last: string; samples: string[] }>();
  for (const row of opts.ledgerRows) {
    const worker = row.worker;
    const ts = row.timestamp;
    if (!worker || !ts) continue;
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms) || ms < opts.sinceMs || ms > opts.untilMs) continue;
    const g = inWindow.get(worker) ?? { count: 0, first: ts, last: ts, samples: [] as string[] };
    g.count++;
    if (ts < g.first) g.first = ts;
    if (ts > g.last) g.last = ts;
    if (g.samples.length < 5 && row.raw) g.samples.push(row.raw.slice(0, 200));
    inWindow.set(worker, g);
  }

  const drifted: DriftCandidate[] = [];
  for (const [worker, entry] of inWindow) {
    const baseline = opts.catalog[worker];
    if (!baseline) continue;
    const lastClassifiedMs = Date.parse(baseline.last_classified_at);
    if (!Number.isFinite(lastClassifiedMs) || lastClassifiedMs >= opts.sinceMs) continue;
    if (entry.count < minMisses) continue;
    drifted.push({
      worker,
      misses: entry.count,
      firstMiss: entry.first,
      lastMiss: entry.last,
      lastClassifiedAt: baseline.last_classified_at,
      samples: entry.samples,
    });
  }
  return drifted;
}

export interface QuotaContractPatchDraftInput {
  worker: string;
  misses: number;
  lastClassifiedAt: string;
  evidence: string[]; // redacted raw excerpts of the miss samples
  /** The LLM-drafted parser patch text (diagnosis + patch + can-fail tests +
   *  spec §12 amendment). Passed in by the caller — this module never runs an
   *  LLM and never writes the live tree. */
  draftedPatch: string;
}

export interface QuotaContractPatchDraftResult {
  name: string;
  status: 'saved' | 'duplicate-skipped';
  /** The full proposal, for the caller to hand straight to gateAndApprove (the
   *  proposal's target metadata lives in memory — DraftMeta on disk does not
   *  carry target_kind/family/code_target). */
  proposal: DraftProposal;
}

/**
 * Land an LLM-drafted parser patch as a PENDING DraftProposal. Behind the
 * validation floor by construction: nothing here deploys, approves or applies
 * — the self-improver's gates (report-only unless the family is allowlisted,
 * code-fixer floors on apply) and the operator's existing review flow decide.
 */
export async function draftQuotaContractPatch(input: QuotaContractPatchDraftInput): Promise<QuotaContractPatchDraftResult> {
  const name = await uniqueDraftName(`quota-contract-${input.worker}-parser-fix`);
  const prompt = [
    `Quota contract drift: worker '${input.worker}' classified rate-limit output normally until`,
    `${input.lastClassifiedAt}, then produced ${input.misses} consecutive unparseable misses`,
    `(family ${QUOTA_CONTRACT_DRIFT_FAMILY}). The provider's error contract likely changed.`,
    '',
    'Miss evidence (redacted raw excerpts, oldest first):',
    ...(input.evidence.length > 0 ? input.evidence.map((e) => `- ${e}`) : ['- (none captured)']),
    '',
    'LLM-drafted parser patch (apply ONLY via the validation floor — never by hand):',
    input.draftedPatch,
  ].join('\n');

  const proposal: DraftProposal = {
    name,
    reason: `${QUOTA_CONTRACT_DRIFT_FAMILY}: ${input.worker} parser produced 0 classifications for ${input.misses} ledger misses (last classified ${input.lastClassifiedAt})`,
    source_message_ids: [],
    frontmatter: {},
    prompt,
    target_skill: 'rate-limits',
    target_kind: 'subsystem',
    family: QUOTA_CONTRACT_DRIFT_FAMILY,
    code_target: 'pa/src/rate-limits.ts',
  };

  if (await isDuplicate(proposal)) {
    return { name, status: 'duplicate-skipped', proposal };
  }
  await saveDraft(proposal, 'failure');
  return { name, status: 'saved', proposal };
}
