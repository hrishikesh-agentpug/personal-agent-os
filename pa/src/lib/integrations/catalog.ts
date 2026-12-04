/** Integration catalog (phase 5a): public `pa/integrations/catalog/<name>.md`
 *  entries plus a private overlay directory, one entry per integration. The
 *  frontmatter is the package manifest plus `repo` and `ref`; the body is
 *  human-facing prose. Public entries carry placement rules (https repo, tier
 *  1–2, completed terms review, no operator identifiers, no secret values). */
import { readdir, readFile } from 'fs/promises';
import { basename, join } from 'path';
import { homedir } from 'os';
import { parse as parseYaml } from 'yaml';
import {
  CATALOG_BODY_MAX_LINES, ENV_CATALOG_DIR, ENV_OVERLAY_DIR, HEALTH_COMMAND_RE,
  INTEGRATION_NAME_RE, REF_RE, REQUIRE_BIN_RE, REQUIRE_INTEGRATION_RE,
  SECRET_NAME_RE, SKILL_NAME_RE, TOS_REVIEW_MAX_CHARS, WHEN_TO_USE_MAX_CHARS,
  WHEN_TO_USE_MIN_CHARS, maskCommitIds,
} from './names.js';
import { parseFrontmatter, interpolate } from '../../skills.js';
import { assertNoOperatorPaths, loadOperatorPatterns } from '../provision.js';
import { redactSecrets } from '../redact.js';
import { walkUpToRepoRoot } from '../git-root.js';
import { ProfileRootError, profileRootSync } from '../roots.js';

export interface IntegrationManifest {
  schema: 1;
  name: string;
  when_to_use: string;
  visibility: 'public' | 'private';
  placement_tier: 1 | 2 | 3 | 4;
  tos_review: string;
  secrets: string[];
  requires: string[];
  health: { command: string[]; timeout_s: number };
  skill: { name: string; path: string };
  adapt: 'none' | 'dispatch';
}
export type ManifestParse = { ok: true; manifest: IntegrationManifest } | { ok: false; errors: string[] };

export interface CatalogEntry extends IntegrationManifest {
  repo: string;                      // as written
  ref: string;
  origin: 'public' | 'overlay';
  file: string;                      // absolute path of the entry file
  body: string;                      // trimmed body
}
export interface CatalogProblem { file: string; errors: string[]; fatal: boolean }
export interface ReadCatalogOptions { catalogDir?: string; overlayDir?: string; operatorPatterns?: RegExp[] }

const MANIFEST_KEYS = [
  'schema', 'name', 'when_to_use', 'visibility', 'placement_tier', 'tos_review',
  'secrets', 'requires', 'health', 'skill', 'adapt',
] as const;

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isOneLineString(v: unknown): v is string {
  return typeof v === 'string' && !/[\r\n]/.test(v);
}

/** `root` 'framework' = module-relative checkout (shipped catalog); 'profile' = profile root P (private overlay). */
function repoRootDefault(sub: string, root: 'framework' | 'profile' = 'framework'): string {
  try {
    return join(root === 'profile' ? profileRootSync() : walkUpToRepoRoot(__dirname), sub);
  } catch (err) {
    if (err instanceof ProfileRootError) throw err; // a set-but-invalid P fails closed
    return '';
  }
}

export function catalogDir(): string {
  return process.env[ENV_CATALOG_DIR] || repoRootDefault(join('pa', 'integrations', 'catalog'));
}

export function overlayDir(): string {
  return process.env[ENV_OVERLAY_DIR] || repoRootDefault(join('inventory', 'integrations-private'), 'profile');
}

export function parseManifestYaml(text: string): ManifestParse {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    return { ok: false, errors: ['manifest: not a YAML mapping'] };
  }
  return validateManifest(raw, text);
}

