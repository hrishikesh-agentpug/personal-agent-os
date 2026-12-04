/**
 * Topic registry reader (2026-09-17) — the ONE parser of
 * ~/.pa/telegram-topic-names.json. The bot's topic-names.ts builds its
 * TopicNameMap from parseTopicRegistryJson; pa's typed voice-inbox router
 * reads names and descriptions from readTopicRegistry. Accepts both registry
 * shapes: a bare string name (legacy) and {name, description?,
 * guide_message_id?, channel?, kind?, seed_id?, lineage?, tokens?, hidden?, area_id?,
 * merged_into?}.
 * Adding a registry field means adding it here. Never throws: a missing or
 * corrupt file reads as [].
 *
 * Channel wave W1 (2026-09-25): the optional `channel` field marks which
 * transport a conversation lane lives on ('telegram'|'pwa'); the five R1
 * fields (kind/seed_id/lineage/tokens/hidden) ride the same parse so no
 * second pass through this dropping parser can erase them.
 */
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { paHome } from '../paths.js';

export type ConversationChannel = 'telegram' | 'pwa';

export interface TopicRegistryEntry {
  chatId: string;
  threadId: number;
  /** `<chatId>_<threadId>` */
  key: string;
  name: string;
  description?: string;
  guideMessageId?: number;
  /** Transport the lane lives on; absent on entries written before the
   *  channel wave — resolveConversationChannel derives it from scope. */
  channel?: ConversationChannel;
  /** R1 fields (foundations binding): lane taxonomy + seeding metadata. */
  kind?: 'standing' | 'bucket' | 'ops';
  /** JSON `seed_id`. */
  seedId?: string;
  lineage?: { parent: string; splitAt: string };
  tokens?: string[];
  hidden?: boolean;
  /** Phase D (PLAN §2.9): the area this row realizes (JSON `area_id`).
   *  Absent ⇒ resolveAreaId derives it (seed_id, else the key). */
  areaId?: string;
  /** Lane librarian (libn SPEC §2.1, 2026-11-18): the merge target the
   *  librarian mapping pass stamped on a DEAD (hidden) row (JSON
   *  `merged_into`, arm 0 of the successor order). Never on a live row;
   *  the arm-0 gate validates target liveness at lookup time. */
  mergedInto?: string;
  /** Account-isolation W1 (WP-7, SPEC §3.9.2): the member account this row
   *  belongs to (JSON `tenant`). Written ONLY by ensureMemberAreas; absent
   *  ⇒ operator-owned. A present value that is not a non-empty string maps
   *  to the sentinel `'!invalid'` — owned by nobody, so every ownership
   *  check refuses it. Spread-omitted when absent (goldens stay exact). */
  tenant?: string;
  /** JSON `template_id` (WP-7): the standing template this member row
   *  instantiates. Non-empty strings only; spread-omitted otherwise. */
  templateId?: string;
  /** true = the legacy bare-string shape (no description, no guide id). */
  legacyString: boolean;
}

export function topicRegistryPath(): string {
  return join(paHome(), 'telegram-topic-names.json');
}

/** Fixed-taxonomy mint policy (phase 4, 2026-09-26). Default EVERYWHERE — an
 *  install that never ran setup-topics also defaults to 'fixed' (the
 *  zero-intervention mandate): under 'fixed' the runtime never mints standing
 *  areas, it files into the bucket and records an `area_proposed` event.
 *  User (`pa conversation mint`, `/branch`), system (`setup-topics`) and
 *  consolidation mints pass. */
export const DEFAULT_MINT_POLICY = 'fixed' as const;
export type MintPolicy = 'fixed' | 'open';
export type MintClass = 'runtime' | 'user' | 'system';

/**
 * Routing-candidates filter (phase 4, §4.9): ops rows and hidden rows are NOT
 * routing candidates; every other entry is (kind absent ⇒ standing ⇒
 * candidate; the bucket is always a candidate). C11 boundary: this filters
 * CANDIDATE surfaces only (the bridge-writer Topics segment, the taxonomy
 * matcher) — resolve_topic, resolveConversationChannel and the bot's keyed
 * lookups keep resolving hidden entries.
 */
export function isRouteCandidateEntry(e: TopicRegistryEntry): boolean {
  return e.kind !== 'ops' && e.hidden !== true;
}

