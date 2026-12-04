/**
 * knowledge-approvals — shared-source scanning + the operator approvals store
 * (account-isolation W2 WP-12, SPEC §3.10; rulings S2/S4/S6/S13/S14).
 *
 * A shared source is a TOP-LEVEL `*.md` file in the Ecosystem KB folder whose
 * first 5 lines contain the exact line `<!-- pa-common: audience=everyone -->`
 * (the marker decides, not the name). Each `## ` heading starts one publishable
 * unit; text before the first `## ` heading is never published. A section is
 * identified by the sha256 of its normalized text (CRLF→LF, per-line trailing
 * whitespace stripped, trailing blank lines dropped) — the operator's share /
 * keep-private decision is bound to that EXACT text, so any edit re-asks.
 *
 * The approvals store (`spaces/approvals.json`, resolved by WP-2's
 * `knowledge-spaces.ts`) is written ONLY here, ONLY by `recordDecisions`,
 * ONLY from an answered operator form. Append-only under a proper-lockfile
 * store lock (S14, the kb-note.ts pattern); lookup is last-wins per
 * (file, heading, sha256) — `effectiveDecision`. A corrupt store is
 * quarantined (`approvals.json.corrupt-<YYYYMMDDHHmmss>`), the operator is
 * alerted once, and the caller publishes NOTHING that run — a corrupt store
 * is never overwritten in place and never read as "empty and continue".
 */
import { createHash, randomBytes } from 'crypto';
import { existsSync, readdirSync, readFileSync, renameSync, statSync } from 'fs';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import lockfile from 'proper-lockfile';
import { safeLockOptions } from './safe-lock.js';
import { writeFileAtomic } from './atomic-write.js';
import type { notifyUser } from './notify.js';
import { approvalsStorePath } from './knowledge-spaces.js';

// ---------------------------------------------------------------------------
// Shared sources
// ---------------------------------------------------------------------------

/** The exact line that marks a KB file as shared with every family account. */
export const COMMON_MARKER = '<!-- pa-common: audience=everyone -->';

export interface SharedSection {
  /** The KB file's basename, e.g. `Common - Family.md`. */
  file: string;
  /** The `## ` heading text (no `## ` prefix, trimmed). */
  heading: string;
  /** The section text (heading line through the line before the next `## `
   *  heading or EOF), normalized the same way sectionHash normalizes. */
  text: string;
  sha256: string;
  /** The file's `# ` heading minus a leading `Common — `, else the basename
   *  stem — the title a published copy is opened with. */
  title: string;
}

/** Normalize a section's text: CRLF→LF, per-line trailing whitespace
 *  stripped, trailing blank lines (and the final line terminator) dropped. */
function normalizeSectionText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n+$/, '');
}

/** The ONE section-hash function: sha256 hex of the normalized section text's
 *  UTF-8 bytes. A one-character change (even whitespace inside the section)
 *  yields a different hash, which is what re-asks the operator. */
export function sectionHash(text: string): string {
  return createHash('sha256').update(normalizeSectionText(text), 'utf8').digest('hex');
}

/** Title of a shared source: the `# ` heading minus a leading `Common — `,
 *  else the basename stem. */
function sourceTitle(basename: string, lines: string[]): string {
  const h1 = lines.find((line) => line.startsWith('# '));
  const raw = h1 ? h1.slice(2).trim() : basename.replace(/\.md$/, '');
  return raw.startsWith('Common — ') ? raw.slice('Common — '.length) : raw;
}

/** Scan a KB folder's top-level `*.md` files for shared-source sections.
 *  Never throws: an unreadable folder or file contributes nothing. Results
 *  come in KB file-name order, then section order — the order cards and
 *  published copies are built in. */
