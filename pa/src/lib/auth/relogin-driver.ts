/**
 * `runRelogin(profile, io, opts)` — the Phase-B re-login driver (2026-09-23
 * spec WP-2): pure orchestration over an injected `ReloginIO` seam. It runs a
 * worker CLI's own login flow and bridges the exchange to `pa auth` so the
 * operator can complete it from the phone. No real spawn/ledger lives here —
 * `commands/auth.ts`'s `relogin` arm wires the production `io`
 * (`spawnInteractive`, `mintRequest`, `waitRequest`, `closeRequest`,
 * `readSecretAnswer`, `setEnvSecret`, `notifyAttention`, `now`) and maps the
 * returned status to the exit-code contract (completed/already_logged_in/quota_exhausted → 0,
 * local_only → 3, failed/timeout/expired → 4).
 *
 * Stdout ownership (orchestrator-pinned): the driver prints the single
 * `JSON.stringify(outcome)` line for EVERY status; the arm owns only the
 * exit-code mapping. Human-facing chatter (profile notes, warn lines) goes to
 * stderr so the one-JSON-line contract holds.
 *
 * Contract note (pinned fake ReloginIO in pa/tests/auth-relogin.test.ts):
 * when the profile carries a `status_probe`, its argv is the FIRST spawn and
 * the same child carries the whole flow — `ok_re` is evaluated on its output
 * and on a non-match the child's stdout feeds url_re/code_re/prompt_re, its
 * stdin takes the answered secret, its exit decides the outcome (the fake io
 * scripts one child per run, and test 5 proves the probe argv is the spawn).
 * Production refinement layered on top: if the first child's stream ends with
 * NO login-relevant captures (a real `auth status` probe prints only
 * "logged out"), the driver respawns `profile.argv` and continues the flow on
 * the real login child — the pinned tests never reach that branch because the
 * scripted child always carries login transcript lines.
 *
 * Re-drive extension (2026-09-28 agy phone-reauth spec §2i): `runStdinAnswer`
 * runs the spawn→capture→mint→wait flow as a bounded per-iteration loop when
 * the profile carries `redrive_max > 0` (absent ⇒ 0 ⇒ one iteration, the
 * pre-wave behavior for every existing row). A child that exits before its
 * pending answer resolves the flow — nonzero exit, exit-0 with a `dead_re`
 * transcript match (agy's exit code after `authentication timed out` is unrecorded in plain -p mode;
 * worker stream-json runs exit 1 — dead_re makes it not matter), or
 * an unanswered minted request — closes its widget `expired` and respawns
 * inside the SAME run watchdog; two consecutive iterations with no `url_re`
 * capture end the run `failed` as the silent-death signature. Iteration
 * state (url/prompt/dead flags, exit box, minted request) is per-child by
 * construction. A profile's
 * `stderr_capture` merges stderr lines into the same stdout iterator —
 * which stream a plain `-p` child prints its challenge on is unverified and
 * must not matter.
 *
 * Evergreen sign-in card (2026-09-28 spec, superseding the close-before-mint
 * rule the re-drive loop used to follow): the FIRST mint creates the run's
 * ONE card; every later iteration ROTATES that card's `auth_url` in place
 * via `updateRequestAuthUrl` and publishes the live URL through
 * `publishRunLink`, so the phone's tap-time read resolves a link bound to
 * the child that is actually running. The card is NEVER closed on a
 * re-drive — that is precisely what left 29 of 30 agy cards showing the
 * operator no usable link — and is closed on every RUN exit (`already_logged_in`,
 * the silent-death `failed`, the budget-end `failed`, a timeout, or a
 * throw) by `runStdinAnswer`'s `finally`, which is skipped when the run
 * itself already answered or closed the card. A rotation that throws (or
 * reports the card already resolved) falls back to a fresh mint, so the
 * pre-wave behavior survives as the failure arm. BOTH new seam members are
 * part of this file's contract — the driver still reaches the outside world
 * only through `io`, never through a direct import.
 *
 * Proactive push + re-drive gap (2026-09-30 spec WP5): the first completable
 * card of a run ALSO fires ONE phone push (`pushSignInAttention`) — the card
 * alone never wakes the operator, and the broker's per-mint notify is
 * suppressed on every driver mint (`notify: false`, deviation D1) so this
 * call is the only one. Every iteration un-publishes the previous child's
 * link before spawning the next (`clearRunLink` at the loop top, deviation
 * D9), so a tap landing mid-re-drive gets `starting` from `link-refresh.ts`
 * instead of a link whose PKCE verifier died with the old child.
 *
 * Signed-in verdicts (2026-10-06 agy relogin truth): a profile with clean_exit_authed ends a
 * URL-less iteration already_logged_in on exit 0 with output and no prompt/dead/quota text;
 * quota_re ends it quota_exhausted. Both report completed after an answered card in the same
 * run. No seeded row carries cred_file since then — agy's keyring credential has no file.
 *
 * C7 invariant: an answered secret value is NEVER logged and NEVER placed in
 * the outcome/error — it flows only to `writeStdin` or `setEnvSecret`.
 *
 * Re-drive timing arms (2026-10-10 WP12, AI-390 — the last third of the
 * item; card-spam and grant-revocation landed in 7b6b1b8): the driver no
 * longer respawns a dead child immediately. (1) A child that died with its
 * URL outstanding holds for the REST of the ~60 s consent code window while
 * STILL POLLING the live card — an operator answer during the hold is
 * consumed, never raced — because a fresh auth request issued while a
 * consent is plausibly in flight can invalidate it (2026-09-29: one code
 * redeemed at 22:25 was dead minutes later; card re-mints + browser-tab
 * spam for hours). (2) After the window, an escalating quiet backoff
 * (30 s doubling to a 4 min cap per consecutive expiry) precedes the
 * respawn. (3) At most ONE login child per run: a child whose exit the run
 * never observed is reaped (killed + waited out under the settle bound)
 * before any spawn and at run unwind — the concurrent-children
 * silent-death mode can no longer be entered from this driver. All timing
 * is expressed as `waitRequest` poll durations, so it is test-observable
 * without wall-clock sleeps and the operator stays reachable throughout.
 */

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CliAuthProfile, CredFileProbe } from './provider-registry.js';
import type {
  MintRequestInput,
  MintRequestResult,
  WaitRequestResult,
} from './broker-api.js';
import { evaluateCredFile } from './cred-file-probe.js';
import { redactSecrets } from '../redact.js';

export interface ReloginChild {
  pid?: number;
  /** Line-buffered stdout, ANSI escapes intact — the driver strips them. */
  stdout: AsyncIterable<string>;
  writeStdin(text: string): void;
  wait(): Promise<{ code: number | null; signal: string | null }>;
  kill(): void;
}

