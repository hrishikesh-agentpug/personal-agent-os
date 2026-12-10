/**
 * The drain's steer ask (routing-brain-owns-dispatch SPEC §0.7, 2026-10-19).
 * A `steer_mode: 'auto'` route-queue steer entry means "the client did not
 * pick" — THIS module settles it by asking the routing brain ONE steer/wait
 * question over the entry's target conversation, wired into
 * route-queue-drain.ts's `steerResolveFn` seam (vi's channel-engine is this
 * wave's consumer; the bot's telegram drain may wire the same seam later —
 * the mechanism is channel-neutral).
 *
 * Contract:
 *  - config block absent ⇒ undefined — no ask, no shadow line (fully off);
 *  - facts undefined ⇒ undefined (honest degrade — no verdict, the entry
 *    settles queue by the drain's floor arm, `steer_by` stays ABSENT);
 *  - a block present ⇒ ask + record + return the answer's steer word
 *    ('steer' ⇒ 'interrupt', 'wait'/absent/invalid ⇒ 'queue').
 *
 * The mechanical facts block and the in-flight run view both come from the
 * WP-B facts provider (`readLaneDispatchFacts`) — ONE provider call serves
 * both in the default path. This module adds no second copy of any fact.
 * One shadow line per ask, always (`steerWait` + reason 'pwa-steer-auto',
 * or 'pwa-steer-auto-degraded' when the ask itself failed) — enums/ints
 * only, no turn text (the classifier's own egress caps apply to the ask).
 */

import { join } from 'node:path';
import { loadConfig } from '../../config.js';
import { paHome } from '../../paths.js';
import { log } from '../log.js';
import { profileRoot } from '../roots.js';
import { readLaneDispatchFacts, type LaneDispatchFacts } from '../lane-engine/dispatch-facts.js';
import { voiceInboxProgressLog } from '../voice-inbox-ledger.js';
import type { RouteQueueEntry } from '../route-queue-drain.js';
import {
  classifyNeedsDetailed,
  type InflightRunView,
  type SessionFacts,
} from './needs-classifier.js';
import { appendShadowRecord } from './shadow.js';
import type { ModelRouterConfig } from '../../types.js';

/** The classifier re-caps anyway; this is the transport bound (§0.7). */
const INFLIGHT_VIEW_MAX = 3;

export interface SteerResolveDeps {
  loadPaConfigFn?: () => Promise<{ model_router?: ModelRouterConfig }>;
  classifyFn?: typeof classifyNeedsDetailed;
  /** The mechanical facts for the entry's target conversation. Default: the
   *  WP-B provider's `facts`. `undefined` = honest degrade (no verdict). */
  readFactsFn?: (entry: RouteQueueEntry) => Promise<SessionFacts | undefined>;
  /** The in-flight run view for the entry's target conversation (the ask's
   *  `currentInflight`, capped at 3). Default: the SAME provider call's
   *  `inflightView`. (Additive test seam, WP-D report note: the spec's
   *  `readFactsFn` shape alone cannot inject the view, and without a view
   *  the steer_wait question is never even added to the ask.) */
  readInflightFn?: (entry: RouteQueueEntry) => Promise<InflightRunView[] | undefined>;
  /** D4 (2026-12-09): the in-flight turn's newest work-step progress lines,
   *  oldest first. Default: pa's ONE reader over the entry's conversation,
   *  fenced to the entry task's tenant, minus the entry's own task. */
  readProgressFn?: (entry: RouteQueueEntry) => Promise<readonly string[]> | readonly string[];
}

type SteerDecisionReason =
  | 'config-off' | 'no-facts' | 'ask-failed'
  | 'answered-steer' | 'answered-wait' | 'no-inflight-view' | 'answer-absent' | 'threw';

/**
 * The lane-dispatch WORKDIR default: the PROFILE root, not the framework root
 * (restructure SPEC §5.7 step 3 / WP-14 spike verdict "cwd=P" — the steer ask
 * reads the operator's personal lane state, which lives in P). Single mode is
 * byte-identical: `profileRoot` resolves to the framework root there. Exported
 * so the two-root default test exercises the exact function the call site uses.
 */
export async function steerWorkdirDefault(): Promise<string> {
  return profileRoot(__filename);
}

/** S3 (2026-11-10): one decision line per automatic follow-up, every exit
 *  included — the silent returns hid why 30 of 40 were never asked. */
/** Bounded, never-throwing rendering of a thrown value for the log line. */
function describeSteerError(err: unknown): string {
  try {
    const msg = err instanceof Error ? err.message : String(err);
    return msg.length > 200 ? msg.slice(0, 200) : msg;
  } catch {
    return 'unprintable';
  }
}

function logSteerDecision(
  entry: RouteQueueEntry,
  asked: boolean,
  outcome: 'interrupt' | 'queue' | 'none',
  reason: SteerDecisionReason,
  error?: unknown,
  inflightReadFailed?: boolean,
): void {
  try {
    log('info', 'model-router', 'steer auto decision', {
      task_id: String(entry.task_id ?? ''),
      q_id: String(entry.q_id ?? ''),
      asked,
      outcome,
      reason,
      ...(error !== undefined ? { error: describeSteerError(error) } : {}),
      ...(inflightReadFailed ? { inflightReadFailed: true } : {}),
    });
  } catch {
    /* a log hiccup never breaks the settle */
  }
}

