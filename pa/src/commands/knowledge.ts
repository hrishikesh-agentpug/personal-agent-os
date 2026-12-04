/**
 * `pa knowledge ask|apply|status` — operator-approved shared notes and
 * member-note moves (account-isolation W3 WP-13, SPEC §3.11; rulings
 * X32/X46, S13/S14/S18).
 *
 * A proposal pass writes a manifest into `spaces/proposals/` (never this
 * tool): `{ version: 1, kind: 'common' | 'member-move', createdAt, items }`
 * where each item carries the exact `sourceExcerpt` (from a notes-vault
 * file), the `keepText` that replaces it, the `moveText` that lands in the
 * target, a `plain` one-liner, and the `target`. Validation refuses the
 * WHOLE manifest on the first path-rule violation.
 *
 *   ask    — opens ceil(N/8) decision cards (≤8 form steps each, §3.11's
 *            exact option bytes) and records the card refs in a sidecar
 *            next to the manifest (`<manifest>.asks.json`). The publisher's
 *            asks store is never touched (S13). A re-ask while asks are
 *            open is refused.
 *   apply  — for each answered item: common moves replace the excerpt and
 *            append `moveText` to the KB target (exactly-once excerpt
 *            check, X32); a `share` decision is recorded for the resulting
 *            section ONLY when the section is wholly operator-approved
 *            (new heading, or the prior section hash already had a share —
 *            X46: the card showed only `moveText`, so a combined section
 *            waits for the publisher's own card). member moves write ONLY
 *            into that member's space dir, whose ledger row must be role
 *            `member` (S18: a real readonly ledger read, deliberately NOT
 *            the fail-closed `voiceInboxTenantRole`, whose `member` default
 *            on an unreadable ledger would let a move through). Keep/leave
 *            answers record `keep-private` for the synthetic section hash
 *            (common) or change nothing (member). The tool never commits.
 *   status — prints open asks and the last publish manifest.
 *
 * Card transport rides `DecisionCardDeps` (the decision-card.ts seam); all
 * store writes hold the S14 proper-lockfile store lock via
 * `mutateLockedStore`. Member CLI access is refused upstream by the allowlist of
 * `member-cli-gate` (knowledge is not on it) before this module ever runs.
 */
import { mkdirSync } from 'fs';
import { readFile } from 'fs/promises';
import { dirname, join, resolve as resolvePath, sep } from 'path';
import { loadSecrets } from '../secrets.js';
import { writeFileAtomic } from '../lib/atomic-write.js';
import { COMMON_MARKER, effectiveDecision, mutateLockedStore, readApprovals, recordDecisions, sectionHash } from '../lib/knowledge-approvals.js';
import { approvalAsksPath, commonSpaceDir, memberSpaceDir } from '../lib/knowledge-spaces.js';
import {
  completeDecisionTask,
  openDecisionCard,
  readDecisionAnswer,
  type DecisionCardDeps,
  type DecisionFormStep,
} from '../lib/decision-card.js';
import { openSqliteDb } from '../lib/sqlite-driver.js';
import { voiceInboxLedgerPath } from '../lib/voice-inbox-ledger.js';
import { readVoiceInboxRoutingFileConfig } from '../lib/voice-inbox-routing-config.js';

// ---------------------------------------------------------------------------
// Pinned card/store vocabulary (SPEC §3.11)
// ---------------------------------------------------------------------------

const SKILL = 'knowledge';
const MAX_STEPS = 8;
const TITLE_CLIP = 60;
const COMMON_CARD_TITLE = 'Share with the family?';
const MOVE_CARD_TITLE = 'Move these notes?';
const CARD_PROMPT = 'Choose for each note.';
const APPLY_SHORT = 'Applied your choices.';
const SHARE_LABEL = 'Share with everyone';
const SHARE_NOTE = 'Family accounts can read it';
const KEEP_LABEL = 'Keep private';
const KEEP_NOTE = 'Only you can read it';
const MOVE_LABEL = 'Move to their notes';
const MOVE_NOTE = 'Only that account can read it afterwards';
const LEAVE_LABEL = 'Leave in mine';
const LEAVE_NOTE = 'It stays in your notes only';
/** The per-step question the form renders. §3.11 pins no bytes for it (the
 *  answer matching is by option LABEL, never by this text); these reuse the
 *  landed publisher vocabulary's voice for the same option pairs. */
