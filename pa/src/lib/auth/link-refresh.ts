/**
 * `refreshAuthLink(requestId)` — the tap-time read behind the phone card's
 * "Continue with <provider>" button (evergreen sign-in card, 2026-09-28
 * spec). A hosted OAuth URL lives ~60 s; the card it lives on outlives it by
 * an order of magnitude, and a re-drive replaces the child that minted the
 * PKCE verifier the URL is bound to. So a tap cannot trust the URL sitting
 * in `params_json` — it must resolve the link belonging to the run that is
 * ALREADY LIVE.
 *
 * That is the load-bearing constraint and the reason no server-spawned
 * child appears here: a pasted authorization code can only be redeemed by
 * the process that generated its `code_verifier`, so a URL minted by a child
 * this function spawned could never complete consent. The driver publishes
 * each live child's URL onto the run record (`publishRunLink`); this reads
 * it back and rotates it into the card.
 *
 * Outcome contract (the HTTP layer maps these, it does not infer them):
 *   refreshed       — a live run's `https://` URL was written into the card
 *   starting        — either no live run (a relogin run was started, and the
 *                     driver's own mint will publish a card shortly) or a
 *                     live run mid-re-drive, whose link lands in seconds
 *                     (2026-09-30 deviation D2 — the re-drive gap)
 *   answered        — the card is already resolved; it was left alone
 *   unknown-request — no such row for this tenant (indistinguishable from
 *                     another tenant's row, on purpose)
 *   spawn-failed    — no live run and no way to start one
 *
 * Every side-effecting dependency is injectable through `opts` so the test
 * is hermetic: no real ledger, no real run-state file, no real spawn.
 */

import { readRow } from './store.js';
import { updateRequestAuthUrl, type BrokerDeps } from './broker-api.js';
import {
  readRunState,
  verifyRunLive,
  type ReloginRunRecord,
  type RunSnapshotFn,
  type RunState,
} from './relogin-run-state.js';
import { runKeyFor } from './provider-registry.js';
import { SHAPE_DEFAULT_EXPIRY_SECONDS, type AuthShape } from './shapes.js';

export type LinkRefreshResult =
  | { ok: true; status: 'refreshed'; url: string; rotatedAt: string }
  | { ok: true; status: 'starting' }
  | { ok: true; status: 'answered' }
  | { ok: false; status: 'unknown-request' | 'spawn-failed'; detail: string };

export interface RefreshAuthLinkOpts {
  /** Caller's tenant. A mismatch is reported as `unknown-request` — the
   *  existence of another tenant's card must not be observable. */
  tenantId?: string;
  /** Start a relogin run for the provider; `true` = a run is on its way. */
  spawnAutoRelogin?: (provider: string) => Promise<boolean>;
  /** Run-state reader (default: the module's own lock-free `readRunState`). */
  readRunState?: () => Promise<RunState>;
  /** Liveness test seams (2026-09-30, spec §0 link-refresh). Liveness is
   *  `verifyRunLive`, not the bare pid check: on a pid-reuse accident the
   *  recorded pid answers "alive" while belonging to somebody else, and
   *  serving THAT run's link hands the operator a dead URL. All three are
   *  optional; production resolves to the real process snapshot. */
  snapshotFn?: RunSnapshotFn;
  isAlive?: (pid: number) => boolean;
  now?: () => number;
}

const UNKNOWN: LinkRefreshResult = {
  ok: false,
  status: 'unknown-request',
  detail: 'unknown request',
};

/** A card just re-linked deserves a fresh window, so the broker row's
 *  expiry is extended by the shape's default widget lifetime (what a fresh
 *  mint of that shape would have granted). An unrecognized shape falls back
 *  to S1's, the most generous default the table carries. */
function expirySecondsFor(shape: string): number {
  const key = (shape in SHAPE_DEFAULT_EXPIRY_SECONDS ? shape : 'S1') as AuthShape;
  return SHAPE_DEFAULT_EXPIRY_SECONDS[key];
}

export async function refreshAuthLink(
  requestId: string,
  opts: RefreshAuthLinkOpts = {},
  deps: BrokerDeps = {}
): Promise<LinkRefreshResult> {
  let brokerRow: ReturnType<typeof readRow>;
  try {
    brokerRow = readRow(requestId);
  } catch {
    return UNKNOWN; // a torn/unreadable row is indistinguishable from absence
  }
  if (!brokerRow) return UNKNOWN;
  if (opts.tenantId !== undefined && opts.tenantId !== brokerRow.tenant_id) {
    return UNKNOWN; // cross-tenant: same answer as "no such card"
  }

  const provider = brokerRow.provider ?? '';
  const readState = opts.readRunState ?? readRunState;
  let rec: ReloginRunRecord | undefined;
  try {
    // Runs are keyed on the CREDENTIAL FAMILY's driver via `runKeyFor`, never
    // on the card's raw provider name — a lookup keyed on the provider the
    // card names would miss the family driver's live run.
    rec = (await readState()).active[runKeyFor(provider)];
  } catch {
    rec = undefined;
  }

  const live = await verifyRunLive(rec, {
    snapshotFn: opts.snapshotFn,
    isAlive: opts.isAlive,
    now: opts.now?.(),
  });
  // A live run is only worth serving when its published link is a USABLE
  // https URL — after a re-drive's `clearRunLink` there is none, and a junk
  // non-https value is exactly as unredeemable as an absent one (D2).
  const liveUrl =
    live && typeof rec?.auth_url === 'string' && rec.auth_url.startsWith('https://') ? rec.auth_url : undefined;

  if (liveUrl !== undefined) {
    const url = liveUrl;
    try {
      const res = await updateRequestAuthUrl(
        requestId,
        url,
        { expiresSeconds: expirySecondsFor(brokerRow.shape) },
        deps
      );
      if (!res.changed) {
        // The card resolved between the read and the write — an answered
        // consent is history and is never resurrected.
        return { ok: true, status: 'answered' };
      }
    } catch {
      return { ok: false, status: 'spawn-failed', detail: 'card update failed' };
    }
    return {
      ok: true,
      status: 'refreshed',
      url,
      rotatedAt: rec?.link_rotated_at ?? new Date().toISOString(),
    };
  } else if (live) {
    // LIVE but with no usable https URL — the re-drive gap (2026-09-30,
    // deviation D2). The driver un-publishes the previous iteration's link
    // before spawning the next child (`clearRunLink`), so in this window the
    // run is alive and the card is honest: the next iteration publishes in
    // seconds. A junk non-https value is the same case by consequence — a
    // link that cannot be redeemed is the same as no link. Starting a SECOND
    // run here would fight the live one for the slot AND hand the operator
    // two cards, so this arm answers `starting` and never spawns.
    return { ok: true, status: 'starting' };
  }

  // DEAD run (or no run at all). Starting one is the only recovery — a link
  // from a dead run is unredeemable, and there is no live run to wait on.
  let started = false;
  try {
    started = (await opts.spawnAutoRelogin?.(provider)) === true;
  } catch {
    started = false;
  }
  if (!started) {
    return {
      ok: false,
      status: 'spawn-failed',
      detail: 'no live sign-in run and no way to start one',
    };
  }
  return { ok: true, status: 'starting' };
}
