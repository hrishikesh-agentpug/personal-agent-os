import { readFile, mkdir, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import lockfile from 'proper-lockfile';
import { formatIST } from '../ist.js';
import { safeLockOptions } from './safe-lock.js';
import { writeFileAtomic } from './atomic-write.js';
import { memberSpaceDir } from './knowledge-spaces.js';
import { loadSecretsSync } from '../secrets.js';

/**
 * kb-note (channel wave W2, 2026-09-26) — the pa-side home of the AI-101
 * Layer 2 same-turn write path into the Ecosystem KB's Sources.md (the
 * cross-topic system-of-record index — see that file's own header, and
 * bot-instructions.md's Grounding Sources rule), extracted verbatim from the
 * telegram bot's `kb-notes.ts` so the voice-inbox channel engine's pwa lanes
 * share the exact write path (bot `kb-notes.ts` becomes a re-export). Lets a
 * worker record a decision the moment it's made instead of waiting for the
 * nightly ecosystem-kb skill sweep. Deliberately narrow: only ever updates
 * or appends a domain section's "Recent" line — never touches any other KB
 * file, never deletes a section, never needs the git-snapshot safety net the
 * full skill run has (the nightly run reconciles/cleans this up regardless).
 *
 * Account-isolation wave W3 (WP-4, 2026-11-26): the write cycle moved verbatim
 * into `appendKbNoteTo(filePath, …)` so a member lane can land the same note
 * shape into HER OWN space (`appendMemberKbNote` →
 * `spaces/members/<tenantId>/Sources.md`) while the operator path
 * (`appendKbNote` → `PA_KB_SOURCES_PATH`) stays byte-identical.
 */

/** No hardcoded personal default (mirrors PA_BRIEFS_DIR's precedent in context.ts) —
 *  this is a personal knowledge-base path, not something a public framework clone
 *  should ship a default for. Unset means the feature is simply off.
 *
 *  The one resolution for note writes and for voice-inbox's KB reads: the
 *  process env wins, else the same key in `<PA_HOME>/secrets.env`, because a
 *  long-running server does not load that file into its env. Only this key
 *  leaves the parsed file. */
export function kbSourcesPath(): string | undefined {
  return process.env.PA_KB_SOURCES_PATH || loadSecretsSync()['PA_KB_SOURCES_PATH'] || undefined;
}

const DOMAIN_MAX = 100;
const NOTE_MAX = 300;

export interface KbNoteResult {
  content: string;
  matchedExisting: boolean;
}

/**
 * Pure transform: apply a dated note to a domain section within Sources.md's
 * existing content. Updates an existing `## {domain}` section's "Recent" line
 * and "Last updated" date if found (case-insensitive match); otherwise
 * appends a new minimal LIVING section at the end. No I/O — callers do the
 * read/write so this is trivially unit-testable.
 */
export function applyKbNote(
  content: string,
  domain: string,
  note: string,
  now: Date
): KbNoteResult {
  const dateStr = now.toISOString().slice(0, 10);
  const timeStr = formatIST(now);
  const recentLine = `- **Recent**: ${note} (auto, ${timeStr})`;

  const headingRe = new RegExp(`^## ${escapeRegExp(domain)}\\s*$`, 'im');
  const headingMatch = headingRe.exec(content);

  if (!headingMatch) {
    const newSection = `\n## ${domain}\n\n<!-- LIVING SECTION -->\n\n*Last updated: ${dateStr}*\n\n${recentLine}\n\n---\n`;
    const separator = content.endsWith('\n') ? '' : '\n';
    return { content: content + separator + newSection, matchedExisting: false };
  }

  // Section body runs from the heading to the next `## ` heading or end of file.
  const sectionStart = headingMatch.index;
  const afterHeading = content.slice(sectionStart + headingMatch[0].length);
  const nextHeadingRel = /^## /m.exec(afterHeading);
  const sectionEnd = nextHeadingRel ? sectionStart + headingMatch[0].length + nextHeadingRel.index : content.length;

  let section = content.slice(sectionStart, sectionEnd);

  section = /^\*Last updated:.*\*$/m.test(section)
    ? section.replace(/^\*Last updated:.*\*$/m, `*Last updated: ${dateStr}*`)
    : section + `\n*Last updated: ${dateStr}*\n`;

  section = /^- \*\*Recent\*\*:.*$/m.test(section)
    ? section.replace(/^- \*\*Recent\*\*:.*$/m, recentLine)
    : section.replace(/\n---\s*$/, '') + `\n${recentLine}\n---\n`;

  return {
    content: content.slice(0, sectionStart) + section + content.slice(sectionEnd),
    matchedExisting: true,
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Validate + persist a kb_note action to an explicit Sources.md path. Never
 * throws — returns false on any failure (a KB-write hiccup must not break the
 * reply that carried it).
 *
 * D20 (2026-08-23): the read-modify-write is now guarded by a proper-lockfile
 * mutex plus an atomic tmp+rename write, closing the RMW race where two
 * same-turn kb_note actions from different topics could interleave and the
 * second writer's plain writeFile silently clobbered the first's note (same
 * defect class already fixed for rate-limits.ts under AI-045). proper-lockfile
 * needs an existing target to lock, so when the file is absent the default
 * skeleton is written first (atomically), then the lock/read/transform/write
 * sequence runs as normal. A lock that cannot be taken returns false — this
 * feature stays best-effort by contract.
 *
 * WP-4 (2026-11-26): this is the body `appendKbNote` used to carry verbatim;
 * both entry points below delegate here so the operator and member paths share
 * ONE write cycle (same validation, same skeleton, same lock, same atomic
 * write, same never-throws contract).
 */
export async function appendKbNoteTo(filePath: string, domain: string, note: string): Promise<boolean> {
  if (!domain || !note || domain.length > DOMAIN_MAX || note.length > NOTE_MAX) return false;

  try {
    await mkdir(dirname(filePath), { recursive: true });

    // proper-lockfile needs an existing target to lock — create the default
    // skeleton first when the file is absent, then lock/read/write. This
    // precondition step runs BEFORE the lock (unavoidable — you cannot lock a
    // file that doesn't exist yet), so it must be non-destructive: an
    // exclusive `wx` create either wins (file was truly absent) or fails with
    // EEXIST (someone else's skeleton — or, if this precondition step raced
    // against a full concurrent write cycle, someone else's already-written
    // note — is already there). A plain unconditional write here would
    // silently clobber a concurrent caller's already-completed, lock-protected
    // note write with a blank skeleton; `wx` cannot, because it never
    // overwrites.
    try {
      await readFile(filePath, 'utf8');
    } catch {
      try {
        await writeFile(filePath, '# Sources\n\nCross-topic system-of-record index.\n\n---\n', { flag: 'wx' });
      } catch (err: any) {
        if (err.code !== 'EEXIST') throw err;
      }
    }

    let release: (() => Promise<void>) | undefined;
    try {
      release = await lockfile.lock(filePath, safeLockOptions('kb-notes', { retries: 5 }));
      const existing = await readFile(filePath, 'utf8');
      const { content } = applyKbNote(existing, domain, note, new Date());
      await writeFileAtomic(filePath, content);
      return true;
    } finally {
      if (release) await release();
    }
  } catch {
    return false;
  }
}

/**
 * The operator path: append to the Ecosystem KB's Sources.md at
 * `kbSourcesPath()`. Behavior byte-identical to the pre-refactor function
 * (the body moved verbatim into appendKbNoteTo — pinned by the golden byte
 * test in kb-note-member.test.ts).
 */
export async function appendKbNote(domain: string, note: string): Promise<boolean> {
  const path = kbSourcesPath();
  if (!path) return false; // feature off — no PA_KB_SOURCES_PATH configured
  return appendKbNoteTo(path, domain, note);
}

/**
 * The member path (WP-4, account-isolation wave W3): a member lane's kb_note
 * lands in HER OWN space — `spaces/members/<tenantId>/Sources.md` — never the
 * operator's Ecosystem KB. A malformed tenant id (memberSpaceDir → null) is a
 * clean false before any filesystem touch.
 */
export async function appendMemberKbNote(tenantId: string, domain: string, note: string): Promise<boolean> {
  const dir = memberSpaceDir(tenantId);
  if (!dir) return false;
  return appendKbNoteTo(join(dir, 'Sources.md'), domain, note);
}
