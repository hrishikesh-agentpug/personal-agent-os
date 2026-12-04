/**
 * Shared allowlist — the ONE-WAY bridge across the profile wall (profiles wave
 * Phase 2, WP-04; plan contract 7 + D5).
 *
 * Source of truth: `<source-home>/shared-allowlist.yaml` — operator-curated,
 * strict-read on sync, fail-loud. Synced artifact:
 * `<consumer-home>/shared-allowlist.json` — tolerant-read at render, fail-open.
 * No profile runtime code path writes the source; nothing flows back; family
 * members do not consume it (they are inside the personal wall). The only
 * writer into a consumer home is `pa profile sync-allowlist` — explicit
 * command, never automatic.
 *
 * The prompt surface is `renderSharedAllowlistSection` — the attributed
 * `## Shared context` block `standingRulesSectionFor` (feedback-rules.ts)
 * appends after the standing rules on BOTH channels.
 */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { paHome } from '../paths.js';
import { pathContainsOrEqual, readProfileBlockSync } from './profiles.js';
import { logger } from './log.js';

const MODULE = 'shared-allowlist';

/** The synced artifact (`<consumer-home>/shared-allowlist.json`). */
export interface SharedAllowlistSnapshot {
  version: 1;
  synced_at: string;
  /** The source profile's `profile.name`, else the source home's basename. */
  source: string;
  /** person label → shared facts. */
  identity: Record<string, string[]>;
  rules: string[];
}

export interface SharedAllowlistSource {
  identity: Record<string, string[]>;
  rules: string[];
}

/** `<home>/shared-allowlist.json` — the consumer-side artifact path. */
export function syncedAllowlistPath(home: string = paHome()): string {
  return join(home, 'shared-allowlist.json');
}

