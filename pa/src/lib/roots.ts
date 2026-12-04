import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';
import { repoRootFromModule, walkUpToRepoRoot } from './git-root.js';
import { parse as parseYaml } from 'yaml';
import { pathsEqual, pathsOverlap } from './profiles.js';

/**
 * Two-root resolver (restructure WP-10). Framework root F is always
 * module-relative; profile root P comes from env PA_PROFILE_ROOT, then
 * `profile.data_repo` in `$PA_HOME/config.yaml`, else equals F (single mode).
 * Both absent = the default-off switch. A set-but-invalid P fails closed with
 * ProfileRootError and never falls back to F.
 */
export const SUPPORTED_PROFILE_CONTRACT = 1;
export const PROFILE_MANIFEST = 'pa-profile.json';

export type RootsMode = 'single' | 'two-root';
export interface Roots { mode: RootsMode; framework: string; profile: string; source: 'env' | 'config' | 'legacy'; }
export type ProfileRootCode = 'PROFILE_ROOT_MISSING' | 'PROFILE_ROOT_NOT_GIT' | 'PROFILE_MANIFEST_MISSING'
  | 'PROFILE_MANIFEST_INVALID' | 'PROFILE_CONTRACT_NEWER' | 'PROFILE_NAME_MISMATCH' | 'PROFILE_ROOT_OVERLAPS_FRAMEWORK';

export class ProfileRootError extends Error {
  code: ProfileRootCode;
  constructor(code: ProfileRootCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'ProfileRootError';
    this.code = code;
  }
}

export interface ResolveOpts { env?: NodeJS.ProcessEnv; configPath?: string }

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

function resolveConfigPath(opts: ResolveOpts | undefined): { env: NodeJS.ProcessEnv; configFile: string } {
  const env = opts?.env ?? process.env;
  const configFile = opts?.configPath ?? join(env.PA_HOME || join(homedir(), '.pa'), 'config.yaml');
  return { env, configFile };
}

function gitToplevel(dir: string): string | null {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0 || !r.stdout.trim()) return null;
  return r.stdout.trim();
}

/** R4-R10 on a candidate P. Throws ProfileRootError; returns nothing when valid. */
function validateProfileRoot(p: string, framework: string, configName: string | undefined): void {
  if (!existsSync(p)) throw new ProfileRootError('PROFILE_ROOT_MISSING', `profile root does not exist: ${p}`);
  const top = gitToplevel(p);
  if (top === null || !pathsEqual(top, p)) {
    throw new ProfileRootError('PROFILE_ROOT_NOT_GIT', `not a git work-tree top: ${p}${top ? ` (git top is ${top})` : ''}`);
  }
  const manifestPath = join(p, PROFILE_MANIFEST);
  if (!existsSync(manifestPath)) throw new ProfileRootError('PROFILE_MANIFEST_MISSING', `${PROFILE_MANIFEST} not found in ${p}`);
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
    manifest = parsed as Record<string, unknown>;
  } catch (err) {
    throw new ProfileRootError('PROFILE_MANIFEST_INVALID', `${PROFILE_MANIFEST} unparsable: ${String(err)}`);
  }
  if (manifest.kind !== 'profile' && manifest.kind !== 'member') {
    throw new ProfileRootError('PROFILE_MANIFEST_INVALID', `kind must be "profile" or "member", got ${JSON.stringify(manifest.kind)}`);
  }
  const contract = manifest.contract;
  if (typeof contract !== 'number' || !Number.isInteger(contract)) {
    throw new ProfileRootError('PROFILE_MANIFEST_INVALID', `contract must be an integer, got ${JSON.stringify(contract)}`);
  }
  if (contract > SUPPORTED_PROFILE_CONTRACT) {
    throw new ProfileRootError('PROFILE_CONTRACT_NEWER', `manifest contract ${contract} > supported ${SUPPORTED_PROFILE_CONTRACT}`);
  }
  if (configName !== undefined && manifest.profile !== configName) {
    throw new ProfileRootError('PROFILE_NAME_MISMATCH', `manifest profile ${JSON.stringify(manifest.profile)} != config profile.name ${JSON.stringify(configName)}`);
  }
  if (pathsOverlap(p, framework)) {
    throw new ProfileRootError('PROFILE_ROOT_OVERLAPS_FRAMEWORK', `profile root ${p} overlaps framework root ${framework}`);
  }
}

