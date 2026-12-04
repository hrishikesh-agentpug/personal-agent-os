// Operational switch kept on purpose (operator 2026-12-01): PA_AUTH_AUTO_RELOGIN. Only rollout safety switches are retired.
/**
 * `maybeAutoRelogin` — the auto-triggered arm of the agy phone-reauth wave
 * (2026-09-28 spec §2g + §3 unattended-safety bounds). Called from
 * `worker-exec.ts`'s Rule-A exit path (dynamic import, fire-and-forget) when
 * a failing agy dispatch's combined error matches the OAuth-expiry text.
 *
 * The spawn model is F10: a DETACHED `pa auth relogin --provider agy
 * --source auto` child, never in-process. The child goes through the normal
 * arm → `acquireRun` → driver, so every spawn-side check here is advisory
 * dedup — the run-state lock is the correctness boundary.
 *
 * `evaluateAutoRelogin` is the PURE decision over an injected ctx (the async
 * fn is I/O plumbing only — S5: the seams ARE the contract). Order of gates
 * mirrors §3 cheap-first: provider resolution → not-agy → kill
 * switch → profile → quiet window → fresh-creds veto (binds learned rows only —
 * no seeded row carries `cred_file` since 2026-10-06) → live-request dedup →
 * run-active → auto backoff. The state-dependent gates (run-active, spacing,
 * unanswered-24h) are evaluated in a SECOND pass so the fresh-creds veto
 * never pays a state-file read.
 *
 * `attended` (2026-10-05 wave) marks an OPERATOR-PRESENT ask — the sign-in
 * card tap in voice-inbox's refresh-link route, not the failure trigger. It
 * bypasses exactly the three gates that exist to protect a SLEEPING operator
 * (quiet window, spacing, unanswered-24h cap) and NOTHING else: eligibility,
 * the kill switch, no-profile, fresh-creds, live-request dedup and run-active
 * all still bind, and the spawned child's `acquireRun` remains the real
 * mutual-exclusion boundary. Absent/false is byte-identical to pre-2026-10-05
 * behavior, so the unattended worker-exec trigger is untouched by default.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { join } from 'node:path';
import { repoRootFromModule } from '../git-root.js';
import { log } from '../log.js';
import { isProcessAlive } from '../../worker-pids.js';
import { listRows, type AuthRequestRow } from './store.js';
import { resolveCliAuthProfile, familyDriverFor } from './provider-registry.js';
import { evaluateCredFile } from './cred-file-probe.js';
import {
  isRunLive,
  noteAutoSpawn,
  readRunState,
  verifyRunLive,
  type ReloginRunRecord,
  type RunState,
  type RunSnapshotFn,
} from './relogin-run-state.js';

export const QUIET_START_H = 0;
export const QUIET_END_H = 7; // local wall clock — the operator's night
export const AUTO_SPACING_MS = 30 * 60 * 1000;
export const AUTO_MAX_UNANSWERED_24H = 2;
export const REQUEST_STATUSES_LIVE = new Set(['pending', 'exchanging']);

const DAY_MS = 24 * 60 * 60 * 1000;
/** Terminal statuses that do NOT count toward the unanswered-24h cap —
 *  'busy' is listed per spec §3 (a refused second run never proves the
 *  first went unanswered). 'quota_exhausted' (2026-10-06): the child was
 *  signed in; nothing was asked of the operator. */
const UNANSWERED_EXEMPT = new Set(['completed', 'already_logged_in', 'quota_exhausted', 'busy']);
const TAPPED_ROW_EXEMPT = true;

export interface AutoReloginDeps {
  readState?: () => Promise<RunState>;
  pendingRequests?: () => AuthRequestRow[]; // default listRows()
  credProbe?: (provider: string) => 'fresh' | 'stale'; // default: resolveCliAuthProfile → evaluateCredFile
  isAlive?: (pid: number) => boolean; // default isProcessAlive
  now?: () => number;
  hour?: () => number; // local hour, default new Date().getHours()
  env?: Record<string, string | undefined>; // default process.env
  /** Threaded into `AutoReloginCtx.exceptRequestId` — the sign-in card the
   *  operator tapped. The auto-trigger passes nothing (it has no card). */
  exceptRequestId?: string;
  /** Threaded into `AutoReloginCtx.attended` — the operator is present and
   *  asking (a card tap), so the three sleep-protection gates are skipped.
   *  The failure-trigger path leaves it unset, which is unattended. */
  attended?: boolean;
  spawnFn?: (argv0: string, argv: string[], opts: object) => { pid?: number; unref(): void };
  repoRootFn?: () => Promise<string>;
  snapshotFn?: RunSnapshotFn;
}