// ---------------------------------------------------------------------------
// Member topic areas (account-isolation W1, WP-7 — SPEC §3.9.2)
// ---------------------------------------------------------------------------

/** Ownership of a registry row (WP-7 §3.9.2): no `tenant` ⇒ null
 *  (operator-owned); a non-empty string tenant ⇒ that tenant; anything
 *  else (the parser's `'!invalid'` sentinel) ⇒ `'!invalid'` — owned by
 *  nobody, so every ownership check refuses it. */
export function registryRowOwner(e: TopicRegistryEntry): string | null {
  return e.tenant ?? null;
}

/** The ` (t-<id>)` name suffix every member row carries (WP-7 §3.9): names
 *  carry it so no name matcher can cross accounts — validate_topic_name
 *  rejects any word starting with `(`, so no consolidation or mint path can
 *  ever DERIVE a member name. */
export const MEMBER_AREA_NAME_SUFFIX_RE: RegExp = / \(t-[A-Za-z0-9_-]+\)$/;

/** The member-visible name of a row: the ` (t-<tenant>)` suffix stripped. */
export function memberAreaDisplayName(e: TopicRegistryEntry): string {
  return e.name.replace(MEMBER_AREA_NAME_SUFFIX_RE, '');
}

/** The member's routing candidates (WP-7 §3.9.2): HER OWN chat-'0' rows in
 *  registry order, named by display name. hidden/kind are ignored — member
 *  rows are kind:'ops'+hidden (invisible to every pre-WP-7 reader and to
 *  isRouteCandidateEntry), and only this tenant-scoped reader may see them.
 *  Another tenant's rows and operator rows (no tenant) never appear. */
export function memberAreaCandidates(
  entries: readonly TopicRegistryEntry[],
  tenantId: string,
): Array<{ id: string; name: string; description?: string }> {
  const out: Array<{ id: string; name: string; description?: string }> = [];
  for (const e of entries) {
    if (e.chatId !== '0' || e.tenant !== tenantId) continue;
    out.push({
      id: e.key,
      name: memberAreaDisplayName(e),
      ...(e.description !== undefined ? { description: e.description } : {}),
    });
  }
  return out;
}

/** Ownership gate (WP-7 §3.9.2): the inbox key is open to any task owner;
 *  a key with no registry row is operator-only (taskOwner === null); a key
 *  with a row requires the row's owner to be exactly the task owner —
 *  `'!invalid'` rows therefore refuse everyone. */
export function topicOwnershipAllows(
  entries: readonly TopicRegistryEntry[],
  topicKey: string,
  taskOwner: string | null,
  inboxKey: string,
): boolean {
  if (topicKey === inboxKey) return true;
  const row = entries.find((e) => e.key === topicKey);
  if (row === undefined) return taskOwner === null;
  return registryRowOwner(row) === taskOwner;
}

/**
 * The chat's bucket key (phase 4, §4.1): the FIRST entry with kind 'bucket'
 * in `chatId`, else null (callers fall back to thread 0). Chat '0' — the
 * reserved PWA lane space — never resolves a bucket key at all (the python
 * twin `_bucket_key_for_chat` applies the same flat refusal: a `0_*` entry
 * carrying kind:'bucket' would fabricate a proposal target in the inbox
 * lane, which has no bucket semantics).
 */
export function resolveBucketKey(entries: TopicRegistryEntry[], chatId: string): string | null {
  if (chatId === '0') return null;
  const hit = entries.find((e) => e.chatId === chatId && e.kind === 'bucket');
  return hit !== undefined ? hit.key : null;
}

/** Phase D (PLAN §2.9): the area a registry row realizes — its explicit
 *  area_id, else its seed_id, else its own key. Twin of
 *  topic_consolidation.py area_id_of, INCLUDING the empty-string rule
 *  (§2.9): a present-but-blank value is ABSENT and resolution continues.
 *  A bare `??` chain is WRONG — `parseTopicRegistryJson` maps any string
 *  `seed_id` (including `''`) to `seedId`, so `??` would return `''` where
 *  the python twin returns the key. */
export function resolveAreaId(e: TopicRegistryEntry): string {
  const area = typeof e.areaId === 'string' && e.areaId.trim() !== '' ? e.areaId : undefined;
  if (area !== undefined) return area;
  const seed = typeof e.seedId === 'string' && e.seedId.trim() !== '' ? e.seedId : undefined;
  return seed ?? e.key;
}

