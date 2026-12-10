/**
 * Receiver-side privacy fence on the queue envelope (SPEC §3.8; PLAN §4.7).
 * This is the security boundary between the Personal and Work machines: the
 * ingest gate calls it on every envelope found in a peer's spool BEFORE the
 * envelope can reach a queue, and the RECEIVER decides. Default-deny: only
 * `coordination` crosses, only to an addressee that exists here, only with a
 * clean body, and only when the claimed origin matches the authenticated peer.
 *
 * The checks run in the SPEC §3.8 order and the first failure wins:
 *   1 bad-shape (not an object; `kind` present and not `message`)
 *   2 bad-origin  3 profile-mismatch  4 missing-tags  5 bad-shape (fields)
 *   6 oversize  7 class-denied  8 unknown-addressee  9 secret-pattern
 * Check 10, `rate-limited`, is applied by ingest after the fence allows; so are
 * checks 11 and 12, `unpaired` and `reply-mismatch` (the pairing check on
 * conversation mail from one of the operator's own profiles, bus-pairs.ts).
 *
 * A refusal `reason` is a short fixed sentence: it never quotes the body.
 * Addressee existence is injected (`ctx.addresseeExists`): the fence decides
 * WHICH addresses may be probed, the caller knows how to probe them.
 */
import {
  BUS_XM_KINDS,
  busAddressKind,
  type BusAddressKind,
} from './bus-addresses.js';
import { BUS_DOOR_ADDRESS } from './bus-pairs.js';
import {
  BUS_ID_RE,
  BUS_MAX_HOPS,
  isValidBusSenderProfile,
  isValidFromAddress,
  validateAddress,
  type BusSenderProfile,
} from './bus-queue.js';
import { redactSecrets } from './redact.js';

/** Cross-machine body cap (the local cap stays 16384). */
export const BUS_XM_MAX_BODY_CHARS = 8192;
/** Wire JSON byte cap (the receiver also enforces it on the declared size). */
export const BUS_XM_MAX_BYTES = 65536;

export type BusRefusalCode =
  | 'bad-shape'
  | 'bad-origin'
  | 'profile-mismatch'
  | 'missing-tags'
  | 'oversize'
  | 'class-denied'
  | 'unknown-addressee'
  | 'secret-pattern'
  | 'rate-limited'
  | 'unpaired'
  | 'reply-mismatch';

export interface BusFenceContext {
  /** The authenticated peer: the owner of the spool directory. */
  peer: string;
  /** The profile the machine list records for the peer. */
  peerProfile: BusSenderProfile | undefined;
  /** This machine's name. */
  selfMachine: string;
  /** Does this local address exist here? Called only for a kind in
   *  BUS_XM_KINDS. A member conversation must read as `false`. */
  addresseeExists: (local: string, kind: BusAddressKind) => Promise<boolean>;
  /** The `lane:<key>` address the door alias (`lane:inbox`) stands for here;
   *  undefined = this machine has no door. */
  doorLane?: string;
}

export type BusFenceVerdict =
  | { allowed: true; local: string; kind: BusAddressKind }
  | { allowed: false; code: BusRefusalCode; reason: string };

