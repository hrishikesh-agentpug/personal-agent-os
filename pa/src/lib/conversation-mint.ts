/**
 * `mintConversation` — the conversation-lane mint spine (channel wave W1,
 * 2026-09-25; pwa-only since the telegram-elimination wave, WP-12).
 *
 * Lanes mint `0_<seq>` purely in the registry: ONE lock section —
 * strict-parse → same-name check → seq allocation → write — never a
 * read-then-write across a release. (The telegram arm — its UNLOCKED
 * createForumTopic gap and TELEGRAM_* token plumbing — died with the bot
 * at WP-12, so the recorded un-locked-create race window died with it.)
 *
 * Strict-parse rule: inside a mint/allocation path an existing file that
 * fails JSON.parse REFUSES (throws) — allocation never writes onto a file
 * it could not parse. The tolerant {}-on-corrupt read stays for reader
 * paths only. The same refusal doctrine covers malformed VALUES (a
 * non-object chat bucket) and malformed INPUT (a non-string/empty name)
 * — verifier F5, 2026-09-25.
 */
import { readFile } from 'node:fs/promises';
import { writeJsonAtomic } from './atomic-write.js';
import { withTopicRegistryLock } from './topic-registry-lock.js';
import {
  readTopicRegistry,
  topicRegistryPath,
  type ConversationChannel,
  type MintClass,
} from './topic-registry.js';
import type { MemberAreaTemplate } from './member-area-templates.js';
import { resolveMintPolicy } from './channels.js';

/** The raw registry-JSON shapes (the deleted telegram-topics.ts used to export
 *  these as TopicRegistryEntryJson/TopicRegistryMap; re-homed here so the mint
 *  spine stays the registry's only raw-row writer). */
export interface RegistryEntryJson {
  name: string;
  description?: string;
  channel: ConversationChannel;
}
export type RegistryEntry = RegistryEntryJson | string;
export type RegistryMap = Record<string, Record<string, RegistryEntry>>;

type RawEntry = RegistryEntry;

export interface MintResult {
  key: string;                        // '<chatId>_<threadId>' — always '0_<seq>' now
  chatId: string;                     // always '0' (the pwa lane space)
  threadId: number;
  channel: ConversationChannel;
  status: 'minted' | 'reused';
}

function entryName(entry: RawEntry | undefined): string | undefined {
  if (typeof entry === 'string') return entry || undefined;
  if (entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string'
      && (entry as { name: string }).name) {
    return (entry as { name: string }).name;
  }
  return undefined;
}

/** Case-insensitive same-name lookup inside one chat's entries — the same
 *  rule route_task.py's existing_topic_for_name applies. A non-string or
 *  blank `name` refuses cleanly (verifier F5): a match-failure for it is a
 *  refusal — minting with it would write an entry a later identical-name
 *  mint could not match, enabling a same-name duplicate. Returns the
 *  topic-id string of the match, or null. */
function sameNameMatch(chat: Record<string, RawEntry>, name: string): string | null {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error('mintConversation: name must be a non-empty string');
  }
  const wanted = name.trim().toLowerCase();
  for (const [threadId, entry] of Object.entries(chat)) {
    // Thread keys must be canonical integers — the python twin's
    // `except ValueError: continue` in existing_topic_for_name: a
    // non-integer key can't be a thread id, and returning it would mint a
    // `0_NaN`-style result key (Number("abc") → NaN) where the twin mints a
    // fresh lane. `\d+` (not Number()) mirrors int(): hex/exponential
    // strings are skipped on both sides.
    if (!/^\s*[+-]?\d+\s*$/.test(threadId)) continue;
    const n = entryName(entry);
    if (n !== undefined && n.trim().toLowerCase() === wanted) return threadId;
  }
  return null;
}

/** Strict parse for mint/allocation sections — a file that fails to parse
 *  refuses (allocation never writes onto a file it could not parse). An
 *  absent file is not possible here (ensureRegistryFile ran inside the
 *  lock first) but a non-object JSON value is refused the same way. */
async function strictReadRegistry(path: string): Promise<RegistryMap> {
  const raw = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`topics file malformed inside mint: ${path} (${(err as Error).message})`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`topics file malformed inside mint: ${path} (expected an object keyed by chat id)`);
  }
  return parsed as RegistryMap;
}

/** Chat bucket accessor (verifier F5): a non-object bucket is malformed
 *  data — REFUSE, never {}-replace it. The pre-fix code read a non-object
 *  bucket as empty and assigned into it, silently clobbering the value
 *  (e.g. {"0": 5} → {"0": {...}}) inside an allocation path. */
function chatBucket(reg: RegistryMap, chatId: string): Record<string, RawEntry> {
  const chat = reg[chatId];
  if (chat === undefined || chat === null) return {};
  if (typeof chat !== 'object' || Array.isArray(chat)) {
    throw new Error(`topics file malformed inside mint (bucket "${chatId}" is not an object)`);
  }
  return chat as Record<string, RawEntry>;
}

