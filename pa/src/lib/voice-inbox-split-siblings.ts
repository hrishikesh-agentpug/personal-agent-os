/**
 * WP-S1 (2026-10-04) — the non-first parts of a PWA split become their OWN
 * threads. Operator decision 2026-10-01 (form ir-11b2e870d976, requirement 6):
 * "Yes, build it" — a brain split into 2-3 threads creates every part as its own
 * thread. This closes B-D9, under which a PWA-origin split realized only its
 * first part and logged the degraded-split action id (named in words here on
 * purpose: quoting the retired literal in a comment would re-trip the grep
 * gates that assert it is gone from the code path).
 *
 * One sibling = one ledger task, carrying the operator's words BYTE-FOR-BYTE
 * (never the focus sentence — that is routing commentary for the destination's
 * `reason:`, not something the operator said), so the destination's worker sees
 * the whole message and its own routing instruction says which part is its.
 * The join parts carry `conversationId`; every other part is its own root.
 *
 * The whole function never throws. A sibling that cannot be created is logged
 * `typed-route-split-sibling-failed` with its part index and skipped — the
 * root task's own route has already completed by the time this runs, and a
 * failed sibling must never change the root's outcome.
 */
import type Database from 'better-sqlite3';
import { log } from './log.js';
import { repoRootFromModule } from './git-root.js';
import { voiceInboxLedgerPath } from './voice-inbox-ledger.js';
import { defaultLoadVoiceInboxModules, type VoiceInboxModules } from './voice-inbox-transcribe.js';
import type { BrainPlacementPart, ConversationCandidate } from './model-router/brain-placement.js';

const MODULE = 'voice-inbox-split-siblings';

/**
 * The two ledger members this module needs on top of the pair
 * `voice-inbox-transcribe.ts` declares. voice-inbox ships no .d.ts, so its
 * pa-side interface lists only what the transcribe job uses; the real compiled
 * `ledger.js` exports the whole ledger API, `openLedger` and `createTask`
 * included. Widened HERE rather than in that file: that file is not this WP's.
 */
type SplitLedgerModule = VoiceInboxModules['ledger'] & {
  openLedger(dbPath: string): Database.Database;
  createTask(
    db: Database.Database,
    tenantId: string,
    input: { source: 'text'; requestText: string; conversationId?: string } & Record<string, unknown>
  ): { task_id: string };
};

export interface SplitSiblingDevice {
  surface?: 'phone' | 'desktop';
  deviceOs?: string;
  deviceInstall?: 'app' | 'browser';
  deviceTimezone?: string;
  deviceLocale?: string;
}

export interface SplitSiblingInput {
  rootTaskId: string;
  tenantId: string;
  text: string;
  source: 'voice' | 'text';
  /** Omitted when the task row carries no device columns (the root path's row
   *  selects none today); a caller that has them passes them through. */
  device?: SplitSiblingDevice;
  /** parts[1..] of the brain's split; parts[0] is realized on the root task. */
  parts: BrainPlacementPart[];
  labelOf: (part: BrainPlacementPart) => string;
}

export interface SplitSibling {
  taskId: string;
  part: BrainPlacementPart;
}

export interface SplitSiblingDeps {
  loadModules?: typeof defaultLoadVoiceInboxModules;
  repoRootFn?: () => string;
}

/**
 * The routing instruction one part's destination gets, appended to its reason.
 * The Telegram realizer's wording (F31), with the leading space the callers'
 * template concatenations expect.
 */
export function focusSentence(label: string): string {
  return ` Focus on the part belonging to "${label}". The whole message is delivered for context.`;
}

/** The label a part is NAMED by in that sentence: the joined conversation's
 *  goal, the area's name, or `a new area` for the bucket. */
export function labelOfPart(
  part: BrainPlacementPart,
  ctx: { conversations: ConversationCandidate[]; nameOf: (key: string) => string }
): string {
  if (part.kind === 'join') {
    return ctx.conversations.find((c) => c.id === part.conversationId)?.goal || 'an earlier conversation';
  }
  if (part.kind === 'place') return ctx.nameOf(part.areaKey);
  return 'a new area';
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * One ledger task per part, in part order. The ledger is opened once and closed
 * in `finally`; each create is its own transaction. Returns only the siblings
 * that were actually created.
 */
export async function createSplitSiblings(
  input: SplitSiblingInput,
  deps: SplitSiblingDeps = {}
): Promise<SplitSibling[]> {
  const siblings: SplitSibling[] = [];
  if (input.parts.length === 0) return siblings;
  const loadModules = deps.loadModules ?? defaultLoadVoiceInboxModules;
  const repoRootFn = deps.repoRootFn ?? (() => repoRootFromModule(__filename));
  let db: Database.Database | undefined;
  try {
    const modules = (await loadModules(await repoRootFn())) as VoiceInboxModules & { ledger: SplitLedgerModule };
    db = modules.ledger.openLedger(voiceInboxLedgerPath());
    for (const [index, part] of input.parts.entries()) {
      try {
        const created = db.transaction(() =>
          modules.ledger.createTask(db as Database.Database, input.tenantId, {
            source: 'text',
            requestText: input.text,
            ...(part.kind === 'join' ? { conversationId: part.conversationId } : {}),
            ...(input.device ?? {}),
          })
        )();
        siblings.push({ taskId: created.task_id, part });
      } catch (err) {
        log('warn', MODULE, 'typed-route-split-sibling-failed', {
          rootTaskId: input.rootTaskId,
          part: index,
          kind: part.kind,
          error: errText(err),
        });
      }
    }
  } catch (err) {
    log('warn', MODULE, 'typed-route-split-sibling-failed', {
      rootTaskId: input.rootTaskId,
      part: -1,
      error: errText(err),
    });
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
  return siblings;
}