const refuse = (code: BusRefusalCode, reason: string): BusFenceVerdict => ({ allowed: false, code, reason });

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export async function checkBusFence(envelope: unknown, ctx: BusFenceContext): Promise<BusFenceVerdict> {
  // 1. bad-shape: container.
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return refuse('bad-shape', 'fence: envelope is not an object');
  }
  const e = envelope as Record<string, unknown>;
  if (e.kind !== undefined && e.kind !== 'message') {
    return refuse('bad-shape', 'fence: kind is present and is not "message"');
  }

  // 2. bad-origin: `from` must be `<peer>/<local>`, valid as a queue sender.
  const from = e.from;
  if (typeof from !== 'string' || !from.includes('/')) {
    return refuse('bad-origin', 'fence: from is missing or not machine-qualified');
  }
  const fromParts = from.split('/');
  if (fromParts.length !== 2 || fromParts[0] !== ctx.peer || !isValidFromAddress(from)) {
    return refuse('bad-origin', 'fence: from does not match the authenticated peer');
  }

  // 3. profile-mismatch: a claim that contradicts (or cannot be checked
  // against) the machine list never passes.
  if (e.sender_profile !== undefined && e.sender_profile !== null) {
    if (ctx.peerProfile === undefined || e.sender_profile !== ctx.peerProfile) {
      return refuse('profile-mismatch', 'fence: sender_profile does not match the machine list for this peer');
    }
  }

  // 4. missing-tags.
  if (e.sender_profile === undefined || e.sender_profile === null || e.class === undefined || e.class === null) {
    return refuse('missing-tags', 'fence: sender_profile and class are both required');
  }

  // 5. bad-shape: field validity.
  if (!isValidBusSenderProfile(e.sender_profile)) {
    return refuse('bad-shape', 'fence: sender_profile is not a valid profile');
  }
  if (typeof e.id !== 'string' || !BUS_ID_RE.test(e.id)) {
    return refuse('bad-shape', 'fence: id is not a bus id');
  }
  if (typeof e.to !== 'string') {
    return refuse('bad-shape', 'fence: to is not a string');
  }
  if (typeof e.ts !== 'string' || !ISO_RE.test(e.ts) || !Number.isFinite(Date.parse(e.ts))) {
    return refuse('bad-shape', 'fence: ts is not an ISO timestamp');
  }
  if (typeof e.hops !== 'number' || !Number.isInteger(e.hops) || e.hops < 0 || e.hops >= BUS_MAX_HOPS - 1) {
    return refuse('bad-shape', 'fence: hops is not an allowed integer');
  }
  if (typeof e.body !== 'string' || e.body.length === 0) {
    return refuse('bad-shape', 'fence: body is not a non-empty string');
  }
  if (e.reply_to !== undefined && e.reply_to !== null && typeof e.reply_to !== 'string') {
    return refuse('bad-shape', 'fence: reply_to is not null or a string');
  }
  if (e.fresh !== undefined && e.fresh !== null && typeof e.fresh !== 'boolean') return refuse('bad-shape', 'fence: fresh is not a boolean');

  // 6. oversize.
  if (e.body.length > BUS_XM_MAX_BODY_CHARS) {
    return refuse('oversize', `fence: body exceeds ${BUS_XM_MAX_BODY_CHARS} characters`);
  }

  // 7. class-denied: only coordination crosses; memory, secret, member-data
  // and anything unknown never do.
  if (e.class !== 'coordination') {
    return refuse('class-denied', 'fence: only the coordination class crosses machines');
  }

  // 8. unknown-addressee: `to` is `<self>/<local>`, an allowed kind, and it
  // exists. The reason is identical for every cause so nothing is revealed
  // about what does or does not exist here.
  const unknown = (): BusFenceVerdict => refuse('unknown-addressee', 'fence: no such addressee on this machine');
  const toParts = e.to.split('/');
  if (toParts.length !== 2 || toParts[0] !== ctx.selfMachine) return unknown();
  let local = toParts[1];
  if (local === BUS_DOOR_ADDRESS) {
    if (ctx.doorLane === undefined) return unknown();
    local = ctx.doorLane;
  }
  if (!validateAddress(local).ok) return unknown();
  const kind = busAddressKind(local);
  if (!BUS_XM_KINDS.includes(kind)) return unknown();
  let exists = false;
  try {
    exists = await ctx.addresseeExists(local, kind);
  } catch {
    exists = false;
  }
  if (!exists) return unknown();

  // 9. secret-pattern: the existing redaction patterns over the body.
  if (redactSecrets(e.body) !== e.body) {
    return refuse('secret-pattern', 'fence: body matches a secret pattern');
  }

  return { allowed: true, local, kind };
}