/** Backfill a description onto a reused entry when it lacks one — the
 *  never-overwrite rule from ensure_topic_description. A legacy string
 *  entry promotes to the dict shape with its scope-derived channel stamp.
 *  Returns true when the caller must persist the registry. */
function backfillDescription(
  chat: Record<string, RawEntry>,
  threadIdStr: string,
  description: string | undefined,
  channel: ConversationChannel,
): boolean {
  if (!description) return false;
  const entry = chat[threadIdStr];
  if (typeof entry === 'string') {
    chat[threadIdStr] = { name: entry, description, channel };
    return true;
  }
  // Falsy — not just undefined — is "lacks one": a `""` description written by
  // the python twin's older unconditional form still backfills (the twins gate
  // on truthiness identically; verifier wave-deep-recheck).
  if (entry && typeof entry === 'object' && !entry.description) {
    entry.description = description;
    return true;
  }
  return false;
}

export async function mintConversation(opts: {
  name: string;
  description?: string;
  /** Resolved by the caller (channels.ts resolveMintChannel). Post-WP-12
   *  only 'pwa' can mint — a 'telegram' value REFUSES (its transport died
   *  with the bot). */
  channel: ConversationChannel;
  registryPath?: string;              // test seam; default topicRegistryPath()
  /** Mint class for the topics.mint_policy gate (phase 4, §4.3). Default
   *  'runtime': under 'fixed' a runtime caller REFUSES — it files into the
   *  bucket and records an `area_proposed` event instead. 'user'
   *  (`pa conversation mint`, `/branch`) and 'system' (`setup-topics`)
   *  mints pass under any policy. */
  mintClass?: MintClass;
}): Promise<MintResult> {
  if (opts.channel !== 'pwa') {
    // The telegram mint arm died with the bot at WP-12 — resolveMintChannel
    // refuses a telegram request upstream; this is the mint-spine backstop.
    throw new Error(`mintConversation: channel '${opts.channel}' cannot mint — only 'pwa' lanes mint post-telegram-elimination`);
  }

  // Mint-policy gate (phase 4, §4.3) — BEFORE any lock section. Under
  // 'fixed' (the default everywhere, OQ3) a runtime caller REFUSES: it
  // files into the bucket and records an `area_proposed` event instead.
  // Defense-in-depth for the mint spine: the router-side gate is
  // route_task.py's refusal; user/system mints pass under any policy.
  const policy = await resolveMintPolicy();
  if (policy === 'fixed' && opts.mintClass !== 'user' && opts.mintClass !== 'system') {
    throw new Error(`mint refused: topics.mint_policy is 'fixed' — runtime callers file into the bucket and record an area proposal`);
  }

  const registryPath = opts.registryPath ?? topicRegistryPath();
  const name = opts.name;
  const description = opts.description;

  // pwa scope is always chat '0' — one lock section: strict-parse →
  // same-name check → seq alloc → write. The lock's ensure+target ride
  // the SAME registryPath (F4): a seam mint locks <seam>.lock and never
  // touches the default file.
  return withTopicRegistryLock(async () => {
    const reg = await strictReadRegistry(registryPath);
    const chat = chatBucket(reg, '0');
    const existing = sameNameMatch(chat, name);
    if (existing !== null) {
      const dirty = backfillDescription(chat, existing, description, 'pwa');
      if (dirty) {
        await writeJsonAtomic(registryPath, reg, { spaces: 2 });
      }
      const threadId = Number(existing);
      return { key: `0_${threadId}`, chatId: '0', threadId, channel: 'pwa', status: 'reused' };
    }
    // Seq allocation counts only canonical integer keys — the python
    // twin's `try: int(topic_str) except ValueError: continue` in
    // mint_pwa_lane: `Number()` alone would count '0x10'/'1e3'-style keys
    // the twin skips (seq divergence on a hand-edited registry).
    const intKeys = Object.keys(chat)
      .filter((k) => /^\s*[+-]?\d+\s*$/.test(k))
      .map(Number)
      .filter(Number.isInteger);
    const seq = intKeys.length > 0 ? Math.max(...intKeys) + 1 : 0;
    chat[String(seq)] = {
      name,
      channel: 'pwa',
      ...(description ? { description } : {}),
    };
    reg['0'] = chat;
    await writeJsonAtomic(registryPath, reg, { spaces: 2 });
    return { key: `0_${seq}`, chatId: '0', threadId: seq, channel: 'pwa', status: 'minted' };
  }, registryPath);
}

// ---------------------------------------------------------------------------
// Member topic areas (account-isolation W1, WP-7 — SPEC §3.9.4)
// ---------------------------------------------------------------------------

export interface EnsureMemberAreasResult {
  status: 'present' | 'created';
  created: number;
  /** templateId → '0_<seq>' */
  keys: Record<string, string>;
}

/** The mintConversation seq-allocation rule: max canonical integer key + 1
 *  (0 when the bucket has none). Recomputed after EVERY insert — never
 *  cached across the loop. The same regex + Number.isInteger filter as the
 *  allocator above, so `0x10`-style keys are skipped identically. */