export type AutoReloginResult =
  | { spawned: true; pid?: number }
  | {
      spawned: false;
      reason:
        | 'not-agy'
        | 'disabled'
        | 'no-profile'
        | 'quiet-window'
        | 'fresh-creds'
        | 'live-request'
        | 'run-active'
        | 'auto-backoff'
        | 'spawn-error';
    };

export interface AutoReloginCtx {
  env: Record<string, string | undefined>;
  now: number;
  hour: number;
  state: RunState;
  pending: AuthRequestRow[];
  credFresh: boolean;
  profileOk: boolean;
  /** The request the operator is explicitly asking to restart (the sign-in
   *  card they tapped). That row is exempt from the `live-request` dedup:
   *  the dedup exists so an auto-triggered failure never piles a SECOND
   *  question onto a card the operator is already looking at — the tapped
   *  card is not a competing question, it IS the question. Without this the
   *  evergreen card's "Get a new link" 503s for the whole remaining widget
   *  window (900 s on agy) precisely when the run is dead, which is the case
   *  the button exists for. Real mutual exclusion is still `acquireRun` (one
   *  live run per provider) plus the `run-active` gate below, so an exempt
   *  row can cost one refused spawn, never a second concurrent run. */
  exceptRequestId?: string;
  /** The operator is PRESENT and asking — an attended tap (voice-inbox's
   *  sign-in-card "Get a new link" spawner), not the unattended failure
   *  trigger. It skips exactly the gates that protect a sleeping operator:
   *  the quiet window, the 30-min spacing mark, and the 2-unanswered/24h cap.
   *  Every other gate still binds — `autoEligible`, the
   *  `PA_AUTH_AUTO_RELOGIN === '0'` kill switch, `no-profile`, the fresh-creds
   *  veto, the live-request dedup (the tapped row is still the one exemption,
   *  via `exceptRequestId`) and `run-active` — so one tap can cost a refused
   *  spawn and never a second concurrent run (`acquireRun` in the child stays
   *  the correctness boundary). Absent/false is exactly the pre-2026-10-05
   *  unattended matrix. */
  attended?: boolean;
  /** The resolved run-key provider (credential-family driver or self).
   *  Injected by the caller so the pure function stays file-IO-free. */
  provider: string;
  /** Whether the resolved provider is eligible for auto-relogin
   *  (profile.auto_relogin === true). Injected so the pure function
   *  stays file-IO-free. */
  autoEligible: boolean;
}

/** Pure decision — every gate named in §3, in cheap-first order. `state`
 *  arrives with `active` PRE-FILTERED to live records (the async caller owns
 *  the pid-liveness check; this function stays pure).
 *
 *  The provider is now injected via ctx.provider (resolved by the caller
 *  through familyDriverFor). The autoEligible gate replaces the hardcoded
 *  agy-only check. `attended: true` (operator present) skips exactly the
 *  quiet window, the spacing mark and the unanswered-24h cap; every other
 *  gate below still evaluates for an attended ask. */
export function evaluateAutoRelogin(workerName: string, ctx: AutoReloginCtx): AutoReloginResult {
  const provider = ctx.provider;
  // The three gates below are the SLEEP-protection set; an attended ask
  // (a card tap) is the operator present, so all three are skipped together.
  const attended = ctx.attended === true;
  if (!ctx.autoEligible) return { spawned: false, reason: 'not-agy' };
  if (ctx.env['PA_AUTH_AUTO_RELOGIN'] === '0') return { spawned: false, reason: 'disabled' };
  if (!ctx.profileOk) return { spawned: false, reason: 'no-profile' };
  if (!attended && ctx.hour >= QUIET_START_H && ctx.hour < QUIET_END_H) {
    return { spawned: false, reason: 'quiet-window' };
  }
  // Fresh-creds veto outranks dedup (T-C12): a live-looking stale request
  // can never justify spawning a relogin the creds file already disproves.
  if (ctx.credFresh) return { spawned: false, reason: 'fresh-creds' };
  for (const row of ctx.pending) {
    if (TAPPED_ROW_EXEMPT && row.request_id === ctx.exceptRequestId) continue;
    if (
      row.provider === provider &&
      REQUEST_STATUSES_LIVE.has(row.status) &&
      Date.parse(row.expires_at) > ctx.now
    ) {
      return { spawned: false, reason: 'live-request' };
    }
  }
  if (ctx.state.active[provider] !== undefined) {
    return { spawned: false, reason: 'run-active' };
  }
  const lastAuto = Date.parse(ctx.state.last_auto_spawn_at ?? '');
  if (!attended && Number.isFinite(lastAuto) && ctx.now - lastAuto < AUTO_SPACING_MS) {
    return { spawned: false, reason: 'auto-backoff' };
  }
  if (!attended) {
    let unanswered = 0;
    for (const r of ctx.state.runs) {
      if (r.provider !== provider || r.source !== 'auto') continue;
      const started = Date.parse(r.started_at);
      if (!Number.isFinite(started) || ctx.now - started >= DAY_MS) continue;
      if (UNANSWERED_EXEMPT.has(r.status ?? '')) continue;
      unanswered++;
      if (unanswered >= AUTO_MAX_UNANSWERED_24H) return { spawned: false, reason: 'auto-backoff' };
    }
  }
  return { spawned: true };
}