/**
 * Settle one 'auto' steer entry. Never throws — every failure degrades to
 * `undefined` (the drain's floor semantics, queue without provenance).
 */
export async function resolveSteerAuto(
  entry: RouteQueueEntry,
  deps: SteerResolveDeps = {},
): Promise<'queue' | 'interrupt' | undefined> {
  let asked = false;
  try {
    const block = (await (deps.loadPaConfigFn ?? loadConfig)()).model_router;
    // Block absent = off: no ask, no shadow line.
    if (!block) {
      logSteerDecision(entry, asked, 'none', 'config-off');
      return undefined;
    }

    // One provider call serves BOTH the facts and the in-flight view in the
    // default path; the injected seams replace their own side only.
    let provider: LaneDispatchFacts | undefined;
    const fromProvider = async (): Promise<LaneDispatchFacts> => {
      if (provider === undefined) {
        provider = await readLaneDispatchFacts({
          key: `${entry.chat_id}_${entry.thread_id}`,
          ...(entry.steer_conversation !== undefined
            ? { conversationId: entry.steer_conversation }
            : {}),
          voiceTaskIds: [String(entry.task_id)],
          workdir: await steerWorkdirDefault(),
        });
      }
      return provider;
    };
    const readFacts = deps.readFactsFn ?? (async (e) => (await fromProvider()).facts);
    const readInflight = deps.readInflightFn ?? (async (e) => (await fromProvider()).inflightView);

    const facts = await readFacts(entry);
    // Honest degrade: without the mechanical facts the ask cannot be built.
    if (facts === undefined) {
      logSteerDecision(entry, asked, 'none', 'no-facts');
      return undefined;
    }
    let inflightReadFailed = false;
    const inflightView = ((await readInflight(entry).catch(() => { inflightReadFailed = true; return undefined; })) ?? []).slice(
      0,
      INFLIGHT_VIEW_MAX,
    );

    const readProgress = deps.readProgressFn ?? ((e: RouteQueueEntry): readonly string[] => {
      const conv = typeof e.steer_conversation === 'string' ? e.steer_conversation.trim() : '';
      if (conv === '') return [];
      const own = String(e.task_id);
      return voiceInboxProgressLog({ anchorTaskId: own, conversationId: conv, excludeTaskIds: [own] });
    });
    let progressLog: readonly string[] = [];
    try {
      progressLog = (await readProgress(entry)) ?? [];
    } catch {
      progressLog = [];
    }

    asked = true;
    const { needs } = await (deps.classifyFn ?? classifyNeedsDetailed)({
      text: entry.text,
      contextDigest: '',
      topic: {},
      caps: {
        state_max_chars: block.state_max_chars ?? 4000,
        topic_max_chars: block.topic_max_chars ?? 300,
      },
      // The candidates/currentInflight pattern: the field rides ONLY when the
      // view is non-empty — an empty view asks without the steer_wait block.
      ...(inflightView.length > 0 ? { currentInflight: inflightView } : {}),
      ...(progressLog.length > 0 ? { progressLog } : {}),
      // Operator picks are settled WITHOUT asking (SPEC §0.1): the field is
      // schema-complete; this wave's ask sites always pass 'absent'.
      operatorSteerPick: 'absent',
    });

    // One shadow line per ask, always (fail-open records included — the
    // `steerWait.inflight` flag records that a view was offered even when
    // the ask failed, the would-have-been data accrues).
    try {
      appendShadowRecord(block.shadow_path ?? join(paHome(), 'model-router-shadow.jsonl'), {
        at: new Date().toISOString(),
        topicKey: entry.steer_conversation ?? `${entry.chat_id}_${entry.thread_id}`,
        store: 'voice-inbox',
        textSource: 'turn-text',
        ...(needs ? { tier: needs.tier, score: needs.score, confidence: needs.confidence } : {}),
        // A steer ask resolves no worker — the baseline is honestly empty.
        baseline: { worker: '' },
        pinPresent: false,
        disagreement: false,
        steerWait: {
          inflight: inflightView.length > 0,
          ...(needs?.steerWait ? { decision: needs.steerWait } : {}),
        },
        ...(progressLog.length > 0 ? { progressLines: progressLog.length } : {}),
        reason: needs ? 'pwa-steer-auto' : 'pwa-steer-auto-degraded',
      });
    } catch {
      /* a shadow hiccup never breaks the settle */
    }

    // The ask itself failed: no verdict — the drain's floor arm settles
    // queue with `steer_by` ABSENT (not a router verdict).
    if (needs === undefined) {
      logSteerDecision(entry, asked, 'none', 'ask-failed');
      return undefined;
    }
    // The answer's steer word. An absent/invalid answer (no view
    // offered, or the lenient parse degraded it) settles queue.
    if (needs.steerWait === 'steer') {
      logSteerDecision(entry, asked, 'interrupt', 'answered-steer');
      return 'interrupt';
    }
    if (needs.steerWait === 'wait') {
      logSteerDecision(entry, asked, 'queue', 'answered-wait');
      return 'queue';
    }
    logSteerDecision(entry, asked, 'queue', inflightView.length === 0 ? 'no-inflight-view' : 'answer-absent', undefined, inflightReadFailed);
    return 'queue';
  } catch (err) {
    logSteerDecision(entry, asked, 'none', 'threw', err);
    return undefined;
  }
}