const COMMON_DECIDE = 'Share this exact text with every family account?';
const MOVE_DECIDE = 'Move this note into that account’s own notes?';

/** `target.file` (both kinds): a single `.md` file name, no separators. */
const TARGET_FILE_RE = /^[^/\\]+\.md$/;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface KnowledgeManifestItem {
  id: string;
  /** Relative to the notes vault root, `/` separators. */
  sourceFile: string;
  sourceExcerpt: string;
  keepText: string;
  moveText: string;
  target: { tenantId?: string; file: string; heading?: string };
  plain: string;
}

export interface KnowledgeManifest {
  version: 1;
  kind: 'common' | 'member-move';
  createdAt: string;
  items: KnowledgeManifestItem[];
}

export interface ManifestAskItem {
  stepId: string;
  /** The manifest item's id. */
  id: string;
  applied: boolean;
  skipped: boolean;
  skipReason: string | null;
}

export interface ManifestAsk {
  requestId: string;
  taskId: string;
  /** From the OpenDecisionCardResult — read/complete need it and the tool
   *  reads no ledger for this. */
  tenantId: string;
  completed: boolean;
  items: ManifestAskItem[];
}

export interface ManifestAsksStore {
  version: 1;
  asks: ManifestAsk[];
}

export interface KnowledgeCommandDeps {
  /** Passed unchanged to openDecisionCard, readDecisionAnswer and
   *  completeDecisionTask. */
  cardDeps?: DecisionCardDeps;
}

/** A whole-manifest refusal (the first violation's message). */
class RefusalError extends Error {}

// ---------------------------------------------------------------------------
// Roots
// ---------------------------------------------------------------------------

/** The notes vault root: PA_NOTES_ROOT (env, then secrets.env), else
 *  dirname(dirname(PA_KB_SOURCES_PATH)) (env, then secrets) — the order the
 *  tenant-read guard's `_notes_roots` uses. Null ⇒ refused. */
async function resolveNotesRoot(): Promise<string | null> {
  const envNotes = (process.env.PA_NOTES_ROOT ?? '').trim();
  if (envNotes !== '') return envNotes;
  const secNotes = (await loadSecrets(['PA_NOTES_ROOT'])).PA_NOTES_ROOT;
  if (secNotes && secNotes.trim() !== '') return secNotes;
  const envKb = (process.env.PA_KB_SOURCES_PATH ?? '').trim();
  if (envKb !== '') return parentOfParent(envKb);
  const secKb = (await loadSecrets(['PA_KB_SOURCES_PATH'])).PA_KB_SOURCES_PATH;
  if (secKb && secKb.trim() !== '') return parentOfParent(secKb);
  return null;
}

function parentOfParent(p: string): string | null {
  const d = dirname(dirname(p));
  return d === '' || d === '.' ? null : d;
}

/** The KB folder (knowledge-publish's own resolution): dirname of
 *  PA_KB_SOURCES_PATH (env, then secrets.env). Null ⇒ refused. */
async function resolveKbDir(): Promise<string | null> {
  const env = process.env.PA_KB_SOURCES_PATH;
  if (env && env.trim() !== '') return dirname(env);
  const sec = (await loadSecrets(['PA_KB_SOURCES_PATH'])).PA_KB_SOURCES_PATH;
  return sec && sec.trim() !== '' ? dirname(sec) : null;
}

// ---------------------------------------------------------------------------
// Manifest validation (whole-manifest refusals, first violation printed)
// ---------------------------------------------------------------------------

function validateSourceFileRel(sourceFile: string, root: string): string | null {
  if (sourceFile === '') return 'sourceFile is empty';
  if (sourceFile.includes('\\')) return `sourceFile must use / separators: ${sourceFile}`;
  if (/^[A-Za-z]:/.test(sourceFile)) return `sourceFile must not name a drive: ${sourceFile}`;
  if (sourceFile.startsWith('/')) return `sourceFile must be relative to the notes vault root: ${sourceFile}`;
  const segments = sourceFile.split('/');
  if (segments.some((s) => s === '' || s === '.')) return `sourceFile has an empty or "." segment: ${sourceFile}`;
  if (segments.includes('..')) return `sourceFile must not contain a .. segment: ${sourceFile}`;
  const rootAbs = resolvePath(root);
  const full = resolvePath(rootAbs, ...segments);
  if (full !== rootAbs && !full.startsWith(rootAbs + sep)) {
    return `sourceFile resolves outside the notes vault root: ${sourceFile}`;
  }
  return null;
}