function defaultCredProbe(provider: string): 'fresh' | 'stale' {
  const profile = resolveCliAuthProfile(provider);
  if (!profile?.cred_file) return 'stale';
  return evaluateCredFile(profile.cred_file);
}

function logSkip(worker: string, reason: string, triggerWorker?: string): void {
  log('info', 'auto-relogin', `auto relogin skipped: ${worker} — ${reason}`, {
    worker,
    reason,
    ...(triggerWorker !== undefined && triggerWorker !== worker ? { trigger_worker: triggerWorker } : {}),
  });
}

/**
 * The async plumbing: gather ctx → evaluate (cheap gates first, no state
 * read) → read + live-filter state → evaluate (state gates) → stamp
 * spacing → detached spawn → unref. Every seam is injectable; the spawned
 * child re-derives every gate itself at the arm, so a wrong advisory answer
 * here never corrupts correctness.
 */
export async function maybeAutoRelogin(
  workerName: string,
  deps: AutoReloginDeps = {}
): Promise<AutoReloginResult> {
  const provider = familyDriverFor(workerName) ?? workerName;
  const env = deps.env ?? process.env;
  const now = (deps.now ?? (() => Date.now()))();
  const hour = (deps.hour ?? (() => new Date().getHours()))();
  const profile = resolveCliAuthProfile(provider);
  const profileOk = profile !== undefined && profile.driver === 'stdin-answer';
  const autoEligible = profile?.auto_relogin === true;
  const pending = (deps.pendingRequests ?? (() => listRows()))();
  const credFresh = (deps.credProbe ?? defaultCredProbe)(provider) === 'fresh';

  // Pass 1 — state-free gates (fresh-creds wins over every dedup row).
  const early = evaluateAutoRelogin(workerName, {
    env,
    now,
    hour,
    state: { active: {}, runs: [] },
    pending,
    credFresh,
    profileOk,
    exceptRequestId: deps.exceptRequestId,
    provider,
    autoEligible,
    attended: deps.attended,
  });
  if (!early.spawned) {
    logSkip(provider, early.reason, workerName);
    return early;
  }

  // Pass 2 — the state gates, evaluated against live-filtered `active`.
  const isAlive = deps.isAlive ?? isProcessAlive;
  const state = await (deps.readState ?? readRunState)();
  const liveActive: Record<string, ReloginRunRecord> = {};
  for (const [provider, rec] of Object.entries(state.active)) {
    if (await verifyRunLive(rec, { isAlive, now, snapshotFn: deps.snapshotFn })) liveActive[provider] = rec;
  }
  const verdict = evaluateAutoRelogin(workerName, {
    env,
    now,
    hour,
    state: { ...state, active: liveActive },
    pending,
    credFresh,
    profileOk,
    exceptRequestId: deps.exceptRequestId,
    provider,
    autoEligible,
    attended: deps.attended,
  });
  if (!verdict.spawned) {
    logSkip(provider, verdict.reason, workerName);
    return verdict;
  }

  // Stamp spacing BEFORE the spawn (spec §2f note): last_auto_spawn_at is a
  // global spacing mark; `active` is seeded by the spawned child's own
  // acquireRun — a half-record here would busy-block it.
  await noteAutoSpawn(provider, undefined);

  const spawnFn =
    deps.spawnFn ??
    ((argv0: string, argv: string[], opts: object) =>
      nodeSpawn(argv0, argv, opts as Parameters<typeof nodeSpawn>[2]) as unknown as {
        pid?: number;
        unref(): void;
      });
  try {
    const repoRootFn = deps.repoRootFn ?? (() => repoRootFromModule(__filename));
    const repoRoot = await repoRootFn();
    const child = spawnFn(process.execPath, [join(repoRoot, 'pa', 'dist', 'bin', 'pa.js'), 'auth', 'relogin', '--provider', provider, '--source', 'auto', '--requested-by', workerName], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();
    log('info', 'auto-relogin', `auto relogin spawned: detached pa auth relogin --provider ${provider} --source auto`, {
      worker: provider,
      ...(workerName !== provider ? { trigger_worker: workerName } : {}),
      pid: child.pid,
    });
    return { spawned: true, pid: child.pid };
  } catch (err) {
    log('warn', 'auto-relogin', `auto relogin spawn failed: ${workerName}`, {
      worker: provider,
      ...(workerName !== provider ? { trigger_worker: workerName } : {}),
      error: err instanceof Error ? err.message : String(err),
    });
    return { spawned: false, reason: 'spawn-error' };
  }
}