function nextSeq(chat: Record<string, RawEntry>): number {
  const intKeys = Object.keys(chat)
    .filter((k) => /^\s*[+-]?\d+\s*$/.test(k))
    .map(Number)
    .filter(Number.isInteger);
  return intKeys.length > 0 ? Math.max(...intKeys) + 1 : 0;
}

/** Does this RAW registry row already realize `templateId` for `tenantId`?
 *  Checked on raw JSON (not parsed entries) inside the lock: legacy string
 *  rows and foreign rows simply lack the fields, so they never match. */
function isMemberRow(raw: RawEntry, tenantId: string, templateId: string): boolean {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const r = raw as unknown as Record<string, unknown>;
  return r.tenant === tenantId && r.template_id === templateId;
}

/**
 * Instantiate a member account's topic areas from the standing templates
 * (account-isolation W1, WP-7 — SPEC §3.9.4). Each template lacking her raw
 * row (`tenant === tenantId && template_id === templateId`) becomes a new
 * `0_<seq>` row of the §3.9.2 shape — kind:'ops' + hidden:true (so every
 * reader that predates the fields excludes it), named `<Template> (<tenantId>)`
 * (the ` (t-<id>)` suffix validate_topic_name can never derive). Idempotent:
 * present rows are never rewritten, pre-existing operator rows keep their
 * foreign fields verbatim (ONE strict-read → insert → atomic-write section).
 *
 * NOT gated by topics.mint_policy: this instantiates templates for ONE
 * account; it mints no operator standing area.
 */
export async function ensureMemberAreas(opts: {
  /** Must match /^t-\d+$/ — a member account id, never the operator. */
  tenantId: string;
  /** Empty ⇒ throws (no templates ⇒ nothing to instantiate). */
  templates: MemberAreaTemplate[];
  /** Test seam; default topicRegistryPath(). The lock targets the SAME path
   *  (the mintConversation F4 rule). */
  registryPath?: string;
}): Promise<EnsureMemberAreasResult> {
  if (!/^t-\d+$/.test(opts.tenantId)) {
    throw new Error(`ensureMemberAreas: tenantId '${opts.tenantId}' does not match /^t-\\d+$/`);
  }
  if (!Array.isArray(opts.templates) || opts.templates.length === 0) {
    throw new Error('ensureMemberAreas: templates must be a non-empty list');
  }
  const registryPath = opts.registryPath ?? topicRegistryPath();
  const templates = [...opts.templates].sort((a, b) => a.rank - b.rank);

  // Fast path (no lock): the tolerant reader. Present only when EVERY
  // template has this tenant's chat-'0' row with the MATCHING templateId —
  // a tenant match alone is not presence (a partial set must finish minting).
  const relaxed = readTopicRegistry(registryPath);
  const fastKeys: Record<string, string> = {};
  let allPresent = true;
  for (const t of templates) {
    const hit = relaxed.find(
      (e) => e.chatId === '0' && e.tenant === opts.tenantId && e.templateId === t.templateId,
    );
    if (hit === undefined) {
      allPresent = false;
      break;
    }
    fastKeys[t.templateId] = hit.key;
  }
  if (allPresent) return { status: 'present', created: 0, keys: fastKeys };

  // One lock section: strict-parse → per-template presence on RAW rows →
  // seq allocation (recomputed per insert) → ONE atomic write at the end.
  return withTopicRegistryLock(async () => {
    const reg = await strictReadRegistry(registryPath);
    const chat = chatBucket(reg, '0');
    const keys: Record<string, string> = {};
    let created = 0;
    for (const t of templates) {
      const existing = Object.entries(chat).find(([, raw]) => isMemberRow(raw, opts.tenantId, t.templateId));
      if (existing !== undefined) {
        keys[t.templateId] = `0_${existing[0]}`;
        continue;
      }
      const seq = nextSeq(chat);
      // The §3.9.2 row shape, exactly: description verbatim, ops+hidden,
      // tenant + template_id stamped. (The raw registry JSON carries member
      // fields the narrow RegistryEntryJson interface doesn't model.)
      const row = {
        name: `${t.name} (${opts.tenantId})`,
        description: t.description,
        channel: 'pwa',
        kind: 'ops',
        hidden: true,
        tenant: opts.tenantId,
        template_id: t.templateId,
      } as RegistryEntryJson;
      chat[String(seq)] = row;
      keys[t.templateId] = `0_${seq}`;
      created++;
    }
    if (created === 0) {
      // Everything turned out present under the lock (e.g. the fast-path
      // read raced a concurrent mint) — nothing to write.
      return { status: 'present', created: 0, keys };
    }
    // chatBucket returns a DETACHED {} when chat '0' was absent — reattach.
    reg['0'] = chat;
    await writeJsonAtomic(registryPath, reg, { spaces: 2 });
    return { status: 'created', created, keys };
  }, registryPath);
}
