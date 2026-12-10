/**
 * PWA steer + cancel on the unified lane engine (unified routing brain
 * phase D) — the record-store steer and cancel handlers, wired by
 * channel-engine.ts. Same outcome vocabulary, second moat, oversize hold and
 * dispatch-id-only kill. The one deliberate difference (phase-D spec D-D6):
 * an interrupt restarts the SAME record — signal the dying runSeq, kill by
 * dispatch id, bump, rewrite the goal, refire — instead of minting a new
 * dispatch number.
 *
 * WP-5 (2026-10-05 spec §3.2): the queue arm gained two session-riding arms
 * before its createThread — an idle conversation WAKES its finished record
 * through pa-core `continueLaneConversation`, and a follow-up into the running
 * record of that conversation APPENDS its raw text to that record's
 * pendingInput. The INTERRUPT arm is untouched: an explicit "Redirect now" is
 * the only cancel path, and neither new arm is consulted for it.
 */
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { paHome, voiceInboxDir } from './config.js';
import { openLedger, tenantRoleCached } from './ledger.js';
// Member-tenant leak fence WP-6 (2026-11-18, spec §6 WP-6): the resolved
// steer/cancel lane key is the thread-STORE key, so her redirect/stop/cancel
// must act on HER partitioned store. pa's lane-key helper + store-key grammar
// are imported directly (the bridge-writer precedent for a vi src file
// consuming pa/dist values) — the route-line tenant stamp is the role
// discriminator, resolved fail-closed via vi's own `tenantRoleCached`.
import { laneStoreKeyFor, PWA_LANE_STORE_KEY_RE } from '../../../pa/dist/src/lib/lane-engine/lane-key.js';
import { firePwaRecords, markRedirect, pumpPwaThreads, pwaLeanText, withRedirect, type PwaThreadDeps } from './pwa-thread-adapter.js';
import { laneResource } from './channel-engine-lanes.js';

/** The drain's parsed entry shape (structural — pa's RouteQueueEntry is
 *  assignable to this; keeps this module decoupled from both writer and
 *  drain core). */
export interface PwaRouteEntry {
  q_id?: string;
  ts?: string;
  task_id?: string;
  chat_id: number;
  thread_id: number;
  text: string;
  kind?: string;
  worker_resource?: string;
  worker_dispatch_id?: string;
  steer_mode?: string;
  steer_conversation?: string;
  /** Contract v8 (unified-lean-resumes-briefs, WP-1): the clean non-bloated
   *  prompt payload (task header + request + attachments + device segment only),
   *  populated alongside `text` for resumed-turn consumption via
   *  `store.queueThreadInput`. */
  lean_text?: string;
  ref_id?: string;
}

export interface PwaSteerResult {
  settled: boolean;
  outcome:
    | 'interrupted-dispatch'
    | 'queued-into-lane'
    | 'queued-into-topic'
    | 'dropped-non-pwa'
    | 'not-yet'
    | 'released';
  resource: string | null;
  reason?: string;
  /** Phase B: task ids this interrupt replaced (recorded as redirected). */
  redirected?: string[];
  /** D1 (2026-11-12 dead-air wave): set only on PERMANENT non-delivery; the
   *  drain releases the entry as a framed turn instead of holding it to the
   *  deadline. Transient holds stay `release`-less `not-yet`. */
  release?: boolean;
}

interface ConversationStateView {
  workerResource: string | null;
  workerDispatchId: string | null;
  taskIds: string[];
}

const EMPTY_STATE: ConversationStateView = { workerResource: null, workerDispatchId: null, taskIds: [] };

/** The pa/dist surface steer + cancel consume. The conversation state is a
 *  structural SUBSET of pa's `PwaConversationState`: the three fields this module
 *  actually reads (`originTaskId` is deliberately absent, so a test stub needs
 *  only these three and `noEmitOnError` cannot kill the gate on a missing
 *  member). */
export interface PwaThreadSteerPa {
  voiceInboxConversationState: (conversationId: string) => ConversationStateView;
  voiceInboxTaskStates: (taskIds: readonly string[]) => Map<string, { state: string; routedTo: string | null }>;
  stopWorkerByResource: (resource: string, deps?: undefined, expectedDispatchId?: string) => Promise<number>;
  extractVoiceInboxTaskIds: (text: string) => string[];
  PWA_LANE_RESOURCE_RE: RegExp;
  STEER_PREFIX_INTERRUPT: string;
  STEER_MESSAGE_MAX: number;
  steerPrefixFor: (mode: 'queue' | 'interrupt') => string;
  composeInterruptPrompt: (input: { runningText: string; drained: readonly string[]; steerText: string; interruptPrefix: string }) => string;
}

