/**
 * Knowledge-base reader for GET /api/v1/kb (vi-19787afc4b2e).
 *
 * Two fixed, machine-local sources — the server is the same machine, and NO
 * request input ever reaches a path here:
 *   - topics:  `<paHome()>/topic-brains/<id>/BRAIN.md` (one doc per topic
 *     brain; same layout recall.ts indexes);
 *   - domains: the Ecosystem KB directory — recall.ts's `PA_KB_SOURCES_PATH`
 *     knob when set (that value is a FILE; its directory is the KB); else
 *     read from <PA_HOME>/secrets.env; neither => no domain docs.
 *
 * The parser drops agent-facing chrome (HTML comments, blockquote lines, the
 * `Other topics:` / `Central brain:` footer lines) so the human-facing view
 * is human by construction. A missing root directory yields an empty list,
 * never an error; only unexpected read/parse failures propagate (the route
 * turns them into 500 `knowledge base unavailable`).
 *
 * `readTopicDocs` skips any topic brain whose comment carries
 * `folded-into=<id>` (a merged/retired topic) BEFORE the KB_TOPICS_MAX slice,
 * so a folded brain never consumes a cap slot. `parseKbDoc`'s title falls
 * back to the FIRST `# ` line anywhere in the doc (not just the preamble,
 * excluding that line from its section) when no preamble title exists,
 * before falling back to the caller's `titleFallback`.
 *
 * Test seam: `readKnowledgeBase(roots?)` takes optional roots, the same
 * pattern web-push-store.ts uses for its storage dir. Tests NEVER rely on
 * the defaults — they always pass fixture dirs.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { paHome } from './config.js';

export interface KbSection {
  heading: string;
  lines: string[];
}

export interface KbDoc {
  id: string;
  title: string;
  summary: string | null;
  /** The topic-brain comment's `consolidated=<iso>` value; null for domains. */
  consolidated: string | null;
  sections: KbSection[];
}

export interface KnowledgeBase {
  topics: KbDoc[];
  domains: KbDoc[];
}

export interface KbRoots {
  topicsDir: string;
  domainsDir: string;
  /** WP-11 (§3.7): `<PA_HOME>/spaces` — a member's domain view resolves the
   * common half and her own half under it. Optional; ''/undefined ⇒ both
   * halves are []. defaultKbRoots() resolves it via pa's knowledge-spaces
   * resolver (the lazy dist require, the kbSourcesFromSecrets pattern). */
  spacesRoot?: string;
}

const KB_FILE_MAX_BYTES = 256 * 1024; // larger files are skipped
const KB_SECTION_MAX_LINES = 200;
const KB_TOPICS_MAX = 60;
const KB_DOMAINS_MAX = 20;

const paRequire = createRequire(import.meta.url);

/**
 * The ONLY topic-brain dir names an operator KB view may include: the bare
 * operator grammar. Anything else (a `.t-<id>` member dir, any unknown
 * shape) is excluded — the fail-closed direction (WP-11 §3.7, decision 4 /
 * C20). Byte-copy of pa's knowledge-spaces OPERATOR_BRAIN_DIR_RE (vi does
 * not import pa regexes at module scope).
 */
const OPERATOR_BRAIN_DIR_RE = /^-?\d+_\d+$/;

/**
 * The pa knowledge-spaces resolver (WP-11 §3.7) — pa's ONE owner of the
 * spaces layout, loaded lazily from dist (the kbSourcesFromSecrets
 * pattern). Null when the build is missing; callers fail closed to [].
 */
function paSpaces():
  | {
      spacesRoot(home?: string): string;
      commonSpaceDir(root?: string): string;
      memberSpaceDir(tenantId: string, root?: string): string | null;
    }
  | null {
  try {
    return paRequire('../../../pa/dist/src/lib/knowledge-spaces.js') as {
      spacesRoot(home?: string): string;
      commonSpaceDir(root?: string): string;
      memberSpaceDir(tenantId: string, root?: string): string | null;
    };
  } catch {
    return null;
  }
}

/**
 * PA_KB_SOURCES_PATH from `<paHome()>/secrets.env`, parsed by pa's own
 * `parseSecretsEnv` (lazy `pa/dist` require, the settings-models precedent).
 * Only this one key is read; any failure (no build, no file, no key) => ''.
 */
function kbSourcesFromSecrets(): string {
  try {
    const mod = paRequire('../../../pa/dist/src/secrets.js') as {
      parseSecretsEnv(raw: string): Record<string, string>;
    };
    const raw = readFileSync(join(paHome(), 'secrets.env'), 'utf8');
    return mod.parseSecretsEnv(raw)['PA_KB_SOURCES_PATH'] || '';
  } catch {
    return '';
  }
}

