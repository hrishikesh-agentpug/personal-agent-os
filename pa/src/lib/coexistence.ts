import { createHash, randomBytes } from 'crypto';
import { copyFile, mkdir, readFile, rmdir, stat, unlink, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { paHome } from '../paths.js';
import { writeFileAtomic } from './atomic-write.js';

/**
 * Coexistence engine (Wave C / WP-C2, spec plans/2026-09-17-public-install-package-WAVE-C-SPEC.md).
 *
 * Registry-and-restore coexistence for every CLI pa touches: before any
 * in-place edit of a user's CLI config, the whole pre-edit file is snapshotted
 * under ~/.pa/coexistence-snapshots/ and one registry row is appended to
 * ~/.pa/coexistence-registry.json, so every edit is byte-reversible via
 * `pa coexistence restore <id>` (and visible via `pa doctor` / `pa coexistence list`).
 *
 * D2 hard rule: PA NEVER overwrites an existing key in a user's config.
 * `applyAdditive` throws KeyCollisionError on any existing-key collision and
 * writes nothing in that case — the caller routes to the ask flow (WP-C3).
 *
 * Config format note: JSON is the native format; a .jsonc surface (opencode)
 * is parsed tolerantly (comments + trailing commas stripped) and rewritten as
 * plain JSON. Restoration is always byte-identical because restore copies the
 * snapshot bytes back verbatim.
 */

export type CoexistenceCli = 'claude' | 'codex' | 'opencode' | 'devin';

/** How the entry was written. `registry-restore` = an in-place JSON-key edit
 *  with a byte snapshot; `created-file` = a NEW file PA owns inside a user CLI
 *  surface (0-byte absence snapshot; verify-install skips it — PA rewrites
 *  its content by design, phase-5a integrations WP-C §4.9). */
export type CoexistenceMode = 'registry-restore' | 'created-file';

export interface CoexistenceEntry {
  id: string;
  cli: CoexistenceCli;
  /** Absolute path of the touched config file. */
  surface: string;
  mode: CoexistenceMode;
  /** Path under ~/.pa/coexistence-snapshots/ holding the pre-edit bytes.
   *  A 0-byte snapshot marks a surface that did not exist pre-edit; restoring
   *  such an entry removes the surface file (absence restore). */
  snapshot: string;
  addedKeys: string[];
  /** Array-append mode: for each added key whose value was an array, the
   *  length of the pre-existing array at that key (0 when the key was absent).
   *  Absent on rows that appended nothing. Restore remains the byte-exact
   *  snapshot copy — this records what "truncate back" means. */
  priorArrayLength?: Record<string, number>;
  timestamp: string;
}

export class KeyCollisionError extends Error {
  readonly surface: string;
  readonly keys: string[];
  constructor(surface: string, keys: string[]) {
    super(
      `refusing to overwrite existing key(s) ${keys.map((k) => JSON.stringify(k)).join(', ')} in ${surface}` +
        ' — PA never overwrites a user-configured key; route to the ask flow (pa coexistence list / restore)',
    );
    this.name = 'KeyCollisionError';
    this.surface = surface;
    this.keys = keys;
  }
}

export function coexistenceRegistryPath(): string {
  return join(paHome(), 'coexistence-registry.json');
}

export function coexistenceSnapshotsDir(): string {
  return join(paHome(), 'coexistence-snapshots');
}

function sanitizeSurface(surface: string): string {
  return surface.replace(/[^A-Za-z0-9._-]/g, '-');
}

function hash12(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 12);
}

/** Registry row id: `<cli>-<surface>-<keyhash>` per the spec schema. */
function entryId(cli: CoexistenceCli, surface: string, addedKeys: string[]): string {
  return `${cli}-${sanitizeSurface(surface)}-${hash12(addedKeys.join(','))}`;
}

/** Minimal JSONC tolerance: strip // and /* *\/ comments and trailing commas
 *  so an opencode-style surface parses; output is rewritten as plain JSON. */