export interface ReloginIO {
  /** `mergeStderr` (2026-09-28 wave): merge the child's stderr lines into
   *  the same line queue as stdout — profiles whose auth transcript may ride
   *  either stream carry `stderr_capture`. `consoleInput` (2026-09-29 agy
   *  E2E) makes `writeStdin` inject keystrokes into the child's console
   *  input buffer instead of the stdin pipe — binaries that read the console
   *  (agy's paste prompt) can never see a pipe write. */
  spawnInteractive(argv: string[], opts?: { env?: Record<string, string>; mergeStderr?: boolean; consoleInput?: boolean }): ReloginChild;
  mintRequest(input: MintRequestInput): Promise<MintRequestResult>;
  /** Evergreen sign-in card (2026-09-28): rotate the run's ONE card's
   *  `auth_url` in place instead of minting a fresh row per re-drive. The
   *  production implementation delegates to `broker-api.updateRequestAuthUrl`.
   *  A thrown rejection (or `changed: false` — the card is already
   *  resolved) tells the driver to fall back to a fresh mint. */
  updateRequestAuthUrl(
    requestId: string,
    url: string,
    opts?: { expiresSeconds?: number }
  ): Promise<{ status: string; changed: boolean }>;
  /** Publish the live child's URL onto the run record so the phone's
   *  tap-time read (`link-refresh.ts`) resolves a link bound to THIS run.
   *  OPTIONAL: a run whose io omits it simply publishes nothing (the card
   *  keeps its minted link) — keeping it off the seam is what lets the
   *  driver stay free of real state-file writes, and a fake io that omits
   *  it costs nothing. Production wires it to `relogin-run-state`'s
   *  `publishRunLink`. */
  publishRunLink?(provider: string, pid: number, url: string): Promise<void>;
  /** Un-publish the run's link (2026-09-30, spec deviation D9): the re-drive
   *  loop calls this at the top of every iteration, so the window between
   *  "the previous child is gone" and "the next child published" never
   *  advertises a URL bound to a child that no longer exists — a tap in that
   *  window gets `starting` (`link-refresh.ts`) instead of a dead link.
   *  OPTIONAL, same doctrine as `publishRunLink` (a fake that omits it simply
   *  keeps publishing across the gap); production wires it to
   *  `relogin-run-state`'s holder-only, never-throwing `clearRunLink`, which
   *  also makes the iteration-0 call a defined no-op. */
  clearRunLink?(provider: string, pid: number): Promise<void>;
  waitRequest(
    requestId: string,
    timeoutSeconds?: number,
    /** `signal` cancels the poll (2026-09-29): the driver holds ONE
     *  controller per re-drive iteration and aborts the losing one, so a
     *  superseded poll stops instead of holding the process open for the
     *  rest of the wait timeout. The production `waitRequest` answers
     *  `{status:'aborted'}`; a fake that ignores the signal simply keeps its
     *  own behaviour. */
    opts?: { signal?: AbortSignal }
  ): Promise<WaitRequestResult>;
  deliverAnswer(requestId: string, value: string): Promise<void>;
  closeRequest(requestId: string, mark: 'answered' | 'expired'): Promise<void>;
  /** Strips ONE trailing newline — write `value + '\n'` to stdin. */
  readSecretAnswer(pointerPath: string): string;
  setEnvSecret(key: string, value: string): void;
  notifyAttention(title: string, body: string, opts?: Record<string, unknown>): Promise<unknown>;
  now(): number;
  /** Credential-file probe for the re-drive success check (2026-09-29):
   *  `fresh` is `evaluateCredFile`'s verdict, `mtimeMs` the file's mtime
   *  (undefined when the stat fails). OPTIONAL: absent ⇒ `defaultCredProbe`
   *  reads the real file. */
  credProbe?(probe: CredFileProbe): { fresh: boolean; mtimeMs?: number };
}

export type ReloginStatus =
  | 'completed'
  | 'already_logged_in'
  | 'quota_exhausted'
  | 'local_only'
  | 'failed'
  | 'timeout'
  | 'expired';

export interface ReloginOutcome {
  ok: boolean; // completed | already_logged_in | quota_exhausted
  status: ReloginStatus;
  provider: string;
  error?: string;
  /** Count of spawned login children (informational; stdin-answer sets it). */
  iterations?: number;
  /** quota_exhausted (and quota-path completed): first quota line, redacted, <= 300 chars. */
  note?: string;
}

