/** Integrations runtime store (phase 5a): the install lock
 *  `~/.pa/integrations/installed.json`, package health checks, requirement
 *  gates, the tier-1 index builder and the doctor/pin-guard helpers.
 *  Runtime state only — nothing in `~/.pa/integrations` is tracked. */
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { mkdir, open, readFile } from 'fs/promises';
import { dirname, join } from 'path';
import lockfile from 'proper-lockfile';
import { integrationsDir } from '../../paths.js';
import { parseManifestYaml, readCatalog, type IntegrationManifest } from './catalog.js';
import { INDEX_INTEGRATION_MAX_CHARS, REQUIRE_BIN_RE, REQUIRE_INTEGRATION_RE } from './names.js';
import { defaultGitRunner, type GitRunner } from '../tree-drift.js';
import { writeFileAtomic } from '../atomic-write.js';
import { safeLockOptions } from '../safe-lock.js';
import { resolvePythonCommand } from '../python.js';
import { loadSecrets } from '../../secrets.js';
import { log } from '../log.js';
import type { SkillRosterEntry } from '../skill-roster.js';

export interface InstalledIntegration {
  name: string;
  repo: string;                        // entry.repo as written, uninterpolated
  ref: string;                         // 40-hex commit checked out
  origin: 'public' | 'overlay';
  installedAt: string;                 // ISO-8601 UTC
  updatedAt: string;
  skill: { name: string; path: string; sha256: string };   // path = absolute installed skill.md
  adapt: { mode: 'none' | 'dispatch'; status: 'done' | 'failed' | 'skipped'; at: string; detail: string };
  health: { status: 'healthy' | 'degraded'; checkedAt: string; detail: string; consecutiveFailures: number };
  warnings: string[];
}
export interface InstalledFile { schema: 1; integrations: Record<string, InstalledIntegration> }

export function installedPath(): string {
  return join(integrationsDir(), 'installed.json');
}

export function packageDir(name: string): string {
  return join(integrationsDir(), name);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const EMPTY_INSTALLED: InstalledFile = { schema: 1, integrations: {} };

export async function readInstalled(): Promise<InstalledFile> {
  let raw: string;
  try {
    raw = await readFile(installedPath(), 'utf8');
  } catch {
    return { ...EMPTY_INSTALLED, integrations: {} };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isPlainObject(parsed) && (parsed as Record<string, unknown>).schema === 1
      && isPlainObject((parsed as Record<string, unknown>).integrations)) {
      return parsed as unknown as InstalledFile;
    }
    log('warn', 'integrations', 'installed.json unreadable; treating as empty', { error: 'wrong shape' });
    return { ...EMPTY_INSTALLED, integrations: {} };
  } catch (err) {
    log('warn', 'integrations', 'installed.json unreadable; treating as empty', { error: (err as Error).message });
    return { ...EMPTY_INSTALLED, integrations: {} };
  }
}

// In-process serialization for mutateInstalled. proper-lockfile's retry backoff
// (1s/2s/4s/8s/16s for `retries: 5`) is UNSYNCHRONIZED jitter-free, so N
// simultaneous same-process contenders retry in lockstep, exactly one wins per
// round, and the rest exhaust their retries together (observed live: 4 of 10
// lost, 2026-09-25). Queueing same-process writers removes the herd; the file
// lock below still arbitrates across processes.
let mutateChain: Promise<unknown> = Promise.resolve();

/** Read-modify-write under the `integrations-installed` lock. `fn` mutates the
 *  loaded file in place and may return a value; it stays short — never a
 *  clone, spawn or dispatch inside it. */
export async function mutateInstalled<T>(fn: (f: InstalledFile) => T | Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const path = installedPath();
    await mkdir(dirname(path), { recursive: true });
    // proper-lockfile realpaths the target, so it must EXIST before lock(). An
    // append-mode open creates it without truncating, so a racing pair of
    // first-time creators can never clobber a committed write (the pre-lock
    // seed write this replaces DID lose writes — 2026-09-25, ten-writers test).
    // The {"schema":1} seed content itself is written under the lock below.
    const handle = await open(path, 'a');
    handle.close();
    const release = await lockfile.lock(path, safeLockOptions('integrations-installed', { retries: 5 }));
    try {
      const file = await readInstalled();
      const result = await fn(file);
      await writeFileAtomic(path, JSON.stringify(file, null, 2) + '\n');
      return result;
    } finally {
      try {
        await release();
      } catch {
        // Already released (lock compromised path) — the store write itself succeeded.
      }
    }
  };
  const result = mutateChain.then(run, run) as Promise<T>;
  mutateChain = result.catch(() => {});
  return result;
}