export function defaultKbRoots(): KbRoots {
  // Domains ride recall.ts's C10 knob when set (PA_KB_SOURCES_PATH is a FILE;
  // its directory is the KB); unset => no domains.
  // Unset in the server's own env => the same key from <PA_HOME>/secrets.env
  // (the server process does not load secrets.env), via pa's parser.
  const env = process.env.PA_KB_SOURCES_PATH || kbSourcesFromSecrets();
  return {
    topicsDir: join(paHome(), 'topic-brains'),
    // No operator-path fallback: unconfigured => '' (existsSync('') is false,
    // so readDomainDocs yields an empty list — fail-open, never an error).
    domainsDir: env ? dirname(env) : '',
    // WP-11 (§3.7): the spaces root from pa's resolver; load failure => ''
    // (a member's common/own domain halves fail closed to []).
    spacesRoot: paSpaces()?.spacesRoot(paHome()) ?? '',
  };
}

/**
 * Parse one markdown doc. Title: first `# ` line in the preamble (before any
 * `## ` section); when the preamble carries none, the FIRST `# ` line
 * anywhere else in the doc (excluded from the section it would otherwise
 * land in); when neither exists, the caller's `titleFallback` (usually the
 * filename). Summary: first `> Summary: ` line; when absent, the FIRST
 * preamble line that survives the drop rules (domain files have no Summary
 * line but open with a one-line description). consolidated: the topic-brain
 * comment's `consolidated=<value>`. Sections split on `^## `; preamble
 * (before the first `## `) is otherwise dropped. Per section: blank lines
 * dropped, HTML comments / blockquotes / footer boilerplate dropped, ATX
 * heading markers stripped (`### Entry` keeps its text), non-empty lines
 * kept, capped at KB_SECTION_MAX_LINES. Sections left empty by the drops are
 * omitted; a doc with zero sections is kept (title + summary card).
 */
function parseKbDoc(id: string, raw: string, titleFallback: string): KbDoc {
  let title: string | null = null;
  let sectionFallbackTitle: string | null = null;
  let summary: string | null = null;
  let consolidated: string | null = null;
  const sections: KbSection[] = [];
  let current: KbSection | null = null;
  const preambleKept: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const heading = /^##\s+(.*)$/.exec(line);
    if (heading) {
      current = { heading: heading[1].trim(), lines: [] };
      sections.push(current);
      continue;
    }
    if (current === null) {
      if (!title && /^#\s+/.test(line)) title = line.replace(/^#\s+/, '').trim();
      if (!summary && /^>\s*Summary:\s?/.test(line)) {
        summary = line.replace(/^>\s*Summary:\s?/, '').trim();
      }
      const cons = /<!--\s*topic-brain:[^\n]*\bconsolidated=([^\s>]+)/.exec(line);
      if (cons) consolidated = cons[1];
      if (/^\s*<!--/.test(line)) continue;
      if (/^\s*>/.test(line)) continue;
      if (/^\s*(Other topics:|Central brain:)/.test(line)) continue;
      const preambleText = line.trim();
      if (preambleText !== '') preambleKept.push(preambleText);
      continue;
    }
    if (/^\s*<!--/.test(line)) continue;
    if (/^\s*>/.test(line)) continue;
    if (/^\s*(Other topics:|Central brain:)/.test(line)) continue;
    // No preamble title found yet: the first `# ` line anywhere else in the
    // doc becomes the title fallback, and is excluded from its section.
    if (!title && sectionFallbackTitle === null && /^#\s+/.test(line)) {
      sectionFallbackTitle = line.replace(/^#\s+/, '').trim();
      continue;
    }
    const text = line.trim();
    if (text === '') continue;
    current.lines.push(text.replace(/^#{1,6}\s+/, ''));
  }
  if (!summary && preambleKept.length > 0) summary = preambleKept[0];
  const kept: KbSection[] = [];
  for (const section of sections) {
    const lines = section.lines.slice(0, KB_SECTION_MAX_LINES);
    if (lines.length > 0) kept.push({ heading: section.heading, lines });
  }
  const resolvedTitle =
    title && title !== ''
      ? title
      : sectionFallbackTitle && sectionFallbackTitle !== ''
        ? sectionFallbackTitle
        : titleFallback;
  return {
    id,
    title: resolvedTitle,
    summary,
    consolidated,
    sections: kept,
  };
}

function readMdFiles(dir: string): Array<{ id: string; raw: string }> {
  if (!existsSync(dir)) return [];
  const out: Array<{ id: string; raw: string }> = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isFile()) continue;
    if (!/\.md$/i.test(entry.name)) continue;
    const file = join(dir, entry.name);
    if (statSync(file).size > KB_FILE_MAX_BYTES) continue;
    try {
      out.push({ id: entry.name.replace(/\.md$/i, ''), raw: readFileSync(file, 'utf8') });
    } catch {
      continue;
    }
  }
  return out;
}

function readTopicDocs(dir: string, keep?: (dirName: string) => boolean): KbDoc[] {
  if (!existsSync(dir)) return [];
  const docs: KbDoc[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory()) continue;
    // Viewer scoping runs BEFORE any read and before the cap slice, so a
    // foreign brain is never opened and never consumes a cap slot.
    if (keep !== undefined && !keep(entry.name)) continue;
    const file = join(dir, entry.name, 'BRAIN.md');
    if (!existsSync(file)) continue;
    if (statSync(file).size > KB_FILE_MAX_BYTES) continue;
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    // Merged/retired topics carry `folded-into=<id>` on the topic-brain
    // comment — skip them before the KB_TOPICS_MAX slice so they never
    // consume a cap slot.
    if (/<!--\s*topic-brain:[^\n]*\bfolded-into=[^\s>]+/.test(raw)) continue;
    docs.push(parseKbDoc(entry.name, raw, entry.name));
  }
  // consolidated DESC (newest first); missing-consolidated sorts LAST
  // (oldest). Lexicographic ISO comparison — brains emit one fixed offset,
  // so cross-offset skew is accepted (documented approximation).
  docs.sort((a, b) => {
    if (a.consolidated && b.consolidated && a.consolidated !== b.consolidated) {
      return a.consolidated < b.consolidated ? 1 : -1;
    }
    if (a.consolidated && !b.consolidated) return -1;
    if (!a.consolidated && b.consolidated) return 1;
    return a.title < b.title ? -1 : a.title > b.title ? 1 : a.id < b.id ? -1 : 1;
  });
  return docs.slice(0, KB_TOPICS_MAX);
}