export interface ReloginOpts {
  tenantId?: string;
  timeoutSeconds?: number;
  quiet?: boolean;
  source?: 'manual' | 'auto'; // recorded on the run record by the arm
  force?: boolean; // bypasses the cred_file probe
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const OSC8_RE = /\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DEFAULT_WATCHDOG_MS = 1_200_000; // 20 min — just over codex's 15-min code window
const WAIT_DEFAULT_SECONDS = 300;
const DRAIN_SETTLE_MS = 5_000;
// AI-390 (WP12, 2026-10-10): agy's paste-code challenge window is ~60 s. A
// re-drive inside that window issues a NEW auth request that can invalidate
// the operator's in-flight consent, so the re-drive first holds out the rest
// of the window (polling the live card), then waits an escalating backoff.
const RELOGIN_CODE_WINDOW_MS = 60_000;
const RELOGIN_REDRIVE_BACKOFF_BASE_MS = 30_000;
// exponential cap: 8 × base (4 min) — the run watchdog bounds the total.
const RELOGIN_REDRIVE_BACKOFF_CAP_MULTIPLE = 8;
const LOCAL_ONLY_ERROR = 'requires_local_browser';
// Challenge wording of an unauthenticated agy boot. Blocks ONLY the clean_exit_authed verdict, never
// dead_re (a successful paste flow prints it too, and dead_re fires in every branch). Inside the
// clean-exit branch no URL was captured, so this text can only mean "not signed in".
const CHALLENGE_TEXT_RE = /Authentication required|Please visit the URL|not logged in|cannot complete interactive login/i;

function stripEscapes(line: string): string {
  return line.replace(OSC8_RE, '').replace(ANSI_RE, '');
}

/** Call-time env read (the agyNoProgressTimeoutMs pattern) — a stale module
 * constant would ignore a mid-session override. */
function reloginWatchdogMs(): number {
  const n = parseInt(process.env.PA_AUTH_RELOGIN_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_WATCHDOG_MS;
}

function defaultCredProbe(probe: CredFileProbe): { fresh: boolean; mtimeMs?: number } {
  const fresh = evaluateCredFile(probe) === 'fresh';
  let mtimeMs: number | undefined;
  try {
    const p = probe.path;
    const full = p === '~' ? homedir() : p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(2)) : p;
    mtimeMs = statSync(full).mtimeMs;
  } catch {
    mtimeMs = undefined; // missing/unreadable — no baseline to compare against
  }
  return { fresh, mtimeMs };
}

function safeRe(src: string | undefined): RegExp | undefined {
  if (!src) return undefined;
  try {
    return new RegExp(src);
  } catch (err) {
    console.error(
      `pa auth relogin: ignoring invalid profile regex ${JSON.stringify(src)} — ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return undefined;
  }
}

function redact(text: string): string {
  return redactSecrets(text) as string;
}

function outcome(
  profile: CliAuthProfile,
  status: ReloginStatus,
  error?: string,
  iterations?: number,
  note?: string
): ReloginOutcome {
  const o: ReloginOutcome = {
    ok: status === 'completed' || status === 'already_logged_in' || status === 'quota_exhausted',
    status,
    provider: profile.provider,
  };
  if (error) o.error = error;
  if (note) o.note = note;
  if (iterations !== undefined) o.iterations = iterations;
  return o;
}

function renderPrompt(profile: CliAuthProfile, url: string | undefined): string {
  const template = profile.prompt_template ?? `Re-login needed for ${profile.provider}.`;
  const rendered = template.replaceAll('{url}', url ?? '');
  // The ledger caps prompts at 500 chars and a hosted OAuth URL alone can
  // exceed that (Google's is ~570) — the URL rides the card's `auth_url`
  // param, so the template text only needs to name it. If interpolation
  // still overflows, fall back to the template's own {url}-less text rather
  // than minting nothing (2026-09-28 E2E: 'invalid input request' on agy).
  if (rendered.length <= 500) return rendered;
  return template.replaceAll('{url}', 'the link on this card').slice(0, 500);
}

/** Best-effort close — a dead/missing row must not flip the outcome. */
async function closeQuiet(io: ReloginIO, requestId: string): Promise<void> {
  try {
    await io.closeRequest(requestId, 'expired');
  } catch {
    // the widget row failing to close never outranks the outcome
  }
}

/** The proactive phone push, ONCE per run at its first completable card
 *  (2026-09-30, spec §0 Driver). The card exists but nothing wakes the
 *  operator's phone when it is minted — that is the whole "proactive" half of
 *  this wave, and `broker-api.mintRequest`'s per-mint notify is suppressed by
 *  the driver (`notify: false`) precisely so this single call is the one that
 *  fires. `quiet: true` keeps `notifyAttention`'s result line off the driver's
 *  one-JSON-line stdout contract; `pwaCard: false` because the input_request
 *  row IS the card (a born-done pwa card is duplicate inbox junk).
 *
 *  Copy is deliberately driver-agnostic — the device-flow ("enter the code"),
 *  token-env ("mint a key") and stdin-answer ("approve + paste") flows all
 *  want the same tap-to-open instruction. Never throws: a sign-in is never
 *  failed by its own notification. Fires for `source: manual` AND `auto`
 *  (`opts.source` is never consulted — an automated run's operator still has
 *  to tap). */
async function pushSignInAttention(
  profile: CliAuthProfile,
  io: ReloginIO,
  conversationId: string | undefined
): Promise<void> {
  await io
    .notifyAttention(
      `Sign-in needed — ${profile.provider}`,
      'Tap to open the sign-in card and finish it.',
      {
        webPush: true,
        pwaCard: false,
        quiet: true,
        pushUrl: conversationId ? './#c=' + conversationId : './',
      }
    )
    .then(() => {})
    .catch(() => {});
}

/** Await a background drain with a bound — a killed child's stream should end
 * promptly, but never let a wedged iterator hold the run open. The bound
 * timer is REF'd (never unref'd): the driver's tail awaits often have no
 * other event-loop handle (a bare fake/stream promise gives the loop
 * nothing), and an unref'd-only race lets the process see an empty loop —
 * in tests node exits outright mid-await; in production the same dead spot
 * parks the run. The timer clears the instant the primary settles so a fast
 * drain never pays the bound. */
async function settle(p: Promise<unknown>): Promise<void> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      p.catch(() => {}),
      new Promise<void>((resolve) => {
        t = setTimeout(resolve, DRAIN_SETTLE_MS);
      }),
    ]);
  } finally {
    if (t) clearTimeout(t);
  }
}

/** Arms the child watchdog: on fire, flags + kills the CURRENT child (the
 * getter keeps the kill pointed at the login child after a probe→login
 * respawn). Returns the disarm function — callers invoke it at every
 * terminal branch. */
function armWatchdog(
  getChild: () => ReloginChild,
  ms: number,
  fired: { v: boolean }
): () => void {
  const t = setTimeout(() => {
    fired.v = true;
    getChild().kill();
  }, ms);
  t.unref?.();
  return () => clearTimeout(t);
}

type ExitResult = { code: number | null; signal: string | null };

/** Registers an early `wait()` observer so `box.v` is set before any later
 * `await child.wait()` continuation reads it (first-registered .then wins). */
function trackExit(child: ReloginChild, box: { v?: ExitResult }): void {
  void child
    .wait()
    .then((r) => {
      box.v = r;
    })
    .catch(() => {});
}

/** The first spawn of a run: `status_probe.argv` when the profile carries a
 * probe, else the profile's login `argv`. When the probe child's stream ends
 * with no login-relevant captures, the driver falls through to spawning the
 * real login `argv` (see `maybeRespawnLogin`); when the probe's output IS the
 * login transcript (the pinned test seam's single-child model), the same
 * child carries the whole flow. `mergeStderr` rides the profile's
 * `stderr_capture` flag (agy: which stream a `-p` child prints on is
 * unverified — capturing both makes it not matter). */
function spawnFlowChild(profile: CliAuthProfile, io: ReloginIO): ReloginChild {
  const argv = profile.status_probe?.argv ?? profile.argv ?? [];
  const spawnOpts: { mergeStderr?: boolean; consoleInput?: boolean } = {};
  if (profile.stderr_capture === true) spawnOpts.mergeStderr = true;
  if (profile.input_channel === 'console') spawnOpts.consoleInput = true;
  return io.spawnInteractive(argv, Object.keys(spawnOpts).length > 0 ? spawnOpts : undefined);
}

function sameArgv(a: string[] | undefined, b: string[] | undefined): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

/** A real status probe exits having printed only "logged out" — nothing for
 * url_re/code_re/prompt_re to capture. In that case the login command itself
 * must run: respawn `profile.argv` and continue the flow on the new child.
 * Skipped when probe and login argv are identical (a respawn would loop), or
 * when the first child already produced login captures (the pinned seam). */
function maybeRespawnLogin(
  profile: CliAuthProfile,
  io: ReloginIO,
  sawLoginCapture: boolean,
  hasCapturePatterns: boolean
): ReloginChild | undefined {
  if (sawLoginCapture || !hasCapturePatterns) return undefined;
  if (!profile.argv || !profile.status_probe) return undefined;
  if (sameArgv(profile.status_probe.argv, profile.argv)) return undefined;
  const spawnOpts: { mergeStderr?: boolean; consoleInput?: boolean } = {};
  if (profile.stderr_capture === true) spawnOpts.mergeStderr = true;
  if (profile.input_channel === 'console') spawnOpts.consoleInput = true;
  return io.spawnInteractive(profile.argv, Object.keys(spawnOpts).length > 0 ? spawnOpts : undefined);
}

/* ------------------------------- drivers --------------------------------- */

/** `local-only` — no widget, no spawn. The profile notes ARE the page: they
 * say where the re-consent must happen (requires_local_browser is the honest
 * ceiling for flows that are not phone-completable). */
async function runLocalOnly(
  profile: CliAuthProfile,
  io: ReloginIO,
  opts: ReloginOpts
): Promise<ReloginOutcome> {
  const notes = profile.notes ?? LOCAL_ONLY_ERROR;
  console.error(`pa auth relogin: ${profile.provider} — ${notes}`);
  if (!opts.quiet) {
    // pwaCard:false (2026-09-28): no completable widget exists on this path —
    // the born-done attention card is junk in the app inbox; webpush/telegram
    // still carry the notice.
    // quiet:true (2026-09-30, deviation D11): the OUTER `opts.quiet` gate
    // above decides whether to notify at all; this inner flag only governs
    // `notifyAttention`'s own result line, and `quiet: false` printed that
    // line to stdout — a second line on the driver's one-JSON-line contract
    // (the wrapper's `return` path prints the outcome, and nothing else may).
    await io
      .notifyAttention(`pa auth relogin — ${profile.provider} needs this PC`, notes, { quiet: true, pwaCard: false })
      .catch(() => {});
  }
  return outcome(profile, 'local_only', LOCAL_ONLY_ERROR);
}

/** `device-flow` — the CLI self-polls (codex `login --device-auth` shape):
 * the widget is display-only, NO `waitRequest` poll. Mint once URL+code are
 * captured (or at stream end with whatever arrived), then the child's own
 * exit decides: 0 → closeRequest('answered') + completed; nonzero →
 * closeRequest('expired') + failed; watchdog → kill + expired + timeout. */
async function runDeviceFlow(
  profile: CliAuthProfile,
  io: ReloginIO,
  opts: ReloginOpts
): Promise<ReloginOutcome> {
  const urlRe = safeRe(profile.url_re);
  const codeRe = safeRe(profile.code_re);
  const probeRe = safeRe(profile.status_probe?.ok_re);

  let child = spawnFlowChild(profile, io);
  let exitBox: { v?: ExitResult } = {};
  trackExit(child, exitBox);
  const watchdogFired = { v: false };
  const disarm = armWatchdog(() => child, reloginWatchdogMs(), watchdogFired);

  let url: string | undefined;
  let code: string | undefined;
  let loggedIn = false;
  let minted: MintRequestResult | undefined;
  let mintError: string | undefined;
  const haveAll = () => (url !== undefined || !urlRe) && (code !== undefined || !codeRe);
  const mintOnce = async () => {
    if (minted || mintError || loggedIn) return;
    const input: MintRequestInput = {
      shape: profile.shape,
      provider: profile.provider,
      prompt: renderPrompt(profile, url),
      url,
      userCode: code,
      tenantId: opts.tenantId,
      // The run's own once-per-run push carries the wake (deviation D1);
      // this mint must not add a second one.
      notify: false,
    };
    try {
      minted = await io.mintRequest(input);
    } catch (err) {
      mintError = redact(err instanceof Error ? err.message : String(err));
    }
    // `mintOnce` is already re-entry-guarded, so the push is once-per-run by
    // construction: it can only reach here on the first successful mint.
    if (minted) await pushSignInAttention(profile, io, minted.conversationId);
  };

  // FULL drain, never an early break: a device-flow child's completion signal
  // rides the stream's end, so abandoning the iterator early would strand it.
  // `probeRe` is evaluated ONLY on lines before the first login capture —
  // the status probe's own transcript. A login child's success output
  // (`Logged in using ChatGPT` printed AFTER the device URL/code) would
  // otherwise be misread as the probe's verdict and report
  // `already_logged_in` while closing the widget `expired` instead of
  // `answered`.
  let sawCapture = false;
  const drain = async () => {
    try {
      for await (const raw of child.stdout) {
        const line = stripEscapes(raw);
        if (probeRe && !sawCapture && probeRe.test(line)) loggedIn = true;
        if (!url && urlRe) {
          const m = urlRe.exec(line);
          if (m) {
            url = m[0];
            sawCapture = true;
          }
        }
        if (!code && codeRe) {
          const m = codeRe.exec(line);
          if (m) {
            code = m[0];
            sawCapture = true;
          }
        }
        if (!minted && !mintError && !loggedIn && haveAll()) await mintOnce();
      }
    } catch {
      // stream error — fall through to the exit wait
    }
  };
  await drain();
  if (!minted && !mintError && !loggedIn && (url !== undefined || code !== undefined || (!urlRe && !codeRe))) {
    await mintOnce();
  }

  if (loggedIn) {
    disarm();
    child.kill();
    // A widget minted before the probe line appeared must not stay pending.
    if (minted) await closeQuiet(io, minted.requestId);
    return outcome(profile, 'already_logged_in');
  }

  // Probe-only transcript (nothing login-relevant captured): the real login
  // command still has to run. The pinned test seam never reaches this branch —
  // its scripted child always carries login lines.
  const respawned = maybeRespawnLogin(profile, io, url !== undefined || code !== undefined, !!(urlRe || codeRe));
  if (respawned) {
    child.kill();
    child = respawned;
    exitBox = {}; // fresh box — the probe's exit must not mask the login child's
    trackExit(child, exitBox);
    await drain();
    if (!minted && !mintError && !loggedIn && (url !== undefined || code !== undefined || (!urlRe && !codeRe))) {
      await mintOnce();
    }
    if (loggedIn) {
      disarm();
      child.kill();
      if (minted) await closeQuiet(io, minted.requestId);
      return outcome(profile, 'already_logged_in');
    }
  }

  const exit = exitBox.v ?? (await child.wait());
  disarm();
  if (watchdogFired.v) {
    if (minted) await closeQuiet(io, minted.requestId);
    return outcome(profile, 'timeout', 'child watchdog fired (PA_AUTH_RELOGIN_TIMEOUT_MS)');
  }
  if (exit.code === 0) {
    if (mintError) return outcome(profile, 'failed', mintError);
    if (minted) {
      try {
        await io.closeRequest(minted.requestId, 'answered');
      } catch {
        // row already resolved — the outcome stands
      }
      return outcome(profile, 'completed');
    }
    return outcome(profile, 'failed', 'login child produced no auth URL/code');
  }
  if (minted) await closeQuiet(io, minted.requestId);
  return outcome(
    profile,
    'failed',
    `login child exited (code ${exit.code ?? 'null'}, signal ${exit.signal ?? 'none'})`
  );
}

/** `stdin-answer` — capture the auth URL from the child's stdout, mint the
 * widget (S3/S4 with `{url}` interpolated into the prompt), `waitRequest`
 * for the phone answer, read the secret via its pointer, and type
 * `value + '\n'` into the child's stdin. `prompt_re` is a warn-only safety
 * check for the paste (a match also blocks the clean_exit_authed signed-in
 * verdict, 2026-10-06) — ordering races are real and "type the code immediately
 * on arrival" wins over a missing prompt line.
 *
 * 2026-09-28 wave (spec §2i): the flow is a bounded per-iteration loop —
 * `redrive_max` counts re-spawns after iteration 1 (absent ⇒ 0 ⇒ ≤1 child,
 * byte-identical single-shot for claude/devin). A child that exits before
 * its pending answer resolves the flow — nonzero exit, exit-0 with a
 * `dead_re` transcript match, or an unanswered minted request — re-drives
 * inside the SAME run watchdog; two
 * CONSECUTIVE iterations ending without a `url_re` capture end the run
 * `failed` (the silent-death signature). The run's broker widget is
 * run-scoped: the FIRST mint creates the ONE card, and every later
 * iteration ROTATES that card's `auth_url` in place
 * (`updateRequestAuthUrl`) instead of minting a second row — the card is
 * closed only on terminal/failure branches, never on a re-drive.
 *
 * 2026-09-29 fix wave: the loop is `runStdinAnswerLoop` under a
 * `runStdinAnswer` wrapper that owns the RUN's exit contract — the live card
 * is closed on every exit path, and the losing iteration's broker poll is
 * aborted. See `StdinAnswerRun`. */
async function runStdinAnswer(
  profile: CliAuthProfile,
  io: ReloginIO,
  opts: ReloginOpts
): Promise<ReloginOutcome> {
  const run: StdinAnswerRun = { settled: false };
  try {
    return await runStdinAnswerLoop(profile, io, opts, run);
  } finally {
    // The orphaned poll goes FIRST: it is a live timer chain, and the
    // process cannot exit while it holds the loop open.
    run.abortPoll?.();
    // AI-390 (3): a child whose exit the loop never confirmed (an error
    // unwinding mid-iteration) is reaped here — an orphaned login child
    // outliving the run is the concurrent-children silent-death seed. The
    // wait is settle-bounded; kill() on an already-dead child is a no-op.
    const orphan = run.child;
    if (orphan !== undefined && run.childReaped !== true) {
      try {
        orphan.kill();
      } catch {
        // already gone
      }
      await settle(orphan.wait());
      run.childReaped = true;
    }
    // Only a card nobody ever answered or closed. `closeRequest` is a direct
    // `UPDATE input_requests SET status = ?`, so a blind close here would
    // rewrite an `answered` card as `expired` — `run.settled` is what stops
    // the fix from becoming a second bug.
    if (run.card !== undefined && !run.settled) {
      await closeQuiet(io, run.card.requestId);
    }
  }
}

/** The run-scoped state the re-drive loop reports back to its wrapper's
 *  `finally`. One object because the loop's own bindings are per-iteration
 *  (url/prompt/dead/exit) while these three are per-RUN. */
interface StdinAnswerRun {
  /** The run's ONE live card (rotated in place across re-drives). */
  card?: MintRequestResult;
  /** The run itself answered or closed `card` — the wrapper must not touch
   *  it again. Set on every answered/close site AND on a wait that came back
   *  `answered` (the operator resolved the row; the ledger already says so). */
  settled: boolean;
  /** Aborts the CURRENT iteration's broker poll. */
  abortPoll?: () => void;
  /** The run has fired its one proactive phone push (2026-09-30, spec §0
   *  Driver). Set on the first completable card and never cleared — a
   *  rotation-only iteration must not push a second time. */
  notified?: boolean;
  /** An operator answer was delivered in this run (2026-10-06) — a later
   *  URL-less verdict reports `completed`. */
  answered?: boolean;
  /** The CURRENT login child and whether its exit has been observed (AI-390
   *  orphan reaping): set at every spawn, flipped by a wait() observer, and
   *  consumed by the loop-top guard and the wrapper's finally. */
  child?: ReloginChild;
  childReaped?: boolean;
}

async function runStdinAnswerLoop(
  profile: CliAuthProfile,
  io: ReloginIO,
  opts: ReloginOpts,
  run: StdinAnswerRun
): Promise<ReloginOutcome> {
  const urlRe = safeRe(profile.url_re);
  const promptRe = safeRe(profile.prompt_re);
  const probeRe = safeRe(profile.status_probe?.ok_re);
  const deadRe = safeRe(profile.dead_re);
  const quotaRe = safeRe(profile.quota_re);
  const budget = profile.redrive_max ?? 0;

  let child: ReloginChild | undefined;
  const watchdogFired = { v: false };
  const disarm = armWatchdog(() => child as ReloginChild, reloginWatchdogMs(), watchdogFired);

  // The first spawn is the probe whenever its argv differs from the login
  // argv (identical argv means one command plays both roles — a probe read
  // would dead-end on a child that waits for the paste instead of exiting).
  const firstIsProbe =
    profile.status_probe !== undefined && !sameArgv(profile.status_probe.argv, profile.argv);

  let iterations = 0;
  let noUrlStreak = 0;
  // AI-390: consecutive code-window-expiry re-drives — each one lengthens
  // the next backoff step (30 s doubling to the cap); reset when the
  // operator is present (an answer consumed during the hold).
  let expiryRedrives = 0;
  // The run's ONE card (evergreen sign-in card, 2026-09-28 spec) lives in
  // `run.card` (see StdinAnswerRun): the re-drive loop rotates that row's
  // `auth_url` in place instead of minting a fresh input_request per
  // iteration, so the operator keeps exactly one tap target whose link
  // always belongs to the live login child.
  let currentAbort: AbortController | undefined;

  // Credential baseline for the re-drive success check below. Taken BEFORE
  // the first spawn so a `--force` run over already-fresh creds (revoked but
  // unexpired) is not mistaken for a new grant: only a fresh file written
  // AFTER this snapshot (newer mtime, or no file at all before) counts.
  const credProbe = io.credProbe ?? defaultCredProbe;
  const credBaseline = profile.cred_file ? credProbe(profile.cred_file) : undefined;

  /** The fresh-creds predicate — ONE implementation, shared by the loop-top
   *  re-drive guard and by every budget-exhausted `failed` return below
   *  (AI-397). Identical rule and identical thresholds to the check the
   *  2026-09-29 wave shipped: `evaluateCredFile` says `fresh` AND the file's
   *  mtime is strictly newer than the pre-run baseline (or there was no
   *  baseline at all). A genuinely failed consent writes nothing, so it can
   *  never satisfy this.
   *
   *  Known limit, documented rather than "solved": a background process
   *  rewriting the cred file mid-run (including during a `--force` run, whose
   *  whole premise is that the on-disk creds are untrustworthy) also passes
   *  the mtime comparison. Distinguishing that from the CLI's own write needs
   *  provenance the file does not carry; the cost of a false positive is one
   *  run reporting `completed` on creds some other process refreshed. */
  const credsLandedSinceBaseline = (): boolean => {
    if (!profile.cred_file || !credBaseline) return false;
    const cur = credProbe(profile.cred_file);
    const newer =
      credBaseline.mtimeMs === undefined || (cur.mtimeMs !== undefined && cur.mtimeMs > credBaseline.mtimeMs);
    return cur.fresh && newer;
  };

  /** The run's terminal `completed` on a landed grant. The card is closed
   *  `answered`, never `expired` — the operator DID complete the consent — and
   *  `run.settled` stops the wrapper's `finally` from rewriting that row. */
  const completedOnLandedCreds = async (): Promise<ReloginOutcome | undefined> => {
    if (!credsLandedSinceBaseline()) return undefined;
    if (run.card !== undefined && !run.settled) {
      try {
        await io.closeRequest(run.card.requestId, 'answered');
      } catch {
        // row already resolved
      }
    }
    run.settled = true;
    disarm();
    return outcome(profile, 'completed', undefined, iterations);
  };

  for (;;) {
    // A consent can succeed and write creds while the child still exits
    // non-zero. Re-driving then issues a NEW Google auth request, which can
    // revoke the grant that just landed — so a re-drive first checks whether
    // the previous iteration already produced fresh credentials.
    if (iterations > 0) {
      const landed = await completedOnLandedCreds();
      if (landed !== undefined) return landed;
    }

    // A new iteration abandons the previous one's broker poll: its card is
    // being rotated in place, so no answer will ever arrive for it. An
    // orphaned poll is a live 2 s setTimeout chain that holds the process
    // open for the rest of the wait timeout (measured 2026-09-29: the driver
    // decided at 14 ms, `pa auth relogin` exited 6 s later on a 6 s
    // stand-in for the production 300 s).
    currentAbort?.abort();
    currentAbort = new AbortController();
    run.abortPoll = () => currentAbort?.abort();

    // The re-drive gap (2026-09-30, deviation D9): un-publish the PREVIOUS
    // iteration's link before this child exists, so the phone's tap-time read
    // answers `starting` rather than handing over a URL whose PKCE verifier
    // died with the previous child. Loop-top, not inside each `continue`, so
    // one site covers every re-drive path; iteration 0's call is a defined
    // no-op (nothing was published, and the production impl only writes when
    // something changed).
    await Promise.resolve(io.clearRunLink?.(profile.provider, process.pid)).catch(() => {});

    // AI-390 (3): at most ONE login child per run — a previous child whose
    // exit this run has not observed yet is reaped (killed, waited out under
    // the settle bound) before any new spawn. Unreachable through today's
    // branches (every re-drive path confirms the exit before continuing);
    // kept mechanical so a future spawn site cannot silently revive the
    // concurrent-children silent-death mode.
    if (run.child !== undefined && run.childReaped !== true) {
      const orphan = run.child;
      try {
        orphan.kill();
      } catch {
        // a dead child's kill is a no-op
      }
      await settle(orphan.wait());
      run.childReaped = true;
    }

    // ---- per-iteration state — every binding below resets with the child ----
    child = spawnFlowChild(profile, io);
    run.child = child;
    run.childReaped = false;
    iterations++;
    let exitBox: { v?: ExitResult } = {};
    trackExit(child, exitBox);
    void child
      .wait()
      .then(() => {
        run.childReaped = true;
      })
      .catch(() => {
        run.childReaped = true;
      });

    // The status probe's evidence is ONLY the lines the child emitted before
    // its first login-relevant capture — a probe (`claude auth status`) prints
    // nothing for url_re/prompt_re, so every probe line lands in evidence.
    // Lines past the first capture belong to the login flow itself: a login
    // child's own "Logged in" banner must NEVER flip the probe verdict
    // (post-login success output would otherwise be misread as already-
    // logged-in and close the widget `expired` instead of `answered`).
    let probeEvidence = '';
    let sawCapture = false;
    let deadSeen = false;
    let challengeSeen = false;
    let quotaLine: string | undefined;
    let outputLines = 0;

    let url: string | undefined;
    // io.now() when THIS iteration's URL was captured — the code-window hold
    // anchors on it (AI-390): the consent is plausibly in flight from here.
    let urlCapturedAtMs = 0;
    let promptSeen = !promptRe; // warn-check state — vacuously "seen" with no pattern
    let promptMatched = false; // prompt_re actually matched (never requires the pattern to exist)
    let it = child.stdout[Symbol.asyncIterator]();
    const captureLine = (raw: string) => {
      const line = stripEscapes(raw);
      if (line.trim().length > 0) outputLines++;
      if (!sawCapture) probeEvidence += line + '\n';
      if (deadRe && deadRe.test(line)) deadSeen = true;
      if (CHALLENGE_TEXT_RE.test(line)) challengeSeen = true;
      if (quotaLine === undefined && quotaRe && quotaRe.test(line)) quotaLine = line;
      if (!url && urlRe) {
        const m = urlRe.exec(line);
        if (m) {
          url = m[0];
          urlCapturedAtMs = io.now();
        }
      }
      if (promptRe && promptRe.test(line)) {
        promptSeen = true;
        promptMatched = true;
      }
      if (url !== undefined || promptMatched) sawCapture = true;
    };

    // Two read modes:
    //  - probe read (toEnd): read to stream end OR until the first login
    //    capture lands. A real status probe exits on its own having printed no
    //    captures; the pinned seam's probe-argv child instead carries login
    //    lines, and the first capture proves it IS the login flow — stop and
    //    mint rather than waiting out a stream that may hold open for stdin.
    //  - login read: stop as soon as anything mintable has arrived — the URL,
    //    a prompt_re match (proof the child is ready), or immediately when the
    //    profile has no url_re. Crucially the prompt is an OR-trigger, never a
    //    requirement: `prompt_re` is warn-only for the paste (a match also
    //    blocks the clean_exit_authed signed-in verdict, 2026-10-06) and the real `Paste code here
    //    if prompted >` prompt has no trailing newline, so it cannot complete
    //    a buffered line while the child waits on stdin — gating the mint on
    //    it hangs the whole flow to the watchdog. The remainder drains in the
    //    background for the prompt_re warn check and buffer relief.
    const readToMintable = async (toEnd: boolean) => {
      try {
        for (;;) {
          if (toEnd ? sawCapture : url !== undefined || promptMatched || !urlRe) break;
          const next = await it.next();
          if (next.done) break;
          captureLine(next.value);
        }
      } catch {
        // stream error — mint with whatever was captured
      }
    };

    await readToMintable(firstIsProbe);

    if (probeRe && probeRe.test(probeEvidence)) {
      disarm();
      child.kill();
      return outcome(profile, 'already_logged_in', undefined, iterations);
    }

    // Probe-only transcript: the real login command still has to run (pinned
    // seam never reaches this — its scripted child carries login lines).
    const respawned = maybeRespawnLogin(profile, io, sawCapture, !!(urlRe || promptRe));
    if (respawned) {
      child.kill();
      child = respawned;
      run.child = child;
      run.childReaped = false;
      exitBox = {}; // fresh box — the probe's exit must not mask the login child's
      trackExit(child, exitBox);
      void child
        .wait()
        .then(() => {
          run.childReaped = true;
        })
        .catch(() => {
          run.childReaped = true;
        });
      it = child.stdout[Symbol.asyncIterator]();
      await readToMintable(false);
      if (probeRe && probeRe.test(probeEvidence)) {
        disarm();
        child.kill();
        return outcome(profile, 'already_logged_in', undefined, iterations);
      }
    }

    // ---- no-URL iteration (F5): mints nothing, closes nothing ----
    // Drain the transcript to its end FIRST — a late URL still rescues the
    // iteration — then classify on the child's exit. The exit is taken from
    // the early observer box or a 50 ms grace race before any kill: a child
    // that just exited on its own must report its REAL code (kill-first
    // would mask it as SIGTERM); only a still-live child past the grace is
    // killed so the classification never waits on a child that cannot mint.
    if (url === undefined && urlRe) {
      const endOfStream = (async () => {
        try {
          for (;;) {
            const next = await it.next();
            if (next.done) break;
            captureLine(next.value);
          }
        } catch {
          // tail drain is best-effort
        }
      })();
      await settle(endOfStream);
      // The exit is taken from the early observer box or a 50 ms ref'd
      // grace before any kill: a child that just exited on its own must
      // report its REAL code (kill-first would mask it as SIGTERM); only a
      // still-live child past the grace is killed so the classification
      // never waits on a child that cannot mint.
      let ex = exitBox.v;
      if (ex === undefined) {
        let t: ReturnType<typeof setTimeout> | undefined;
        try {
          ex = await Promise.race([
            child.wait(),
            new Promise<undefined>((resolve) => {
              t = setTimeout(() => resolve(undefined), 50);
            }),
          ]);
        } finally {
          if (t) clearTimeout(t);
        }
        if (ex === undefined) {
          child.kill();
          ex = await child.wait();
        }
      }
      if (watchdogFired.v) {
        disarm();
        return outcome(profile, 'timeout', 'child watchdog fired (PA_AUTH_RELOGIN_TIMEOUT_MS)', iterations);
      }
      if (url !== undefined) {
        // The drain caught a late URL — the iteration mints after all.
        noUrlStreak = 0;
      } else {
        // 2026-10-06 (agy relogin truth): a quota_re line is the CLI's own error for an
        // AUTHENTICATED call that hit the model quota — the child was signed in. Terminal:
        // a re-drive would spend another boot on the same quota. `completed` when this run
        // already delivered an operator answer.
        if (quotaLine !== undefined) {
          disarm();
          return outcome(
            profile,
            run.answered === true ? 'completed' : 'quota_exhausted',
            undefined,
            iterations,
            redact(quotaLine).slice(0, 300)
          );
        }
        // 2026-10-06 (agy relogin truth): a clean_exit_authed profile prints its challenge on
        // EVERY unauthenticated invocation, so a child that exits 0 having printed output and
        // none of the challenge markers (URL, paste prompt, dead text) was already signed in.
        // Inert without dead_re; a killed child (non-zero) and a silent child never qualify.
        if (
          profile.clean_exit_authed === true &&
          deadRe !== undefined &&
          ex.code === 0 &&
          !deadSeen &&
          !challengeSeen &&
          !promptMatched &&
          outputLines > 0
        ) {
          disarm();
          return outcome(profile, run.answered === true ? 'completed' : 'already_logged_in', undefined, iterations);
        }
        // dead_re absent + no url + exit-0 keeps TODAY's semantics (spec
        // §2i "(dead_re absent and no url: today's semantics — keep)") —
        // nothing contradicts a completed login. With a dead_re armed this
        // exit-0 counts toward the streak instead: a profile that knows its
        // dead-text treats silent clean exits as the same failure class.
        if (ex.code === 0 && !deadSeen && deadRe === undefined) {
          disarm();
          return outcome(profile, 'completed', undefined, iterations);
        }
        noUrlStreak++;
        if (noUrlStreak >= 2) {
          disarm();
          return outcome(
            profile,
            'failed',
            `login child exited without surfacing an OAuth URL (silent-death shape; last exit code ${ex.code ?? 'null'}, signal ${ex.signal ?? 'none'})`,
            iterations
          );
        }
        if (iterations - 1 < budget) continue;
        // AI-397: the last permitted iteration is exactly where a landed grant
        // used to be lost — there is no NEXT loop-top to run the loop-top check,
        // so the run reported `failed` on a valid consent and the arm never
        // cleared the worker cooldown. Same check, same thresholds.
        const landedNoUrl = await completedOnLandedCreds();
        if (landedNoUrl !== undefined) return landedNoUrl;
        disarm();
        return outcome(
          profile,
          'failed',
          `login child exited (code ${ex.code ?? 'null'}, signal ${ex.signal ?? 'none'}) after ${iterations} attempt(s)`,
          iterations
        );
      }
    } else {
      noUrlStreak = 0; // a mint-capable iteration broke the streak
    }

    const drainRest = (async () => {
      try {
        for (;;) {
          const next = await it.next();
          if (next.done) break;
          captureLine(next.value);
        }
      } catch {
        // best-effort tail drain
      }
    })();

    let rotatedCard: MintRequestResult | undefined;
    // Evergreen sign-in card (2026-09-28 spec): a re-drive ROTATES the run's
    // one card rather than minting a new one. The superseded rows were the
    // whole incident — 29 of 30 agy cards rendered a bare "This question
    // expired." with the link stripped, and every one of those links was
    // bound to a login child the driver had already killed. Rotation keeps
    // the operator's tap target alive across re-drives.
    if (run.card !== undefined && url !== undefined) {
      let rotated = false;
      try {
        const res = await io.updateRequestAuthUrl(run.card.requestId, url, {
          expiresSeconds: profile.widget_expires_seconds,
        });
        rotated = res.changed === true;
      } catch {
        rotated = false; // unusable card (already resolved, or the write failed)
      }
      if (rotated) rotatedCard = run.card;
    }

    let minted: MintRequestResult;
    if (rotatedCard !== undefined) {
      minted = rotatedCard;
    } else {
      try {
        minted = await io.mintRequest({
          shape: profile.shape,
          provider: profile.provider,
          prompt: renderPrompt(profile, url),
          url,
          tenantId: opts.tenantId,
          expiresSeconds: profile.widget_expires_seconds,
          // The run's own once-per-run push carries the wake (deviation D1):
          // a fallback remint on a re-drive must not re-push.
          notify: false,
        });
      } catch (err) {
        disarm();
        child.kill();
        await settle(drainRest);
        return outcome(profile, 'failed', redact(err instanceof Error ? err.message : String(err)), iterations);
      }
    }
    run.card = minted;
    // A freshly minted card is unresolved by construction. A rejected-code
    // re-drive leaves `settled` up for the OLD (answered) card and then mints
    // this one because an answered card refuses rotation — carrying that flag
    // over would stop the wrapper's finally from closing the new card, which
    // then stays `pending` forever (2026-09-29: ~13 orphaned agy rows).
    if (rotatedCard === undefined) run.settled = false;
    // Publish the live child's URL so the phone card's tap-time read
    // (`link-refresh.ts`) resolves the link belonging to THIS run. AWAITED
    // (2026-09-29 NIT-7): fire-and-forget left a window in which a tap read a
    // run record that still pointed at the link of a child this iteration had
    // already replaced. A publish failure must still never fail a sign-in —
    // the production `publishRunLink` swallows its own errors, and the
    // `.catch` covers a fake (or a future impl) that does not.
    if (url !== undefined && io.publishRunLink) {
      await Promise.resolve(io.publishRunLink(profile.provider, process.pid, url)).catch(() => {});
    }
    // The ONE proactive push per run, at the first completable card. It rides
    // the FRESH-mint branch only (a rotation owns a card an earlier iteration
    // already pushed for) and after the awaited publish above, so the tap it
    // invites always resolves to a link that is already on the run record.
    if (rotatedCard === undefined && !run.notified) {
      run.notified = true;
      await pushSignInAttention(profile, io, minted.conversationId);
    }

    // AI-390 (1)+(2): the re-drive hold. The child died with its URL
    // outstanding — the operator's consent is plausibly still in flight, and
    // spawning the next child (a NEW auth request) can invalidate it. Hold
    // for the rest of the code window while STILL POLLING the live card (an
    // answer during the hold is consumed, never raced), then an escalating
    // quiet backoff before the respawn. Purely additive: with no outstanding
    // URL there is no hold at all, and every delay is a `waitRequest` poll
    // duration, so it is test-observable without wall-clock sleeps.
    const holdBeforeRedrive = async (): Promise<boolean> => {
      const pollOnce = async (seconds: number): Promise<boolean> => {
        try {
          const w = await io.waitRequest(minted.requestId, seconds, { signal: currentAbort?.signal });
          return w.status === 'answered';
        } catch {
          return false; // a failed hold poll never fails the run
        }
      };
      const remainMs = RELOGIN_CODE_WINDOW_MS - Math.max(0, io.now() - urlCapturedAtMs);
      if (remainMs > 0 && (await pollOnce(Math.ceil(remainMs / 1000)))) return true;
      const backoffMs = Math.min(
        RELOGIN_REDRIVE_BACKOFF_BASE_MS * 2 ** expiryRedrives,
        RELOGIN_REDRIVE_BACKOFF_BASE_MS * RELOGIN_REDRIVE_BACKOFF_CAP_MULTIPLE
      );
      return pollOnce(Math.ceil(backoffMs / 1000));
    };

    // The broker wait decides the flow; a child that exits early ends it too.
    // The signal is this iteration's: the next iteration (or the run's exit)
    // aborts it, so a superseded poll stops instead of outliving the driver.
    const waitP = io
      .waitRequest(minted.requestId, opts.timeoutSeconds ?? WAIT_DEFAULT_SECONDS, {
        signal: currentAbort?.signal,
      })
      .then((w) => ({ kind: 'wait' as const, w }));
    const exitP = child.wait().then((x) => ({ kind: 'exit' as const, x }));
    const first = await Promise.race([waitP, exitP]);

    if (first.kind === 'exit') {
      await settle(drainRest);
      if (watchdogFired.v) {
        disarm();
        await closeQuiet(io, minted.requestId);
        run.settled = true;
        return outcome(profile, 'timeout', 'child watchdog fired (PA_AUTH_RELOGIN_TIMEOUT_MS)', iterations);
      }
      if (first.x.code === 0 && !deadSeen) {
        if (!sawCapture) {
          // Login completed without needing the paste — the operator did
          // perform the auth; the widget must not stay pending (same
          // closeRequest semantics as device-flow). UNLESS the child exited
          // 0 having produced a capture that was never answered (§2i): a
          // dead mid-flow child is never a completed login — fall through
          // to the re-drive / failed path.
          try {
            await io.closeRequest(minted.requestId, 'answered');
          } catch {
            // row already resolved
          }
          run.settled = true;
          disarm();
          return outcome(profile, 'completed', undefined, iterations);
        }
        // fell through: exit-0 with an unanswered capture — re-drive class
      }
      // Re-drive point (F3): the child exited before its pending answer
      // resolved the flow. The run's ONE card is deliberately NOT closed
      // here — the next iteration rotates its link in place, and closing it
      // is exactly what stranded the operator on a stripped, unusable card.
      // AI-390: with the URL outstanding the consent is plausibly in flight
      // — hold (window remainder, then an escalating backoff) before the
      // respawn; an answer consumed during the hold marks the operator
      // present and resets the backoff ladder.
      let holdAnswered = false;
      if (url !== undefined) {
        holdAnswered = await holdBeforeRedrive();
      }
      if (holdAnswered) {
        // The ledger resolved the row; the wrapper's finally must not
        // rewrite it, and the fresh-mint path resets the flag (an answered
        // card refuses rotation — the 2026-09-29 orphan-card rule).
        run.settled = true;
        run.answered = true;
        expiryRedrives = 0;
      } else {
        expiryRedrives++;
      }
      // The watchdog is the run's wall-clock bound: a hold that outlived it
      // must not roll into a fresh spawn.
      if (watchdogFired.v) {
        disarm();
        if (!run.settled) await closeQuiet(io, minted.requestId);
        run.settled = true;
        return outcome(profile, 'timeout', 'child watchdog fired (PA_AUTH_RELOGIN_TIMEOUT_MS)', iterations);
      }
      if (iterations - 1 < budget) {
        continue;
      }
      // AI-397: budget exhausted and the child died before its answer resolved
      // — the same lost-grant hole as the loop-top check, at the one place
      // there is no further iteration to reach it.
      const landedExit = await completedOnLandedCreds();
      if (landedExit !== undefined) return landedExit;
      disarm();
      if (!run.settled) await closeQuiet(io, minted.requestId);
      run.settled = true;
      return outcome(
        profile,
        'failed',
        `login child exited (code ${first.x.code ?? 'null'}, signal ${first.x.signal ?? 'none'}) after ${iterations} attempt(s)`,
        iterations
      );
    }

    const w = first.w;
    if (w.status === 'answered') {
      // The operator's answer ALREADY resolved this row on the ledger — from
      // here on the card is off limits. Without this flag the wrapper's
      // finally would `closeQuiet` it and rewrite `answered` as `expired`.
      run.settled = true;
      run.answered = true;
      let value = w.value;
      const pointer = typeof w.pointer === 'string' ? w.pointer : undefined;
      if (value === undefined && pointer) {
        try {
          value = io.readSecretAnswer(pointer);
        } catch {
          disarm();
          child.kill();
          // AI-435 sibling: run.settled went up at the top of this answered
          // branch — closing here would rewrite `answered` as `expired`, the
          // exact rewrite the budget-exhausted tail below is guarded against.
          if (!run.settled) await closeQuiet(io, minted.requestId);
          await settle(drainRest);
          return outcome(profile, 'failed', 'answer pointer unreadable', iterations);
        }
      }
      if (value === undefined) value = '';
      // A child that already exited must not get a write — writing into a dead
      // child's stdin can raise ERR_STREAM_DESTROYED (and the flow is over
      // anyway; its exit code decides below). The try covers the residual
      // race: the child exits between the check and the write — a throw must
      // not flip a login that just succeeded into 'failed'.
      if (exitBox.v === undefined) {
        try {
          child.writeStdin(value + '\n');
        } catch {
          // raced exit — child.wait() below reports the real outcome
        }
      }
      const final = exitBox.v ?? (await child.wait());
      await settle(drainRest);
      if (watchdogFired.v) {
        disarm();
        await closeQuiet(io, minted.requestId);
        return outcome(profile, 'timeout', 'child watchdog fired after answer', iterations);
      }
      if (final.code === 0 && !deadSeen) {
        disarm();
        if (promptRe && !promptSeen) {
          console.error(
            `pa auth relogin: prompt pattern never matched child output before answering — ${JSON.stringify(profile.prompt_re)}`
          );
        }
        return outcome(profile, 'completed', undefined, iterations);
      }
      // The same re-drive rule applies after a pasted answer (F3): a
      // rejected or stale code kills this child. The card stays OPEN — the
      // next iteration rotates its link in place on this same row.
      if (iterations - 1 < budget) {
        continue;
      }
      // AI-397: the operator DID answer and the consent DID land, but the
      // child rejected/staled the code and the budget is spent. Reporting
      // `failed` here left the worker cooling down on a valid grant.
      const landedAfterAnswer = await completedOnLandedCreds();
      if (landedAfterAnswer !== undefined) return landedAfterAnswer;
      disarm();
      // AI-435: the operator's answer already resolved this row (run.settled
      // went up at the top of this branch) — closing it here would rewrite
      // `answered` as `expired`, the exact rewrite the wrapper's finally is
      // flagged off for. Mirror of the F3 tail's guard above.
      if (!run.settled) await closeQuiet(io, minted.requestId);
      return outcome(
        profile,
        'failed',
        `login child exited after answer (code ${final.code ?? 'null'}, signal ${final.signal ?? 'none'}) after ${iterations} attempt(s)`,
        iterations
      );
    }

    // 'timeout' | 'expired' — TERMINAL: the broker row is dead, there is
    // nothing left to paste into (F3). Kill the child (never leave a login
    // running) and expire the widget row so it cannot stay pending.
    //
    // 'aborted' is the driver's OWN cancel arriving at the race. It is
    // unreachable by construction (a poll is only ever aborted once the loop
    // has moved past it), and handled rather than ignored: a poll cut short
    // carries no pending answer, so the run cannot complete and the card must
    // not be left pending. Reported as `failed` — not a new ReloginStatus,
    // because no operator-facing arm needs to tell the two apart.
    disarm();
    child.kill();
    await closeQuiet(io, minted.requestId);
    run.settled = true;
    await settle(drainRest);
    return outcome(
      profile,
      w.status === 'aborted' ? 'failed' : w.status,
      `broker wait ${w.status}`,
      iterations
    );
  }
}

/** `token-env` — no child at all: mint S4, wait for the operator's phone
 * answer, read the secret pointer, write it into secrets.env via
 * `setEnvSecret`. The value never enters a log line or the outcome. */
async function runTokenEnv(
  profile: CliAuthProfile,
  io: ReloginIO,
  opts: ReloginOpts
): Promise<ReloginOutcome> {
  if (!profile.env_var) {
    return outcome(profile, 'failed', 'profile carries no env_var');
  }
  const minted = await io.mintRequest({
    shape: profile.shape,
    provider: profile.provider,
    prompt: renderPrompt(profile, undefined),
    tenantId: opts.tenantId,
    notify: false, // the run's own once-per-run push carries the wake (deviation D1)
  });
  // Token-env has no re-drive, so this mint IS the run's first completable
  // card — the bare call is already once-per-run here.
  await pushSignInAttention(profile, io, minted.conversationId);
  const w = await io.waitRequest(minted.requestId, opts.timeoutSeconds ?? WAIT_DEFAULT_SECONDS);
  if (w.status !== 'answered') {
    await closeQuiet(io, minted.requestId);
    // 'aborted' cannot occur on this path (no signal is ever sent here) but is
    // mapped rather than ignored: an unanswered wait is a `failed` run, not a
    // new outcome status.
    return outcome(
      profile,
      w.status === 'aborted' ? 'failed' : w.status,
      `broker wait ${w.status}`
    );
  }
  let value = w.value;
  const pointer = typeof w.pointer === 'string' ? w.pointer : undefined;
  if (value === undefined && pointer) {
    try {
      value = io.readSecretAnswer(pointer);
    } catch {
      await closeQuiet(io, minted.requestId);
      return outcome(profile, 'failed', 'answer pointer unreadable');
    }
  }
  if (value === undefined) value = '';
  io.setEnvSecret(profile.env_var, value);
  return outcome(profile, 'completed');
}

/* -------------------------------- entry ---------------------------------- */

export async function runRelogin(
  profile: CliAuthProfile,
  io: ReloginIO,
  opts: ReloginOpts = {}
): Promise<ReloginOutcome> {
  let result: ReloginOutcome;
  try {
    // C7 file probe (F6): fresh on-disk credentials short-circuit BEFORE any
    // driver dispatch — zero spawns, `already_logged_in` via the common print
    // path. `--force` bypasses (revoked-but-unexpired window). Profiles with
    // no `cred_file` never reach this (dead code for them).
    if (profile.cred_file && !opts.force && evaluateCredFile(profile.cred_file) === 'fresh') {
      result = outcome(profile, 'already_logged_in');
    } else switch (profile.driver) {
      case 'device-flow':
        result = await runDeviceFlow(profile, io, opts);
        break;
      case 'stdin-answer':
        result = await runStdinAnswer(profile, io, opts);
        break;
      case 'token-env':
        result = await runTokenEnv(profile, io, opts);
        break;
      case 'local-only':
        result = await runLocalOnly(profile, io, opts);
        break;
      default:
        result = outcome(
          profile,
          'failed',
          `unknown driver ${JSON.stringify((profile as { driver: string }).driver)}`
        );
    }
  } catch (err) {
    result = outcome(
      profile,
      'failed',
      redact(err instanceof Error ? err.message : String(err))
    );
  }
  // Stdout ownership (orchestrator-pinned): the driver prints the ONE
  // JSON.stringify(outcome) line for EVERY status; the arm maps status → exit
  // code and prints nothing.
  console.log(JSON.stringify(result));
  return result;
}