export function validateManifest(
  raw: unknown, rawText: string, opts?: { allowKeys?: string[] },
): ManifestParse {
  if (!isPlainObject(raw)) return { ok: false, errors: ['manifest: not a YAML mapping'] };
  const errors: string[] = [];
  const m = raw as Record<string, unknown>;

  const allowed = new Set<string>([...MANIFEST_KEYS, ...(opts?.allowKeys ?? [])]);
  for (const key of Object.keys(m)) {
    if (!allowed.has(key)) errors.push(`${key}: unknown field`);
  }

  if (m.schema !== 1) errors.push('schema: must be 1');

  if (typeof m.name !== 'string' || !INTEGRATION_NAME_RE.test(m.name)) {
    errors.push('name: must match ^[a-z][a-z0-9-]{1,31}$');
  }

  if (!isOneLineString(m.when_to_use)) {
    errors.push('when_to_use: one line of 20-160 characters');
  } else {
    const t = m.when_to_use.trim();
    if (t.length < WHEN_TO_USE_MIN_CHARS || t.length > WHEN_TO_USE_MAX_CHARS) {
      errors.push('when_to_use: one line of 20-160 characters');
    }
  }

  if (m.visibility !== 'public' && m.visibility !== 'private') {
    errors.push('visibility: must be public or private');
  }

  if (!isInt(m.placement_tier) || m.placement_tier < 1 || m.placement_tier > 4) {
    errors.push('placement_tier: must be 1, 2, 3 or 4');
  }

  if (!isOneLineString(m.tos_review)) {
    errors.push('tos_review: one non-empty line of at most 300 characters');
  } else {
    const t = m.tos_review.trim();
    if (t.length < 1 || t.length > TOS_REVIEW_MAX_CHARS) {
      errors.push('tos_review: one non-empty line of at most 300 characters');
    }
  }

  if (!Array.isArray(m.secrets)) {
    errors.push('secrets: must be a list of secret names');
  } else {
    m.secrets.forEach((item, i) => {
      if (typeof item !== 'string' || !SECRET_NAME_RE.test(item)) {
        errors.push(`secrets[${i}]: declare secret NAMES, never values`);
      }
    });
  }

  if (!Array.isArray(m.requires)) {
    errors.push('requires: must be a list');
  } else {
    m.requires.forEach((item, i) => {
      const ok = typeof item === 'string'
        && (REQUIRE_BIN_RE.test(item) || REQUIRE_INTEGRATION_RE.test(item));
      if (!ok) {
        errors.push(`requires[${i}]: must be bin:<cmd>[|<cmd>] or integration:<name>`);
        return;
      }
      if (item === `integration:${m.name}`) {
        errors.push(`requires[${i}]: an integration cannot require itself`);
      }
    });
  }

  let timeoutValid = true;
  if (!isPlainObject(m.health)) {
    errors.push('health: must be a mapping with command');
    timeoutValid = false;
  } else {
    const cmd = (m.health as Record<string, unknown>).command;
    const cmdOk = Array.isArray(cmd) && cmd.length > 0
      && cmd.every((c) => typeof c === 'string' && c.length > 0)
      && (cmd[0] === '{python}' || HEALTH_COMMAND_RE.test(cmd[0]));
    if (!cmdOk) errors.push('health.command: a non-empty list whose first item is {python} or a bare command name');
    const timeout = (m.health as Record<string, unknown>).timeout_s;
    if (timeout !== undefined && (!isInt(timeout) || timeout < 1 || timeout > 120)) {
      errors.push('health.timeout_s: must be an integer from 1 to 120');
      timeoutValid = false;
    }
  }
  void timeoutValid;

  if (!isPlainObject(m.skill)) {
    errors.push('skill: must be a mapping with name and path');
  } else {
    const s = m.skill as Record<string, unknown>;
    if (typeof s.name !== 'string' || !SKILL_NAME_RE.test(s.name)) {
      errors.push('skill.name: must match ^[a-z][a-z0-9-]{1,47}$');
    }
    const p = s.path;
    const pathOk = typeof p === 'string' && p.length > 0
      && !p.startsWith('/') && !p.startsWith('\\') && !/^[A-Za-z]:/.test(p)
      && !p.split(/[\\/]/).includes('..')
      && p.endsWith('.md');
    if (!pathOk) errors.push('skill.path: a relative .md path inside the package');
  }

  if (m.adapt !== 'none' && m.adapt !== 'dispatch') {
    errors.push('adapt: must be none or dispatch');
  }

  void timeoutValid;

  // Secret VALUES anywhere in the raw text are refused (the manifest declares
  // names only). maskCommitIds first — the `\d{9,}` operator-path placeholder
  // also matches 40-hex commit ids (C16).
  const masked = maskCommitIds(rawText);
  if (redactSecrets(masked) !== masked) {
    errors.push('secret-value-detected: the text contains a secret-shaped value');
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    manifest: {
      schema: 1,
      name: m.name as string,
      when_to_use: (m.when_to_use as string).trim(),
      visibility: m.visibility as 'public' | 'private',
      placement_tier: m.placement_tier as 1 | 2 | 3 | 4,
      tos_review: (m.tos_review as string).trim(),
      secrets: m.secrets as string[],
      requires: m.requires as string[],
      health: {
        command: (m.health as { command: string[] }).command,
        timeout_s: (m.health as { timeout_s?: number }).timeout_s ?? 30,
      },
      skill: m.skill as { name: string; path: string },
      adapt: m.adapt as 'none' | 'dispatch',
    },
  };
}

function validPublicRepo(repo: unknown): boolean {
  return typeof repo === 'string' && /^https:\/\/[A-Za-z0-9.-]+\/[^\s@:]+$/.test(repo);
}

function validOverlayRepo(repo: unknown): boolean {
  if (typeof repo !== 'string' || repo.length === 0) return false;
  if (repo.startsWith('-')) return false;
  if (/\s/.test(repo)) return false;
  if (repo.includes('::')) return false;
  if (repo.startsWith('https://') || repo.startsWith('ssh://') || repo.startsWith('file://')) return true;
  if (/^git@[^/\s:]+:/.test(repo)) return true;
  if (repo.startsWith('${PA_HOME}/')) return true;
  if (repo.startsWith('~/')) return true;
  if (repo.startsWith('/')) return true;
  if (/^[A-Za-z]:[/\\]/.test(repo)) return true;
  return false;
}

