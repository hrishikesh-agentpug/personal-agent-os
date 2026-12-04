// Operational switch kept on purpose (operator 2026-12-01): PA_INTEGRATION_STUBS. Only rollout safety switches are retired.
/** Shared names, regexes, budgets and env knobs for the integrations layer
 *  (phase 5a). Leaf module: skills.ts and catalog.ts both import it — it
 *  imports nothing. */
export const INTEGRATION_NAME_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const SKILL_NAME_RE = /^[a-z][a-z0-9-]{1,47}$/;
export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
export const REF_RE = /^[0-9a-f]{40}$/;
export const REQUIRE_INTEGRATION_RE = /^integration:([a-z][a-z0-9-]{1,31})$/;
export const REQUIRE_BIN_RE = /^bin:([A-Za-z0-9._-]+(?:\|[A-Za-z0-9._-]+)*)$/;
export const HEALTH_COMMAND_RE = /^[A-Za-z0-9._-]+$/;
export const PYTHON_TOKEN = '{python}';
export const WHEN_TO_USE_MIN_CHARS = 20;
export const WHEN_TO_USE_MAX_CHARS = 160;
export const TOS_REVIEW_MAX_CHARS = 300;
export const CATALOG_BODY_MAX_LINES = 20;
export const HEALTH_TIMEOUT_DEFAULT_S = 30;
export const HEALTH_TIMEOUT_MAX_S = 120;
export const INDEX_INTEGRATION_MAX_CHARS = 600;
export const STUB_DESCRIPTION_BUDGET = 1500;
export const STUB_DIR_PREFIX = 'pa-';
export const STUB_MARKER_RE = /^<!-- pa-integration-stub: ([a-z][a-z0-9-]{1,31}) -->$/m;
export const UNHEALTHY_DEDUP_PREFIX = 'integration-unhealthy:';
export const ENV_CATALOG_DIR = 'PA_INTEGRATIONS_CATALOG_DIR';
export const ENV_OVERLAY_DIR = 'PA_INTEGRATIONS_OVERLAY_DIR';
export const ENV_CLAUDE_SKILLS_DIR = 'PA_CLAUDE_SKILLS_DIR';
export const ENV_STUBS = 'PA_INTEGRATION_STUBS';

export function stubMarker(name: string): string {
  return `<!-- pa-integration-stub: ${name} -->`;
}

/** Forward-slash form of a filesystem path. Every path a prompt, a skill body or a
 *  shell command receives uses this form (a bash worker mangles backslashes). */
export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Masks every 40-hex run as `<sha>` before a secret-shape or operator-path scan
 *  (the `\d{9,}` placeholder matches commit ids — C16). */
export function maskCommitIds(text: string): string {
  return text.replace(/\b[0-9a-f]{40}\b/g, '<sha>');
}