function numericChatKey(chatId: string): [number, number] {
  return /^\s*[+-]?\d+\s*$/.test(chatId) ? [0, Number(chatId)] : [1, 0];
}

/**
 * Phase D (spec D-D12): the key nightly consolidation reads area proposals
 * from — twin of topic_consolidation.py `_resolve_bucket` and route_task.py
 * `_proposal_bucket_key`: the FIRST kind:'bucket' row in numeric chat order
 * (thread order within a chat), else `<chat>_0` of the first chat that holds
 * a thread-0 row, else null. A pwa-origin proposal with no Telegram default
 * conversation lands here.
 */
export function resolveProposalBucketKey(entries: readonly TopicRegistryEntry[]): string | null {
  const ordered = [...entries].sort((a, b) => {
    const [ga, na] = numericChatKey(a.chatId);
    const [gb, nb] = numericChatKey(b.chatId);
    return ga - gb || na - nb || a.threadId - b.threadId;
  });
  const bucket = ordered.find((e) => e.kind === 'bucket');
  if (bucket !== undefined) return bucket.key;
  const zero = ordered.find((e) => e.threadId === 0);
  return zero !== undefined ? `${zero.chatId}_0` : null;
}

export function parseTopicRegistryJson(json: unknown): TopicRegistryEntry[] {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return [];
  const out: TopicRegistryEntry[] = [];
  for (const [chatId, threads] of Object.entries(json as Record<string, unknown>)) {
    if (!threads || typeof threads !== 'object' || Array.isArray(threads)) continue;
    for (const [threadIdStr, value] of Object.entries(threads as Record<string, unknown>)) {
      const threadId = parseInt(threadIdStr, 10);
      if (isNaN(threadId)) continue;
      const key = `${chatId}_${threadId}`;
      if (typeof value === 'string') {
        if (value) out.push({ chatId, threadId, key, name: value, legacyString: true });
      } else if (value && typeof value === 'object') {
        const entry = value as {
          name?: unknown; description?: unknown; guide_message_id?: unknown;
          channel?: unknown; kind?: unknown; seed_id?: unknown;
          lineage?: unknown; tokens?: unknown; hidden?: unknown; area_id?: unknown;
          merged_into?: unknown; tenant?: unknown; template_id?: unknown;
        };
        if (typeof entry.name === 'string' && entry.name) {
          const lineage = entry.lineage;
          const parsedLineage =
            lineage && typeof lineage === 'object' && !Array.isArray(lineage)
              && typeof (lineage as { parent?: unknown }).parent === 'string'
              && typeof (lineage as { splitAt?: unknown }).splitAt === 'string'
              ? { parent: (lineage as { parent: string }).parent, splitAt: (lineage as { splitAt: string }).splitAt }
              : undefined;
          // Optional fields are spread-omitted when absent or invalid-typed —
          // a bad value drops, never throws, and never materializes an
          // `undefined` own-key (keeps deepStrictEqual goldens exact).
          out.push({
            chatId,
            threadId,
            key,
            name: entry.name,
            ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
            ...(typeof entry.guide_message_id === 'number' ? { guideMessageId: entry.guide_message_id } : {}),
            ...(entry.channel === 'telegram' || entry.channel === 'pwa' ? { channel: entry.channel } : {}),
            ...(entry.kind === 'standing' || entry.kind === 'bucket' || entry.kind === 'ops' ? { kind: entry.kind } : {}),
            ...(typeof entry.seed_id === 'string' ? { seedId: entry.seed_id } : {}),
            ...(parsedLineage !== undefined ? { lineage: parsedLineage } : {}),
            ...(Array.isArray(entry.tokens) && entry.tokens.every((t) => typeof t === 'string')
              ? { tokens: entry.tokens as string[] }
              : {}),
            ...(typeof entry.hidden === 'boolean' ? { hidden: entry.hidden } : {}),
            ...(typeof entry.area_id === 'string' && entry.area_id.trim() !== '' ? { areaId: entry.area_id } : {}),
            ...(typeof entry.merged_into === 'string' && entry.merged_into ? { mergedInto: entry.merged_into } : {}),
            // WP-7 (§3.9.2): a PRESENT tenant that is not a non-empty string
            // maps to the '!invalid' sentinel rather than dropping — an
            // invalid owner must refuse every ownership check, never read as
            // operator-owned (fail-closed). Absent ⇒ omitted.
            ...(entry.tenant === undefined
              ? {}
              : { tenant: typeof entry.tenant === 'string' && entry.tenant !== '' ? entry.tenant : '!invalid' }),
            ...(typeof entry.template_id === 'string' && entry.template_id
              ? { templateId: entry.template_id }
              : {}),
            legacyString: false,
          });
        }
      }
    }
  }
  return out;
}

