/**
 * policy/decide — the ONE decision function of the routing-policy funnel
 * (WP-RP14, SPEC §2.8).
 *
 * Four kinds of card ask one question, so one function answers it. `applied`
 * keeps or undoes a landed change; `tap` applies or discards a change waiting for
 * a tap; `undo-drift` is the T6 escape when the settings moved under the change;
 * `violation` recompiles or mutes. The label the operator pressed is mapped to a
 * choice key by `text.ts` — labels are the only strings that act.
 *
 * The check order is §2.8's and it is the contract:
 *   1. kind/key/choice valid          → else `refused`
 *   2. the record exists and is decidable (not `superseded`/`undone`/`discarded`/
 *      `restored`, and inside its window) → else `not-applicable` with T-NA
 *   3. the EFFECT, inside LK1
 *   4. the state/record update
 *   5. the outcome text
 *
 * It NEVER throws: a card consumer must not die because a decision could not be
 * applied, and the operator's answer is already in the ledger either way.
 *
 * `via: 'pwa'` is authorized by the consumer having matched the request id
 * stored on the card row in PT3 — so this function requires that row to exist and
 * still be pending. `via: 'cli'` has no such requirement: the operator's terminal
 * needs no authorization.
 */

import {
  mutatePolicyState,
  readApplyRecord,
  readPolicyState,
  withPolicyLock,
  writeApplyRecord,
  type ApplyRecord,
} from './store.js';
import { applyPolicyDelta, undoApply } from './apply.js';
import { MUTE_MS, T_NA, choiceForLabel, type DecisionChoice, type DecisionKind } from './text.js';

export type DecideStatus = 'applied' | 'refused' | 'not-applicable' | 'failed';

export interface DecisionOutcome {
  status: DecideStatus;
  /** What the operator reads when the decision task completes. */
  text: string;
  /** Set when the consumer must open a follow-up card (T4 refusal / T6 drift). */
  card?: { kind: DecisionKind; key: string; detail?: string };
  /** Set when the refusal left the config needing a fresh compile. */
  forceCompile?: boolean;
}

export interface DecideInput {
  kind: string;
  key: string;
  choice: string;
  via: 'pwa' | 'cli';
}

export interface DecideDeps {
  apply?: typeof applyPolicyDelta;
  undo?: typeof undoApply;
  clock?: () => number;
  /** LK1 — injectable so the E2E can prove the scope of what runs under it. */
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
}

const KEY_RE = /^(ra|rv)-[0-9a-f]{12}$/;

/** §2.8's check 2 — a record in one of these states can no longer be decided. */
const DECIDABLE: ReadonlySet<ApplyRecord['status']> = new Set<ApplyRecord['status']>([
  'applied',
  'pending-tap',
  'partially-applied',
]);

const CHOICE_BY_KIND: Record<DecisionKind, readonly DecisionChoice[]> = {
  applied: ['keep', 'undo', 'later'],
  tap: ['apply', 'discard', 'later'],
  'undo-drift': ['undo-anyway', 'keep', 'later'],
  violation: ['recompile', 'mute', 'later'],
};

const TEXT: Record<string, string> = {
  keep: 'Kept. The change stays as it is.',
  undo: 'Undone. Your routing settings are back to what they were.',
  apply: 'Applied. The waiting change is now in force.',
  discard: 'Discarded. The waiting change was dropped.',
  'undo-anyway': 'Undone, including the later changes to those same settings.',
  recompile: 'Recompiling from your policy.',
  mute: 'Muted for 7 days.',
  later: 'No action taken for now.',
  refused: 'That could not be done, so nothing changed.',
};

/** The ops of a record that never landed — what a tap Apply realizes. */
function pendingOps(rec: ApplyRecord): Array<{ op: 'set'; path: string; value: unknown } | { op: 'remove'; path: string }> {
  return rec.ops
    .filter((o) => o.tap && !o.applied)
    .map((o) =>
      o.after.present
        ? { op: 'set' as const, path: o.path, value: o.after.value }
        : { op: 'remove' as const, path: o.path },
    );
}

/** The ops of a record that DID land — what an Undo reverses. */
function appliedOps(rec: ApplyRecord): Array<{ op: 'set'; path: string; value: unknown } | { op: 'remove'; path: string }> {
  return rec.ops
    .filter((o) => o.applied)
    .map((o) =>
      o.before.present
        ? { op: 'set' as const, path: o.path, value: o.before.value }
        : { op: 'remove' as const, path: o.path },
    );
}

/** A drift refusal names the paths that moved, in plain words. */
function driftCard(kind: DecisionKind, key: string, paths: readonly string[] | undefined): DecisionOutcome['card'] {
  const sentence = (paths ?? []).join(', ');
  return { kind, key, detail: sentence };
}

/**
 * Apply one decision. Never throws; see the header for the check order.
 */