export async function sha256OfFile(path: string): Promise<string> {
  let data: Buffer;
  try {
    data = await readFile(path);
  } catch {
    return '';
  }
  return createHash('sha256').update(data).digest('hex');
}

export interface HealthResult { status: 'healthy' | 'degraded'; detail: string }
export interface HealthDeps {
  execFileFn?: typeof execFile;
  resolvePython?: () => string;
  loadSecretsFn?: (keys: string[]) => Promise<Record<string, string>>;
}

function firstNonEmptyLine(s: string): string {
  for (const line of s.split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

function cut(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) : s;
}

export async function runHealthCheck(
  pkgDir: string, manifest: Pick<IntegrationManifest, 'health' | 'secrets'>, deps?: HealthDeps,
): Promise<HealthResult> {
  const execFileFn = deps?.execFileFn ?? execFile;
  const resolvePython = deps?.resolvePython ?? resolvePythonCommand;
  const loadSecretsFn = deps?.loadSecretsFn ?? loadSecrets;

  const argv = manifest.health.command.map((c, i) => (i === 0 && c === '{python}' ? resolvePython() : c));
  const timeout_s = manifest.health.timeout_s;

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (manifest.secrets.length > 0) {
    const secrets = await loadSecretsFn(manifest.secrets);
    for (const name of manifest.secrets) {
      if (secrets[name] === undefined) {
        return { status: 'degraded', detail: `missing secret ${name}` };
      }
    }
    Object.assign(env, secrets);
  }

  const { err, stdout, stderr } = await new Promise<{ err: Error | null; stdout: string; stderr: string }>((resolve) => {
    execFileFn(argv[0], argv.slice(1), {
      cwd: pkgDir,
      timeout: timeout_s * 1000,
      windowsHide: true,
      env,
      maxBuffer: 1024 * 1024,
    }, (error, out, errOut) => {
      resolve({ err: error ?? null, stdout: String(out ?? ''), stderr: String(errOut ?? '') });
    });
  });

  if (!err) {
    const line = firstNonEmptyLine(stdout);
    return { status: 'healthy', detail: line ? cut(line, 200) : 'ok' };
  }
  const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; status?: number };
  if (typeof e.code === 'string') {
    return { status: 'degraded', detail: `could not start ${argv[0]}: ${e.code}` };
  }
  if (e.killed || e.signal) {
    return { status: 'degraded', detail: `timeout after ${timeout_s}s` };
  }
  const line = firstNonEmptyLine(stdout) || firstNonEmptyLine(stderr);
  return { status: 'degraded', detail: `exit ${e.code ?? e.status ?? 'unknown'}: ${cut(line, 200)}` };
}

/** execFile(cmd, ['--version'], { timeout: 10_000, windowsHide: true }) → true when no error. */
export async function probeBin(cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(cmd, ['--version'], { timeout: 10_000, windowsHide: true }, (err) => resolve(!err));
  });
}

export interface RequirementFailure { requirement: string; message: string }
export async function checkManifestRequires(
  manifest: IntegrationManifest,
  deps?: { probe?: (cmd: string) => Promise<boolean>; installed?: InstalledFile },
): Promise<RequirementFailure[]> {
  const probe = deps?.probe ?? probeBin;
  const failures: RequirementFailure[] = [];
  for (const requirement of manifest.requires) {
    const bin = REQUIRE_BIN_RE.exec(requirement);
    if (bin) {
      const alternatives = bin[1].split('|');
      let answered = false;
      for (const cmd of alternatives) {
        if (await probe(cmd)) { answered = true; break; }
      }
      if (!answered) {
        failures.push({
          requirement,
          message: `'${manifest.name}' needs one of ${alternatives.join(', ')} on PATH, and none answered --version.`,
        });
      }
      continue;
    }
    const integration = REQUIRE_INTEGRATION_RE.exec(requirement);
    if (integration) {
      const dep = integration[1];
      const installed = deps?.installed ?? await readInstalled();
      const rec = installed.integrations[dep];
      if (!rec) {
        failures.push({
          requirement,
          message: `'${manifest.name}' needs the '${dep}' integration. Install it first: pa integration add ${dep}`,
        });
      } else if (rec.health.status === 'degraded') {
        failures.push({
          requirement,
          message: `'${manifest.name}' needs the '${dep}' integration, which is unhealthy. Check it: pa integration check ${dep}`,
        });
      }
    }
  }
  return failures;
}

export type SkillRequiresVerdict =
  | { ok: true }
  | { ok: false; reason: 'not-installed' | 'degraded'; integration: string; message: string };