export function validateCatalogEntry(
  file: string, text: string, origin: 'public' | 'overlay', opts?: { operatorPatterns?: RegExp[] },
): { ok: true; entry: CatalogEntry } | { ok: false; errors: string[] } {
  let meta: Record<string, unknown>;
  let body: string;
  try {
    const parsed = parseFrontmatter(text);
    meta = parsed.meta ?? {};
    body = parsed.body ?? '';
  } catch {
    return { ok: false, errors: ['manifest: not a YAML mapping'] };
  }

  const manifestParse = validateManifest(meta, text, { allowKeys: ['repo', 'ref'] });
  const errors: string[] = manifestParse.ok ? [] : [...manifestParse.errors];

  if (typeof meta.name === 'string' && basename(file).replace(/\.md$/i, '') !== meta.name) {
    errors.push('name: must equal the file name');
  }

  if (typeof meta.ref !== 'string' || !REF_RE.test(meta.ref)) {
    errors.push('ref: must be a full 40-hex commit id');
  }

  if (origin === 'public') {
    if (!validPublicRepo(meta.repo)) errors.push('repo: public entries need an https URL without credentials');
  } else if (!validOverlayRepo(meta.repo)) {
    errors.push('repo: must be an https, ssh or file URL or a local path');
  }

  if (body.trim().split('\n').length > CATALOG_BODY_MAX_LINES) {
    errors.push('body: at most 20 lines');
  }

  if (origin === 'public') {
    if (meta.visibility !== 'public') {
      errors.push('visibility: a public catalog entry must be public');
    }
    if (isInt(meta.placement_tier) && meta.placement_tier > 2) {
      errors.push('placement_tier: public entries need tier 1 or 2');
    }
    if (typeof meta.tos_review === 'string' && meta.tos_review.trim().toLowerCase().startsWith('pending')) {
      errors.push('tos_review: public entries need a completed terms-of-service review');
    }
    try {
      assertNoOperatorPaths(maskCommitIds(text), opts?.operatorPatterns ?? loadOperatorPatterns());
    } catch (err) {
      errors.push(`operator-identifier: ${(err as Error).message}`);
    }
  }

  if (errors.length > 0 || !manifestParse.ok) return { ok: false, errors };

  return {
    ok: true,
    entry: {
      ...manifestParse.manifest,
      repo: meta.repo as string,
      ref: meta.ref as string,
      origin,
      file,
      body: body.trim(),
    },
  };
}

async function loadDir(
  dir: string, origin: 'public' | 'overlay', operatorPatterns: RegExp[],
  problems: CatalogProblem[],
): Promise<CatalogEntry[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch {
    return [];
  }
  const entries: CatalogEntry[] = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.md') || name.toLowerCase() === 'readme.md') continue;
    const file = join(dir, name);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (err) {
      problems.push({ file, errors: [`unreadable: ${(err as Error).message}`], fatal: true });
      continue;
    }
    const res = validateCatalogEntry(file, text, origin, { operatorPatterns });
    if (res.ok) entries.push(res.entry);
    else problems.push({ file, errors: res.errors, fatal: true });
  }
  return entries;
}

export async function readCatalog(opts?: ReadCatalogOptions): Promise<{ entries: CatalogEntry[]; problems: CatalogProblem[] }> {
  const operatorPatterns = opts?.operatorPatterns ?? loadOperatorPatterns();
  const problems: CatalogProblem[] = [];
  const publicEntries = await loadDir(opts?.catalogDir ?? catalogDir(), 'public', operatorPatterns, problems);
  const overlayEntries = await loadDir(opts?.overlayDir ?? overlayDir(), 'overlay', operatorPatterns, problems);

  const byName = new Map<string, CatalogEntry>();
  for (const e of publicEntries) byName.set(e.name, e);
  for (const e of overlayEntries) {
    if (byName.has(e.name)) problems.push({ file: e.file, errors: ['overlay-replaces-public'], fatal: false });
    byName.set(e.name, e);
  }

  const entries = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { entries, problems };
}

export async function findCatalogEntry(name: string, opts?: ReadCatalogOptions): Promise<CatalogEntry | undefined> {
  const { entries } = await readCatalog(opts);
  return entries.find((e) => e.name === name);
}

/** interpolate() from skills.ts (PA_HOME special-cased), then a leading `~/` → homedir(). */
export function resolveRepoUrl(repo: string): string {
  const interpolated = interpolate(repo) ?? repo;
  if (interpolated.startsWith('~/')) {
    return join(homedir(), interpolated.slice(2));
  }
  return interpolated;
}

/** Keys whose normalized values differ, in this order (JSON.stringify equality). */
export function manifestDrift(a: IntegrationManifest, b: IntegrationManifest): string[] {
  const drifted: string[] = [];
  for (const key of MANIFEST_KEYS) {
    if (JSON.stringify((a as unknown as Record<string, unknown>)[key])
      !== JSON.stringify((b as unknown as Record<string, unknown>)[key])) {
      drifted.push(key);
    }
  }
  return drifted;
}