export function scanSharedSources(kbDir: string): SharedSection[] {
  let entries: string[];
  try {
    entries = readdirSync(kbDir);
  } catch {
    return [];
  }
  const out: SharedSection[] = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith('.md')) continue;
    let content: string;
    try {
      const full = join(kbDir, entry);
      if (!statSync(full).isFile()) continue;
      content = readFileSync(full, 'utf8');
    } catch {
      continue; // unreadable ⇒ operator-only for this run (fail-closed)
    }
    const lines = content.split(/\r?\n/);
    if (!lines.slice(0, 5).some((line) => line === COMMON_MARKER)) continue;
    const title = sourceTitle(entry, lines);
    const headingIdx: number[] = [];
    lines.forEach((line, i) => {
      if (line.startsWith('## ')) headingIdx.push(i);
    });
    for (let k = 0; k < headingIdx.length; k++) {
      const start = headingIdx[k];
      const end = k + 1 < headingIdx.length ? headingIdx[k + 1] : lines.length;
      const raw = lines.slice(start, end).join('\n');
      const heading = lines[start].slice(3).trim();
      out.push({ file: entry, heading, text: normalizeSectionText(raw), sha256: sectionHash(raw), title });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The approvals store
// ---------------------------------------------------------------------------

export type ApprovalDecisionValue = 'share' | 'keep-private';

export interface ApprovalDecision {
  file: string;
  heading: string;
  sha256: string;
  decision: ApprovalDecisionValue;
  decidedAt: string;
  /** The input request the decision came from, when it came from a card. */
  requestId: string | null;
  /** `s-<12 hex>` — the decision row's own id. */
  ref: string;
}

export interface ApprovalsStore {
  version: 1;
  decisions: ApprovalDecision[];
}

export interface ReadApprovalsResult {
  store: ApprovalsStore;
  /** Set when the on-disk store was corrupt: it was renamed aside (never
   *  overwritten in place), the operator alerted once, and an empty store
   *  returned so the caller publishes nothing that run. */
  corrupt: { renamedTo: string } | null;
}

export type NotifyFn = typeof notifyUser;

function isValidDecision(d: unknown): d is ApprovalDecision {
  if (typeof d !== 'object' || d === null) return false;
  const x = d as Record<string, unknown>;
  return (
    typeof x.file === 'string' && x.file.length > 0 &&
    typeof x.heading === 'string' &&
    typeof x.sha256 === 'string' && /^[0-9a-f]{64}$/.test(x.sha256) &&
    (x.decision === 'share' || x.decision === 'keep-private') &&
    typeof x.decidedAt === 'string' &&
    (x.requestId === null || typeof x.requestId === 'string') &&
    typeof x.ref === 'string'
  );
}

function isValidStore(v: unknown): v is ApprovalsStore {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as { version?: unknown; decisions?: unknown };
  if (s.version !== 1) return false;
  if (!Array.isArray(s.decisions)) return false;
  return s.decisions.every(isValidDecision);
}

function emptyStore(): ApprovalsStore {
  return { version: 1, decisions: [] };
}

function corruptStamp(d: Date): string {
  const p = (v: number) => String(v).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

/** Rename a corrupt store aside (never overwritten in place) and alert once. */
async function quarantineStore(path: string, notifyFn: NotifyFn | undefined): Promise<ReadApprovalsResult> {
  const now = Date.now();
  let renamedTo = `${path}.corrupt-${corruptStamp(new Date(now))}`;
  // Never overwrite an existing quarantine copy — step the stamp forward
  // (the shape stays approvals.json.corrupt-<YYYYMMDDHHmmss>).
  for (let i = 1; existsSync(renamedTo) && i < 60; i++) {
    renamedTo = `${path}.corrupt-${corruptStamp(new Date(now + i * 1000))}`;
  }
  try {
    renameSync(path, renamedTo);
  } catch {
    // The corrupt file stays in place — the caller's empty-store path still
    // publishes nothing, which is the fail-closed direction that matters.
  }
  if (notifyFn) {
    try {
      await notifyFn('Shared notes: approvals store set aside', renamedTo, {
        dedupKey: 'knowledge-approvals-corrupt',
        severity: 'error',
      });
    } catch {
      // a failed alert must not turn quarantine into a crash
    }
  }
  return { store: emptyStore(), corrupt: { renamedTo } };
}

/** Read the approvals store. Missing ⇒ empty. Corrupt (parse failure,
 *  `version !== 1`, wrong shape) ⇒ quarantine + ONE alert + empty store. */
export async function readApprovals(
  deps: { notifyFn?: NotifyFn } = {},
): Promise<ReadApprovalsResult> {
  const path = approvalsStorePath();
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return { store: emptyStore(), corrupt: null };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isValidStore(parsed)) return { store: parsed, corrupt: null };
  } catch {
    // parse failure — quarantine below
  }
  return quarantineStore(path, deps.notifyFn);
}