/** The S18 member-row check: EXACTLY `openSqliteDb(voiceInboxLedgerPath(),
 *  { readonly: true, fileMustExist: true })` + the role query, refusing
 *  unless the row exists with role EXACTLY `member`. Deliberately NOT
 *  `voiceInboxTenantRole`, whose fail-closed `member` on an unreadable
 *  ledger would let a move through. */
function checkMemberLedgerRow(tenantId: string, where: string): void {
  let db;
  try {
    db = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
  } catch (err) {
    throw new RefusalError(
      `${where}: the voice-inbox ledger is unreadable, refusing the member move (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  try {
    const row = db.prepare('SELECT role FROM tenants WHERE tenant_id = ?').get(tenantId) as { role?: unknown } | undefined;
    if (!row) throw new RefusalError(`${where}: tenant ${tenantId} has no ledger row, refusing the member move`);
    if (row.role !== 'member') throw new RefusalError(`${where}: tenant ${tenantId} is not role member, refusing the member move`);
  } finally {
    try {
      db.close();
    } catch {
      // already closed — the refusal above is what reaches the caller
    }
  }
}

async function validateManifest(v: unknown): Promise<KnowledgeManifest> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new RefusalError('manifest must be a JSON object');
  const m = v as Record<string, unknown>;
  if (m.version !== 1) throw new RefusalError('manifest version must be 1');
  if (m.kind !== 'common' && m.kind !== 'member-move') throw new RefusalError('manifest kind must be "common" or "member-move"');
  if (typeof m.createdAt !== 'string' || m.createdAt === '') throw new RefusalError('manifest createdAt must be a non-empty string');
  if (!Array.isArray(m.items) || m.items.length === 0) throw new RefusalError('manifest items must be a non-empty array');
  const kind: 'common' | 'member-move' = m.kind;
  const items: KnowledgeManifestItem[] = [];
  for (let i = 0; i < m.items.length; i++) {
    const raw = m.items[i];
    const where = `manifest items[${i}]`;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new RefusalError(`${where} must be an object`);
    const it = raw as Record<string, unknown>;
    for (const key of ['id', 'sourceFile', 'sourceExcerpt', 'keepText', 'moveText', 'plain']) {
      if (typeof it[key] !== 'string') throw new RefusalError(`${where}.${key} must be a string`);
    }
    if ((it.id as string) === '') throw new RefusalError(`${where}.id must be a non-empty string`);
    if ((it.sourceExcerpt as string) === '') throw new RefusalError(`${where}.sourceExcerpt must be a non-empty string`);
    if ((it.moveText as string) === '') throw new RefusalError(`${where}.moveText must be a non-empty string`);
    if ((it.plain as string) === '') throw new RefusalError(`${where}.plain must be a non-empty string`);
    const target = it.target;
    if (typeof target !== 'object' || target === null || Array.isArray(target)) throw new RefusalError(`${where}.target must be an object`);
    const t = target as Record<string, unknown>;
    if (typeof t.file !== 'string' || !TARGET_FILE_RE.test(t.file)) {
      throw new RefusalError(`${where}.target.file must match ^[^/\\\\]+\\.md$ (a single .md file name), got: ${String(t.file)}`);
    }
    if (kind === 'common') {
      if (typeof t.heading !== 'string') throw new RefusalError(`${where}.target.heading must be a string for common items`);
      items.push({
        id: it.id as string,
        sourceFile: it.sourceFile as string,
        sourceExcerpt: it.sourceExcerpt as string,
        keepText: it.keepText as string,
        moveText: it.moveText as string,
        plain: it.plain as string,
        target: { file: t.file, heading: t.heading },
      });
    } else {
      if (typeof t.tenantId !== 'string' || t.tenantId === '') {
        throw new RefusalError(`${where}.target.tenantId must be a non-empty string for member-move items`);
      }
      const dir = memberSpaceDir(t.tenantId);
      if (dir === null) {
        throw new RefusalError(`${where}.target.tenantId is not a member space id (t-<digits>): ${t.tenantId}`);
      }
      checkMemberLedgerRow(t.tenantId, `${where}.target.tenantId`);
      items.push({
        id: it.id as string,
        sourceFile: it.sourceFile as string,
        sourceExcerpt: it.sourceExcerpt as string,
        keepText: it.keepText as string,
        moveText: it.moveText as string,
        plain: it.plain as string,
        target: { tenantId: t.tenantId, file: t.file },
      });
    }
  }
  const notesRoot = await resolveNotesRoot();
  if (notesRoot === null) {
    throw new RefusalError('the notes vault root could not be resolved (PA_NOTES_ROOT or PA_KB_SOURCES_PATH, env or secrets.env)');
  }
  for (let i = 0; i < items.length; i++) {
    const err = validateSourceFileRel(items[i].sourceFile, notesRoot);
    if (err) throw new RefusalError(`manifest items[${i}]: ${err}`);
  }
  if (kind === 'common' && (await resolveKbDir()) === null) {
    throw new RefusalError('the KB folder could not be resolved (PA_KB_SOURCES_PATH) — common targets land there');
  }
  return { version: 1, kind, createdAt: m.createdAt, items };
}

async function loadManifest(path: string): Promise<KnowledgeManifest> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new RefusalError(`manifest unreadable: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RefusalError(`manifest is not valid JSON: ${path}`);
  }
  return validateManifest(parsed);
}

// ---------------------------------------------------------------------------
// The sidecar (<manifest>.asks.json)
// ---------------------------------------------------------------------------

function sidecarPath(manifestPath: string): string {
  return `${manifestPath}.asks.json`;
}

const ASKS_SKELETON = `${JSON.stringify({ version: 1, asks: [] }, null, 2)}\n`;

function parseAsksStore(raw: string): ManifestAsksStore {
  try {
    const v = JSON.parse(raw) as { version?: unknown; asks?: unknown };
    if (v.version !== 1 || !Array.isArray(v.asks)) return { version: 1, asks: [] };
    return { version: 1, asks: v.asks as ManifestAsk[] };
  } catch {
    return { version: 1, asks: [] };
  }
}

type SidecarRead = { ok: true; store: ManifestAsksStore } | { ok: false; missing: boolean };

async function readSidecar(path: string): Promise<SidecarRead> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return { ok: false, missing: true };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) &&
      (parsed as { version?: unknown }).version === 1 &&
      Array.isArray((parsed as { asks?: unknown }).asks)
    ) {
      return { ok: true, store: parsed as ManifestAsksStore };
    }
  } catch {
    // parse failure — corrupt below
  }
  return { ok: false, missing: false };
}