export interface PwaThreadSteerDeps {
  pa: PwaThreadSteerPa;
  thread: PwaThreadDeps;
  /** The `voice_inbox.steer_resume` config knob (WP-B wires it; absent/false =
   *  flag off = today's interrupt arm for every case). */
  steerResume?: () => boolean;
}

/** The verified-durable worker set for the steer-resume arm (2026-10-08
 *  steer-resume spec §WPC): a captured session of these CLIs is assumed
 *  mid-flight-durable (operator decision — no runtime feature-detect; WP-E's
 *  DURABILITY.md owns the evidence). kilo/opencode sessions (including a
 *  renamed `stream_dialect: kilo` worker's) ARE captured and store-checked by
 *  pa's session-resume, but their mid-flight durability is not verified, so
 *  they are not in this set - do NOT add them without that evidence. The
 *  escape hatch if a CLI is disproven: remove it from this literal. */
const STEER_RESUME_DURABLE_WORKERS: ReadonlySet<string> = new Set(['claude', 'zclaude', 'codex', 'agy']);

export type SteerResumeDecision = 'stop-and-resume' | 'cancel-today' | 'queue-downgrade';

/** D1–D4 of the 2026-10-08 steer-resume spec §1, pure. Model/effort are NEVER
 *  consulted — resume compatibility is worker-name-only (RESUME_COMPATIBLE
 *  semantics). */
export function decideSteerResume(input: {
  session: { session_id: string; worker: string; started_at: string } | undefined;
  sessionUsable: boolean;
  durableWorkers: ReadonlySet<string>;
  predictedHead: string | undefined;
  resumeCompatible: boolean;
}): SteerResumeDecision {
  if (input.session === undefined) return 'cancel-today';
  if (!input.sessionUsable) return 'cancel-today';
  if (!input.durableWorkers.has(input.session.worker)) return 'cancel-today';
  if (input.predictedHead !== undefined && !input.resumeCompatible) return 'queue-downgrade';
  return 'stop-and-resume';
}

/** WP-6: the STORE-key grammar (pa `PWA_LANE_STORE_KEY_RE`) — a member lane's
 *  suffixed key passes the grammar gates the bare routing-key regex rejected.
 *  Covers the old `/^0_\d+$/` AND the bare `-?\d+_\d+` fallback together. */
function isPwaLaneKey(key: string): boolean {
  return PWA_LANE_STORE_KEY_RE.test(key);
}

/** The steer/cancel entry's tenant, with its role: the route line's
 *  `tenant_id` (stamped by every writer — the WP-5 sweep pins it), else the
 *  ledger task row; role via vi's fail-closed `tenantRoleCached`. A resolved
 *  tenant with an unreadable role reads MEMBER (fail-closed — the inverse
 *  failure is a leak); no tenant anywhere stays UNSUFFIXED with a loud warn
 *  (the legacy/operator default the writer-sweep pin backs). Mirrors
 *  enqueueRouteRecord's resolution. */