/**
 * The ONE locked read-modify-write helper for the WP-12 stores (S14, the
 * kb-note.ts pattern): create the skeleton exclusively if absent, take a
 * proper-lockfile lock, read, let `fn` transform, atomically write when
 * `next` is given, release in `finally`. `fn` runs INSIDE the lock — its
 * `raw` is the locked snapshot, its `next` the locked replacement.
 */
export async function mutateLockedStore<T>(
  path: string,
  lockName: string,
  skeleton: string,
  fn: (raw: string) => Promise<{ value: T; next?: string }>,
): Promise<T> {
  await mkdir(dirname(path), { recursive: true });
  // proper-lockfile needs an existing target to lock — create the skeleton
  // first, exclusively (`wx`): a concurrent creator either wins or sees
  // EEXIST; a plain write here would clobber a completed locked write.
  try {
    await readFile(path, 'utf8');
  } catch {
    try {
      await writeFile(path, skeleton, { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(path, safeLockOptions(lockName, { retries: 5 }));
    const raw = await readFile(path, 'utf8');
    const { value, next } = await fn(raw);
    if (next !== undefined) await writeFileAtomic(path, next);
    return value;
  } finally {
    if (release) await release();
  }
}

function newRef(): string {
  return `s-${randomBytes(6).toString('hex')}`;
}

/** Record operator decisions (append-only, under the S14 store lock). ONLY
 *  ever called with an answered operator form's mapping — never speculatively.
 *  Throws when the on-disk store is corrupt/invalid: decisions are never
 *  written over unreadable bytes (fail-closed), and the caller surfaces the
 *  failure through the maintenance ledger instead of guessing. */
export async function recordDecisions(
  entries: Array<{
    file: string;
    heading: string;
    sha256: string;
    decision: ApprovalDecisionValue;
    requestId?: string | null;
  }>,
): Promise<void> {
  if (entries.length === 0) return;
  const path = approvalsStorePath();
  await mutateLockedStore<void>(
    path,
    'knowledge-approvals',
    `${JSON.stringify(emptyStore(), null, 2)}\n`,
    async (raw) => {
      // One tick AFTER the locked read, BEFORE the write: with the lock this
      // is a serialized no-op; without a lock, two concurrent callers both
      // hold the same snapshot here and the second write would silently drop
      // the first — exactly the race the concurrent-calls test pins.
      await new Promise((resolve) => setImmediate(resolve));
      let store: ApprovalsStore;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isValidStore(parsed)) {
          throw new Error('approvals store unreadable (wrong shape) — not overwriting');
        }
        store = parsed;
      } catch (err) {
        if (err instanceof SyntaxError) {
          throw new Error('approvals store unreadable (parse failure) — not overwriting');
        }
        throw err;
      }
      const decidedAt = new Date().toISOString();
      for (const entry of entries) {
        store.decisions.push({
          file: entry.file,
          heading: entry.heading,
          sha256: entry.sha256,
          decision: entry.decision,
          decidedAt,
          requestId: entry.requestId ?? null,
          ref: newRef(),
        });
      }
      return { value: undefined, next: `${JSON.stringify(store, null, 2)}\n` };
    },
  );
}

/** The lookup rule: LAST decision wins per (file, heading, sha256). Any text
 *  change produces a fresh sha256 and therefore no decision — the operator is
 *  asked again. */
export function effectiveDecision(
  store: ApprovalsStore,
  file: string,
  heading: string,
  sha256: string,
): ApprovalDecisionValue | null {
  let found: ApprovalDecisionValue | null = null;
  for (const d of store.decisions) {
    if (d.file === file && d.heading === heading && d.sha256 === sha256) found = d.decision;
  }
  return found;
}
