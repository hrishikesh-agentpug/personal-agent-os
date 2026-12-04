/** Integration install engine (phase 5a, spec §4.6): `add` / `update` / `remove`
 *  verbs, the adaptation dispatch, and the installed-skill composition.
 *
 *  Every git call goes through the GitRunner with `-c protocol.ext.allow=never`
 *  and `--` before the repository argument; installs land under
 *  `~/.pa/integrations/<name>` detached at the catalog's 40-hex pin; the
 *  adaptation dispatch may write only `adapter/` (violations are reverted and
 *  recorded). Runtime state only — nothing here is tracked. */
import { createHash } from 'crypto';
import { cp, mkdir, readdir, readFile, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import type { RunOptions, CommandResult } from '../../types.js';
import { discover, type Discovery } from '../provision.js';
import { resolvePythonCommand } from '../python.js';
import { runWithFailover } from '../../workers.js';
import { integrationsDir, paHome, skillsDir } from '../../paths.js';
import { parseFrontmatter } from '../../skills.js';
import { findCatalogEntry, manifestDrift, parseManifestYaml, resolveRepoUrl, type CatalogEntry, type IntegrationManifest } from './catalog.js';
import {
  checkManifestRequires,
  mutateInstalled,
  packageDir,
  probeBin,
  readInstalled,
  runHealthCheck,
  sha256OfFile,
  type CheckDeps,
  type InstalledIntegration,
} from './store.js';
import { toPosixPath } from './names.js';
import { syncStubs } from './stubs.js';
import { defaultGitRunner, type GitRunResult, type GitRunner } from '../tree-drift.js';
import { renameWithRetry, writeFileAtomic } from '../atomic-write.js';

export interface IntegrationDeps extends CheckDeps {
  probeBinFn?: (cmd: string) => Promise<boolean>;            // default probeBin
  dispatchFn?: (prompt: string, opts: RunOptions) => Promise<{ result: CommandResult; worker: string }>;  // default runWithFailover
  discoverFn?: () => Promise<Discovery>;                     // default discover (provision.ts)
  syncStubsFn?: () => Promise<unknown>;                      // default syncStubs (stubs.ts)
}
export interface VerbResult { exitCode: 0 | 1 | 3; lines: string[] }

const GIT_SAFE = ['-c', 'protocol.ext.allow=never'];

function gitOf(deps?: IntegrationDeps): GitRunner {
  return deps?.git ?? defaultGitRunner;
}

function nowOf(deps?: IntegrationDeps): number {
  return deps?.now?.() ?? Date.now();
}

function ISO(ms: number): string {
  return new Date(ms).toISOString();
}

/** `<stamp>` of §4.1 — e.g. `20260925T123456Z`. */
function stampOf(ms: number): string {
  return ISO(ms).replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function ref7Of(ref: string): string {
  return ref.slice(0, 7);
}

async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function firstStderrLine(res: GitRunResult): string {
  for (const line of res.stderr.toString('utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

/** Status entries (porcelain v1) OUTSIDE the adapter/ and data/ runtime areas. */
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

/** sha256 map of every file under <root> (relative posix path → hex). */
async function sha256Map(root: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!existsSync(root)) return map;
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const child = join(dir, entry.name);
      if (entry.isDirectory()) await walk(child, childRel);
      else map.set(childRel, await sha256OfFile(child));
    }
  };
  await walk(root, '');
  return map;
}

/** Lines the refusals/steps produce for the §4.2.2 INTEGRATION.md rules. */
async function checkIntegrationMd(pkg: string, manifest: IntegrationManifest): Promise<string | null> {
  const path = join(pkg, 'INTEGRATION.md');
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return 'INTEGRATION.md: missing';
  }
  if (manifest.adapt === 'dispatch' && !text.split(/\r?\n/).includes('## Adaptation')) {
    return 'INTEGRATION.md: an adapt: dispatch package needs a "## Adaptation" section';
  }
  return null;
}

/** A7d — the package skill exists and declares `requires: [integration:<name>]`. */
async function checkPackageSkill(pkg: string, manifest: IntegrationManifest, name: string): Promise<string | null> {
  const skillPath = join(pkg, manifest.skill.path);
  let text: string;
  try {
    text = await readFile(skillPath, 'utf8');
  } catch {
    return `${manifest.skill.path}: missing`;
  }
  const { meta } = parseFrontmatter(text);
  const requires = Array.isArray(meta.requires) ? meta.requires.map((r: unknown) => String(r)) : [];
  if (!requires.includes(`integration:${name}`)) {
    return `${manifest.skill.path}: must declare requires: [integration:${name}]`;
  }
  return null;
}

/** A4 — the target skill directory must not already exist (never overwrite a
 *  user's unrelated skill). */
function skillCollisionLine(skillName: string): string {
  const dir = join(skillsDir(), skillName);
  return `A skill named '${skillName}' already exists at ${toPosixPath(dir)} and does not belong to this integration — not overwriting it.`;
}

/** Retained-skill path for a locally edited install, e.g. `.retained/<name>/skill.md.<stamp>`. */
function retainedSkillPath(name: string, ms: number): string {
  return join(integrationsDir(), '.retained', name, `skill.md.${stampOf(ms)}`);
}

/** A1/U2 — the catalog lookup, honoring an injected readCatalogFn. */
async function lookupEntry(name: string, deps?: IntegrationDeps): Promise<CatalogEntry | undefined> {
  if (deps?.readCatalogFn) {
    const { entries } = await deps.readCatalogFn();
    return entries.find((e) => e.name === name);
  }
  return findCatalogEntry(name);
}

// --- Skill composition (§4.6.5) ---

interface ComposedSkill {
  name: string;
  path: string;
  sha256: string;
  /** Absolute path of a locally edited skill moved aside, when that happened. */
  retained: string | null;
}

async function composeSkill(
  name: string, pkg: string, manifest: IntegrationManifest,
  rec: InstalledIntegration | null, now: number,
): Promise<ComposedSkill> {
  const text = await readFile(join(pkg, manifest.skill.path), 'utf8');
  let notes = '';
  try {
    notes = await readFile(join(pkg, 'adapter', 'skill-notes.md'), 'utf8');
  } catch {
    notes = '';
  }
  const body = notes.trim()
    ? `${text.trimEnd()}\n\n## Machine notes (adapter)\n\n${notes.trim()}\n`
    : text;
  const target = join(skillsDir(), manifest.skill.name, 'skill.md');
  let retained: string | null = null;
  if (existsSync(target) && rec && (await sha256OfFile(target)) !== rec.skill.sha256) {
    const kept = retainedSkillPath(name, now);
    await mkdir(dirname(kept), { recursive: true });
    await renameWithRetry(target, kept);
    retained = kept;
  }
  await mkdir(dirname(target), { recursive: true });
  await writeFileAtomic(target, body);
  return {
    name: manifest.skill.name,
    path: target,
    sha256: createHash('sha256').update(body, 'utf8').digest('hex'),
    retained,
  };
}

/** Removes an installed skill file (retaining a locally edited one per §4.6.5)
 *  and drops its directory when empty. Returns the retained path, if any. */
async function removeInstalledSkill(
  name: string, rec: InstalledIntegration, now: number,
): Promise<{ retained: string | null }> {
  const target = rec.skill.path;
  const sha = await sha256OfFile(target);
  let retained: string | null = null;
  if (sha === rec.skill.sha256) {
    await rm(target, { force: true });
  } else if (sha !== '') {
    retained = retainedSkillPath(name, now);
    await mkdir(dirname(retained), { recursive: true });
    await renameWithRetry(target, retained);
  }
  const dir = dirname(target);
  try {
    const remaining = await readdir(dir);
    if (remaining.length === 0) await rm(dir, { recursive: true });
  } catch {
    // Directory already gone.
  }
  return { retained };
}

// --- Retained data (A10 / R3) ---

async function retainedDataDir(name: string): Promise<string> {
  return join(integrationsDir(), '.retained', name, 'data');
}

/** A10 — move every retained data file back into `<pkg>/data/<rel>` unless the
 *  target exists (it stays retained). Returns how many files moved. */
async function restoreRetainedData(name: string, pkg: string): Promise<number> {
  const src = await retainedDataDir(name);
  if (!existsSync(src)) return 0;
  let moved = 0;
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(child, childRel);
        continue;
      }
      const target = join(pkg, 'data', childRel);
      if (existsSync(target)) continue;
      await mkdir(dirname(target), { recursive: true });
      await renameWithRetry(child, target);
      moved++;
    }
  };
  await walk(src, '');
  // Remove now-empty retained dirs (moved files left them empty).
  const prune = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = join(dir, entry.name);
      await prune(child);
      if ((await readdir(child)).length === 0) await rm(child, { recursive: true });
    }
    if ((await readdir(dir)).length === 0) await rm(dir, { recursive: true });
  };
  await prune(src).catch(() => {});
  return moved;
}