function parseConfig(raw: string): Record<string, unknown> {
  const noComments = raw
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const noTrailing = noComments.replace(/,(\s*[}\]])/g, '$1');
  const parsed: unknown = JSON.parse(noTrailing.trim().length === 0 ? '{}' : noTrailing);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`config surface is not a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/** Dotted-path get: returns {present, value}. A key whose value is undefined
 *  counts as absent (JSON has no undefined; present means the key EXISTS). */
function getKey(obj: Record<string, unknown>, dotted: string): { present: boolean; value: unknown } {
  let node: unknown = obj;
  for (const part of dotted.split('.')) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return { present: false, value: undefined };
    if (!(part in (node as Record<string, unknown>))) return { present: false, value: undefined };
    node = (node as Record<string, unknown>)[part];
    if (node === undefined) return { present: false, value: undefined };
  }
  return { present: true, value: node };
}

/** Dotted-path set, creating intermediate objects as needed. */
function setKey(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const parts = dotted.split('.');
  let node: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = node[parts[i]];
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      node[parts[i]] = {};
    }
    node = node[parts[i]] as Record<string, unknown>;
  }
  node[parts[parts.length - 1] as string] = value;
}

export interface AdditiveEntry {
  /** Dotted key path into the config object, e.g. "mcpServers.pa-mcp". */
  key: string;
  value: unknown;
}

export interface ApplyResult {
  added: string[];
  collided: string[];
}

/**
 * Snapshot a config surface's pre-edit bytes into the snapshots dir.
 * A surface that does not exist is snapshotted as a 0-byte marker file.
 * Returns the snapshot file path.
 */
export async function snapshotConfig(surface: string, rowId?: string): Promise<string> {
  const dir = coexistenceSnapshotsDir();
  await mkdir(dir, { recursive: true });
  // Per-apply name (row id + random suffix) so a second apply on the same
  // surface never overwrites an earlier row's pre-apply bytes. No rowId =
  // the legacy per-surface name (kept for direct callers and old registry rows,
  // whose `snapshot` field already holds the full path).
  const name = rowId ? `${sanitizeSurface(rowId)}-${randomBytes(4).toString('hex')}.snap` : `${sanitizeSurface(surface)}.snap`;
  const snapshotPath = join(dir, name);
  if (existsSync(surface)) {
    await copyFile(surface, snapshotPath);
  } else {
    await writeFile(snapshotPath, '', 'utf8');
  }
  return snapshotPath;
}

/** Read the registry; a missing registry is an empty list. */
export async function list(): Promise<CoexistenceEntry[]> {
  try {
    const raw = await readFile(coexistenceRegistryPath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const entries = (parsed as { entries?: unknown })?.entries;
    return Array.isArray(entries) ? (entries as CoexistenceEntry[]) : [];
  } catch {
    return [];
  }
}

async function writeRegistry(entries: CoexistenceEntry[]): Promise<void> {
  await writeFileAtomic(coexistenceRegistryPath(), JSON.stringify({ entries }, null, 2) + '\n');
}

/**
 * Apply additive entries to a config surface, with the never-overwrite rule
 * enforced mechanically: snapshot the pre-edit bytes FIRST, then throw
 * KeyCollisionError (writing nothing) if ANY entry key already exists in the
 * config. On success every entry lands as a NEW key beside existing content,
 * one registry row is appended, and the added keys are returned.
 *
 * `cli` labels the registry row; `surface` is the absolute config path.
 */
export async function applyAdditive(
  cli: CoexistenceCli,
  surface: string,
  entries: AdditiveEntry[],
): Promise<ApplyResult> {
  const raw = existsSync(surface) ? await readFile(surface, 'utf8') : '';
  const parsed = parseConfig(raw);

  // Collision pre-check BEFORE any mutation: one existing key fails the whole
  // apply (all-or-nothing), so a partial write can never split the entries.
  // Array-append mode: an entry whose value is an array APPENDS to an existing
  // ARRAY at that key (shapes never mix — a map at the key, or a map value onto
  // an array, still collides; D2 unchanged).
  const collided: string[] = [];
  for (const e of entries) {
    const hit = getKey(parsed, e.key);
    if (!hit.present) continue;
    if (Array.isArray(e.value) && Array.isArray(hit.value)) continue;
    collided.push(e.key);
  }
  if (collided.length > 0) throw new KeyCollisionError(surface, collided);

  // Snapshot precedes the byte write (D2: every in-place edit is preceded by
  // a snapshot row so the edit is byte-reversible).
  const snapshot = await snapshotConfig(surface, entryId(cli, surface, entries.map((e) => e.key)));
  const addedKeys: string[] = [];
  const priorArrayLength: Record<string, number> = {};
  for (const e of entries) {
    if (Array.isArray(e.value)) {
      const hit = getKey(parsed, e.key);
      const prior = hit.present ? (hit.value as unknown[]) : [];
      priorArrayLength[e.key] = prior.length;
      setKey(parsed, e.key, [...prior, ...e.value]);
    } else {
      setKey(parsed, e.key, e.value);
    }
    addedKeys.push(e.key);
  }
  await writeFileAtomic(surface, JSON.stringify(parsed, null, 2) + '\n');

  const entry: CoexistenceEntry = {
    id: entryId(cli, surface, addedKeys),
    cli,
    surface,
    mode: 'registry-restore',
    snapshot,
    addedKeys,
    ...(Object.keys(priorArrayLength).length > 0 ? { priorArrayLength } : {}),
    timestamp: new Date().toISOString(),
  };
  const existing = await list();
  await writeRegistry([...existing, entry]);
  return { added: addedKeys, collided: [] };
}

/**
 * Restore a registry entry's surface to its pre-edit bytes and verify the
 * result byte-identically (sha256 of the live file vs the snapshot; a 0-byte
 * snapshot requires the surface file to be absent again). The registry row is
 * removed after a successful restore (the change is undone; nothing PA wrote
 * remains applied). Returns the byte-identical verdict; a `false` verdict is
 * a failed restore, not a success.
 */
export async function restore(id: string): Promise<{ surface: string; byteIdentical: boolean }> {
  const entries = await list();
  // Two rows may share an id (the same keys array-appended twice; each has its
  // own snapshot). Restore the NEWEST row — LIFO undo. The oldest row's
  // snapshot predates both appends, so restoring it first reverts both and
  // strands a newer snapshot whose replay would re-apply a removed append
  // (deep-recheck 2026-10-30 pass 2, P1-7).
  const entry = entries.slice().reverse().find((e) => e.id === id);
  if (!entry) throw new Error(`no coexistence registry entry with id ${JSON.stringify(id)}`);
  const snapshotBytes = await readFile(entry.snapshot);
  const empty = snapshotBytes.length === 0;
  let byteIdentical = false;
  if (empty) {
    // Absence restore: the surface did not exist pre-edit.
    if (existsSync(entry.surface)) await unlink(entry.surface);
    byteIdentical = !existsSync(entry.surface);
  } else {
    // Snapshot bytes are decoded utf8 for the atomic write — every config
    // surface here is JSON/JSONC text; the byte-identical check still compares
    // the RAW re-read bytes against the raw snapshot bytes.
    await writeFileAtomic(entry.surface, snapshotBytes.toString('utf8'));
    const live = await readFile(entry.surface);
    byteIdentical = live.equals(snapshotBytes);
  }
  if (byteIdentical) {
    // Remove only the restored row (two rows may share an id when the same keys
    // are array-appended twice; each has its own snapshot).
    await writeRegistry(entries.filter((e) => e !== entry));
  }
  if (byteIdentical && empty && entry.mode === 'created-file') {
    // A created-file restore leaves the surface absent again — remove its
    // now-empty parent stub directory too (ignore ENOTEMPTY/ENOENT: a user
    // file beside ours, or an already-gone directory, is fine).
    await rmdir(dirname(entry.surface)).catch(() => {});
  }
  return { surface: entry.surface, byteIdentical };
}

/** Summary shape `pa doctor` reports (never the raw snapshot paths). */
export interface CoexistenceEntrySummary {
  id: string;
  cli: CoexistenceCli;
  surface: string;
  addedKeys: string[];
  timestamp: string;
}

export function summarize(entries: CoexistenceEntry[]): CoexistenceEntrySummary[] {
  return entries.map(({ id, cli, surface, addedKeys, timestamp }) => ({
    id,
    cli,
    surface,
    addedKeys,
    timestamp,
  }));
}

/** Doctor arm: PA-touched entries per the registry. Degrades to [] on any
 *  read failure — a probe failure never fails the doctor report. */
export async function listForDoctor(): Promise<CoexistenceEntrySummary[]> {
  try {
    return summarize(await list());
  } catch {
    return [];
  }
}

/** Stat helper used by tests and callers that want snapshot liveness. */
export async function snapshotExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

// ---- Created-file mode (phase-5a integrations WP-C, spec §4.9) ----

export class FileCollisionError extends Error {
  readonly surface: string;
  constructor(surface: string) {
    super(`refusing to create ${surface}: a file already exists there — PA never overwrites a user file`);
    this.name = 'FileCollisionError';
    this.surface = surface;
  }
}

/** Create a NEW file PA owns inside a user's CLI surface, registered so it is
 *  reversible. Throws FileCollisionError when the path exists (writes
 *  nothing). Snapshot = the 0-byte absence marker; row id =
 *  entryId(cli, surface, ['<created-file>']); an existing row with the same
 *  id is replaced, never duplicated. */
export async function createRegisteredFile(
  cli: CoexistenceCli,
  surface: string,
  content: string,
): Promise<CoexistenceEntry> {
  if (existsSync(surface)) throw new FileCollisionError(surface);
  await mkdir(dirname(surface), { recursive: true });
  // The surface does not exist here, so snapshotConfig writes the 0-byte
  // absence marker — restoring this row removes the file again.
  const snapshot = await snapshotConfig(surface, entryId(cli, surface, ['<created-file>']));
  await writeFileAtomic(surface, content);
  const entry: CoexistenceEntry = {
    id: entryId(cli, surface, ['<created-file>']),
    cli,
    surface,
    mode: 'created-file',
    snapshot,
    addedKeys: [],
    timestamp: new Date().toISOString(),
  };
  const existing = await list();
  // Same id ⇒ same cli+surface+mode: a re-create after a restore replaces the
  // stale row instead of duplicating it.
  await writeRegistry([...existing.filter((e) => e.id !== entry.id), entry]);
  return entry;
}

/** Undo a created file: restore(id) of its created-file row (unlink + remove
 *  the parent dir when empty). With no row but an existing file, unlink it and
 *  remove the empty parent. Returns true when something was removed. */
export async function removeRegisteredFile(surface: string): Promise<boolean> {
  const entries = await list();
  const row = entries.find((e) => e.mode === 'created-file' && e.surface === surface);
  if (row) {
    const existed = existsSync(surface);
    // restore() unlinks, removes the empty parent dir and spends the row.
    const result = await restore(row.id);
    return existed && result.byteIdentical;
  }
  if (existsSync(surface)) {
    await unlink(surface);
    await rmdir(dirname(surface)).catch(() => {});
    return true;
  }
  return false;
}
