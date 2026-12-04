/**
 * Kaggle TPU worker family table (2026-09-30, kgclaude family split —
 * plans/2026-09-30-kgclaude-family-split-SPEC.md).
 *
 * One kaggle-tpu-lab session serves ONE model family at a time, so pa runs
 * one worker per family: `kgzclaude` (GLM) and `kgqclaude` (Qwen). Both are
 * the same claude.exe under a wrapper that refuses a session serving the
 * other family. The family-less `kgclaude` wrapper stays for manual use
 * only: pa never dispatches it, but its sessions still carry a bus identity.
 *
 * This module is the ONE source for every pa surface that special-cases
 * these workers. The Python bus hooks mirror the table in
 * pa/scripts/hooks/_host_pid.py (KAGGLE_FAMILY_PROVIDERS /
 * KAGGLE_BUS_PROVIDERS / kaggle_provider); tests/kaggle-workers.test.ts
 * pins the two copies equal.
 */

/** Family marker value (`KGCLAUDE_FAMILY`) -> dispatchable worker name. */
export const KAGGLE_FAMILY_WORKERS: Readonly<Record<string, string>> = Object.freeze({
  glm: 'kgzclaude',
  qwen: 'kgqclaude',
});

/** The family-less manual wrapper's bus identity (never a config worker). */
export const KAGGLE_MANUAL_PROVIDER = 'kgclaude';

/** Every bus provider a Kaggle wrapper session can carry, manual first. */
export const KAGGLE_BUS_PROVIDERS: readonly string[] = Object.freeze([
  KAGGLE_MANUAL_PROVIDER,
  ...Object.values(KAGGLE_FAMILY_WORKERS),
]);

/**
 * Bus provider for a Kaggle wrapper session: undefined when
 * `KGCLAUDE_SESSION` is unset/empty (not a Kaggle session); otherwise the
 * family worker named by an EXACT `KGCLAUDE_FAMILY` match (`glm`/`qwen` —
 * no trim, no case folding), else the manual `kgclaude`.
 */
export function kaggleBusProvider(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!env.KGCLAUDE_SESSION) return undefined;
  const family = env.KGCLAUDE_FAMILY ?? '';
  return Object.prototype.hasOwnProperty.call(KAGGLE_FAMILY_WORKERS, family)
    ? KAGGLE_FAMILY_WORKERS[family]
    : KAGGLE_MANUAL_PROVIDER;
}

/**
 * Soft-wall `rate_limit_patterns` every Kaggle worker's config block carries
 * (`~/.pa/config.yaml`; the spec's config gate checks deep equality). Each is
 * a phrase from kgclaude-resolve.py's `fail()` output (printed as
 * `kgclaude: <msg>`, exit 1). NEVER a bare `kgclaude:` prefix: successful runs
 * print non-fatal `kgclaude: warning - ...` lines, and a non-zero exit for an
 * unrelated reason would then be misclassified as a wall. The request shim's
 * "did not start" line is a LOCAL fault and must never match any of these.
 */
export const KAGGLE_WALL_PATTERNS: readonly string[] = Object.freeze([
  'kgclaude: no kaggle-tpu-lab session found',
  'kgclaude: the last kaggle-tpu-lab session has ended',
  'kgclaude: session is up but no endpoint published',
  'kgclaude: could not poll session events',
  'is not reachable - the kernel may have died',
  'kgclaude: the session (',
  'has not reported its model yet',
  'is missing a session topic',
  'kgclaude: no API key for the session',
  'kgclaude: could not parse',
  'kgclaude: live session serves',
]);