/**
 * Reads `profile.data_repo` and `profile.name` straight from config.yaml,
 * independent of name validity (a block without a valid name must not silently
 * drop a configured data_repo; that would defeat fail-closed). Unreadable or
 * unparseable YAML is treated as absent (legacy single mode, never throws).
 * TODO(pa doctor): warn when config.yaml exists but fails to parse.
 */
function readDataRepoConfig(configFile: string): { data_repo?: string; name?: string } {
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(configFile, 'utf8'));
  } catch {
    return {};
  }
  const block = (parsed as Record<string, unknown> | null)?.['profile'];
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return {};
  const b = block as Record<string, unknown>;
  const out: { data_repo?: string; name?: string } = {};
  if (typeof b['data_repo'] === 'string' && b['data_repo'] !== '') out.data_repo = b['data_repo'];
  if (typeof b['name'] === 'string') out.name = b['name'];
  return out;
}

/** Pure core, sync: given the framework root, decide the Roots (throws in invalid two-root). */
function resolveCore(framework: string, opts: ResolveOpts | undefined): Roots {
  const { env, configFile } = resolveConfigPath(opts);
  const block = readDataRepoConfig(configFile);
  const envVal = env.PA_PROFILE_ROOT;
  let candidate: string | undefined;
  let source: 'env' | 'config' = 'env';
  if (envVal !== undefined && envVal !== '') {
    candidate = envVal;
  } else if (block?.data_repo) {
    candidate = expandHome(block.data_repo);
    source = 'config';
  }
  if (candidate === undefined) return { mode: 'single', framework, profile: framework, source: 'legacy' };
  if (!isAbsolute(candidate)) {
    throw new ProfileRootError('PROFILE_ROOT_MISSING', `profile root must be an absolute path: ${candidate}`);
  }
  validateProfileRoot(candidate, framework, block?.name);
  return { mode: 'two-root', framework, profile: candidate, source };
}

// Per-process cache keyed on module, PA_HOME, env value, config path + mtime. Errors are not cached.
const cache = new Map<string, Roots>();

function cacheKey(modulePath: string, opts: ResolveOpts | undefined): string {
  const { env, configFile } = resolveConfigPath(opts);
  let mtime = 'none';
  try { mtime = String(statSync(configFile).mtimeMs); } catch { /* absent config */ }
  return JSON.stringify([modulePath, env.PA_HOME ?? '', env.PA_PROFILE_ROOT ?? '', configFile, mtime]);
}

export async function resolveRoots(modulePathOrUrl: string, opts?: ResolveOpts): Promise<Roots> {
  const key = cacheKey(modulePathOrUrl, opts);
  const hit = cache.get(key);
  if (hit) return hit;
  const framework = await frameworkRoot(modulePathOrUrl);
  const roots = resolveCore(framework, opts);
  cache.set(key, roots);
  return roots;
}

export async function frameworkRoot(m: string): Promise<string> {
  // git prints forward slashes even on Windows; hand out the platform spelling so F
  // compares equal to join()-built paths (P and everything derived from either root).
  return normalize(await repoRootFromModule(m));
}

export async function profileRoot(m: string): Promise<string> {
  return (await resolveRoots(m)).profile;
}

export async function repoSet(m: string): Promise<Array<{ id: 'framework' | 'profile'; root: string }>> {
  const r = await resolveRoots(m);
  const set: Array<{ id: 'framework' | 'profile'; root: string }> = [{ id: 'framework', root: r.framework }];
  if (r.mode === 'two-root') set.push({ id: 'profile', root: r.profile });
  return set;
}

export function frameworkRootSync(fromDir: string = __dirname): string {
  return walkUpToRepoRoot(fromDir);
}

export function profileRootSync(): string {
  const framework = frameworkRootSync();
  const key = cacheKey(`sync:${framework}`, undefined);
  const hit = cache.get(key);
  if (hit) return hit.profile;
  const roots = resolveCore(framework, undefined);
  cache.set(key, roots);
  return roots.profile;
}

/** Test-only: drop the per-process cache. */
export function resetRootsCacheForTests(): void { cache.clear(); }