/** R3 — move every runtime data file of an installed package into
 *  `.retained/<name>/data/<rel>`. Returns how many files were kept. */
async function retainData(name: string, pkg: string, git: GitRunner): Promise<number> {
  const dataDir = join(pkg, 'data');
  if (!existsSync(dataDir)) return 0;
  let rels: string[] = [];
  if (existsSync(join(pkg, '.git'))) {
    const others = await git(pkg, [...GIT_SAFE, 'ls-files', '-z', '--others', '--exclude-standard', '--', 'data/']);
    const ignored = await git(pkg, [...GIT_SAFE, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', 'data/']);
    const set = new Set<string>();
    for (const chunk of [others.stdout, ignored.stdout]) {
      for (const rel of chunk.toString('utf8').split('\0')) {
        if (!rel.trim()) continue;
        const relNoPrefix = rel.replace(/\\/g, '/').replace(/^data\//, '');
        if (relNoPrefix) set.add(relNoPrefix);
      }
    }
    rels = [...set];
  } else {
    const walk = async (dir: string, rel: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(join(dir, entry.name), childRel);
        else rels.push(childRel);
      }
    };
    await walk(dataDir, '');
    rels = rels.filter((rel) => {
      const base = rel.split('/').pop() ?? '';
      return base !== 'README.md' && !/\.example\./.test(base);
    });
  }
  const dest = await retainedDataDir(name);
  let kept = 0;
  for (const rel of rels) {
    const src = join(dataDir, rel);
    if (!existsSync(src)) continue;
    const target = join(dest, rel);
    await mkdir(dirname(target), { recursive: true });
    await rm(target, { force: true });
    await renameWithRetry(src, target);
    kept++;
  }
  return kept;
}

// --- Adaptation dispatch (§4.6.4) ---

export function buildAdaptationPrompt(name: string, pkg: string, integrationMd: string, profile: Record<string, unknown>): string {
  const pkgPosix = toPosixPath(pkg);
  return [
    `You are adapting the pa integration "${name}" to this machine. This is a one-time setup step run by \`pa integration add\`.`,
    '',
    `Package directory (absolute): ${pkgPosix}`,
    `You may create or edit files ONLY inside: ${pkgPosix}/adapter/`,
    "Do not modify anything else: not the package's other files, not its data/ folder, not ~/.pa, not any repository. Changes outside adapter/ are detected, reverted, and recorded as a failed adaptation.",
    'Do not install software, sign in to anything, or ask the user questions. If something the instructions need is missing, write what you found into adapter/ and report it.',
    '',
    'Machine profile (JSON):',
    JSON.stringify(profile, null, 2),
    '',
    'Follow the "## Adaptation" section of the package instructions below. Finish your reply with exactly one final line:',
    'ADAPTED: <one-line summary of what you wrote>',
    'or, if you could not complete it:',
    'UNADAPTED: <one-line reason>',
    '',
    `--- INTEGRATION.md (${pkgPosix}/INTEGRATION.md) ---`,
    integrationMd,
  ].join('\n');
}

export async function runAdaptation(
  name: string, pkg: string, manifest: IntegrationManifest, deps?: IntegrationDeps,
): Promise<{ adapt: InstalledIntegration['adapt']; warning: 'adapt-failed' | 'adapt-boundary-violation' | null }> {
  const now = nowOf(deps);
  const git = gitOf(deps);
  const integrationMd = await readFile(join(pkg, 'INTEGRATION.md'), 'utf8');
  const discovery = await (deps?.discoverFn ?? discover)();
  const profile: Record<string, unknown> = {
    os: process.platform,
    arch: process.arch,
    python: resolvePythonCommand(),
    paHome: toPosixPath(paHome()),
    integrationsDir: toPosixPath(integrationsDir()),
    packageDir: toPosixPath(pkg),
    cliOnPath: discovery.clis.filter((c) => c.onPath).map((c) => c.name),
    apiKeysPresent: discovery.keys,
  };

  const backup = join(integrationsDir(), `.adapt-backup-${name}`);
  await cleanup(backup);
  const dataDir = join(pkg, 'data');
  const dataExists = existsSync(dataDir);
  if (dataExists) {
    await mkdir(join(backup, 'data'), { recursive: true });
    await cp(dataDir, join(backup, 'data'), { recursive: true });
  }
  const before = await sha256Map(dataDir);

  let result: CommandResult;
  try {
    const dispatched = await (deps?.dispatchFn ?? runWithFailover)(
      buildAdaptationPrompt(name, pkg, integrationMd, profile),
      { cwd: pkg, timeout: 900, idleTimeout: 300, resource: `integration-adapt-${name}`, requireNonEmptyOutput: true },
    );
    result = dispatched.result;
  } catch (err) {
    result = { success: false, output: '', exitCode: 1, error: (err as Error).message };
  }

  // Boundary verification (§4.2.5 item 2).
  let violations: string[] = [];
  try {
    const status = await git(pkg, [...GIT_SAFE, 'status', '--porcelain=v1', '--untracked-files=all']);
    violations = outsideRuntimeAreas(status.stdout.toString('utf8'));
  } catch {
    violations = [];
  }
  const after = await sha256Map(dataDir);
  for (const [rel, sha] of before) {
    if (after.get(rel) !== sha) violations.push(`data/${rel}`);
  }
  for (const rel of after.keys()) {
    if (!before.has(rel)) violations.push(`data/${rel}`);
  }

  let adapt: InstalledIntegration['adapt'];
  let warning: 'adapt-failed' | 'adapt-boundary-violation' | null = null;

  if (violations.length > 0) {
    // Revert per §4.2.5 item 3, in order.
    await git(pkg, [...GIT_SAFE, 'checkout', '--quiet', '--', '.']).catch(() => {});
    await git(pkg, [...GIT_SAFE, 'clean', '-fdq', '-e', 'adapter/', '-e', 'data/']).catch(() => {});
    await git(pkg, [...GIT_SAFE, 'clean', '-fdxq', '--', 'adapter/']).catch(() => {});
    await git(pkg, [...GIT_SAFE, 'checkout', '--quiet', '--', 'adapter/']).catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (dataExists) {
      await mkdir(dataDir, { recursive: true });
      await cp(join(backup, 'data'), dataDir, { recursive: true });
    }
    adapt = {
      mode: 'dispatch',
      status: 'failed',
      at: ISO(now),
      detail: `boundary violation: ${violations.slice(0, 5).join(', ')}`,
    };
    warning = 'adapt-boundary-violation';
  } else {
    let last = '';
    for (const line of result.output.split(/\r?\n/)) {
      const t = line.trim();
      if (t) last = t;
    }
    if (result.success && /^ADAPTED:/.test(last)) {
      adapt = { mode: 'dispatch', status: 'done', at: ISO(now), detail: last.slice(8).trim().slice(0, 200) };
    } else {
      const detail = /^UNADAPTED:/.test(last)
        ? last.slice(10).trim()
        : (result.error || 'no ADAPTED: line');
      adapt = { mode: 'dispatch', status: 'failed', at: ISO(now), detail: detail.slice(0, 200) };
      warning = 'adapt-failed';
    }
  }

  await cleanup(backup);
  return { adapt, warning };
}

// --- add (§4.6.2) ---

export async function addIntegration(
  name: string, opts?: { adapt?: boolean }, deps?: IntegrationDeps,
): Promise<VerbResult> {
  const now = nowOf(deps);
  const git = gitOf(deps);
  const adapt = opts?.adapt ?? true;

  // A1
  const entryResolved = await lookupEntry(name, deps);
  if (!entryResolved) {
    return { exitCode: 1, lines: [`Unknown integration '${name}'. See: pa integration list`] };
  }

  // A2
  const installedBefore = await readInstalled();
  if (installedBefore.integrations[name]) {
    return { exitCode: 1, lines: [`'${name}' is already installed (${ref7Of(installedBefore.integrations[name].ref)}). Update it: pa integration update ${name}`] };
  }

  // A3
  const pkg = packageDir(name);
  if (existsSync(pkg)) {
    return { exitCode: 1, lines: [`A partial install of '${name}' exists at ${toPosixPath(pkg)}. Remove it first: pa integration remove ${name}`] };
  }

  // A4
  if (existsSync(join(skillsDir(), entryResolved.skill.name))) {
    return { exitCode: 1, lines: [skillCollisionLine(entryResolved.skill.name)] };
  }

  // A5
  const requirementFailures = await checkManifestRequires(entryResolved, {
    probe: deps?.probeBinFn ?? probeBin,
  });
  if (requirementFailures.length > 0) {
    return { exitCode: 1, lines: requirementFailures.map((f) => f.message) };
  }

  // A6 — clone into a transient staging dir, detached at the pin.
  const staging = join(integrationsDir(), `.staging-${name}-${process.pid}`);
  await cleanup(staging);
  await mkdir(integrationsDir(), { recursive: true });
  const clone = await git(integrationsDir(), [...GIT_SAFE, 'clone', '--quiet', '--no-checkout', '--', resolveRepoUrl(entryResolved.repo), staging]);
  if (clone.code !== 0) {
    await cleanup(staging);
    return { exitCode: 1, lines: [`Could not fetch ${entryResolved.repo}: ${firstStderrLine(clone)}`] };
  }

  // A6b
  const hasRef = await git(staging, [...GIT_SAFE, 'cat-file', '-e', `${entryResolved.ref}^{commit}`]);
  if (hasRef.code !== 0) {
    await cleanup(staging);
    return { exitCode: 1, lines: [`The pinned commit ${entryResolved.ref} is not in ${entryResolved.repo}.`] };
  }

  // A6c
  const checkout = await git(staging, [...GIT_SAFE, 'checkout', '--quiet', '--detach', entryResolved.ref]);
  if (checkout.code !== 0) {
    await cleanup(staging);
    return { exitCode: 1, lines: [`Could not check out ${ref7Of(entryResolved.ref)}: ${firstStderrLine(checkout)}`] };
  }

  // A7
  let manifest: IntegrationManifest;
  try {
    const raw = await readFile(join(staging, 'manifest.yaml'), 'utf8');
    const parsed = parseManifestYaml(raw);
    if (!parsed.ok) {
      await cleanup(staging);
      return { exitCode: 1, lines: [`The package manifest is invalid: ${parsed.errors.join('; ')}`] };
    }
    manifest = parsed.manifest;
  } catch (err) {
    await cleanup(staging);
    return { exitCode: 1, lines: [`The package manifest is invalid: ${(err as Error).message}`] };
  }

  // A7b
  if (manifest.name !== name) {
    await cleanup(staging);
    return { exitCode: 1, lines: [`The package at ${ref7Of(entryResolved.ref)} is named '${manifest.name}', not '${name}'.`] };
  }

  // A7c
  const mdError = await checkIntegrationMd(staging, manifest);
  if (mdError) {
    await cleanup(staging);
    return { exitCode: 1, lines: [mdError] };
  }

  // A7d
  const skillError = await checkPackageSkill(staging, manifest, name);
  if (skillError) {
    await cleanup(staging);
    return { exitCode: 1, lines: [skillError] };
  }

  // A7e — the manifest is authoritative: re-check A4/A5 when the skill names differ.
  if (manifest.skill.name !== entryResolved.skill.name) {
    if (existsSync(join(skillsDir(), manifest.skill.name))) {
      await cleanup(staging);
      return { exitCode: 1, lines: [skillCollisionLine(manifest.skill.name)] };
    }
    const failures = await checkManifestRequires(manifest, { probe: deps?.probeBinFn ?? probeBin });
    if (failures.length > 0) {
      await cleanup(staging);
      return { exitCode: 1, lines: failures.map((f) => f.message) };
    }
  }

  // A8
  try {
    await renameWithRetry(staging, pkg);
  } catch (err) {
    await cleanup(staging);
    return { exitCode: 1, lines: [`Could not move the package into place: ${(err as Error).message}`] };
  }

  // A9 — adaptation (failure is recorded, never fatal).
  let adaptRecord: InstalledIntegration['adapt'];
  let adaptWarning: 'adapt-failed' | 'adapt-boundary-violation' | null = null;
  if (manifest.adapt === 'dispatch' && adapt) {
    const outcome = await runAdaptation(name, pkg, manifest, deps);
    adaptRecord = outcome.adapt;
    adaptWarning = outcome.warning;
  } else if (manifest.adapt === 'none') {
    adaptRecord = { mode: 'none', status: 'skipped', at: ISO(now), detail: 'not needed' };
  } else {
    adaptRecord = { mode: 'dispatch', status: 'skipped', at: ISO(now), detail: 'skipped by --no-adapt' };
  }

  // A10 — restore retained data.
  const restored = await restoreRetainedData(name, pkg);

  // A11 — compose and write the skill.
  const composed = await composeSkill(name, pkg, manifest, installedBefore.integrations[name] ?? null, now);

  // A12 — health.
  const health = await runHealthCheck(pkg, manifest, deps);

  // A13 — record.
  const drift = manifestDrift(entryResolved, manifest);
  const warnings: string[] = [];
  if (adaptWarning) warnings.push(adaptWarning);
  if (drift.length > 0) warnings.push(`catalog-drift: ${drift.join(', ')}`);
  await mutateInstalled((f) => {
    f.integrations[name] = {
      name,
      repo: entryResolved.repo,
      ref: entryResolved.ref,
      origin: entryResolved.origin,
      installedAt: ISO(now),
      updatedAt: ISO(now),
      skill: { name: composed.name, path: composed.path, sha256: composed.sha256 },
      adapt: adaptRecord,
      health: {
        status: health.status,
        checkedAt: ISO(now),
        detail: health.detail,
        consecutiveFailures: health.status === 'degraded' ? 1 : 0,
      },
      warnings,
    };
  });

  // A14
  const lines: string[] = [];
  if (restored > 0) lines.push(`Restored ${restored} data file(s) from a previous install.`);
  if (health.status === 'healthy') {
    lines.push(`Installed ${name} at ${ref7Of(entryResolved.ref)} — healthy. Skill: ${composed.name}. Instructions: pa integration show ${name} --skill`);
  } else {
    lines.push(`Installed ${name} at ${ref7Of(entryResolved.ref)} — unhealthy: ${health.detail}. Its skill refuses to run until pa integration check ${name} passes.`);
  }
  if (adaptRecord.status === 'failed') {
    lines.push(`Adaptation did not complete (${adaptRecord.detail}). Retry: pa integration update ${name} --adapt`);
  }
  if (drift.length > 0) {
    lines.push(`The catalog entry differs from the package manifest in: ${drift.join(', ')}; the manifest wins.`);
  }
  if (composed.retained) {
    lines.push(`Your edited skill was kept at ${toPosixPath(composed.retained)}.`);
  }
  try {
    await (deps?.syncStubsFn ?? syncStubs)();
  } catch (err) {
    lines.push(`Skill stubs were not refreshed: ${(err as Error).message}`);
  }

  return { exitCode: health.status === 'healthy' ? 0 : 3, lines };
}

// --- update (§4.6.3) ---

async function validateCheckedOutPackage(
  pkg: string, entry: CatalogEntry, name: string, deps?: IntegrationDeps,
): Promise<{ manifest: IntegrationManifest } | { error: string }> {
  let manifest: IntegrationManifest;
  try {
    const raw = await readFile(join(pkg, 'manifest.yaml'), 'utf8');
    const parsed = parseManifestYaml(raw);
    if (!parsed.ok) return { error: `The package manifest is invalid: ${parsed.errors.join('; ')}` };
    manifest = parsed.manifest;
  } catch (err) {
    return { error: `The package manifest is invalid: ${(err as Error).message}` };
  }
  if (manifest.name !== name) {
    return { error: `The package at ${ref7Of(entry.ref)} is named '${manifest.name}', not '${name}'.` };
  }
  const mdError = await checkIntegrationMd(pkg, manifest);
  if (mdError) return { error: mdError };
  const skillError = await checkPackageSkill(pkg, manifest, name);
  if (skillError) return { error: skillError };
  return { manifest };
}

export async function updateIntegration(
  name: string, opts?: { adapt?: boolean }, deps?: IntegrationDeps,
): Promise<VerbResult> {
  const now = nowOf(deps);
  const git = gitOf(deps);
  const adaptFlag = opts?.adapt ?? false;

  // U1
  const file = await readInstalled();
  const rec = file.integrations[name];
  if (!rec) {
    return { exitCode: 1, lines: [`'${name}' is not installed. Install it: pa integration add ${name}`] };
  }
  const old7 = ref7Of(rec.ref);

  // U2
  const entry = await lookupEntry(name, deps);
  if (!entry) {
    return { exitCode: 1, lines: [`'${name}' is no longer in the catalog; nothing to update to.`] };
  }
  const new7 = ref7Of(entry.ref);

  // U3
  if (entry.ref === rec.ref && entry.repo === rec.repo && !adaptFlag) {
    return { exitCode: 0, lines: [`'${name}' is up to date (${new7}).`] };
  }

  const pkg = packageDir(name);

  // U4 — tracked local changes outside the runtime areas block an update.
  try {
    const status = await git(pkg, [...GIT_SAFE, 'status', '--porcelain=v1', '--untracked-files=no']);
    const modified = outsideRuntimeAreas(status.stdout.toString('utf8'));
    if (modified.length > 0) {
      return { exitCode: 1, lines: [`The package source of '${name}' has local changes (${modified.slice(0, 5).join(', ')}); not updating. Reinstall: pa integration remove ${name}, then pa integration add ${name}`] };
    }
  } catch {
    // An unreadable status is treated as no signal (the checkout below still pins).
  }

  // U5 — make sure the pin exists locally; fetch once when it does not.
  let hasRef = await git(pkg, [...GIT_SAFE, 'cat-file', '-e', `${entry.ref}^{commit}`]);
  if (hasRef.code !== 0) {
    const fetch = await git(pkg, [...GIT_SAFE, 'fetch', '--quiet', resolveRepoUrl(entry.repo), '+refs/heads/*:refs/remotes/pa-integration/*']);
    if (fetch.code !== 0) {
      return { exitCode: 1, lines: [`Could not fetch ${entry.repo}: ${firstStderrLine(fetch)}`] };
    }
    hasRef = await git(pkg, [...GIT_SAFE, 'cat-file', '-e', `${entry.ref}^{commit}`]);
    if (hasRef.code !== 0) {
      return { exitCode: 1, lines: [`The pinned commit ${entry.ref} is not in ${entry.repo}.`] };
    }
  }

  // U6
  const checkout = await git(pkg, [...GIT_SAFE, 'checkout', '--quiet', '--detach', entry.ref]);
  if (checkout.code !== 0) {
    return { exitCode: 1, lines: [`Could not check out ${new7}: ${firstStderrLine(checkout)}`] };
  }

  const checkOutOldRef = async (): Promise<void> => {
    await git(pkg, [...GIT_SAFE, 'checkout', '--quiet', '--detach', rec.ref]).catch(() => {});
  };

  // U7 — validate the new manifest and skill.
  const validated = await validateCheckedOutPackage(pkg, entry, name, deps);
  if ('error' in validated) {
    await checkOutOldRef();
    return { exitCode: 1, lines: [validated.error] };
  }
  const manifest = validated.manifest;
  const requirementFailures = await checkManifestRequires(manifest, { probe: deps?.probeBinFn ?? probeBin });
  if (requirementFailures.length > 0) {
    await checkOutOldRef();
    return { exitCode: 1, lines: requirementFailures.map((f) => f.message) };
  }

  // U8 — a renamed skill collides like A4; the old skill is removed per §4.6.5.
  let removedOldSkill: { retained: string | null } | null = null;
  if (manifest.skill.name !== rec.skill.name) {
    if (existsSync(join(skillsDir(), manifest.skill.name))) {
      await checkOutOldRef();
      return { exitCode: 1, lines: [skillCollisionLine(manifest.skill.name)] };
    }
    removedOldSkill = await removeInstalledSkill(name, rec, now);
  }

  // U9 — re-adapt only when asked.
  let adaptRecord = rec.adapt;
  let adaptWarning: 'adapt-failed' | 'adapt-boundary-violation' | null = null;
  let adaptedNow = false;
  if (adaptFlag && manifest.adapt === 'dispatch') {
    const outcome = await runAdaptation(name, pkg, manifest, deps);
    adaptRecord = outcome.adapt;
    adaptWarning = outcome.warning;
    adaptedNow = true;
  }

  // U10 — compose and write the skill.
  const composed = await composeSkill(name, pkg, manifest, rec, now);
  const retainedSkill = composed.retained ?? removedOldSkill?.retained ?? null;

  // U11 — health; one re-adaptation when the new version is unhealthy.
  let health = await runHealthCheck(pkg, manifest, deps);
  if (health.status === 'degraded' && manifest.adapt === 'dispatch' && !adaptedNow) {
    const outcome = await runAdaptation(name, pkg, manifest, deps);
    adaptRecord = outcome.adapt;
    adaptWarning = outcome.warning;
    health = await runHealthCheck(pkg, manifest, deps);
  }

  // U12 — record.
  const drift = manifestDrift(entry, manifest);
  const warnings: string[] = [];
  if (adaptWarning) warnings.push(adaptWarning);
  if (drift.length > 0) warnings.push(`catalog-drift: ${drift.join(', ')}`);
  await mutateInstalled((f) => {
    const r = f.integrations[name];
    if (!r) return;
    r.ref = entry.ref;
    r.repo = entry.repo;
    r.origin = entry.origin;
    r.updatedAt = ISO(now);
    r.skill = { name: composed.name, path: composed.path, sha256: composed.sha256 };
    r.adapt = adaptRecord;
    r.health = {
      status: health.status,
      checkedAt: ISO(now),
      detail: health.detail,
      consecutiveFailures: health.status === 'degraded' ? r.health.consecutiveFailures + 1 : 0,
    };
    r.warnings = warnings;
  });

  // U13
  const lines: string[] = [];
  if (health.status === 'healthy') {
    lines.push(`Updated ${name} ${old7} → ${new7} — healthy.`);
  } else {
    lines.push(`Updated ${name} ${old7} → ${new7} — unhealthy: ${health.detail}.`);
  }
  if (adaptRecord.status === 'failed') {
    lines.push(`Adaptation did not complete (${adaptRecord.detail}). Retry: pa integration update ${name} --adapt`);
  }
  if (drift.length > 0) {
    lines.push(`The catalog entry differs from the package manifest in: ${drift.join(', ')}; the manifest wins.`);
  }
  if (retainedSkill) {
    lines.push(`Your edited skill was kept at ${toPosixPath(retainedSkill)}.`);
  }
  try {
    await (deps?.syncStubsFn ?? syncStubs)();
  } catch (err) {
    lines.push(`Skill stubs were not refreshed: ${(err as Error).message}`);
  }

  return { exitCode: health.status === 'healthy' ? 0 : 3, lines };
}

export async function updateAllIntegrations(
  opts?: { adapt?: boolean }, deps?: IntegrationDeps,
): Promise<VerbResult> {
  const file = await readInstalled();
  const names = Object.keys(file.integrations).sort();
  if (names.length === 0) {
    return { exitCode: 0, lines: ['No integrations are installed.'] };
  }
  const lines: string[] = [];
  let sawFailure = false;
  let sawUnhealthy = false;
  for (const name of names) {
    const res = await updateIntegration(name, opts, deps);
    lines.push(...res.lines);
    if (res.exitCode === 1) sawFailure = true;
    else if (res.exitCode === 3) sawUnhealthy = true;
  }
  const exitCode: 0 | 1 | 3 = sawFailure ? 1 : sawUnhealthy ? 3 : 0;
  return { exitCode, lines };
}

// --- remove (§4.6.3) ---

export async function removeIntegration(
  name: string, opts?: { force?: boolean }, deps?: IntegrationDeps,
): Promise<VerbResult> {
  const now = nowOf(deps);
  const git = gitOf(deps);
  const force = opts?.force ?? false;

  // R1
  const file = await readInstalled();
  const rec = file.integrations[name];
  const pkg = packageDir(name);
  if (!rec && !existsSync(pkg)) {
    return { exitCode: 1, lines: [`'${name}' is not installed.`] };
  }

  // R2 — dependents block unless --force.
  if (!force) {
    const dependentLines: string[] = [];
    for (const other of Object.keys(file.integrations).sort()) {
      if (other === name) continue;
      try {
        const raw = await readFile(join(packageDir(other), 'manifest.yaml'), 'utf8');
        const parsed = parseManifestYaml(raw);
        if (!parsed.ok) continue;
        if (parsed.manifest.requires.includes(`integration:${name}`)) {
          dependentLines.push(`'${other}' requires '${name}'. Remove it first, or pass --force.`);
        }
      } catch {
        // An unreadable manifest carries no checkable requirement.
      }
    }
    if (dependentLines.length > 0) {
      return { exitCode: 1, lines: dependentLines };
    }
  }

  // R3 — retain runtime data.
  const kept = await retainData(name, pkg, git);

  // R4 — the installed skill (when a record exists).
  let retainedSkill: string | null = null;
  if (rec) {
    const outcome = await removeInstalledSkill(name, rec, now);
    retainedSkill = outcome.retained;
  }

  // R5
  try {
    await cleanup(pkg);
  } catch (err) {
    return { exitCode: 1, lines: [`Could not delete ${toPosixPath(pkg)}: ${(err as Error).message}`] };
  }

  // R6
  await mutateInstalled((f) => {
    delete f.integrations[name];
  });

  // R7
  const lines: string[] = [`Removed ${name}.`];
  if (kept > 0) {
    lines.push(`Your data (${kept} file(s)) was kept at ${toPosixPath(await retainedDataDir(name))} and comes back if you add it again.`);
  }
  if (retainedSkill) {
    lines.push(`Your edited skill was kept at ${toPosixPath(retainedSkill)}.`);
  }
  try {
    await (deps?.syncStubsFn ?? syncStubs)();
  } catch (err) {
    lines.push(`Skill stubs were not refreshed: ${(err as Error).message}`);
  }

  return { exitCode: 0, lines };
}