async function persistAsks(path: string, store: ManifestAsksStore): Promise<void> {
  await mutateLockedStore<void>(
    path,
    'knowledge-manifest-asks',
    ASKS_SKELETON,
    async () => ({ value: undefined, next: `${JSON.stringify(store, null, 2)}\n` }),
  );
}

// ---------------------------------------------------------------------------
// Section helpers (mirror scanSharedSources' slicing exactly)
// ---------------------------------------------------------------------------

/** The raw section text for `heading` (heading line through the line before
 *  the next `## ` heading or EOF), or null when absent — the SAME slicing
 *  scanSharedSources uses, so a hash computed here is the hash the
 *  publisher scans. */
function extractSection(text: string, heading: string): string | null {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('## ') && lines[i].slice(3).trim() === heading) {
      let end = lines.length;
      for (let k = i + 1; k < lines.length; k++) {
        if (lines[k].startsWith('## ')) {
          end = k;
          break;
        }
      }
      return lines.slice(i, end).join('\n');
    }
  }
  return null;
}

/** Append `moveText` at the end of the `heading` section (the section ends
 *  at the next `## ` heading or EOF). Caller guarantees the section exists.
 *  The file's trailing final newline is preserved. */
function appendIntoSection(text: string, heading: string, moveText: string): string {
  const hadFinalNewline = text.endsWith('\n');
  const lines = text.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.startsWith('## ') && l.slice(3).trim() === heading);
  let end = lines.length;
  for (let k = idx + 1; k < lines.length; k++) {
    if (lines[k].startsWith('## ')) {
      end = k;
      break;
    }
  }
  const head = lines.slice(0, end);
  const tail = lines.slice(end);
  while (head.length > 0 && head[head.length - 1].trim() === '') head.pop();
  head.push('', ...moveText.split('\n'));
  if (tail.length > 0) head.push('');
  let joined = [...head, ...tail].join('\n');
  if (hadFinalNewline && !joined.endsWith('\n')) joined += '\n';
  return joined;
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') return 0;
  let count = 0;
  let pos = haystack.indexOf(needle);
  while (pos !== -1) {
    count += 1;
    pos = haystack.indexOf(needle, pos + needle.length);
  }
  return count;
}

