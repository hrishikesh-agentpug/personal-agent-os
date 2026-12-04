/**
 * Detector runner (the 2026-09-28 systemic-failure spec, §3.4).
 *
 * Wires the ledger-backed (D1/D2/D6/D7/D10) and log/file-backed (D3/D4/D5/D8/D9) detector
 * factories into one pass over a single detector window. `alert-census.ts` streams app.log
 * rows through `onLine` (only rows inside [sinceMs, untilMs] ever reach a detector), then
 * calls `finish()` once per detector, validates + caps + merges the output, and never
 * rethrows — a broken detector is isolated and recorded, the rest of the census still builds.
 *
 * No timers: budgets are cooperative only (a detector polls `ctx.overBudget()` itself).
 */
import { redactSecrets } from './redact.js';
import { LEDGER_DETECTORS } from './systemic-ledger-detectors.js';
import { LOG_DETECTORS } from './systemic-log-detectors.js';
import {
  SYSTEMIC_FAMILY_KEYS,
  SUBSYSTEM_OWNERS,
  type ComplaintSample,
  type DetectorContext,
  type DetectorFactory,
  type DetectorId,
  type DetectorInstance,
  type DetectorOutput,
  type Finding,
  type LineWhere,
  type LogRow,
  type MinorSignal,
} from './systemic-types.js';

export const DEFAULT_DETECTORS: DetectorFactory[] = [...LEDGER_DETECTORS, ...LOG_DETECTORS];

export interface DetectorRunResult {
  findings: Finding[];
  minor: MinorSignal[];
  errors: Array<{ detector: DetectorId; error: string }>;
  partial: DetectorId[];
}

export interface DetectorRun {
  sinceMs: number;
  untilMs: number;
  onLine(row: LogRow, tsMs: number, where: LineWhere): void;
  finish(): Promise<DetectorRunResult>;
}

const SUBSYSTEM_OWNER_SET: ReadonlySet<string> = new Set(SUBSYSTEM_OWNERS);

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** redactSecrets → scrub chat ids → collapse whitespace → ≤ maxLen. */
function scrubText(text: string, maxLen: number): string {
  let s = redactSecrets(text) as string;
  s = s.replace(/-100\d{6,}/g, '<chat>');
  s = s.replace(/\b-?\d{6,}_\d+\b/g, '<topic>');
  s = s.replace(/\s+/g, ' ').trim();
  return s.slice(0, maxLen);
}

/** scrubExcerpt: redactSecrets → scrub chat ids → collapse whitespace → ≤200 (§3.4). */
export function scrubExcerpt(text: string): string {
  return scrubText(text, 200);
}

function scrubComplaintSample(s: ComplaintSample): ComplaintSample {
  return { ...s, text: scrubText(s.text, 300), answer: s.answer !== null ? scrubText(s.answer, 300) : null };
}

function isValidFinding(f: Finding): boolean {
  return SYSTEMIC_FAMILY_KEYS.has(f.family)
    && typeof f.owner === 'string' && SUBSYSTEM_OWNER_SET.has(f.owner)
    && typeof f.majorRule === 'string' && f.majorRule.length > 0
    && typeof f.count === 'number' && f.count >= 1
    && typeof f.firstSeen === 'string' && Number.isFinite(Date.parse(f.firstSeen))
    && typeof f.lastSeen === 'string' && Number.isFinite(Date.parse(f.lastSeen));
}

interface Entry {
  id: DetectorId;
  instance: DetectorInstance;
  markFinishStart: () => void;
}

/**
 * Each factory gets its own DetectorContext (its own `overBudget()` closure, keyed to
 * that detector's own finish() start time). A factory that throws cannot be attributed
 * to a DetectorId (the union is closed and the instance — the only place an id lives —
 * never got constructed), so it is dropped silently rather than faking an id; this run
 * never rethrows either way.
 */
export function startDetectorRun(
  base: Omit<DetectorContext, 'overBudget'>,
  factories: DetectorFactory[] = DEFAULT_DETECTORS,
): DetectorRun {
  const entries: Entry[] = [];

  for (const factory of factories) {
    let finishStartMs: number | undefined;
    const ctx: DetectorContext = {
      ...base,
      overBudget: () => finishStartMs !== undefined && Date.now() - finishStartMs > base.config.detectorBudgetMs,
    };
    try {
      const instance = factory(ctx);
      entries.push({ id: instance.id, instance, markFinishStart: () => { finishStartMs = Date.now(); } });
    } catch {
      // factory threw before yielding an id — cannot attribute an error record; skip.
      continue;
    }
  }

  const erroredOnLineIds = new Set<DetectorId>();

  return {
    sinceMs: base.sinceMs,
    untilMs: base.untilMs,
    onLine(row: LogRow, tsMs: number, where: LineWhere): void {
      for (const entry of entries) {
        if (!entry.instance.onLine) continue;
        try {
          entry.instance.onLine(row, tsMs, where);
        } catch {
          // one error recorded per detector for onLine; later throws for the same
          // detector are ignored (never rethrows; errors are surfaced from finish()).
          erroredOnLineIds.add(entry.id);
        }
      }
    },
    async finish(): Promise<DetectorRunResult> {
      const findings: Finding[] = [];
      const minorMap = new Map<string, MinorSignal>();
      const partial: DetectorId[] = [];
      const errors: Array<{ detector: DetectorId; error: string }> = [];
      const seenFamilies = new Set<string>();

      for (const entry of entries) {
        if (erroredOnLineIds.has(entry.id)) {
          errors.push({ detector: entry.id, error: 'onLine threw' });
        }

        entry.markFinishStart();
        let out: DetectorOutput;
        try {
          out = await entry.instance.finish();
        } catch (err) {
          errors.push({ detector: entry.id, error: scrubExcerpt(errMessage(err)) });
          continue;
        }

        let detectorPartial = out.partial === true;
        for (const f of out.findings ?? []) {
          if (!isValidFinding(f)) {
            errors.push({ detector: entry.id, error: `invalid finding: ${f.family}` });
            continue;
          }
          if (seenFamilies.has(f.family)) {
            errors.push({ detector: entry.id, error: `duplicate family: ${f.family}` });
            continue;
          }
          seenFamilies.add(f.family);

          const evidence = (f.evidence ?? []).slice(0, 10).map((e) => (
            e.excerpt !== undefined ? { ...e, excerpt: scrubExcerpt(e.excerpt) } : e
          ));
          const complaintClusters = f.complaintClusters?.map((c) => ({
            ...c,
            complaints: c.complaints.map(scrubComplaintSample),
          }));

          findings.push({
            ...f,
            evidence,
            ...(complaintClusters !== undefined ? { complaintClusters } : {}),
          });
          if (f.partial) detectorPartial = true;
        }

        for (const m of out.minor ?? []) {
          const existing = minorMap.get(m.signal);
          if (existing) existing.count += m.count;
          else minorMap.set(m.signal, { ...m });
        }

        if (detectorPartial) partial.push(entry.id);
      }

      return { findings, minor: Array.from(minorMap.values()), errors, partial };
    },
  };
}
