/**
 * Thin seam between rate-limits.ts and the AI-413 quota contract-drift
 * catalog. Kept separate so rate-limits (imported by worker-exec's hot path)
 * does not statically pull the drafts.ts chain — the recorder loads on the
 * first classified rate-limit event (rare) via dynamic import. Best-effort by
 * contract: never throws, never changes dispatch behavior.
 */
import { paHome } from '../paths.js';
import type { RateLimitParseResult } from '../rate-limits.js';

/**
 * Record a REAL classification for the worker's drift baseline. A result is a
 * real classification when its classification is known and it did not come
 * from the unknown-worker default arm — the two shapes that mean "the parser
 * understood the provider", which is exactly the baseline contract drift
 * destroys (AI-413).
 */
export async function noteRateLimitClassification(worker: string, result: RateLimitParseResult | null): Promise<void> {
  try {
    if (!result || result.classification === 'unknown' || result.source === 'default') return;
    const { recordRateLimitClassification } = await import('./quota-contract-drift.js');
    await recordRateLimitClassification(paHome(), worker, result.classification);
  } catch {
    // best-effort by contract
  }
}
