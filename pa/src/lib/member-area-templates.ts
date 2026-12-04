/**
 * Member topic-area templates (account-isolation W1, WP-7 — SPEC §3.9.3).
 *
 * The 16 `kind:"standing"` rows of examples/topics-template.json double as
 * the runtime templates each member account's topic areas instantiate from:
 * ONE source of truth for the standing taxonomy, read at mint time by
 * ensureMemberAreas (conversation-mint.ts) and pinned by tests/E2E straight
 * off the same file.
 *
 * Reader only — never writes. Any read/parse failure of the templates file
 * reads as [] (the caller — ensureMemberAreas — throws on an empty list)
 * so a broken/absent file cannot crash a request path here.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { walkUpToRepoRoot } from './git-root.js';

export interface MemberAreaTemplate {
  templateId: string;
  name: string;
  description: string;
  rank: number;
}

/** The repo's examples/topics-template.json, rooted at the CALLING MODULE's
 *  repo root (never process.cwd() — the same doctrine git-root.ts encodes).
 *  The sync repo-root-from-module helper here is walkUpToRepoRoot — the
 *  established helper's own sync fallback; repoRootFromModule itself is
 *  async and cannot default a sync signature. */
export function memberAreaTemplatesPath(
  repoRoot: string = walkUpToRepoRoot(dirname(__filename)),
): string {
  return join(repoRoot, 'examples', 'topics-template.json');
}

/** The standing rows as member-area templates: `kind === 'standing'` with a
 *  string `seed_id` (→ templateId) and a string `name`; description is a
 *  string description else ''; sorted by numeric rank ascending (health
 *  first; today 16 rows). Any read/parse failure ⇒ []. Never throws. */
export function loadMemberAreaTemplates(path: string = memberAreaTemplatesPath()): MemberAreaTemplate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return [];
  }
  const topics = (parsed as { topics?: unknown } | null)?.topics;
  if (!Array.isArray(topics)) return [];
  const out: MemberAreaTemplate[] = [];
  for (const row of topics) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    if (r.kind !== 'standing' || typeof r.seed_id !== 'string' || typeof r.name !== 'string') continue;
    out.push({
      templateId: r.seed_id,
      name: r.name,
      description: typeof r.description === 'string' ? r.description : '',
      rank: typeof r.rank === 'number' && Number.isFinite(r.rank) ? r.rank : Number.POSITIVE_INFINITY,
    });
  }
  return out.sort((a, b) => a.rank - b.rank);
}