function isPlainMapping(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Strict read of the operator-curated source yaml — fail-LOUD (a malformed
 * source must break the sync, never silently ship a half-shape).
 * `version !== 1` throws; `identity`/`rules` malformed throws naming the key;
 * unknown top-level keys are ignored; absent file throws
 * `no shared-allowlist.yaml at <path>`.
 */
export function readSharedAllowlistSource(yamlPath: string): SharedAllowlistSource {
  let text: string;
  try {
    text = readFileSync(yamlPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error(`no shared-allowlist.yaml at ${yamlPath}`);
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (err) {
    throw new Error(`shared-allowlist.yaml at ${yamlPath} failed to parse: ${(err as Error).message}`);
  }
  if (!isPlainMapping(parsed)) {
    throw new Error(`shared-allowlist.yaml at ${yamlPath} is not a mapping`);
  }
  if (parsed['version'] !== 1) {
    throw new Error(`shared-allowlist.yaml at ${yamlPath} has version ${JSON.stringify(parsed['version'])} — expected 1`);
  }
  const identity: Record<string, string[]> = {};
  const rawIdentity = parsed['identity'];
  if (rawIdentity !== undefined && rawIdentity !== null) {
    if (!isPlainMapping(rawIdentity)) {
      throw new Error(`shared-allowlist.yaml at ${yamlPath}: identity must be a map of person → string[]`);
    }
    for (const [person, facts] of Object.entries(rawIdentity)) {
      if (!Array.isArray(facts) || facts.some((f) => typeof f !== 'string')) {
        throw new Error(`shared-allowlist.yaml at ${yamlPath}: identity["${person}"] must be a string[]`);
      }
      identity[person] = facts as string[];
    }
  }
  const rules: string[] = [];
  const rawRules = parsed['rules'];
  if (rawRules !== undefined && rawRules !== null) {
    if (!Array.isArray(rawRules)) {
      throw new Error(`shared-allowlist.yaml at ${yamlPath}: rules must be a string[]`);
    }
    for (const r of rawRules) {
      if (typeof r !== 'string') {
        throw new Error(`shared-allowlist.yaml at ${yamlPath}: rules entries must be strings`);
      }
      rules.push(r);
    }
  }
  return { identity, rules };
}

/** The `{version:1, synced_at, source, identity, rules}` artifact — pure. */
export function buildAllowlistSnapshot(
  source: SharedAllowlistSource,
  opts: { sourceLabel: string; now?: () => number },
): SharedAllowlistSnapshot {
  const identity: Record<string, string[]> = {};
  for (const [person, facts] of Object.entries(source.identity)) {
    identity[person] = [...facts];
  }
  return {
    version: 1,
    synced_at: new Date((opts.now ?? Date.now)()).toISOString(),
    source: opts.sourceLabel,
    identity,
    rules: [...source.rules],
  };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** tmp + renameSync with the pairing-codes EPERM/EACCES retry shape
 *  (profiles.ts precedent — Windows refuses rename over a concurrently-open
 *  file). `content` is written verbatim. */
function atomicWriteBytes(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf8');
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

function writeJsonAtomicSync(path: string, data: unknown): void {
  atomicWriteBytes(path, `${JSON.stringify(data, null, 2)}\n`);
}

function tolerantRules(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((r): r is string => typeof r === 'string') : [];
}

function tolerantIdentity(v: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!isPlainMapping(v)) return out;
  for (const [person, facts] of Object.entries(v)) {
    if (Array.isArray(facts)) out[person] = facts.filter((f): f is string => typeof f === 'string');
  }
  return out;
}

/** Strict read of an exported snapshot FILE for the `fromFile` verbatim arm —
 *  must parse + carry version:1; member-level malformation is repaired by the
 *  tolerant normalizers (the artifact shape, not the source yaml, governs). */
function strictSnapshotFile(raw: string, path: string): SharedAllowlistSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid shared-allowlist snapshot at ${path}: ${(err as Error).message}`);
  }
  if (!isPlainMapping(parsed) || parsed['version'] !== 1) {
    throw new Error(`invalid shared-allowlist snapshot at ${path}: expected {version:1, ...}`);
  }
  return {
    version: 1,
    synced_at: typeof parsed['synced_at'] === 'string' ? parsed['synced_at'] : '',
    source: typeof parsed['source'] === 'string' ? parsed['source'] : '',
    identity: tolerantIdentity(parsed['identity']),
    rules: tolerantRules(parsed['rules']),
  };
}

/**
 * Tolerant read of the synced artifact — absent file, unreadable/corrupt JSON,
 * a non-object doc, or `version !== 1` → null. Never throws (prompt-render
 * hot path). Member-level malformation is dropped field-by-field.
 */
export function readSyncedAllowlist(home: string = paHome()): SharedAllowlistSnapshot | null {
  const path = syncedAllowlistPath(home);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger.warn(MODULE, 'synced allowlist artifact is corrupt JSON — treating as absent', { path, error: String(err) });
    return null;
  }
  if (!isPlainMapping(parsed) || parsed['version'] !== 1) {
    logger.warn(MODULE, 'synced allowlist artifact has a bad shape/version — treating as absent', { path });
    return null;
  }
  return {
    version: 1,
    synced_at: typeof parsed['synced_at'] === 'string' ? parsed['synced_at'] : '',
    source: typeof parsed['source'] === 'string' ? parsed['source'] : 'unknown',
    identity: tolerantIdentity(parsed['identity']),
    rules: tolerantRules(parsed['rules']),
  };
}

function snapshotFromHome(fromHome: string): SharedAllowlistSnapshot {
  const source = readSharedAllowlistSource(join(fromHome, 'shared-allowlist.yaml'));
  const sourceLabel =
    readProfileBlockSync(join(fromHome, 'config.yaml'))?.name ?? basename(fromHome);
  return buildAllowlistSnapshot(source, { sourceLabel });
}

function resultFor(written: string, snap: Pick<SharedAllowlistSnapshot, 'rules' | 'identity'>): { written: string; rules: number; identity: number } {
  return { written, rules: snap.rules.length, identity: Object.keys(snap.identity).length };
}

/**
 * The ONE writer across the wall — explicit sync only.
 * - `fromFile`: strict-read a previously-EXPORTED snapshot (parse + version:1)
 *   and copy it VERBATIM to `<toHome>/shared-allowlist.json` — the original
 *   `synced_at`/`source` survive because provenance is the point.
 * - else: strict-read `<fromHome ?? paHome()>/shared-allowlist.yaml`, build the
 *   snapshot (`source` = the home's `profile.name`, else the home basename),
 *   atomic tmp+rename write to `<toHome>/shared-allowlist.json`.
 * - `exportOut` diverts the write to that path instead of toHome.
 * - Refuses `toHome === fromHome` resolved-equal when writing into toHome —
 *   a home never syncs onto itself.
 * The source home is never written (one-way wall).
 */
export async function syncSharedAllowlist(opts: {
  toHome: string;                      // consumer profile's PA_HOME (absolute)
  fromHome?: string;                   // source home — default paHome()
  fromFile?: string;                   // a previously-exported snapshot file — verbatim copy arm
  exportOut?: string;                  // when set, write snapshot HERE instead of toHome
}): Promise<{ written: string; rules: number; identity: number }> {
  const fromHome = opts.fromHome ?? paHome();
  const target = opts.exportOut ?? syncedAllowlistPath(opts.toHome);
  // toHome anywhere INSIDE the source home is also refused (deep-recheck
  // F-G): the artifact would land inside the source tree — a one-way breach.
  // The fromFile arm is exempt: it copies an exported snapshot verbatim and
  // no home participates (fromHome is irrelevant there — the M10 runbook
  // shape runs with PA_HOME === toHome).
  if (opts.exportOut === undefined && opts.fromFile === undefined && pathContainsOrEqual(fromHome, opts.toHome)) {
    throw new Error('cannot sync a home onto itself');
  }
  if (opts.fromFile !== undefined) {
    const raw = readFileSync(opts.fromFile, 'utf8');
    const snap = strictSnapshotFile(raw, opts.fromFile);
    atomicWriteBytes(resolve(target), raw);
    return resultFor(resolve(target), snap);
  }
  const snap = snapshotFromHome(fromHome);
  writeJsonAtomicSync(resolve(target), snap);
  return resultFor(resolve(target), snap);
}

/**
 * The cross-machine transfer arm (the Mac import path in the runbook): the
 * same build as a sync, written to `out`. Accepts `exportOut` too — the
 * WP-02 commands/profile.ts lazy-import call shape passes that name.
 */
export async function exportSharedAllowlist(opts: {
  out?: string;
  exportOut?: string;
  fromHome?: string;
}): Promise<{ written: string; rules: number; identity: number }> {
  const out = opts.out ?? opts.exportOut;
  if (!out) {
    throw new Error('exportSharedAllowlist requires an out path');
  }
  const snap = snapshotFromHome(opts.fromHome ?? paHome());
  writeJsonAtomicSync(resolve(out), snap);
  return resultFor(resolve(out), snap);
}

/** Render caps: 20 rendered candidate lines, 2500 chars cumulative — the same
 *  loop-shape as `renderStandingRulesSection` (each candidate counts as its
 *  length + 1 for the joining newline). */
const MAX_LINES = 20;
const MAX_CHARS = 2500;
const IDENTITY_HEADER = '### Identity';

/**
 * The attributed `## Shared context` prompt section — fail-open: absent or
 * corrupt artifact → `''`, and NEVER throws (it rides the composed
 * standingRulesSectionFor on every prompt). Rules render first, then
 * `### Identity` + facts; a `[person]` prefix appears only when the artifact
 * carries more than one person key. Overflow tails with
 * `(+N more — pa profile sync-allowlist refreshes)`. Returns '' when nothing
 * rendered (an artifact with zero renderable items buys no section).
 */
export function renderSharedAllowlistSection(home: string = paHome()): string {
  try {
    const snap = readSyncedAllowlist(home);
    if (snap === null) return '';

    const persons = Object.keys(snap.identity);
    const multiPerson = persons.length > 1;
    const candidates: { line: string; item: boolean }[] = [];
    for (const rule of snap.rules) {
      candidates.push({ line: `- ${rule}`, item: true });
    }
    const factCount = persons.reduce((n, p) => n + snap.identity[p].length, 0);
    if (factCount > 0) {
      candidates.push({ line: IDENTITY_HEADER, item: false });
      for (const person of persons) {
        for (const fact of snap.identity[person]) {
          candidates.push({ line: `- ${multiPerson ? `[${person}] ` : ''}${fact}`, item: true });
        }
      }
    }

    const lines: string[] = [];
    let charTotal = 0;
    for (const c of candidates) {
      if (lines.length >= MAX_LINES) break;
      const candidateLen = charTotal + c.line.length + 1;
      if (candidateLen > MAX_CHARS) break;
      lines.push(c.line);
      charTotal = candidateLen;
    }
    // A trailing '### Identity' header with no facts under it renders nothing —
    // drop it (it can only be last).
    if (lines.length > 0 && lines[lines.length - 1] === IDENTITY_HEADER) {
      lines.pop();
    }
    const itemTotal = snap.rules.length + factCount;
    const includedItems = lines.filter((l) => l !== IDENTITY_HEADER).length;
    if (includedItems === 0) return '';
    const overflow = itemTotal - includedItems;
    return (
      `\n## Shared context (from ${snap.source}, synced ${snap.synced_at})\n` +
      `Preferences and identity shared across profiles. Obey them exactly.\n` +
      `${lines.join('\n')}` +
      `${overflow > 0 ? `\n(+${overflow} more — pa profile sync-allowlist refreshes)` : ''}\n`
    );
  } catch {
    return '';
  }
}