function steerTenant(
  entry: PwaRouteEntry,
  deps: PwaThreadSteerDeps,
): { tenantId: string | undefined; isOperatorRole: boolean } {
  const log = deps.thread.log;
  let tenantId: string | undefined;
  let db: ReturnType<typeof openLedger> | undefined;
  try {
    const lineTenant = (entry as PwaRouteEntry & { tenant_id?: string }).tenant_id;
    if (typeof lineTenant === 'string' && lineTenant !== '') tenantId = lineTenant;
    if (tenantId === undefined && typeof entry.task_id === 'string' && entry.task_id !== '') {
      db = openLedger(join(deps.thread.laneDeps.voiceInboxDir ?? voiceInboxDir(), 'ledger.sqlite'));
      const row = db
        .prepare('SELECT tenant_id FROM tasks WHERE task_id = ?')
        .get(entry.task_id) as { tenant_id?: unknown } | undefined;
      if (row && typeof row.tenant_id === 'string' && row.tenant_id !== '') tenantId = row.tenant_id;
    }
    if (tenantId !== undefined) {
      db ??= openLedger(join(deps.thread.laneDeps.voiceInboxDir ?? voiceInboxDir(), 'ledger.sqlite'));
      return { tenantId, isOperatorRole: tenantRoleCached(db, tenantId) === 'operator' };
    }
    log('warn', 'steer entry carried no tenant (no line field, no ledger row) — steering unsuffixed (legacy/operator default)', {
      task_id: String(entry.task_id ?? ''),
    });
    return { tenantId: undefined, isOperatorRole: true };
  } catch (err) {
    if (tenantId !== undefined) {
      log('warn', `steer-entry role read failed — treating the turn member (fail-closed): ${(err as Error).message}`, { tenant: tenantId });
      return { tenantId, isOperatorRole: false };
    }
    log('warn', `steer-entry tenant read failed — steering unsuffixed (legacy/operator default): ${(err as Error).message}`, {
      task_id: String(entry.task_id ?? ''),
    });
    return { tenantId: undefined, isOperatorRole: true };
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

/** Resolve the thread-store key a steer or cancel entry targets.
 *
 *  WP-6: the return value is the STORE key. The resource-derived branch stays
 *  as-is — pa's widened `PWA_LANE_RESOURCE_RE` (WP-3) already captures the
 *  `.t-<id>` suffix into m[2], so her resource yields the suffixed key and
 *  redirect/stop kills her worker instead of degrading to purge-only. The
 *  routedTo- and entry-derived branches apply `laneStoreKeyFor` (tenant from
 *  `steerTenant` above). */
function resolveSteerLaneKey(
  entry: PwaRouteEntry,
  conv: string,
  state: ConversationStateView,
  resourceMatch: RegExpExecArray | null,
  tenant: { tenantId: string | undefined; isOperatorRole: boolean },
  deps: PwaThreadSteerDeps,
): string | undefined {
  if (resourceMatch !== null) return `${resourceMatch[1]}_${resourceMatch[2]}`;
  const newestId = conv !== '' ? state.taskIds[0] : undefined;
  if (newestId !== undefined) {
    try {
      const routedTo = deps.pa.voiceInboxTaskStates([newestId]).get(newestId)?.routedTo;
      if (typeof routedTo === 'string' && isPwaLaneKey(routedTo)) {
        return laneStoreKeyFor(routedTo, tenant.tenantId, tenant.isOperatorRole);
      }
    } catch {
      /* fall through to the entry key */
    }
  }
  const own = `${entry.chat_id}_${entry.thread_id}`;
  return isPwaLaneKey(own) ? laneStoreKeyFor(own, tenant.tenantId, tenant.isOperatorRole) : undefined;
}

function taskIdsFor(deps: PwaThreadSteerDeps, entry: PwaRouteEntry, extra: readonly string[] = []): string[] {
  const ids = [
    ...(typeof entry.task_id === 'string' && entry.task_id !== '' ? [entry.task_id] : []),
    ...deps.pa.extractVoiceInboxTaskIds(entry.text),
    ...extra,
  ];
  return [...new Set(ids.filter((t) => typeof t === 'string' && t !== ''))];
}

/** Deliver ONE `kind:"steer"` entry into the pwa lane it targets. Never throws. */
export async function steerIntoPwaThreads(entry: PwaRouteEntry, deps: PwaThreadSteerDeps): Promise<PwaSteerResult> {
  const log = deps.thread.log;
  const mode: 'queue' | 'interrupt' = entry.steer_mode === 'interrupt' ? 'interrupt' : 'queue';
  // Set by the stop-and-resume fold: the killed-but-surviving session's id,
  // surfaced on the settled log line (`resume: true` + the session id).
  let resumedSessionId: string | undefined;
  let result: PwaSteerResult;
  try {
    result = await settle();
  } catch (err) {
    result = { settled: false, outcome: 'not-yet', resource: null, reason: (err as Error).message };
  }
  log('info', `pwa lane steer settled: ${result.outcome}`, {
    steer_outcome: result.outcome,
    task_id: String(entry.task_id ?? ''),
    resource: result.resource ?? '',
    mode,
    ref_id: String(entry.ref_id ?? ''),
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
    ...(resumedSessionId !== undefined ? { resume: true, session: resumedSessionId } : {}),
  });
  return result;

  async function settle(): Promise<PwaSteerResult> {
    const conv = entry.steer_conversation ?? '';
    let state: ConversationStateView = EMPTY_STATE;
    if (conv !== '') {
      try {
        state = deps.pa.voiceInboxConversationState(conv);
      } catch {
        state = EMPTY_STATE;
      }
    }
    const resource = state.workerResource ?? '';
    const m = resource !== '' ? deps.pa.PWA_LANE_RESOURCE_RE.exec(resource) : null;
    if (resource !== '' && m === null) {
      log('warn', 'dropping a pwa steer aimed at a non-pwa resource (never reaching across channels)', {
        task_id: String(entry.task_id ?? ''), resource, mode,
      });
      return { settled: true, outcome: 'dropped-non-pwa', resource };
    }
    const framed = `${deps.pa.steerPrefixFor(mode)}${entry.text}`;
    // Admission measures what the queueThreadInput arms (resume fold, wake,
    // append) really queue: the lean payload when the line carries one (a
    // resumed session never gets the cold packaging), else the cold text.
    // queueThreadInput (trimmed 1..4000) is the real consumer limit; the
    // createThread arm's goal is bounded by maxGoalChars only.
    const queuedInput = (pwaLeanText(entry) ?? entry.text).trim();
    if (queuedInput.length > deps.pa.STEER_MESSAGE_MAX) {
      // D1 parity (2026-11-12 dead-air wave): oversize is a PERMANENT
      // non-delivery — no steer deadline can shrink the text — so release the
      // entry as a framed turn instead of holding it to the deadline.
      return { settled: false, outcome: 'released', resource, reason: `steer message exceeds ${deps.pa.STEER_MESSAGE_MAX} characters`, release: true };
    }
    // WP-6: the tenant/role pair feeds the routedTo-/entry-derived branches of
    // the derivation; the resource branch needs neither (the widened pa regex
    // already yields the suffixed store key), so it is only resolved when the
    // resource missed.
    const tenant = m !== null ? { tenantId: undefined, isOperatorRole: true } : steerTenant(entry, deps);
    const laneKey = resolveSteerLaneKey(entry, conv, state, m, tenant, deps);
    if (laneKey === undefined) {
      return { settled: false, outcome: 'not-yet', resource, reason: 'no pwa lane resolvable for this steer' };
    }
    const conversationId = /^vi-[0-9a-f]{12}$/.test(conv) ? conv : undefined;
    // An answer to a pending question is not a redirect.
    const redirectId = entry.steer_mode === 'answer' ? undefined : entry.task_id;
    const store = deps.thread.store;
    const records = await store.listThreads(laneKey);
    // The ledger's resource names the record the dispatch identity (state.workerDispatchId)
    // belongs to — the interrupt arm's PRIMARY kill target. Since D3
    // (2026-11-12) the ledger-lagging fallback (runningRec) may kill too, but
    // only on the record's own runState.dispatchId (see killTarget below).
    const interruptTarget = m !== null ? records.find((r) => r.status === 'running' && r.n === Number(m[3])) : undefined;
    // The ledger's conversation worker resource LAGS the lane store: it is set when a
    // dispatch claims, or points at the newest-created task, which may already be done
    // while a sibling record of the same conversation is genuinely running (incident
    // 2026-10-14, vi-90ed2d0f63fd: the wake arm then minted a SECOND parallel record).
    // So when the resource names no running record, fall back to the newest running
    // record that carries this conversation (by conversationId or a shared voice task
    // id). Queued records stay out (existing behavior).
    let runningRec = interruptTarget;
    let runningMatchesConv = interruptTarget !== undefined
      && (conversationId === undefined || interruptTarget.conversationId === conversationId);
    if (interruptTarget === undefined && conversationId !== undefined) {
      const known = new Set(state.taskIds);
      const fallback = records
        .filter((r) => r.status === 'running'
          && (r.conversationId === conversationId || (r.voiceTaskIds ?? []).some((id) => known.has(id))))
        .sort((a, b) => b.n - a.n)[0];
      if (fallback !== undefined) {
        runningRec = fallback;
        runningMatchesConv = true;
      }
    }

    const workdir = join(deps.thread.laneDeps.paHomeDir ?? paHome(), 'topic-brains', laneKey);

    // D3 (2026-11-12, mode-keyed hard interrupt): an interrupt steer's target
    // is the ledger-named running record, else — ledger lagging — the newest
    // running record of THIS conversation (the same fallback the append arm
    // already trusts). The fallback kills only with the record's own
    // runState.dispatchId: the ledger's workerDispatchId names a DIFFERENT
    // record's dispatch and is not proof here.
    const killTarget =
      interruptTarget ??
      (mode === 'interrupt' && runningRec !== undefined && runningMatchesConv ? runningRec : undefined);

    if (killTarget !== undefined && mode === 'interrupt') {
      // --- Steer-resume gate (2026-10-08 steer-resume spec §WPC, D1–D4) ---
      // With the flag on and a resumable same-CLI captured session, the
      // interrupt becomes stop-and-resume (the session survives the kill).
      // 'cancel-today' AND 'queue-downgrade' (a foreign predicted head) fall
      // through to the kill arm — D3 (2026-11-12): an explicit interrupt is a
      // hard interrupt; a foreign head degrades only the RESUME.
      const steerResumeOn = deps.steerResume?.() === true;
      const steerSession = killTarget.session;
      const paSeam = deps.thread.laneDeps.pa;
      let resumeArm = false;
      let resumeSessionId: string | undefined;
      if (
        steerResumeOn && steerSession !== undefined
        && paSeam.isLaneSessionValid !== undefined && paSeam.laneResumeArgsFor !== undefined
      ) {
        const sessionUsable = await paSeam.isLaneSessionValid(steerSession, workdir).catch(() => false);
        const predictedHead =
          paSeam.parseBrainCarry?.(killTarget.pwa?.decision)?.chain?.[0] ?? steerSession.worker;
        const verdict = decideSteerResume({
          session: steerSession,
          sessionUsable,
          durableWorkers: STEER_RESUME_DURABLE_WORKERS,
          predictedHead,
          resumeCompatible: paSeam.laneResumeArgsFor(steerSession, predictedHead) !== undefined,
        });
        if (verdict === 'stop-and-resume') {
          resumeArm = true;
          resumeSessionId = steerSession.session_id;
        }
        // 'cancel-today' AND 'queue-downgrade' both fall through to the kill
        // arm (D3, 2026-11-12): an explicit interrupt is a hard interrupt — a
        // foreign predicted head degrades the RESUME (cancel-with-amnesia),
        // never the interrupt itself.
      }
      const dispatchId = killTarget === interruptTarget
        ? (state.workerDispatchId ?? killTarget.runState?.dispatchId ?? '')
        : (killTarget.runState?.dispatchId ?? '');
      const killResource = killTarget === interruptTarget
        ? resource
        : `pwa-${laneKey}-th${killTarget.n}`;
      if (dispatchId !== '') {
        deps.thread.engine.signalThreadInterrupt(killResource, killTarget.runSeq);
        let killed = 0;
        try {
          killed = await deps.pa.stopWorkerByResource(killResource, undefined, dispatchId);
        } catch {
          killed = 0;
        }
        if (killed > 0) {
          const seq = await store.bumpRunSeq(laneKey, killTarget.id);
          const fresh = seq === undefined ? undefined : await store.getThread(laneKey, killTarget.id);
          if (fresh !== undefined && fresh.status === 'running') {
            const foldConv = fresh.conversationId ?? conversationId;
            const drained = foldConv !== undefined
              ? records
                .filter((r) => r.status === 'queued' && r.lane !== 'chat' && r.conversationId === foldConv)
                .sort((a, b) => a.n - b.n)
              : [];
            // Take any already-queued pending inputs on the interrupted thread so
            // they are absorbed into the single steer re-dispatch rather than
            // lingering or being lost.
            const pendingInputs = typeof store.takePendingInput === 'function'
              ? await store.takePendingInput(laneKey, fresh.id).catch(() => [])
              : (fresh.pendingInput ?? []);
            // --- Stop-and-resume fold (D1): the killed session survives; the
            // drained goals + the raw steer text ride the record's pendingInput
            // so the refired dispatch resumes IN-session (mode:'resumed' at the
            // dispatch-time gate). Fall-throughs return to today's arm. ---
            if (resumeArm && drained.length + pendingInputs.length + 1 <= store.MAX_PENDING_INPUT_PER_THREAD) {
              if (drained.length > 0) {
                await store.cancelQueuedRecords(laneKey, drained.map((r) => r.id), `folded into ${fresh.id}`);
              }
              for (const pi of pendingInputs) {
                await store.queueThreadInput(laneKey, fresh.id, pi);
              }
              for (const r of drained) {
                const q = await store.queueThreadInput(laneKey, fresh.id, r.goal);
                if (!q.ok) {
                  // Never abort: the records are already cancelled; aborting
                  // would lose every drained goal. The failed goal's task ids
                  // still unite onto fresh below, so the fallback sweep reads
                  // them covered.
                  log('warn', `pwa steer resume fold refused a drained goal (${q.reason}); continuing`, {
                    lane: laneKey,
                    thread: fresh.id,
                  });
                }
              }
              const textToQueue = pwaLeanText(entry) ?? entry.text;
              const steerQueued = await store.queueThreadInput(laneKey, fresh.id, textToQueue);
              if (steerQueued.ok) {
                await store.updateThread(laneKey, fresh.id, {
                  // goal UNTOUCHED — the resume turn carries the raw inputs.
                  voiceTaskIds: taskIdsFor(deps, entry, [...(fresh.voiceTaskIds ?? []), ...drained.flatMap((r) => r.voiceTaskIds ?? [])]),
                  pwa: withRedirect({
                    ...(fresh.pwa ?? {}),
                    steer: 'interrupt',
                    ...(entry.q_id !== undefined ? { qId: String(entry.q_id) } : {}),
                    queuedTs: entry.ts ?? new Date().toISOString(),
                  }, entry.task_id),
                });
                const refire = await store.getThread(laneKey, fresh.id);
                if (refire !== undefined && refire.status === 'running') firePwaRecords(laneKey, [refire], deps.thread);
                const redirected = (killTarget.voiceTaskIds ?? []).filter((id) => id !== entry.task_id);
                resumedSessionId = resumeSessionId;
                return { settled: true, outcome: 'interrupted-dispatch', resource, ...(redirected.length > 0 ? { redirected } : {}) };
              }
              // The steer-text queue refused (cap race between check and
              // queue) — fall through to today's arm below.
            }
            const allDrainedTexts = [...pendingInputs, ...drained.map((r) => r.goal)];
            const goal = deps.pa.composeInterruptPrompt({
              runningText: fresh.goal,
              drained: allDrainedTexts,
              steerText: entry.text,
              interruptPrefix: deps.pa.STEER_PREFIX_INTERRUPT,
            });
            if (drained.length > 0) {
              await store.cancelQueuedRecords(laneKey, drained.map((r) => r.id), `folded into ${fresh.id}`);
            }
            await store.updateThread(laneKey, fresh.id, {
              goal,
              voiceTaskIds: taskIdsFor(deps, entry, [...(fresh.voiceTaskIds ?? []), ...drained.flatMap((r) => r.voiceTaskIds ?? [])]),
              ...(foldConv !== undefined ? { conversationId: foldConv } : {}),
              pwa: withRedirect({
                ...(fresh.pwa ?? {}),
                steer: 'interrupt',
                ...(entry.q_id !== undefined ? { qId: String(entry.q_id) } : {}),
                queuedTs: entry.ts ?? new Date().toISOString(),
              }, entry.task_id),
            });
            const refire = await store.getThread(laneKey, fresh.id);
            if (refire !== undefined && refire.status === 'running') firePwaRecords(laneKey, [refire], deps.thread);
            const redirected = (killTarget.voiceTaskIds ?? []).filter((id) => id !== entry.task_id);
            return { settled: true, outcome: 'interrupted-dispatch', resource, ...(redirected.length > 0 ? { redirected } : {}) };
          }
          // The run settled on its own between the kill and the bump — fall
          // through to the queue arm (handleSteer's precedent).
        }
        // killed === 0: the dispatch identity no longer matches — the queue arm.
      }
      // No provable dispatch identity: NO KILL — the queue arm (T3/T5 pins:
      // never a kill on a bare resource).
    }

    // --- The queue arm rides the session (WP-5, 2026-10-05 spec §3.2) ---
    // Two arms before today's createThread, both delivering the additive
    // follow-up INTO the lane's live record instead of minting a contextless
    // sibling. Neither cancels anything; both fall through to createThread on a
    // refusal, so every lane without the seams behaves exactly as it did.
    //
    // 1. Idle conversation -> wake the finished record through the pa-core
    //    decider (the same seam the route enqueue uses). No carry/chain: §2.1
    //    defers the CLI decision to dispatch time.
    if (runningRec === undefined && conversationId !== undefined) {
      const cont = deps.thread.laneDeps.pa.continueLaneConversation;
      if (cont !== undefined) {
        // The try guards the LOOK only. A throw here means nothing was
        // continued, so today's createThread is still the honest answer — but
        // once the decider has RETURNED, the record is already continued and
        // nothing below may fall through (see the pump guard).
        let woke: Awaited<ReturnType<NonNullable<typeof cont>>>;
        try {
          woke = await cont({
            key: laneKey,
            taskIds: taskIdsFor(deps, entry),
            text: pwaLeanText(entry) ?? entry.text,
            workdir,
            // WP2: an `answerAndResume` steer IS the operator's answer to a pending
            // input request of this task � wake the thread that ASKED, not a sibling.
            ...(entry.steer_mode === 'answer' ? { answerResume: true } : {}),
          });
        } catch (err) {
          log('warn', `pwa steer wake failed, creating as today: ${(err as Error).message}`, { lane: laneKey });
          woke = undefined;
        }
        if (woke !== undefined) {
          await markRedirect(deps.thread, laneKey, woke.threadId, redirectId);
          log('info', `pwa steer woke ${woke.threadId} (${woke.mode})`, {
            lane: laneKey,
            thread: woke.threadId,
            mode: woke.mode,
            task_id: String(entry.task_id ?? ''),
          });
          // The continuation is ALREADY durable — a pump failure is a warn and
          // still settles. Letting it throw would land on the outer catch's
          // `not-yet`, and re-delivery lands on `fallback-redelivery`, which
          // spawns a second record: the same text answered twice. The same
          // reasoning the append arm's id-patch guard below uses.
          await pumpPwaThreads(laneKey, deps.thread).catch((err: unknown) => {
            log('warn', `pwa steer pump after the wake failed; the record is continued anyway: ${(err as Error).message}`, {
              lane: laneKey,
              thread: woke.threadId,
            });
          });
          // WP2 gate 3 (2026-11-24): the settle resource names the record
          // actually woken (its own `pwa-<laneKey>-th<n>`), never the stale
          // conversation-level resource — that one names the ASKING record and
          // the wake may have resumed an older sibling (incident
          // vi-8d4bc6e282ea). Absent threadN (older pa/dist) keeps today's
          // value.
          return { settled: true, outcome: 'queued-into-lane', resource: woke.threadN !== undefined ? `pwa-${laneKey}-th${woke.threadN}` : resource };
        }
      }
    }

    // 2. In-flight record of THIS conversation -> append the RAW text to its
    //    pendingInput (the resumed prompt carries provenance; the bot's
    //    handleSteer queues raw messages too) and unite the voice task ids so
    //    the drained turn closes the follow-up task. A cap/validation refusal
    //    falls through to today's createThread (documented residual).
    //    An interrupt steer whose fallback record carries NO runState.dispatchId
    //    lands here too, with NO kill: the lagging ledger cannot prove the
    //    dispatch identity, and we never kill without it (D3 2026-11-12 — the
    //    kill arm now takes the fallback when the record's own identity proves
    //    it; only the unprovable residue reaches this arm).
    if (runningRec !== undefined && runningMatchesConv) {
      const textToQueue = pwaLeanText(entry) ?? entry.text;
      if (entry.steer_mode === 'answer') {
        // An answer carries the ASKING task's id, which the running record already
        // holds, so the task-id guard below would drop it. Dedupe by exact text instead.
        if (runningRec.pendingInput.includes(textToQueue.trim())) {
          return { settled: true, outcome: 'queued-into-lane', resource };
        }
        log('info', `pwa answer steer appends to the running record ${runningRec.id} (asking task already rides it)`, {
          lane: laneKey,
          thread: runningRec.id,
        });
      } else if (typeof entry.task_id === 'string' && entry.task_id !== '' && (runningRec.voiceTaskIds ?? []).includes(entry.task_id)) {
        // Idempotent redelivery: this task already rode the record, never queue twice.
        return { settled: true, outcome: 'queued-into-lane', resource };
      }
      // Marked BEFORE the input lands, so a drain can never see the words unmarked.
      await markRedirect(deps.thread, laneKey, runningRec.id, redirectId);
      const queued = await store.queueThreadInput(laneKey, runningRec.id, textToQueue);
      if (queued.ok) {
        const cap = deps.thread.store.threadStoreConfig().maxVoiceTaskIds;
        // Atomic union against the CURRENT record (appendVoiceTaskIds, under the store lock):
        // `runningRec` is the listThreads snapshot from before queueThreadInput, so a
        // read-modify-write from it would drop ids a concurrent writer landed since.
        const incoming = taskIdsFor(deps, entry);
        // The input is ALREADY durable, so a failed id patch is a warn and NOT a
        // fall-through: reporting a decline would make the caller mint a second
        // record and answer the same text twice (conversation-continuation.ts's
        // own id-patch guard, §2.3 step 5g).
        let united: string[] = [...new Set([...incoming, ...(runningRec.voiceTaskIds ?? [])])].slice(0, cap);
        try {
          united = (await store.appendVoiceTaskIds(laneKey, runningRec.id, incoming, { cap, newFirst: true })) ?? united;
        } catch (err) {
          log('warn', `pwa steer id patch failed; the input is queued anyway: ${(err as Error).message}`, {
            lane: laneKey,
            thread: runningRec.id,
          });
        }
        log('info', `pwa steer appended to the running record ${runningRec.id}`, {
          lane: laneKey,
          thread: runningRec.id,
          task_id: String(entry.task_id ?? ''),
          voice_task_ids: united,
        });
        return { settled: true, outcome: 'queued-into-lane', resource };
      }
      log('warn', `pwa steer append refused (${queued.reason}), creating as today`, { lane: laneKey, thread: runningRec.id });
    }

    mkdirSync(workdir, { recursive: true });
    const created = await store.createThread(laneKey, {
      title: deps.thread.pwaLanes.laneTurnTitle(entry.q_id !== undefined ? String(entry.q_id) : undefined),
      goal: framed,
      workdir,
      voiceTaskIds: taskIdsFor(deps, entry),
      ...(conversationId !== undefined ? { conversationId } : {}),
      startQueued: true,
      pwa: withRedirect({
        ...(entry.q_id !== undefined ? { qId: String(entry.q_id) } : {}),
        queuedTs: entry.ts ?? new Date().toISOString(),
        steer: 'queue',
        // Contract v8 (unified-lean-resumes): the route line's lean payload, kept
        // so a claim-time continuation wakes the incumbent with it, not the full goal.
        ...(pwaLeanText(entry) !== undefined ? { leanGoal: pwaLeanText(entry) } : {}),
      }, redirectId),
    });
    if (!created.ok) return { settled: false, outcome: 'not-yet', resource, reason: created.reason };
    await pumpPwaThreads(laneKey, deps.thread);
    return { settled: true, outcome: runningRec !== undefined ? 'queued-into-lane' : 'queued-into-topic', resource };
  }
}

/** `kind:"cancel"` on the unified pwa store: kill only with a matching
 *  dispatch id, then cancel every queued/running record of the lane carrying
 *  the task. Never throws. */
export async function handlePwaThreadCancel(entry: PwaRouteEntry, deps: PwaThreadSteerDeps): Promise<void> {
  const log = deps.thread.log;
  const store = deps.thread.store;
  const resource = entry.worker_resource ?? '';
  const m = resource !== '' ? deps.pa.PWA_LANE_RESOURCE_RE.exec(resource) : null;
  let killed = 0;
  const keys = new Set<string>();
  if (m !== null) {
    const key = `${m[1]}_${m[2]}`;
    keys.add(key);
    const dispatchId = entry.worker_dispatch_id;
    if (typeof dispatchId === 'string' && dispatchId !== '') {
      const running = (await store.listThreads(key).catch(() => []))
        .find((r) => r.status === 'running' && r.n === Number(m[3]));
      if (running !== undefined) deps.thread.engine.signalThreadInterrupt(resource, running.runSeq);
      try {
        killed = await deps.pa.stopWorkerByResource(resource, undefined, dispatchId);
      } catch (err) {
        log('warn', `pwa cancel kill failed: ${(err as Error).message}`, { resource });
      }
    } else {
      log('warn', 'pwa cancel without a dispatch id — no kill on a bare resource', { resource });
    }
  } else {
    if (resource === '') log('info', 'pwa cancel without a worker resource — purge only', { task_id: String(entry.task_id ?? '') });
    else log('warn', 'pwa cancel names a non-pwa resource — purge only, no kill', { resource });
    // WP-6: the purge key is the STORE key — a member cancel purges HER lane,
    // never the operator's.
    const entryTenant = steerTenant(entry, deps);
    keys.add(laneStoreKeyFor(`${entry.chat_id}_${entry.thread_id}`, entryTenant.tenantId, entryTenant.isOperatorRole));
  }
  let purged = 0;
  const taskId = entry.task_id;
  for (const key of keys) {
    if (typeof taskId === 'string' && taskId !== '') {
      try {
        for (const r of await store.listThreads(key)) {
          if ((r.status === 'queued' || r.status === 'running') && (r.voiceTaskIds ?? []).includes(taskId)) {
            if (await store.cancelOneThread(key, r.id)) purged++;
          }
        }
      } catch (err) {
        log('warn', `pwa cancel purge failed for lane ${key}: ${(err as Error).message}`, { key });
      }
    }
    await pumpPwaThreads(key, deps.thread).catch(() => {});
  }
  log('info', 'pwa cancel handled', {
    task_id: String(taskId ?? ''),
    resource,
    killed,
    purged,
    ref_id: String(entry.ref_id ?? ''),
  });
}
