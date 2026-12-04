/**
 * Profiles core (profiles wave Phase 2, WP-02): the `profile:` self-description
 * block living INSIDE each home's config.yaml, and the machine-level index
 * mapping name → PA_HOME.
 *
 * Contract 1: the index is `<user-home>`-level — `machineIndexPath()` =
 * `join(userHome, '.pa-profiles.json')`, deliberately NOT under paHome() (it
 * must never live inside a profile home; it is the machine's map OF homes).
 * Writes are tmp+renameSync with the pairing-codes EPERM/EACCES retry shape;
 * reads are fail-open (corrupt/absent → empty map + warn) — `pa profile list`
 * must still print whatever it can, and `resolveProfileCliEnvSync` sits on the
 * worker spawn hot path so it can NEVER throw.
 *
 * The `profile:` block has its OWN tolerant reader here (the
 * resolvePairingTtlMinutes precedent) — config.ts is not touched.
 */

import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, platform } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { configPath } from '../paths.js';
import { logger } from './log.js';

const MODULE = 'profiles';

export interface ProfileConfig {
  name: string;
  machine?: string;
  services?: string[];
  cli_env?: Record<string, string>;
  /** Absolute path (or ~-prefixed) of the profile data repo; consumed by lib/roots.ts. */
  data_repo?: string;
}

export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

export interface MachineIndexEntry {
  paHome: string;
  viPort: number | null;
  machine: string;
  createdAt: string;
}

export interface MachineIndex {
  version: 1;
  profiles: Record<string, MachineIndexEntry>;
}

/** `<user-home>/.pa-profiles.json` — machine-level, never inside a PA_HOME. */
export function machineIndexPath(userHome: string = homedir()): string {
  return join(userHome, '.pa-profiles.json');
}

/**
 * Alias-aware path equality for the home-collision guards (create/adopt's
 * "already registered" check, the self-sync refusal): a bare `resolve() ===`
 * compare is case-sensitive, so `C:\Pa` vs `c:\pa` on Windows — or a junction/
 * symlink spelling — slipped the guard and let `create` rewrite a foreign
 * profile's config (deep-recheck pass 1: the victim's voice_inbox.port was
 * spliced before the duplicate-block guard threw). Canonical = resolve() +
 * realpath when the path exists + case-fold on win32/darwin (a case-sensitive
 * APFS install would over-refuse an exotic create — never under-refuse).
 * Never throws: an unresolvable path falls back to its resolved spelling.
 */