// ---------------------------------------------------------------------------
// ask
// ---------------------------------------------------------------------------

function stepTitleFor(item: KnowledgeManifestItem, kind: 'common' | 'member-move'): string {
  const heading = kind === 'common' ? (item.target.heading ?? '') : '';
  const base = heading !== '' ? heading : item.id;
  return base.length > TITLE_CLIP ? base.slice(0, TITLE_CLIP) : base;
}

async function runAsk(manifestPath: string, deps: KnowledgeCommandDeps): Promise<number> {
  const manifest = await loadManifest(manifestPath);
  const scPath = sidecarPath(manifestPath);
  const existing = await readSidecar(scPath);
  if (!existing.ok && !existing.missing) {
    console.error(`knowledge ask: the asks sidecar is unreadable (${scPath}) — refusing rather than guessing`);
    return 1;
  }
  if (existing.ok && existing.store.asks.some((a) => !a.completed)) {
    console.error(
      `knowledge ask: ${manifestPath} already has open asks — answer and apply them first (re-asking is refused while asks are open)`,
    );
    return 1;
  }
  const isMove = manifest.kind === 'member-move';
  const cardTitle = isMove ? MOVE_CARD_TITLE : COMMON_CARD_TITLE;
  const options = isMove
    ? [
        { label: MOVE_LABEL, note: MOVE_NOTE },
        { label: LEAVE_LABEL, note: LEAVE_NOTE },
      ]
    : [
        { label: SHARE_LABEL, note: SHARE_NOTE },
        { label: KEEP_LABEL, note: KEEP_NOTE },
      ];
  const preselected = isMove ? LEAVE_LABEL : KEEP_LABEL;
  const decide = isMove ? MOVE_DECIDE : COMMON_DECIDE;

  const opened: ManifestAsk[] = [];
  const cardCount = Math.ceil(manifest.items.length / MAX_STEPS);
  for (let c = 0; c < cardCount; c++) {
    const slice = manifest.items.slice(c * MAX_STEPS, (c + 1) * MAX_STEPS);
    const steps: DecisionFormStep[] = slice.map((item, i) => ({
      id: `s${i + 1}`,
      title: stepTitleFor(item, manifest.kind),
      decide,
      options,
      preselected,
    }));
    const body =
      slice
        .map((item) => {
          const dest = isMove ? `${item.target.tenantId}/${item.target.file}` : `${item.target.file} › ${item.target.heading ?? ''}`;
          return `### ${item.id} — ${item.sourceFile} → ${dest}\n\n${item.plain}\n\n${item.moveText}`;
        })
        .join('\n\n');
    const res = await openDecisionCard(
      {
        skill: SKILL,
        title: cardTitle,
        body,
        short: `${slice.length} note(s) wait for your choice.`,
        // §3.10 card shape: home topic = the operator's inbox key — CONFIG
        // (voice_inbox.inbox_topic), default '0_0' (C26; S7's twin set).
        homeTopic: readVoiceInboxRoutingFileConfig().inboxTopic ?? '0_0',
        requestText: cardTitle,
        ask: { prompt: CARD_PROMPT, steps },
      },
      deps.cardDeps,
    );
    if (!res.ok || !res.requestId || !res.taskId || typeof res.tenantId !== 'string') {
      console.error(
        `knowledge ask: the decision card for items ${slice[0].id}..${slice[slice.length - 1].id} could not be opened ` +
          `(${res.reason ?? 'card-failed'}) — nothing recorded; answer no partially opened card`,
      );
      return 1;
    }
    opened.push({
      requestId: res.requestId,
      taskId: res.taskId,
      tenantId: res.tenantId,
      completed: false,
      items: slice.map((item, i) => ({ stepId: `s${i + 1}`, id: item.id, applied: false, skipped: false, skipReason: null })),
    });
  }
  const scPathForWrite = scPath;
  await mutateLockedStore<void>(
    scPathForWrite,
    'knowledge-manifest-asks',
    ASKS_SKELETON,
    async (raw) => {
      const store = parseAsksStore(raw);
      store.asks.push(...opened);
      return { value: undefined, next: `${JSON.stringify(store, null, 2)}\n` };
    },
  );
  for (let c = 0; c < opened.length; c++) {
    console.log(`opened card ${c + 1}/${opened.length}: ${opened[c].items.length} item(s) — ${cardTitle}`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

type MoveOutcome = { ok: true; dest: string } | { ok: false; reason: 'excerpt-not-found' | 'excerpt-ambiguous' };

/** Read the source file and check the excerpt occurs EXACTLY once (X32). */
async function checkExcerptOnce(
  notesRoot: string,
  item: KnowledgeManifestItem,
): Promise<{ ok: true; text: string } | { ok: false; reason: 'excerpt-not-found' | 'excerpt-ambiguous' }> {
  const srcPath = join(notesRoot, ...item.sourceFile.split('/'));
  let text: string;
  try {
    text = await readFile(srcPath, 'utf8');
  } catch {
    return { ok: false, reason: 'excerpt-not-found' };
  }
  const occurrences = countOccurrences(text, item.sourceExcerpt);
  if (occurrences === 0) return { ok: false, reason: 'excerpt-not-found' };
  if (occurrences > 1) return { ok: false, reason: 'excerpt-ambiguous' };
  return { ok: true, text };
}

async function applyCommonMove(
  item: KnowledgeManifestItem,
  kbDir: string,
  notesRoot: string,
  requestId: string,
): Promise<MoveOutcome> {
  const excerpt = await checkExcerptOnce(notesRoot, item);
  if (!excerpt.ok) return excerpt;
  const srcPath = join(notesRoot, ...item.sourceFile.split('/'));
  await writeFileAtomic(srcPath, excerpt.text.replace(item.sourceExcerpt, item.keepText));

  const heading = item.target.heading ?? '';
  const targetPath = join(kbDir, item.target.file);
  let priorText: string | null = null;
  try {
    priorText = await readFile(targetPath, 'utf8');
  } catch {
    priorText = null;
  }
  const priorSection = priorText !== null ? extractSection(priorText, heading) : null;
  const headingExisted = priorSection !== null;
  // X46 pre-check, BEFORE the append: did the prior section's exact text
  // already have a share decision?
  let priorShare = false;
  if (headingExisted) {
    const approvals = await readApprovals();
    priorShare = effectiveDecision(approvals.store, item.target.file, heading, sectionHash(priorSection)) === 'share';
  }
  let next: string;
  if (priorText === null) {
    const stem = item.target.file.replace(/\.md$/, '');
    const title = stem.startsWith('Common - ') ? stem.slice('Common - '.length) : stem;
    next = `# Common — ${title}\n${COMMON_MARKER}\n## ${heading}\n\n${item.moveText}\n`;
  } else if (!headingExisted) {
    let base = priorText;
    if (base !== '' && !base.endsWith('\n')) base += '\n';
    next = base + `## ${heading}\n\n${item.moveText}\n`;
  } else {
    next = appendIntoSection(priorText, heading, item.moveText);
  }
  await writeFileAtomic(targetPath, next);
  const resultingRaw = extractSection(next, heading);
  if (resultingRaw === null) {
    // unreachable — the append above created or extended exactly this section
    throw new Error(`internal: section ${heading} missing after append in ${item.target.file}`);
  }
  if (!headingExisted || priorShare) {
    await recordDecisions([
      { file: item.target.file, heading, sha256: sectionHash(resultingRaw), decision: 'share', requestId },
    ]);
  }
  return { ok: true, dest: targetPath };
}

async function applyMemberMove(
  item: KnowledgeManifestItem,
  notesRoot: string,
): Promise<MoveOutcome> {
  const excerpt = await checkExcerptOnce(notesRoot, item);
  if (!excerpt.ok) return excerpt;
  const tenantId = item.target.tenantId as string;
  const dir = memberSpaceDir(tenantId);
  if (dir === null) return { ok: false, reason: 'excerpt-not-found' }; // unreachable — validation refused this shape
  const srcPath = join(notesRoot, ...item.sourceFile.split('/'));
  await writeFileAtomic(srcPath, excerpt.text.replace(item.sourceExcerpt, item.keepText));
  mkdirSync(dir, { recursive: true });
  const targetPath = join(dir, item.target.file);
  let priorText: string | null = null;
  try {
    priorText = await readFile(targetPath, 'utf8');
  } catch {
    priorText = null;
  }
  let next: string;
  if (priorText === null) {
    next = `# ${item.target.file.replace(/\.md$/, '')}\n\n${item.moveText}\n`;
  } else {
    const base = priorText !== '' && !priorText.endsWith('\n') ? `${priorText}\n` : priorText;
    next = `${base}${item.moveText}\n`;
  }
  await writeFileAtomic(targetPath, next);
  return { ok: true, dest: targetPath };
}

async function runApply(manifestPath: string, deps: KnowledgeCommandDeps): Promise<number> {
  const manifest = await loadManifest(manifestPath);
  const scPath = sidecarPath(manifestPath);
  const sidecar = await readSidecar(scPath);
  if (!sidecar.ok) {
    console.error(
      sidecar.missing
        ? `knowledge apply: no asks recorded for ${manifestPath} — run \`pa knowledge ask\` first`
        : `knowledge apply: the asks sidecar is unreadable (${scPath}) — refusing rather than guessing`,
    );
    return 1;
  }
  const store = sidecar.store;
  const notesRoot = await resolveNotesRoot();
  if (notesRoot === null) throw new RefusalError('the notes vault root could not be resolved (PA_NOTES_ROOT or PA_KB_SOURCES_PATH, env or secrets.env)');
  let kbDir: string | null = null;
  if (manifest.kind === 'common') {
    kbDir = await resolveKbDir();
    if (kbDir === null) throw new RefusalError('the KB folder could not be resolved (PA_KB_SOURCES_PATH) — common targets land there');
  }

  // Answers: one read per recorded card; form answers are the pwa's
  // { steps: { <stepId>: <label> } } JSON (the same body collectAnswers
  // parses). Unparseable or pending asks contribute nothing.
  const answers = new Map<string, string>();
  for (const ask of store.asks) {
    const answer = await readDecisionAnswer(
      { tenantId: ask.tenantId, taskId: ask.taskId, requestId: ask.requestId },
      deps.cardDeps,
    );
    if (answer.status !== 'answered') continue;
    let steps: unknown;
    try {
      const parsed: unknown = JSON.parse(answer.value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        steps = (parsed as { steps?: unknown }).steps;
      }
    } catch {
      continue;
    }
    if (!steps || typeof steps !== 'object' || Array.isArray(steps)) continue;
    for (const [stepId, label] of Object.entries(steps as Record<string, unknown>)) {
      if (typeof label === 'string') answers.set(`${ask.requestId}|${stepId}`, label);
    }
  }

  const moveLabel = manifest.kind === 'member-move' ? MOVE_LABEL : SHARE_LABEL;
  const keepLabel = manifest.kind === 'member-move' ? LEAVE_LABEL : KEEP_LABEL;

  for (const ask of store.asks) {
    for (const askItem of ask.items) {
      if (askItem.applied || askItem.skipped) continue;
      const item = manifest.items.find((m) => m.id === askItem.id);
      if (!item) {
        askItem.skipped = true;
        askItem.skipReason = 'not in manifest';
        console.log(`[skipped] ${askItem.id} (not in manifest)`);
        await persistAsks(scPath, store);
        continue;
      }
      const label = answers.get(`${ask.requestId}|${askItem.stepId}`) ?? null;
      if (label === null || (label !== moveLabel && label !== keepLabel)) continue;
      if (label === moveLabel) {
        const outcome =
          manifest.kind === 'common'
            ? await applyCommonMove(item, kbDir as string, notesRoot, ask.requestId)
            : await applyMemberMove(item, notesRoot);
        if (!outcome.ok) {
          askItem.skipped = true;
          askItem.skipReason = outcome.reason;
          console.log(`[skipped] ${item.id} (${outcome.reason})`);
        } else {
          askItem.applied = true;
          askItem.skipReason = null;
          console.log(`[applied] ${item.id} → ${outcome.dest}`);
        }
      } else {
        // keep (common) records keep-private for the section the text WOULD
        // have formed; leave (member-move) changes nothing.
        if (manifest.kind === 'common') {
          const heading = item.target.heading ?? '';
          await recordDecisions([
            {
              file: item.target.file,
              heading,
              sha256: sectionHash(`## ${heading}\n\n${item.moveText}`),
              decision: 'keep-private',
              requestId: ask.requestId,
            },
          ]);
        }
        askItem.applied = true;
        askItem.skipReason = null;
        console.log(`[kept] ${item.id} (${keepLabel})`);
      }
      await persistAsks(scPath, store);
    }
    // Once every item of the card is applied or skipped, complete it (S13).
    const allDone = ask.items.length > 0 && ask.items.every((i) => i.applied || i.skipped);
    if (allDone && !ask.completed) {
      const appliedN = ask.items.filter((i) => i.applied).length;
      const skippedN = ask.items.filter((i) => i.skipped).length;
      const ok = await completeDecisionTask(
        { tenantId: ask.tenantId, taskId: ask.taskId },
        `${appliedN} applied, ${skippedN} skipped`,
        APPLY_SHORT,
        deps.cardDeps,
      );
      if (!ok) {
        console.error(`knowledge apply: the decision task ${ask.taskId} could not be completed — the marks are kept, re-run apply`);
        return 1;
      }
      ask.completed = true;
      await persistAsks(scPath, store);
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

async function runStatus(manifestPath: string | null): Promise<number> {
  const lines: string[] = [];
  if (manifestPath !== null) {
    const sidecar = await readSidecar(sidecarPath(manifestPath));
    const open = sidecar.ok ? sidecar.store.asks.filter((a) => !a.completed) : [];
    lines.push(`manifest ${manifestPath}: ${open.length} open ask card(s)`);
    for (const ask of open) {
      const applied = ask.items.filter((i) => i.applied).length;
      const skipped = ask.items.filter((i) => i.skipped).length;
      lines.push(`  open ${ask.requestId} task=${ask.taskId} items=${ask.items.length} applied=${applied} skipped=${skipped}`);
    }
  }
  let publisherOpen: Array<{ requestId?: unknown }> = [];
  try {
    const parsed: unknown = JSON.parse(await readFile(approvalAsksPath(), 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { open?: unknown }).open)) {
      publisherOpen = (parsed as { open: Array<{ requestId?: unknown }> }).open;
    }
  } catch {
    // no asks store — the publisher has no open cards
  }
  lines.push(`publisher open asks: ${publisherOpen.length}`);
  for (const ask of publisherOpen) {
    if (typeof ask.requestId === 'string') lines.push(`  open ${ask.requestId}`);
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(join(commonSpaceDir(), 'MANIFEST.json'), 'utf8'));
    const mf = parsed as { publishedAt?: unknown; files?: unknown };
    lines.push(`last publish: ${typeof mf.publishedAt === 'string' ? mf.publishedAt : '(unknown time)'}`);
    if (Array.isArray(mf.files)) {
      for (const f of mf.files) lines.push(`  ${JSON.stringify(f)}`);
    }
  } catch {
    lines.push('last publish: (none)');
  }
  console.log(lines.join('\n'));
  return 0;
}

// ---------------------------------------------------------------------------
// Command entry
// ---------------------------------------------------------------------------

/**
 * `pa knowledge ask|apply|status [--manifest <path>]`. Exit 0 success,
 * 1 refusal/failure, 2 usage.
 */
export async function knowledgeCommand(args: string[], deps: KnowledgeCommandDeps = {}): Promise<number> {
  const sub = args[0];
  const manifestIdx = args.indexOf('--manifest');
  const manifestArg = manifestIdx !== -1 ? args[manifestIdx + 1] : undefined;
  if (sub === 'status') return runStatus(typeof manifestArg === 'string' && manifestArg !== '' ? manifestArg : null);
  if (sub !== 'ask' && sub !== 'apply') {
    console.error('Usage: pa knowledge ask|apply|status --manifest <path>');
    return 2;
  }
  if (typeof manifestArg !== 'string' || manifestArg === '') {
    console.error(`Usage: pa knowledge ${sub} --manifest <path>`);
    return 2;
  }
  try {
    return sub === 'ask' ? await runAsk(manifestArg, deps) : await runApply(manifestArg, deps);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof RefusalError) {
      console.error(`knowledge ${sub}: ${msg}`);
      return 1;
    }
    // an unexpected runtime failure — loud, with the stack the error carries
    console.error(`knowledge ${sub}: ${msg}${err instanceof Error && err.stack ? `\n${err.stack}` : ''}`);
    return 1;
  }
}