export function readTopicRegistry(path: string = topicRegistryPath()): TopicRegistryEntry[] {
  try {
    return parseTopicRegistryJson(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return [];
  }
}

export interface ResolvedConversationChannel {
  /** the '<chatId>_<threadId>' passed in */
  key: string;
  channel: ConversationChannel;
  /** undefined when the key is absent from the registry */
  entry?: TopicRegistryEntry;
}

/**
 * Classify a conversation key's channel (channel wave W1, 2026-09-25).
 * The entry's own `channel` field wins when present; otherwise the scope
 * rule applies — chat '0' is the pwa lane space, every other chat is
 * telegram. A key with no registry entry resolves by the same scope rule.
 * This is a classifier, not a validator: it never throws, and malformed
 * keys (no '_', garbage segments) classify by the same chat-prefix rule.
 */
export function resolveConversationChannel(
  key: string,
  entries: TopicRegistryEntry[] = readTopicRegistry(),
): ResolvedConversationChannel {
  const entry = entries.find((e) => e.key === key);
  if (entry?.channel) return { key, channel: entry.channel, entry };
  const sep = key.lastIndexOf('_');
  const chatId = sep === -1 ? key : key.slice(0, sep);
  return { key, channel: chatId === '0' ? 'pwa' : 'telegram', entry };
}

// ---------------------------------------------------------------------------
// `0_0` pwa inbox-lane seed (channel wave W5, D7 — 2026-09-27)
// ---------------------------------------------------------------------------

/** Strict parse inside a writer's lock section (the W1 doctrine — a file
 *  that fails JSON.parse, or parses to a non-object, refuses: allocation
 *  never writes onto a file it could not parse). The tolerant {}-on-corrupt
 *  read above stays for READER paths only. */
async function strictReadRegistryJson(path: string): Promise<Record<string, unknown>> {
  const raw = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`topics file malformed inside seed: ${path} (${(err as Error).message})`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`topics file malformed inside seed: ${path} (expected an object keyed by chat id)`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Seed the reserved pwa inbox lane `0_0` (D7). One lock section:
 * strict-parse → if `0_0` exists return 'present' (untouched — a pre-seeded
 * or operator-edited row's foreign fields survive verbatim); else write the
 * ops row `{name: 'Inbox', channel: 'pwa', kind: 'ops', seed_id:
 * 'pwa-inbox', tokens: [], hidden: false}` mirroring setup-topics'
 * bucket-row stamp (§0.15) and return 'seeded'. Called by `pa init` after
 * config scaffold; idempotent. `pa conversation mint` does NOT seed — mint
 * stays policy-gated and never writes the ops lane as a side effect.
 *
 * The lock module is lazy-imported: topic-registry-lock.ts already imports
 * this module (the registry path), so a top-level edge would close a module
 * cycle; the dynamic import resolves at call time, after both are loaded.
 */
export async function seedPwaInboxLane(
  registryPath: string = topicRegistryPath(),
): Promise<'seeded' | 'present'> {
  const { withTopicRegistryLock } = await import('./topic-registry-lock.js');
  const { writeJsonAtomic } = await import('./atomic-write.js');
  return withTopicRegistryLock(async () => {
    const reg = await strictReadRegistryJson(registryPath);
    const chat = reg['0'];
    if (chat !== undefined && (typeof chat !== 'object' || chat === null || Array.isArray(chat))) {
      throw new Error(`topics file malformed inside seed: ${registryPath} (bucket "0" is not an object)`);
    }
    const threads = (chat ?? {}) as Record<string, unknown>;
    if (threads['0'] !== undefined) return 'present';
    threads['0'] = {
      name: 'Inbox',
      channel: 'pwa',
      kind: 'ops',
      seed_id: 'pwa-inbox',
      tokens: [],
      hidden: false,
    };
    reg['0'] = threads;
    await writeJsonAtomic(registryPath, reg, { spaces: 2 });
    return 'seeded';
  }, registryPath);
}