export async function checkSkillRequires(
  skillName: string, requires: string[] | undefined, installed?: InstalledFile,
): Promise<SkillRequiresVerdict> {
  const deps: string[] = [];
  for (const requirement of requires ?? []) {
    const match = REQUIRE_INTEGRATION_RE.exec(requirement);
    if (match) deps.push(match[1]);
  }
  if (deps.length === 0) return { ok: true };
  const file = installed ?? await readInstalled();
  for (const dep of deps) {
    const rec = file.integrations[dep];
    if (!rec) {
      return {
        ok: false,
        reason: 'not-installed',
        integration: dep,
        message: `Skill '${skillName}' requires the '${dep}' integration, which is not installed. Install it: pa integration add ${dep}`,
      };
    }
    if (rec.health.status === 'degraded') {
      return {
        ok: false,
        reason: 'degraded',
        integration: dep,
        message: `Skill '${skillName}' requires the '${dep}' integration, which is unhealthy (${rec.health.detail}). Check it: pa integration check ${dep}`,
      };
    }
  }
  return { ok: true };
}

export interface CheckOutcome {
  name: string; status: 'healthy' | 'degraded'; detail: string; warnings: string[];
  previousStatus: 'healthy' | 'degraded' | null;
}
export interface CheckDeps extends HealthDeps {
  git?: GitRunner;                                    // pa/src/lib/tree-drift.ts
  readCatalogFn?: typeof readCatalog;
  now?: () => number;
}

/** Paths reported by `git status --porcelain=v1 --untracked-files=all` that
 *  sit OUTSIDE the adapter/ and data/ runtime areas (§4.2.5 item 2a). */
function outsideRuntimeAreas(statusOut: string): string[] {
  const paths: string[] = [];
  for (const line of statusOut.split('\n')) {
    if (!line.trim()) continue;
    let p = line.slice(3);
    if (p.includes(' -> ')) p = p.split(' -> ')[1]!;
    const norm = p.replace(/\\/g, '/').trim();
    if (norm.startsWith('adapter/') || norm.startsWith('data/')) continue;
    paths.push(norm);
  }
  return paths;
}

export async function checkIntegration(name: string, deps?: CheckDeps): Promise<CheckOutcome> {
  const git = deps?.git ?? defaultGitRunner;
  const readCatalogFn = deps?.readCatalogFn ?? readCatalog;
  const now = deps?.now?.() ?? Date.now();
  const ISO = (ms: number) => new Date(ms).toISOString();

  const file = await readInstalled();
  const rec = file.integrations[name];
  if (!rec) throw new Error(`not installed: ${name}`);
  const previousStatus = rec.health.status;
  const previousFailures = rec.health.consecutiveFailures;

  const pkg = packageDir(name);

  // Step 1 — manifest. Invalid → degraded without a health run.
  let manifest: IntegrationManifest | null = null;
  let status: 'healthy' | 'degraded' = 'degraded';
  let detail = '';
  try {
    const raw = await readFile(join(pkg, 'manifest.yaml'), 'utf8');
    const parsed = parseManifestYaml(raw);
    if (parsed.ok) {
      manifest = parsed.manifest;
    } else {
      detail = `manifest invalid: ${parsed.errors[0] ?? 'unknown error'}`;
    }
  } catch (err) {
    detail = `manifest invalid: ${(err as Error).message.split('\n')[0]}`;
  }

  // Step 2 — health (only with a valid manifest).
  if (manifest) {
    const health = await runHealthCheck(pkg, manifest, deps);
    status = health.status;
    detail = health.detail;
  }

  // Step 3 — warnings, in this order.
  const warnings: string[] = [];
  if (rec.warnings.includes('adapt-boundary-violation')) warnings.push('adapt-boundary-violation');
  else if (rec.adapt.status === 'failed') warnings.push('adapt-failed');

  let modified: string[] = [];
  try {
    const res = await git(pkg, ['-c', 'protocol.ext.allow=never', 'status', '--porcelain=v1', '--untracked-files=all']);
    modified = outsideRuntimeAreas(res.stdout.toString('utf8'));
  } catch {
    modified = [];
  }
  if (modified.length > 0) warnings.push(`source-modified: ${modified.slice(0, 5).join(', ')}`);

  try {
    const { entries } = await readCatalogFn();
    const entry = entries.find((e) => e.name === name);
    if (!entry) {
      warnings.push('not-in-catalog');
    } else if (manifest) {
      const drifted: string[] = [];
      const KEYS = ['name', 'when_to_use', 'visibility', 'placement_tier', 'tos_review', 'secrets', 'requires', 'health', 'skill', 'adapt'] as const;
      for (const key of KEYS) {
        if (JSON.stringify((entry as unknown as Record<string, unknown>)[key])
          !== JSON.stringify((manifest as unknown as Record<string, unknown>)[key])) {
          drifted.push(key);
        }
      }
      if (drifted.length > 0) warnings.push(`catalog-drift: ${drifted.join(', ')}`);
    }
  } catch {
    // catalog unreadable → no catalog signal this pass
  }

  const skillSha = await sha256OfFile(rec.skill.path);
  if (skillSha === '') warnings.push('skill-missing');
  else if (skillSha !== rec.skill.sha256) warnings.push('skill-modified');

  // Step 4 — record the result.
  await mutateInstalled((f) => {
    const r = f.integrations[name];
    if (!r) return;
    r.health = {
      status,
      checkedAt: ISO(now),
      detail,
      consecutiveFailures: status === 'degraded' ? previousFailures + 1 : 0,
    };
    r.warnings = warnings;
  });

  // Step 5.
  return { name, status, detail, warnings, previousStatus };
}