export async function decideRoutingPolicy(
  input: DecideInput,
  deps: DecideDeps = {},
): Promise<DecisionOutcome> {
  const apply = deps.apply ?? applyPolicyDelta;
  const undo = deps.undo ?? undoApply;
  const clock = deps.clock ?? (() => Date.now());
  const lock = deps.withLock ?? withPolicyLock;

  try {
    // --- 1. kind / key / choice -------------------------------------------
    const kind = input.kind as DecisionKind;
    if (!Object.prototype.hasOwnProperty.call(CHOICE_BY_KIND, kind)) {
      return { status: 'refused', text: `${TEXT.refused} (${input.kind} is not a decision this policy asks.)` };
    }
    if (typeof input.key !== 'string' || !KEY_RE.test(input.key)) {
      return { status: 'refused', text: `${TEXT.refused} (${String(input.key)} is not a decision id.)` };
    }
    const choice = input.choice as DecisionChoice;
    if (!CHOICE_BY_KIND[kind].includes(choice)) {
      return { status: 'refused', text: `${TEXT.refused} (${input.choice} is not a choice on that card.)` };
    }
    const via = input.via === 'cli' ? 'cli' : 'pwa';

    // --- 2. the record exists and is decidable ----------------------------
    if (kind === 'violation') {
      const state = await readPolicyState();
      const card = state.cards.find((c) => c.key === input.key);
      if (card === undefined) return { status: 'not-applicable', text: T_NA };
      if (via === 'pwa' && card.status !== 'pending') return { status: 'not-applicable', text: T_NA };

      // --- 3/4. the effect, then the state update -------------------------
      if (choice === 'recompile') {
        await lock(() => mutatePolicyState((s) => {
          s.forceCompile = true;
        }));
      } else if (choice === 'mute') {
        const until = new Date(clock() + MUTE_MS).toISOString();
        const ids = card.assertionIds ?? [];
        await lock(() => mutatePolicyState((s) => {
          for (const id of ids) s.mutes[id] = until;
        }));
      }
      return { status: 'applied', text: TEXT[choice] };
    }

    const rec = await readApplyRecord(input.key);
    if (rec === null || !DECIDABLE.has(rec.status)) return { status: 'not-applicable', text: T_NA };

    if (kind === 'applied' && choice === 'undo') {
      const result = await undo(input.key);
      if (result.status === 'refused') {
        if (result.reason === 'expired') return { status: 'not-applicable', text: T_NA };
        if (result.reason === 'drifted') {
          // §2.8: a drift refusal is the T6 card's whole reason to exist.
          return {
            status: 'refused',
            text: `${TEXT.refused} (the settings moved after this was applied.)`,
            card: driftCard('undo-drift', input.key, result.paths),
          };
        }
        return { status: 'failed', text: `${TEXT.refused} (${result.reason ?? 'the undo could not be completed'})` };
      }
      // The record `undoApply` wrote is the one to stamp — stamping the copy
      // read BEFORE the undo would put `applied` back over `undone`.
      await markDecided(result.record ?? rec, via, clock, lock);
      return { status: 'applied', text: TEXT.undo };
    }

    if (kind === 'undo-drift' && choice === 'undo-anyway') {
      const result = await undo(input.key, { force: true });
      if (result.status !== 'applied') {
        return { status: 'failed', text: `${TEXT.refused} (${result.reason ?? 'the undo could not be completed'})` };
      }
      await markDecided(result.record ?? rec, via, clock, lock);
      return { status: 'applied', text: TEXT['undo-anyway'] };
    }

    if (kind === 'tap' && choice === 'apply') {
      const ops = pendingOps(rec);
      if (ops.length === 0) return { status: 'not-applicable', text: T_NA };
      // §2.8: the drift base is the record's postTargetsHash, or its
      // preTargetsHash when nothing was auto-applied.
      const base = rec.postTargetsHash ?? rec.preTargetsHash;
      const result = await apply({ ops, tapOps: ops, compiledTargetsHash: base, policyHash: rec.policyHash });
      if (result.status === 'refused') {
        if (result.reason === 'drifted') {
          // T4 + a fresh compile: the settings moved, so this delta is stale.
          await lock(() => mutatePolicyState((s) => {
            s.forceCompile = true;
          }));
          return {
            status: 'refused',
            text: `${TEXT.refused} (the settings moved after this was compiled.)`,
            card: driftCard('tap', input.key, result.paths),
            forceCompile: true,
          };
        }
        return { status: 'failed', text: `${TEXT.refused} (${result.reason ?? 'the change could not be applied'})` };
      }
      return { status: 'applied', text: TEXT.apply };
    }

    if (kind === 'tap' && choice === 'discard') {
      await lock(async () => {
        await writeApplyRecord({ ...rec, status: 'discarded', decidedAt: new Date(clock()).toISOString(), decidedVia: via });
      });
      return { status: 'applied', text: TEXT.discard };
    }

    // `keep` and `later` on either card kind: the record stays as it is, with the
    // decision stamped so the CLI and the audit can see it was considered.
    if (choice === 'keep' || choice === 'later') {
      await markDecided(rec, via, clock, lock);
      return { status: 'applied', text: TEXT[choice] };
    }

    return { status: 'refused', text: TEXT.refused };
  } catch (err) {
    return { status: 'failed', text: `${TEXT.refused} (${err instanceof Error ? err.message : String(err)})` };
  }
}

/** Stamp `decidedAt`/`decidedVia` on the record, inside LK1. `keep` leaves
 *  `status` alone — §2.8: status `applied` stays. */
async function markDecided(
  rec: ApplyRecord,
  via: 'pwa' | 'cli',
  clock: () => number,
  lock: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<void> {
  await lock(async () => {
    await writeApplyRecord({ ...rec, decidedAt: new Date(clock()).toISOString(), decidedVia: via });
  });
}

export { choiceForLabel };
export type { DecisionChoice, DecisionKind };
