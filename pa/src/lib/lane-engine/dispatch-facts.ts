/**
 * WP-B (routing-brain-owns-dispatch SPEC §0.2/E-list, 2026-10-19) — the
 * mechanical facts provider for the resume/steer asks (C2). PURE COMPOSITION:
 * every constituent fact is read from its existing single source —
 * `isLaneSessionValid` (session-resume.ts), `RESUME_COMPATIBLE` (:30),
 * `isThreadExecutionInFlight` (executor.ts), the incumbent record's
 * `attempts`/`session` (thread-store), and the conversation's ledger states
 * through `readLaneConversation` (conversation-continuation.ts). This module
 * adds NO second copy of any composed fact's logic — it is the ONLY place the
 * ask's `SessionFacts` block is computed, and nothing else may compute it.
 *
 * `tableVerdict` is today's pure decision table (`decideLaneContinuation`)
 * run on the SAME facts — the shadow baseline the ask's answer is compared
 * against. Fail-open everywhere: an invalid session degrades its own field,
 * a fence the calling process cannot see degrades to `'unknown'` (NEVER a
 * guessed `false`), an unreadable ledger degrades `completion_mismatch` to
 * `false` — and the provider NEVER throws.
 *
 * Import direction stays lane-engine-internal + the classifier's TYPE only.
 * Nothing here imports the voice-inbox server; all I/O rides the injected
 * seams (`listThreadsFn`, `fenceFn`, `ledgerFn`, `sessionValidFn`), whose
 * defaults are the real pa-core sources.
 */

import {
  decideLaneContinuation,
  pickLaneIncumbent,
  readLaneConversation,
  type LaneConversationFacts,
  type LaneContinuationFacts,
} from './conversation-continuation.js';
import { isThreadExecutionInFlight } from './executor.js';
import { isLaneSessionValid, RESUME_COMPATIBLE } from './session-resume.js';
import {
  listThreads,
  MAX_PENDING_INPUT_PER_THREAD,
  type ThreadRecord,
  type ThreadSessionInfo,
} from './thread-store.js';
import type { InflightRunView, SessionFacts } from '../model-router/needs-classifier.js';

/** The provider's input (SPEC §0.2 signature). `conversationId` is the
 *  caller's own knowledge of the conversation root; the ledger's answer wins
 *  when its read succeeds. */
export interface ReadLaneDispatchFactsInput {
  /** The lane key (`<chatId>_<threadId>` / conversation lane key). */
  key: string;
  conversationId?: string;
  voiceTaskIds: readonly string[];
  workdir: string;
  /** The brain carry's first hop when the caller has one; `undefined` keeps
   *  `cli_compatible` ABSENT (an unknown chain is never compared). */
  chainHead?: string;
}

/** I/O seams. Defaults are the real pa-core sources; tests inject all four.
 *  `fenceFn` may answer `'unknown'` (a process that cannot see the fence) or
 *  throw (same degradation). `ledgerFn` mirrors `readLaneConversation`'s
 *  fail-open `undefined`. */
export interface ReadLaneDispatchFactsDeps {
  listThreadsFn?: typeof listThreads;
  fenceFn?: (key: string, id: string) => boolean | 'unknown';
  ledgerFn?: (voiceTaskIds: readonly string[]) => LaneConversationFacts | undefined;
  sessionValidFn?: (session: ThreadSessionInfo, cwd?: string) => Promise<boolean>;
}

export interface LaneDispatchFacts {
  facts: SessionFacts;
  /** In-flight runs in this lane, newest record first, capped at 3 — the
   *  `currentInflight` view the steer ask consumes (SPEC §0.7; same
   *  `InflightRunView` shape, `INFLIGHT_VIEW_MAX`). `undefined` when the
   *  lane store itself was unreadable. */
  inflightView?: InflightRunView[];
  /** Today's pure table outcome on the same facts — the shadow baseline
   *  (`wake`/`append` ⇒ 'resume'; any spawn arm ⇒ 'fresh'). */
  tableVerdict: 'resume' | 'fresh';
}

/** The inflight-view cap — the classifier's `INFLIGHT_VIEW_MAX` value (the
 *  constant itself is module-private there; the classifier re-caps anyway,
 *  so this is a transport bound, never a second rule). */
const INFLIGHT_VIEW_MAX = 3;

const INFLIGHT_TITLE_CHARS = 60;

/** The fence answer for one record: the seam's word, `'unknown'` when the
 *  seam cannot see the fence or throws. Never a guessed `false`. */
function readFence(
  fence: NonNullable<ReadLaneDispatchFactsDeps['fenceFn']>,
  key: string,
  id: string,
): boolean | 'unknown' {
  try {
    return fence(key, id);
  } catch {
    return 'unknown';
  }
}

/**
 * The ONE place `SessionFacts` is computed (SPEC §0.2/C2). Never throws.
 */
