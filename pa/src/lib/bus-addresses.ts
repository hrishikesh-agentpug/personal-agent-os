// AI-2 U-B1 — machine-qualified bus addresses (SPEC §11.4 row 1; PLAN §5
// item 1 is the binding design). A bus address is either
//   <session>              — local delivery, today's behavior, unchanged; or
//   <machine>/<session>    — cross-machine candidate; the machine prefix
//                            resolves against the known-machines registry
//                            (bus-machines.ts).
// Exactly one "/" separates the two segments; an empty machine or session
// segment, extra separators, and leading/trailing slashes refuse. Malformed
// forms must never fall through to a local write (the send path refuses
// loudly — SPEC §11.4: "never a silent local write").

import { validateAddress } from './bus-queue.js';

/** Machine names: lowercase letter first, then lowercase alphanumerics or "-",
 *  at most 32 characters (SPEC §3.1). */
export const BUS_MACHINE_RE = /^[a-z][a-z0-9-]{0,31}$/;
/** A voice-inbox conversation address, `conv:vi-<12 hex>`. */
export const BUS_CONV_RE = /^conv:vi-[0-9a-f]{12}$/;
/** A lane address, `lane:<key>` with key `^-?\d+_\d+$`; member-store suffixes
 *  such as `.t-…` are never addressable. */
export const BUS_LANE_RE = /^lane:-?\d+_\d+$/;

export type BusAddressKind = 'session' | 'mailbox' | 'conversation' | 'lane' | 'other';

/** Kinds a cross-machine send may target. */
export const BUS_XM_KINDS: readonly BusAddressKind[] = ['session', 'mailbox', 'conversation', 'lane'];

/** Classify a LOCAL (unqualified) address. First match wins; anything invalid
 *  is `other`. */
export function busAddressKind(local: string): BusAddressKind {
  if (typeof local !== 'string') return 'other';
  if (/^[a-z][a-z0-9._-]*@[a-z0-9._-]+#\d+$/i.test(local)) return 'session';
  if (/^[a-z][a-z0-9._-]*@[a-z0-9._-]+$/i.test(local)) return 'mailbox';
  if (BUS_CONV_RE.test(local)) return 'conversation';
  if (BUS_LANE_RE.test(local)) return 'lane';
  return 'other';
}

/** `<machine>/<local>`. Throws on a bad machine or a bad local part. */
export function qualifyAddress(machine: string, local: string): string {
  if (typeof machine !== 'string' || !BUS_MACHINE_RE.test(machine)) {
    throw new Error(`invalid machine segment "${String(machine)}"`);
  }
  const check = validateAddress(local);
  if (!check.ok) throw new Error(`invalid local address "${String(local)}": ${check.error}`);
  return `${machine}/${local}`;
}

export interface ParsedBusAddressOk {
  ok: true;
  /** Machine prefix of a `<machine>/<session>` address; undefined for a
   *  session-only (local) address. */
  machine?: string;
  session: string;
}

export interface ParsedBusAddressErr {
  ok: false;
  error: string;
}

export type ParsedBusAddress = ParsedBusAddressOk | ParsedBusAddressErr;

/** Parse a bus address into its local / machine-qualified form. Returns
 *  {ok} rather than throwing so callers can refuse loudly with the reason. */
export function parseBusAddress(raw: string): ParsedBusAddress {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, error: 'address must be a non-empty string' };
  }
  if (!raw.includes('/')) {
    return { ok: true, session: raw };
  }
  const parts = raw.split('/');
  if (parts.length !== 2) {
    return { ok: false, error: `exactly one "/" separator is allowed, got ${parts.length - 1}` };
  }
  const [machine, session] = parts;
  if (machine.length === 0) {
    return { ok: false, error: 'empty machine segment (leading "/")' };
  }
  if (session.length === 0) {
    return { ok: false, error: 'empty session segment (trailing "/")' };
  }
  if (!BUS_MACHINE_RE.test(machine)) {
    return { ok: false, error: `invalid machine segment "${machine}"` };
  }
  return { ok: true, machine, session };
}