export async function checkAllIntegrations(deps?: CheckDeps): Promise<CheckOutcome[]> {
  const file = await readInstalled();
  const names = Object.keys(file.integrations).sort();
  const outcomes: CheckOutcome[] = [];
  for (const name of names) {
    outcomes.push(await checkIntegration(name, deps));
  }
  return outcomes;
}

export interface IndexDeps { readCatalogFn?: typeof readCatalog; readInstalledFn?: typeof readInstalled }
/** Tier-1 index builder: integration entries FIRST inside a 600-char slice of
 *  the roster budget, then the remaining skills unchanged (fail-open). */
export async function listIndexEntries(skills: SkillRosterEntry[], deps?: IndexDeps): Promise<SkillRosterEntry[]> {
  try {
    const readCatalogFn = deps?.readCatalogFn ?? readCatalog;
    const readInstalledFn = deps?.readInstalledFn ?? readInstalled;
    const { entries } = await readCatalogFn();
    const installed = await readInstalledFn();
    const bySkill = new Map(skills.map((s) => [s.name, s]));
    const coveredSkills = new Set<string>();
    const head: SkillRosterEntry[] = [];
    let used = 0;
    let overflow = 0;
    // installed entries first (by name), then installable entries (by name)
    const ordered = [...entries].sort((a, b) =>
      Number(!installed.integrations[a.name]) - Number(!installed.integrations[b.name]) || a.name.localeCompare(b.name));
    for (const e of ordered) {
      const rec = installed.integrations[e.name];
      let item: SkillRosterEntry;
      if (rec) {
        coveredSkills.add(rec.skill.name);
        const s = bySkill.get(rec.skill.name);
        const base = s?.frontmatter?.trigger_description ?? s?.frontmatter?.description ?? e.when_to_use;
        const suffix = rec.health.status === 'degraded'
          ? ` (unavailable: pa integration check ${e.name})`
          : ` (use: pa integration show ${e.name} --skill)`;
        item = { name: rec.skill.name, frontmatter: { trigger_description: base + suffix } };
      } else {
        item = { name: e.name, frontmatter: { trigger_description: `${e.when_to_use} (installable: pa integration add ${e.name})` } };
      }
      const len = `[${item.name}] ${item.frontmatter?.trigger_description ?? ''}`.length + (head.length > 0 ? 1 : 0);
      if (used + len > INDEX_INTEGRATION_MAX_CHARS) { overflow++; continue; }
      used += len;
      head.push(item);
    }
    if (overflow > 0) head.push({ name: 'integrations', frontmatter: { trigger_description: `(+${overflow} more — pa integration list)` } });
    return [...head, ...skills.filter((s) => !coveredSkills.has(s.name))];
  } catch {
    return skills;
  }
}

export interface IntegrationDoctorEntry {
  name: string; status: 'healthy' | 'degraded'; ref: string; checkedAt: string; warnings: string[];
}
/** Read-only view for `pa doctor` — RECORDED health only, never a live check
 *  (doctor never spawns package code). Never throws. */
export async function integrationsForDoctor(): Promise<IntegrationDoctorEntry[]> {
  try {
    const file = await readInstalled();
    return Object.values(file.integrations)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((r) => ({ name: r.name, status: r.health.status, ref: r.ref, checkedAt: r.health.checkedAt, warnings: r.warnings }));
  } catch {
    return [];
  }
}

/** OQ3 pin guard (§4.10.1): true when <skillName> is the installed skill of any record. */
export async function isInstalledIntegrationSkill(skillName: string): Promise<boolean> {
  const file = await readInstalled();
  return Object.values(file.integrations).some((r) => r.skill.name === skillName);
}
