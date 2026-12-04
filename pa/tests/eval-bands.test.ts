import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EVAL_BAND_FLOORS, EVAL_MIN_SCORED_ROWS, printSummary, summarizeQuestion } from '../src/lib/eval-bands.js';

// Unified routing brain phase E (E-D4): the band helpers moved out of the
// retired replay eval; the judge eval (pa typesafe eval --judge) prints them.

describe('eval-bands', () => {
  it('EB1: summarizeQuestion bands points and recommends the lowest floor meeting the target', () => {
    // 10 points at 0.97 (all correct) + 10 points at 0.85 (5 correct, 5 incorrect).
    const points: Array<{ confidence: number; correct: boolean }> = [
      ...Array.from({ length: 10 }, () => ({ confidence: 0.97, correct: true })),
      ...Array.from({ length: 5 }, () => ({ confidence: 0.85, correct: true })),
      ...Array.from({ length: 5 }, () => ({ confidence: 0.85, correct: false })),
    ];
    const summary = summarizeQuestion(points, 0.9);
    const band95 = summary.bands.find((b) => b.floor === 0.95);
    const band80 = summary.bands.find((b) => b.floor === 0.8);
    assert.deepEqual({ n: band95?.n, agree: band95?.agree }, { n: 10, agree: 10 });
    assert.deepEqual({ n: band80?.n, agree: band80?.agree }, { n: 10, agree: 5 });
    assert.equal(summary.recommended, 0.95);
    assert.equal(summarizeQuestion(points, 0.7).recommended, 0.8);
  });

  it('EB2: summarizeQuestion recommends nothing below the minimum row count', () => {
    const points = Array.from({ length: EVAL_MIN_SCORED_ROWS - 1 }, () => ({ confidence: 0.99, correct: true }));
    assert.equal(summarizeQuestion(points, 0.9).recommended, null);
  });

  it('EB3: printSummary prints one line per band, then the summary line', () => {
    const lines: string[] = [];
    printSummary((l) => lines.push(l), 'x', summarizeQuestion([{ confidence: 0.97, correct: true }], 0.9), 0.9);
    assert.deepEqual(lines, [
      'x: band 0.95-1.00 n=1 agree=100%',
      'x: band 0.90-0.95 n=0 agree=0%',
      'x: band 0.80-0.90 n=0 agree=0%',
      'x: band 0.70-0.80 n=0 agree=0%',
      'x: band 0.50-0.70 n=0 agree=0%',
      'x: band 0.00-0.50 n=0 agree=0%',
      'x: scored=1 recommended_threshold=none target=90%',
    ]);
    assert.deepEqual([...EVAL_BAND_FLOORS], [0.95, 0.9, 0.8, 0.7, 0.5, 0]);
  });
});