function canonicalPath(p: string): string {
  const r = resolve(p);
  // Realpath the longest EXISTING ancestor and re-append the unresolved
  // remainder — junctions/symlinks in the prefix resolve identically for a
  // home and any path beneath it (Windows: C:\Users\<name> may be a junction;
  // a naive realpath-or-resolve mix left parent and child on different drive
  // spellings and broke containment checks).
  let cur = r;
  const tail: string[] = [];
  for (;;) {
    try {
      // .native expands Windows 8.3 short names (RUNNER~1) the way git does
      const rp = realpathSync.native(cur);
      return tail.length === 0 ? rp : join(rp, ...tail);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return r;
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
}

function caseFoldPath(p: string): string {
  return platform() === 'win32' || platform() === 'darwin' ? p.toLowerCase() : p;
}

export function pathsEqual(a: string, b: string): boolean {
  return caseFoldPath(canonicalPath(a)) === caseFoldPath(canonicalPath(b));
}

/** `inner` is `outer` itself or anywhere beneath it — alias-aware (deep-recheck
 *  F-G): a profile home nested inside another profile's home is a physical
 *  wall breach — the outer home's tooling (archives, sweeps, reads) traverses
 *  the inner one. */
export function pathContainsOrEqual(outer: string, inner: string): boolean {
  const co = caseFoldPath(canonicalPath(outer));
  const ci = caseFoldPath(canonicalPath(inner));
  return co === ci || ci.startsWith(co + sep);
}

/** Either direction of containment or equality — the home-collision rule for
 *  create/adopt: two registered homes may never overlap. */
export function pathsOverlap(a: string, b: string): boolean {
  return pathContainsOrEqual(a, b) || pathContainsOrEqual(b, a);
}

/** Tolerant read: absent → empty map; corrupt JSON or a non-object `profiles`
 *  member → warn + empty map. Never throws. */
export function readMachineIndex(indexPath: string = machineIndexPath()): MachineIndex {
  let raw: string;
  try {
    raw = readFileSync(indexPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { version: 1, profiles: {} };
    }
    logger.warn(MODULE, 'machine index unreadable — treating as empty', { indexPath, error: String(err) });
    return { version: 1, profiles: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger.warn(MODULE, 'machine index is corrupt JSON — treating as empty', { indexPath, error: String(err) });
    return { version: 1, profiles: {} };
  }
  const profiles = (parsed as MachineIndex | null)?.profiles;
  if (!parsed || typeof parsed !== 'object' || !profiles || typeof profiles !== 'object' || Array.isArray(profiles)) {
    logger.warn(MODULE, 'machine index has a non-object profiles map — treating as empty', { indexPath });
    return { version: 1, profiles: {} };
  }
  return { version: 1, profiles: profiles as Record<string, MachineIndexEntry> };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** tmp + renameSync with a bounded EPERM/EACCES retry — the sync shape
 *  pairing-codes.ts's writeJsonAtomicSync uses (Windows refuses rename over a
 *  concurrently-open file). */
function writeJsonAtomicSync(path: string, data: unknown): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    let attempt = 0;
    for (;;) {
      try {
        renameSync(tmp, path);
        return;
      } catch (err) {
        attempt += 1;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (attempt >= 5 || (code !== 'EPERM' && code !== 'EACCES')) throw err;
        sleepSync(50 * 2 ** (attempt - 1) + Math.floor(Math.random() * 50));
      }
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch { /* cleanup-only */ }
    throw err;
  }
}

/** Atomic index write (mkdir of the parent first); `{version:1, profiles}` is
 *  the whole document — callers read-modify-write. */
export function writeMachineIndex(index: MachineIndex, indexPath: string = machineIndexPath()): void {
  mkdirSync(dirname(indexPath), { recursive: true });
  writeJsonAtomicSync(indexPath, { version: 1, profiles: index.profiles });
}

/**
 * Deterministic per-profile voice-inbox port (contract 2):
 * `8900 + (sha1(name)[0..3] % 96)`, then a linear probe upward skipping 8787
 * (the production default) and any port a DIFFERENT index entry already claims.
 * An entry for the same name is not a collision — re-deriving a recorded name
 * returns its own base when nothing else took it. Pure.
 */
export function deriveViPort(name: string, index: MachineIndex): number {
  let port = 8900 + (createHash('sha1').update(name).digest().readUInt32BE(0) % 96);
  for (;;) {
    const claimed = port === 8787
      || Object.keys(index.profiles).some((other) => other !== name && index.profiles[other]?.viPort === port);
    if (!claimed) return port;
    port += 1;
  }
}

function isPlainMapping(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Tolerant `profile:` block reader (hot-path safe — NEVER throws). Absent
 * file / absent or empty `profile:` block → null. Malformed yaml, a
 * non-mapping `profile:`, or a `name` failing PROFILE_NAME_RE → null + warn.
 * `cli_env` keeps only string→string entries (others dropped + warn);
 * `services` keeps string entries only.
 */
export function readProfileBlockSync(configFilePath: string = configPath()): ProfileConfig | null {
  let raw: string;
  try {
    raw = readFileSync(configFilePath, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    logger.warn(MODULE, 'config.yaml failed to parse — no profile: block readable', { configFilePath, error: String(err) });
    return null;
  }
  const block = (parsed as Record<string, unknown> | null)?.['profile'];
  if (block === undefined || block === null) return null;
  if (!isPlainMapping(block)) {
    logger.warn(MODULE, 'profile: block is not a mapping — ignoring it', { configFilePath });
    return null;
  }
  const name = block['name'];
  if (typeof name !== 'string' || !PROFILE_NAME_RE.test(name)) {
    logger.warn(MODULE, 'profile: block has a missing/invalid name — ignoring it', { configFilePath, name });
    return null;
  }
  const out: ProfileConfig = { name };
  if (typeof block['machine'] === 'string' && block['machine'] !== '') out.machine = block['machine'];
  if (Array.isArray(block['services'])) {
    const services = (block['services'] as unknown[]).filter((s): s is string => typeof s === 'string');
    if (services.length > 0) out.services = services;
  }
  if (typeof block['data_repo'] === 'string' && block['data_repo'].trim() !== '') out.data_repo = block['data_repo'].trim();
  const cliEnv = block['cli_env'];
  if (cliEnv !== undefined && cliEnv !== null) {
    if (!isPlainMapping(cliEnv)) {
      logger.warn(MODULE, 'profile.cli_env is not a mapping — ignoring it', { configFilePath });
    } else {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(cliEnv)) {
        if (typeof v === 'string') env[k] = v;
        else {
          logger.warn(MODULE, 'profile.cli_env entry dropped — value is not a string', { configFilePath, key: k });
        }
      }
      if (Object.keys(env).length > 0) out.cli_env = env;
    }
  }
  return out;
}

/** `profile.cli_env` only — fail-open always (worker spawn hot path). */
export function resolveProfileCliEnvSync(configFilePath: string = configPath()): Record<string, string> {
  return readProfileBlockSync(configFilePath)?.cli_env ?? {};
}

/**
 * `profile.task_suffix` (family own-account wave, 2026-12-01): appended as `-<suffix>` to every
 * OS-scheduler name this home registers. Read independently of `profile.name` validity. Tolerant,
 * never throws: absent file/block/key → null; a value that is not a string matching
 * PROFILE_NAME_RE → null + warn. */
export function readTaskSuffixSync(configFilePath: string = configPath()): string | null {
  let raw: string;
  try { raw = readFileSync(configFilePath, 'utf8'); } catch { return null; }
  let parsed: unknown;
  try { parsed = parseYaml(raw); } catch { return null; }
  const block = (parsed as Record<string, unknown> | null)?.['profile'];
  if (!isPlainMapping(block)) return null;
  const v = block['task_suffix'];
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' && PROFILE_NAME_RE.test(v)) return v;
  logger.warn(MODULE, 'profile.task_suffix is invalid — ignoring it', { configFilePath, value: String(v) });
  return null;
}

function detectEol(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/**
 * Append a `profile:` block at EOF. STRICT on the duplicate-key rule: a file
 * already carrying a top-level `^profile:` key throws — two `profile:` keys in
 * one config is silently-wrong YAML, never tolerated (config-append doctrine).
 * Reuses the file's own EOL (CRLF-tolerant).
 */
export function appendProfileBlockSync(configFilePath: string, profile: ProfileConfig): void {
  const text = readFileSync(configFilePath, 'utf8');
  if (/^profile:/m.test(text)) {
    throw new Error(`config.yaml already carries a profile: block — refusing to append a second (${configFilePath})`);
  }
  const eol = detectEol(text);
  const lines: string[] = ['', '# === Profile self-description (profiles wave) ===', 'profile:', `  name: ${JSON.stringify(profile.name)}`];
  if (profile.machine) lines.push(`  machine: ${JSON.stringify(profile.machine)}`);
  if (profile.services && profile.services.length > 0) {
    lines.push(`  services: [${profile.services.map((s) => JSON.stringify(s)).join(', ')}]`);
  }
  if (profile.cli_env && Object.keys(profile.cli_env).length > 0) {
    lines.push('  cli_env:');
    for (const [k, v] of Object.entries(profile.cli_env)) {
      lines.push(`    ${k}: ${JSON.stringify(v)}`);
    }
  }
  const base = text.endsWith('\n') ? text : `${text}\n`;
  writeFileSync(configFilePath, base + lines.join(eol) + eol, 'utf8');
}

/**
 * Splice `port:` into the config's `voice_inbox:` block — the block runs from
 * its `^voice_inbox:` header to the next top-level (`^[a-zA-Z_]`) key or EOF.
 * An existing `  port:` line's VALUE is replaced (trailing comments kept); an
 * absent one is inserted immediately after the header. No `voice_inbox:` block
 * → throws: create's init output always has one, and adopt of a hand-built
 * config must fail loud, never silently append.
 */
export function spliceVoiceInboxPortSync(configFilePath: string, port: number): void {
  const text = readFileSync(configFilePath, 'utf8');
  const eol = detectEol(text);
  const lines = text.split(/\r?\n/);
  const headerIdx = lines.findIndex((l) => /^voice_inbox:\s*$/.test(l));
  if (headerIdx === -1) {
    throw new Error(`config.yaml has no voice_inbox: block — cannot splice port (${configFilePath})`);
  }
  let end = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (/^[a-zA-Z_]/.test(lines[i])) {
      end = i;
      break;
    }
  }
  for (let i = headerIdx + 1; i < end; i++) {
    const m = lines[i].match(/^(  port:\s*)(\S*)(.*)$/);
    if (m) {
      lines[i] = `${m[1]}${port}${m[3]}`;
      writeFileSync(configFilePath, lines.join(eol), 'utf8');
      return;
    }
  }
  lines.splice(headerIdx + 1, 0, `  port: ${port}`);
  writeFileSync(configFilePath, lines.join(eol), 'utf8');
}
