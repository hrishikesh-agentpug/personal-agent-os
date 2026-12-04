/**
 * Confidence-band summaries for the TypeSafe evals (2026-09-17; moved out of
 * the retired voice-inbox replay eval by unified routing brain phase E). A
 * question's scored points (confidence plus whether the answer agreed with
 * the label) fall into fixed bands; the recommended threshold is the lowest
 * band floor whose cumulative precision meets the target with enough rows.
 * `pa typesafe eval --judge` (typesafe-judge-eval.ts) prints it.
 */

/** Band floors, highest first; a band runs from its floor up to the previous floor (1.00 for the first). */
export const EVAL_BAND_FLOORS: readonly number[] = [0.95, 0.9, 0.8, 0.7, 0.5, 0];
export const EVAL_MIN_SCORED_ROWS = 10;

export interface EvalBand {
  floor: number;
  ceiling: number;
  n: number;
  agree: number;
}

export interface EvalQuestionSummary {
  bands: EvalBand[];
  scored: number;
  /** Lowest band floor whose cumulative precision (all rows at or above it) meets the target, with enough rows. */
  recommended: number | null;
}

export function summarizeQuestion(
  points: ReadonlyArray<{ confidence: number; correct: boolean }>,
  target: number
): EvalQuestionSummary {
  const bands: EvalBand[] = EVAL_BAND_FLOORS.map((floor, i) => ({
    floor,
    ceiling: i === 0 ? 1 : EVAL_BAND_FLOORS[i - 1],
    n: 0,
    agree: 0,
  }));
  for (const p of points) {
    const band = bands.find((b) => p.confidence >= b.floor) ?? bands[bands.length - 1];
    band.n += 1;
    if (p.correct) band.agree += 1;
  }
  let recommended: number | null = null;
  let n = 0;
  let agree = 0;
  for (const band of bands) {
    n += band.n;
    agree += band.agree;
    if (band.n === 0) continue; // corrected 2026-09-17: an empty band cannot earn a lower floor
    if (n >= EVAL_MIN_SCORED_ROWS && agree / n >= target) recommended = band.floor;
  }
  return { bands, scored: points.length, recommended };
}

export function printSummary(print: (line: string) => void, name: string, summary: EvalQuestionSummary, target: number): void {
  for (const b of summary.bands) {
    const pct = b.n === 0 ? 0 : Math.round((100 * b.agree) / b.n);
    print(`${name}: band ${b.floor.toFixed(2)}-${b.ceiling.toFixed(2)} n=${b.n} agree=${pct}%`);
  }
  const rec = summary.recommended === null ? 'none' : summary.recommended.toFixed(2);
  print(`${name}: scored=${summary.scored} recommended_threshold=${rec} target=${Math.round(target * 100)}%`);
}