function readDomainDocs(dir: string): KbDoc[] {
  const files = readMdFiles(dir);
  const docs = files.map((f) => parseKbDoc(f.id, f.raw, f.id));
  docs.sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : a.id < b.id ? -1 : 1));
  return docs.slice(0, KB_DOMAINS_MAX);
}

/** Read both KB groups. Missing root dirs yield empty lists, never a throw. */
export function readKnowledgeBase(roots?: KbRoots): KnowledgeBase {
  const r = roots ?? defaultKbRoots();
  return { topics: readTopicDocs(r.topicsDir), domains: readDomainDocs(r.domainsDir) };
}

/**
 * The KB a signed-in account may see (member-tenant isolation, 2026-11-23:
 * other accounts never reach each other's space or the operator's; WP-11
 * §3.7 grows the domain view).
 *
 * The operator's topic view carries ONLY the bare operator grammar — member
 * (`.t-<id>`) and unknown-shape dirs are excluded fail-closed, before any
 * read and before the cap slice (readTopicDocs applies `keep` first; C20).
 * With only operator-shaped dirs on disk the operator response is
 * byte-identical to `readKnowledgeBase(roots)`.
 *
 * Any other role (fail-closed: anything but an explicit 'operator') gets NO
 * Ecosystem KB file — those hold the operator's personal records — and only
 * HER OWN lane brains: dirs named exactly `<chat>_<thread>.<her tenant id>`
 * (the tenant-partitioned store key; an exact suffix match, never a
 * substring). Her domain view becomes the common space (`common/` ids) plus
 * her own member space (`own/` ids, "Your notes: …" titles) — never another
 * member's. spacesRoot ''/undefined, a malformed tenant id (null member
 * dir), or a missing resolver all fail closed to [].
 */
export function readKnowledgeBaseFor(
  roots: KbRoots | undefined,
  viewer: { role?: string | null; tenant_id: string }
): KnowledgeBase {
  const r = roots ?? defaultKbRoots();
  if (viewer.role === 'operator') {
    return {
      topics: readTopicDocs(r.topicsDir, (n) => OPERATOR_BRAIN_DIR_RE.test(n)),
      domains: readDomainDocs(r.domainsDir),
    };
  }
  const own = (id: string): boolean => {
    const m = /^-?\d+_\d+\.(t-[A-Za-z0-9_-]+)$/.exec(id);
    return m !== null && viewer.tenant_id !== '' && m[1] === viewer.tenant_id;
  };
  let domains: KbDoc[] = [];
  if (r.spacesRoot) {
    const res = paSpaces();
    if (res !== null) {
      const common = readDomainDocs(res.commonSpaceDir(r.spacesRoot)).map((d) => ({
        ...d,
        id: `common/${d.id}`,
      }));
      const memberDir = res.memberSpaceDir(viewer.tenant_id, r.spacesRoot);
      const ownDocs = memberDir !== null ? readDomainDocs(memberDir) : [];
      domains = [
        ...common,
        ...ownDocs.map((d) => ({ ...d, id: `own/${d.id}`, title: `Your notes: ${d.title}` })),
      ];
    }
  }
  return { topics: readTopicDocs(r.topicsDir, own), domains };
}