export async function readLaneDispatchFacts(
  input: ReadLaneDispatchFactsInput,
  deps: ReadLaneDispatchFactsDeps = {},
): Promise<LaneDispatchFacts> {
  try {
    const ledgerRead = deps.ledgerFn ?? readLaneConversation;
    const list = deps.listThreadsFn ?? listThreads;
    const sessionValid = deps.sessionValidFn ?? isLaneSessionValid;
    const fence = deps.fenceFn ?? ((key: string, id: string) => isThreadExecutionInFlight(key, id));

    // The ledger read is fail-open by its owner (`readLaneConversation`); an
    // injected seam that throws degrades the same way.
    let ledger: LaneConversationFacts | undefined;
    try {
      ledger = ledgerRead(input.voiceTaskIds);
    } catch {
      ledger = undefined;
    }
    const conversationId = ledger?.conversationId ?? input.conversationId;
    const siblingTaskIds = (ledger?.taskIds ?? []).filter((id) => !input.voiceTaskIds.includes(id));

    let threads: ThreadRecord[] | undefined;
    try {
      threads = await list(input.key);
    } catch {
      threads = undefined;
    }

    // Same incumbent the decider will pick: pass the current turn's ids so a
    // record carrying one of them (the WP2 answer-resume target) wins here too.
    const incumbent = pickLaneIncumbent(threads ?? [], siblingTaskIds, input.voiceTaskIds);
    const sessionUsable = incumbent?.session
      ? await sessionValid(incumbent.session, incumbent.workdir).catch(() => false)
      : false;

    // A fence word only when the lane store itself was readable — with the
    // store gone the caller cannot even know whether a record exists, so
    // 'unknown' is the honest word; a readable store with no incumbent has
    // genuinely nothing in flight in this lane.
    const inFlight: boolean | 'unknown' =
      threads === undefined
        ? 'unknown'
        : incumbent
          ? readFence(fence, input.key, incumbent.id)
          : false;

    // Terminal-target mismatch: the ledger vouches for every turn id (the
    // default reader already refuses unknown ids), so "all of them terminal
    // while a dispatch is composed for them" is readable directly. Ledger
    // unreadable ⇒ mismatch false (fail-open, per owner).
    const completionMismatch =
      ledger !== undefined &&
      input.voiceTaskIds.length > 0 &&
      input.voiceTaskIds.every((id) => !ledger.openTaskIds.has(id));

    const facts: SessionFacts = {
      capture_exists: incumbent?.session != null && sessionUsable,
      ...(incumbent?.session ? { session_worker: incumbent.session.worker } : {}),
      ...(incumbent?.session && input.chainHead !== undefined
        ? {
            cli_compatible:
              input.chainHead === incumbent.session.worker ||
              RESUME_COMPATIBLE[incumbent.session.worker] === input.chainHead,
          }
        : {}),
      in_flight: inFlight,
      completion_mismatch: completionMismatch,
      retry_count: incumbent?.attempts ?? 0,
    };

    // The table baseline: today's pure decider on the SAME facts. The fence
    // word collapses to its boolean (`'unknown'` blocks nothing in the table
    // — only a SEEN in-flight run spawns `incumbent-in-flight`).
    const tableFacts: LaneContinuationFacts = {
      threads: threads ?? [],
      voiceTaskIds: input.voiceTaskIds,
      chainHead: input.chainHead,
      workdir: input.workdir,
      conversationId,
      siblingTaskIds,
      openTaskIds: ledger?.openTaskIds ?? new Set<string>(),
      sessionUsable,
      inFlight: inFlight === true,
      pendingInputCap: MAX_PENDING_INPUT_PER_THREAD,
    };
    const tableVerdict: 'resume' | 'fresh' =
      decideLaneContinuation(tableFacts).kind === 'spawn' ? 'fresh' : 'resume';

    // The inflight view: every record the fence SEES as running, newest
    // first, capped. `undefined` only when the store itself was unreadable.
    const inflightView: InflightRunView[] | undefined =
      threads === undefined
        ? undefined
        : threads
            .slice()
            .sort((a, b) => b.n - a.n)
            .filter((rec) => readFence(fence, input.key, rec.id) === true)
            .slice(0, INFLIGHT_VIEW_MAX)
            .map((rec) => ({
              id: rec.id,
              title: rec.title.slice(0, INFLIGHT_TITLE_CHARS),
              status: rec.status,
            }));

    return { facts, inflightView, tableVerdict };
  } catch {
    // The provider NEVER throws: a wholly failed composition degrades to the
    // honest floor — nothing captured, nothing seen, nothing mismatched.
    return {
      facts: {
        capture_exists: false,
        in_flight: 'unknown',
        completion_mismatch: false,
        retry_count: 0,
      },
      tableVerdict: 'fresh',
    };
  }
}
