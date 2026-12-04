/**
 * `pa auth request|wait|answer|learn|relogin` (auth broker Phase A 2026-09-10
 * build spec §3.8 + Phase B relogin wave 2026-09-23) — the CLI a worker (or
 * a human, via the bot / interactive shell) uses when a tool needs a URL
 * opened, a code typed, a key supplied, or a yes/no it cannot answer itself.
 * `pa auth request|wait|answer|learn` mint/poll/deliver/record as in Phase A;
 * `pa auth relogin --provider <name>` runs a worker CLI's OWN login command
 * and bridges its device/paste-token exchange to the broker (Phase B —
 * `../lib/auth/provider-registry.js` seeds the fleet, `relogin-driver.js`
 * owns the flows).
 *
 * Since Phase B this file is parsing + the frozen one-JSON-line contract
 * ONLY — the mechanics live in `../lib/auth/broker-api.js` so the relogin
 * driver consumes them in-process. This file never prints an answered SECRET
 * value — only its pointer (C7); the ONLY `secrets.env` write anywhere in
 * the auth surface is the relogin driver's `token-env` flow, which goes
 * through `../lib/auth/secrets-writer.js` and never logs the value (C14's
 * narrow, spec-sanctioned exception). The voice-inbox ledger is reached
 * through the D10 dynamic-import seam (`../lib/auth/ledger-bridge.js`); the
 * broker's own short-lived state (§3.3) lives in `../lib/auth/store.js`.
 *
 * Exit codes (watch.ts convention, extended by relogin): 0 success
 * (relogin: includes `already_logged_in` and `quota_exhausted` — the provider is signed in) · 2
 * usage/argument error · 3 rejected by a validator, the store, or a missing
 * precondition (relogin: unknown provider / `local-only` row) · 4 `wait`
 * timed out or the request expired (relogin: wait-timeout / expired /
 * child-exit-nonzero).
 */

import { AUTH_SHAPES, type AuthShape } from '../lib/auth/shapes.js';
import { readRow } from '../lib/auth/store.js';
import { upsertProfile, type AuthProfile } from '../lib/auth/profiles.js';
import {
  loadVoiceInboxModules as defaultLoadVoiceInboxModules,
  type VoiceInboxLedgerModules,
} from '../lib/auth/ledger-bridge.js';
import {
  mintRequest,
  updateRequestAuthUrl,
  waitRequest,
  deliverAnswer,
  closeRequest,
  readSecretAnswer,
  type WaitRequestResult,
} from '../lib/auth/broker-api.js';
import { repoRootFromModule } from '../lib/git-root.js';
import {
  publishRunLink,
  clearRunLink,
  noteMint,
  readRunState,
  verifyRunLive,
  RUN_MAX_AGE_MS,
  type ReloginRunRecord,
  type RunState,
  type RunSnapshotFn,
} from '../lib/auth/relogin-run-state.js';
import { CLI_AUTH_PROFILES, familyDriverFor, resolveCliAuthProfile } from '../lib/auth/provider-registry.js';
import { setSecretValue } from '../lib/auth/secrets-writer.js';
import { notifyAttention } from '../lib/attention.js';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from '../paths.js';
import { redactSecrets } from '../lib/redact.js';

const USAGE = `Usage:
  pa auth request --shape S1|S2|S3|S4|S5 --provider <name> [--prompt <text>]
                  [--url <https url>] [--code <user code>] [--option <label>]...
                  [--task <vi-id>] [--conversation <vi-id>] [--tenant <t-id>]
                  [--expires <seconds>] [--confirmable] [--json]
  pa auth wait <request-id> [--timeout <seconds>] [--json]
  pa auth answer --request <request-id> [--tenant <t-id>]      # value on stdin, never argv
  pa auth learn --provider <name> --shape S1..S5 --command <text>
                [--env <VAR>] [--credential-path <path>] [--expires-days <n>] [--notes <text>]
                [--driver device-flow|stdin-answer|token-env|local-only] [--argv-json <json array>]
                [--url-re <regex>] [--code-re <regex>] [--prompt-re <regex>] [--env-var <VAR>]
                [--status-probe-json <{"argv":[...],"ok_re":"..."}>]
                [--cred-file-json <{"path":"...","expiry_field":"expiry_date","expiry_skew_ms":60000}>]
                [--dead-re <regex>] [--redrive-max <n>] [--widget-expires <seconds>]
                [--stderr-capture] [--clears-cooldown <name[,name...]>] [--quota-re <regex>] [--clean-exit-authed]
                [--credential-family <name>] [--family-driver] [--auto-relogin]
  pa auth relogin --provider <name> [--tenant <t-id>] [--timeout <seconds>]
                  [--source manual|auto] [--force] [--requested-by <name>] [--wait] [--json]`;

const REQUEST_FLAGS = new Set([
  '--shape',
  '--provider',
  '--prompt',
  '--url',
  '--code',
  '--option',
  '--task',
  '--conversation',
  '--tenant',
  '--expires',
  '--confirmable',
  '--json',
]);
const WAIT_FLAGS = new Set(['--timeout', '--json']);
const ANSWER_FLAGS = new Set(['--request', '--tenant']);
const LEARN_FLAGS = new Set([
  '--provider',
  '--shape',
  '--command',
  '--env',
  '--credential-path',
  '--expires-days',
  '--notes',
  '--driver',
  '--argv-json',
  '--url-re',
  '--code-re',
  '--prompt-re',
  '--env-var',
  '--status-probe-json',
  // 2026-09-28 agy phone-reauth wave (spec §2c) — learned-row parity:
  '--cred-file-json',
  '--dead-re',
  '--redrive-max',
  '--widget-expires',
  '--stderr-capture',
  '--console-input',
  '--clears-cooldown',
  // 2026-09-30 credential-family wave (spec §0 arm): one relogin run per
  // credential FAMILY, and which member drives it.
  '--credential-family',
  '--family-driver',
  '--auto-relogin',
  '--quota-re',
  '--clean-exit-authed',
]);
const RELOGIN_FLAGS = new Set([
  '--provider',
  '--tenant',
  '--timeout',
  '--json',
  '--source',
  '--force',
  // 2026-09-30 credential-family wave: `--requested-by` names the member that
  // asked (recorded when it is not the family driver); `--wait` joins the live
  // run instead of exiting 3.
  '--requested-by',
  '--wait',
]);

/** Terminal statuses that page the operator when the run never minted a card
 *  (2026-10-05 silent-death wave). `completed` / `already_logged_in` /
 *  `quota_exhausted` / `local_only` are excluded by construction: a
 *  `local_only` profile has no sign-in to card in the first place, and the
 *  three success statuses mean the operator got what they asked for. */
const NO_MINT_PAGE_STATUSES = new Set(['failed', 'timeout', 'expired']);

/** Terminal statuses meaning "the provider is signed in" (2026-10-06): exit 0, a `--wait`
 *  join reports ok, and the profile's auth-error benches clear. `quota_exhausted` belongs
 *  here because a 429 is an authenticated response. */
const RELOGIN_SUCCESS_STATUSES = new Set(['completed', 'already_logged_in', 'quota_exhausted']);

/** Flags that take NO value — `parseFlags` must not let them swallow the
 * next argument (a bare `--force` used to eat whatever followed it). */
const BOOL_FLAGS = new Set([
  '--confirmable',
  '--json',
  '--stderr-capture',
  '--console-input',
  '--force',
  '--family-driver',
  '--auto-relogin',
  '--clean-exit-authed',
  '--wait',
]);

interface ParsedFlags {
  values: Record<string, string>;
  positionals: string[];
  unknown: string[];
}

/** Copied verbatim from `pa/src/commands/watch.ts:50-69` (D-E5). */
function parseFlags(args: string[], known: Set<string>): ParsedFlags {
  const values: Record<string, string> = {};
  const positionals: string[] = [];
  const unknown: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      if (!known.has(arg)) {
        unknown.push(arg);
        continue;
      }
      if (BOOL_FLAGS.has(arg)) {
        values[arg] = 'true';
        continue;
      }
      values[arg] = args[++i];
      continue;
    }
    positionals.push(arg);
  }

  return { values, positionals, unknown };
}

/** `--option <label>` is the one repeatable flag (§3.8: `[--option <label>]...`) —
 * `parseFlags` above keeps only the last occurrence of any flag, so a
 * repeatable one is collected separately, straight off the raw args. */
function collectRepeated(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) out.push(args[++i]);
  }
  return out;
}

async function readStdinTrimmed(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  let text = Buffer.concat(chunks).toString('utf8');
  if (text.endsWith('\r\n')) text = text.slice(0, -2);
  else if (text.endsWith('\n')) text = text.slice(0, -1);
  return text;
}

/** The busy arm's view of a holder record: exactly the fields this file
 *  reads — `pid`/`started_at` for the busy line, `requested_by` for the
 *  `--wait` join's terminal report. Deliberately a `Pick`, NOT the whole
 *  `ReloginRunRecord`: the real `acquireRun` returns a structural SUPERSET
 *  (so production assignability is unchanged), while a test fake that pins
 *  only the fields the arm reads also stays assignable — the spec's note (10)
 *  intent ("existing fakes' `{pid,started_at}` literals remain assignable")
 *  holds, which the bare record type could not deliver because `provider` and
 *  `source` are required fields. */
export type RunHolder = Pick<ReloginRunRecord, 'pid' | 'started_at' | 'requested_by'>;

/** The widened `acquireRun` opts this arm passes. Optional members throughout
 *  so an existing two-arg fake keeps compiling. */
export interface AcquireRunOpts {
  requestedBy?: string;
  isAlive?: (pid: number) => boolean;
  now?: number;
  snapshotFn?: RunSnapshotFn;
}

export interface AuthCommandDeps {
  loadVoiceInboxModules: (repoRoot: string) => Promise<VoiceInboxLedgerModules>;
  repoRootFn: () => Promise<string>;
  readStdin: () => Promise<string>;
  // 2026-09-28 agy phone-reauth wave (spec §2h / T-D): optional seams so the
  // relogin arm's wiring is unit-testable without a real driver or run-state
  // file. Absent ⇒ the production dynamic imports run.
  runReloginFn?: (profile: unknown, io: unknown, opts: unknown) => Promise<{ status?: string } & Record<string, unknown>>;
  /** 2026-09-29 churn fix: optional spawn seam — the tree-kill test captures
   *  BOTH the login child spawn and the taskkill tree-kill without touching
   *  the real process tree. Absent ⇒ the real node spawn runs. */
  spawnFn?: typeof spawn;
  /** 2026-09-30 credential-family wave: the third argument carries
   *  `requestedBy` (the family member that asked, dropped when it IS the
   *  driver key) and the pid-liveness seams that `acquireRun`/`--wait` feed
   *  into `verifyRunLive`. */
  acquireRunFn?: (
    provider: string,
    holder: { pid: number; source: 'manual' | 'auto' },
    opts?: AcquireRunOpts
  ) => Promise<{ ok: true } | { ok: false; reason: 'busy'; holder: RunHolder }>;
  finishRunFn?: (provider: string, pid: number, outcome: { status: string; request_id?: string }) => Promise<void>;
  /** Clears one worker's bench after a signed-in outcome; production clears only an
   *  `auth-error`-classified cooldown. */
  clearCooldownFn?: (worker: string) => Promise<unknown>;
  /** 2026-10-05 silent-death wave: the attention seam for the no-mint page, so
   *  a test can COUNT the pages instead of inferring one from a missing toast.
   *  Absent ⇒ the real `notifyAttention`. Also forwarded to `mintRequest`
   *  (BrokerDeps' own seam of the same name), unchanged. */
  notifyFn?: (subject: string, body: string, opts?: Parameters<typeof notifyAttention>[2]) => Promise<unknown>;
  /** 2026-10-05: the mint the io hands the driver, so a test can drive the
   *  io's mint wrap (and therefore the no-mint page's decision) without a real
   *  ledger. Absent ⇒ the real `mintRequest`. */
  mintRequestFn?: typeof mintRequest;
  /** Pid-liveness seams (AI-380 pid-identity): the process-tree snapshot
   *  `verifyRunLive` cross-checks a "live" holder against, and the pid-alive
   *  probe behind it. Absent ⇒ the production `getProcessSnapshot` /
   *  `isProcessAlive`. */
  snapshotFn?: RunSnapshotFn;
  isAlive?: (pid: number) => boolean;
  /** The `--wait` join's run-state reader. Absent ⇒ the lock-free
   *  `readRunState`. */
  readRunStateFn?: () => Promise<RunState>;
}

async function requestSubcommand(args: string[], deps: Partial<AuthCommandDeps>): Promise<number> {
  const parsed = parseFlags(args, REQUEST_FLAGS);
  if (parsed.unknown.length > 0) {
    console.error(USAGE);
    console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const shapeFlag = parsed.values['--shape'];
  if (!shapeFlag || !(AUTH_SHAPES as readonly string[]).includes(shapeFlag)) {
    console.error(USAGE);
    console.error(`Error: --shape must be one of ${AUTH_SHAPES.join('|')}`);
    return 2;
  }
  const shape = shapeFlag as AuthShape;

  const provider = parsed.values['--provider'];
  if (!provider) {
    console.error(USAGE);
    console.error('Error: --provider is required');
    return 2;
  }

  const expiresFlag = parsed.values['--expires'];
  try {
    const minted = await mintRequest(
      {
        shape,
        provider,
        prompt: parsed.values['--prompt'],
        url: parsed.values['--url'],
        userCode: parsed.values['--code'],
        options: collectRepeated(args, '--option'),
        confirmable: args.includes('--confirmable') ? true : undefined,
        taskId: parsed.values['--task'],
        conversationId: parsed.values['--conversation'],
        tenantId: parsed.values['--tenant'],
        expiresSeconds: expiresFlag !== undefined ? Number(expiresFlag) : undefined,
      },
      deps
    );
    console.log(
      JSON.stringify({
        ok: true,
        request_id: minted.requestId,
        task_id: minted.taskId,
        conversation_id: minted.conversationId,
        shape,
        provider,
        expires_at: minted.expiresAt,
      })
    );
    return 0;
  } catch (err) {
    console.error(`pa auth: ${err instanceof Error ? err.message : String(err)}`);
    return 3;
  }
}

function printWaitResult(
  asJson: boolean,
  result: Record<string, unknown>,
  requestId: string,
  modules: VoiceInboxLedgerModules | undefined
): void {
  if (asJson) {
    console.log(JSON.stringify(result));
    return;
  }
  if (result.ok === false) {
    console.log(`pa auth: request ${requestId} ${result.status as string}.`);
    return;
  }
  if (result.kind === 'secret') {
    const text = modules
      ? modules.bridgeWriter.buildAnswerPointerText({ requestId, answerPointer: result.pointer as string })
      : `Answer for ${requestId} is at ${result.pointer} — read it; never repeat its value in chat.`;
    console.log(text);
    return;
  }
  if (result.kind === 'choice') {
    console.log(`Answered: ${result.value as string}`);
    return;
  }
  console.log(`Answered: approved=${String(result.approved)}`);
}

/** Rebuild the exact §3.8 answered-result object from a WaitRequestResult —
 * key order and fields match broker-api's `buildAnsweredResult` byte-for-byte
 * (the frozen one-JSON-line contract). */
function answeredPrintObject(res: WaitRequestResult): Record<string, unknown> {
  switch (res.kind) {
    case 'secret':
      return { ok: true, status: 'answered', kind: 'secret', pointer: res.pointer };
    case 'choice':
      return { ok: true, status: 'answered', kind: 'choice', value: res.value ?? '' };
    case 'confirm':
      return { ok: true, status: 'answered', kind: 'confirm', approved: res.approved ?? false };
    case 'oauth':
      return { ok: true, status: 'answered', kind: 'oauth', approved: true };
    default:
      return { ok: true, status: 'answered', kind: res.kind, pointer: res.pointer ?? null };
  }
}

async function waitSubcommand(args: string[], deps: Partial<AuthCommandDeps>): Promise<number> {
  const parsed = parseFlags(args, WAIT_FLAGS);
  if (parsed.unknown.length > 0) {
    console.error(USAGE);
    console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const requestId = parsed.positionals[0];
  if (!requestId) {
    console.error(USAGE);
    return 2;
  }

  const timeoutSeconds = parsed.values['--timeout'] !== undefined ? Number(parsed.values['--timeout']) : 300;
  const asJson = parsed.values['--json'] !== undefined || args.includes('--json');

  if (!readRow(requestId)) {
    console.error(`pa auth: unknown request ${requestId}`);
    return 3;
  }

  let res: WaitRequestResult;
  try {
    res = await waitRequest(requestId, timeoutSeconds, deps);
  } catch (err) {
    console.error(`pa auth: ${err instanceof Error ? err.message : String(err)}`);
    return 3;
  }

  if (res.status === 'answered') {
    // bridgeWriter is needed only for the human rendering of a secret
    // pointer; load it lazily through the same D10 modules seam (no db open —
    // this is a format helper, not a query).
    let modules: VoiceInboxLedgerModules | undefined;
    if (!asJson && res.kind === 'secret') {
      try {
        const repoRootFn = deps.repoRootFn ?? (() => repoRootFromModule(__filename));
        const loadModulesFn = deps.loadVoiceInboxModules ?? defaultLoadVoiceInboxModules;
        modules = await loadModulesFn(await repoRootFn());
      } catch {
        modules = undefined;
      }
    }
    printWaitResult(asJson, answeredPrintObject(res), requestId, modules);
    return 0;
  }
  // Only 'answered' is success. 'expired' | 'timeout' | 'aborted' all mean
  // "not resolved" and share exit 4 — `aborted` is the driver's own cancel
  // of a superseded poll, and this CLI never sends a signal, so it cannot
  // appear here; the printed shape is identical either way, which is why no
  // printer arm was added for it.
  printWaitResult(asJson, { ok: false, status: res.status }, requestId, undefined);
  return 4;
}

async function answerSubcommand(args: string[], deps: Partial<AuthCommandDeps>): Promise<number> {
  const parsed = parseFlags(args, ANSWER_FLAGS);
  if (parsed.unknown.length > 0) {
    console.error(USAGE);
    console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const requestId = parsed.values['--request'];
  if (!requestId) {
    console.error(USAGE);
    return 2;
  }

  const readStdin = deps.readStdin ?? readStdinTrimmed;
  const value = await readStdin();
  if (!value) {
    console.error('pa auth: no value on stdin');
    return 3;
  }

  try {
    await deliverAnswer(requestId, value, parsed.values['--tenant'], deps);
    // Never the value — only the fixed ack (D-E8).
    console.log(JSON.stringify({ ok: true, status: 'answered', request_id: requestId }));
    return 0;
  } catch (err) {
    console.error(`pa auth: ${err instanceof Error ? err.message : String(err)}`);
    return 3;
  }
}

const LEARN_DRIVERS = new Set(['device-flow', 'stdin-answer', 'token-env', 'local-only']);

async function learnSubcommand(args: string[]): Promise<number> {
  const parsed = parseFlags(args, LEARN_FLAGS);
  if (parsed.unknown.length > 0) {
    console.error(USAGE);
    console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const provider = parsed.values['--provider'];
  const shapeFlag = parsed.values['--shape'];
  const command = parsed.values['--command'];
  if (!provider || !command) {
    console.error(USAGE);
    return 2;
  }
  if (!shapeFlag || !(AUTH_SHAPES as readonly string[]).includes(shapeFlag)) {
    console.error(USAGE);
    console.error(`Error: --shape must be one of ${AUTH_SHAPES.join('|')}`);
    return 2;
  }

  const driverFlag = parsed.values['--driver'];
  if (driverFlag !== undefined && !LEARN_DRIVERS.has(driverFlag)) {
    console.error(USAGE);
    console.error('Error: --driver must be one of device-flow|stdin-answer|token-env|local-only');
    return 2;
  }

  let argv: string[] | undefined;
  if (parsed.values['--argv-json'] !== undefined) {
    try {
      const v = JSON.parse(parsed.values['--argv-json']);
      if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) throw new Error('not a string array');
      argv = v;
    } catch {
      console.error('Error: --argv-json must be a JSON array of strings');
      return 2;
    }
  }

  let statusProbe: { argv: string[]; ok_re: string } | undefined;
  if (parsed.values['--status-probe-json'] !== undefined) {
    try {
      const v = JSON.parse(parsed.values['--status-probe-json']);
      if (
        !v ||
        typeof v !== 'object' ||
        !Array.isArray(v.argv) ||
        !v.argv.every((s: unknown) => typeof s === 'string') ||
        typeof v.ok_re !== 'string'
      ) {
        throw new Error('bad shape');
      }
      statusProbe = { argv: v.argv, ok_re: v.ok_re };
    } catch {
      console.error('Error: --status-probe-json must be {"argv":[...],"ok_re":"..."}');
      return 2;
    }
  }

  // 2026-09-28 wave (spec §2c) — the learned-row parity flags and their
  // validation rules:
  //   --cred-file-json must parse to an object with a string `path`
  //   (numeric `expiry_skew_ms` optional)
  //   --redrive-max integer 0–24
  //   --widget-expires positive integer ≤ 86400
  //   --clears-cooldown non-empty name list (each ^[a-z0-9_-]+$)
  let credFile: AuthProfile['cred_file'];
  if (parsed.values['--cred-file-json'] !== undefined) {
    try {
      const v = JSON.parse(parsed.values['--cred-file-json']);
      if (!v || typeof v !== 'object' || typeof v.path !== 'string' || v.path.length === 0) {
        throw new Error('bad shape');
      }
      if (
        v.expiry_field !== undefined && typeof v.expiry_field !== 'string'
      ) {
        throw new Error('bad shape');
      }
      if (
        v.expiry_skew_ms !== undefined &&
        (typeof v.expiry_skew_ms !== 'number' || !Number.isFinite(v.expiry_skew_ms))
      ) {
        throw new Error('bad shape');
      }
      credFile = {
        path: v.path,
        ...(typeof v.expiry_field === 'string' ? { expiry_field: v.expiry_field } : {}),
        ...(typeof v.expiry_skew_ms === 'number' ? { expiry_skew_ms: v.expiry_skew_ms } : {}),
      };
    } catch {
      console.error('Error: --cred-file-json must be {"path":"...","expiry_field":"expiry_date","expiry_skew_ms":60000}');
      return 2;
    }
  }

  let redriveMax: number | undefined;
  if (parsed.values['--redrive-max'] !== undefined) {
    const n = Number(parsed.values['--redrive-max']);
    if (!Number.isInteger(n) || n < 0 || n > 24) {
      console.error('Error: --redrive-max must be an integer 0-24');
      return 2;
    }
    redriveMax = n;
  }

  let widgetExpires: number | undefined;
  if (parsed.values['--widget-expires'] !== undefined) {
    const n = Number(parsed.values['--widget-expires']);
    if (!Number.isInteger(n) || n <= 0 || n > 86400) {
      console.error('Error: --widget-expires must be a positive integer <= 86400');
      return 2;
    }
    widgetExpires = n;
  }

  let clearsCooldown: string[] | undefined;
  if (parsed.values['--clears-cooldown'] !== undefined) {
    const names = parsed.values['--clears-cooldown'].split(',').map((s) => s.trim());
    if (names.length === 0 || names.some((n) => !/^[a-z0-9_-]+$/.test(n))) {
      console.error('Error: --clears-cooldown must be a non-empty comma list of worker names (^[a-z0-9_-]+$)');
      return 2;
    }
    clearsCooldown = names;
  }

  // 2026-09-30 credential-family wave (spec §0 arm): the three family flags
  //   --credential-family names the shared credential store (^[a-z0-9_-]+$,
  //   same shape as a worker name)
  //   --family-driver marks THIS row as the one whose relogin drives the whole
  //   family — meaningless without a family name
  //   --auto-relogin opts the row into the proactive auto-trigger
  const credentialFamily = parsed.values['--credential-family'];
  if (credentialFamily !== undefined && !/^[a-z0-9_-]+$/.test(credentialFamily)) {
    console.error(USAGE);
    console.error('Error: --credential-family must be a lowercase family name (^[a-z0-9_-]+$)');
    return 2;
  }
  if (args.includes('--family-driver') && credentialFamily === undefined) {
    console.error(USAGE);
    console.error('Error: --family-driver requires --credential-family');
    return 2;
  }

  const expiresDaysFlag = parsed.values['--expires-days'];
  const profile: AuthProfile = {
    shape: shapeFlag as AuthShape,
    command,
    env: parsed.values['--env'],
    credential_path: parsed.values['--credential-path'],
    expires_days: expiresDaysFlag !== undefined ? Number(expiresDaysFlag) : undefined,
    notes: parsed.values['--notes'],
    learned_at: new Date().toISOString(),
    driver: driverFlag as AuthProfile['driver'],
    argv,
    status_probe: statusProbe,
    url_re: parsed.values['--url-re'],
    code_re: parsed.values['--code-re'],
    prompt_re: parsed.values['--prompt-re'],
    env_var: parsed.values['--env-var'],
    cred_file: credFile,
    dead_re: parsed.values['--dead-re'],
    quota_re: parsed.values['--quota-re'],
    clean_exit_authed: args.includes('--clean-exit-authed') ? true : undefined,
    redrive_max: redriveMax,
    widget_expires_seconds: widgetExpires,
    stderr_capture: args.includes('--stderr-capture') ? true : undefined,
    input_channel: args.includes('--console-input') ? 'console' : undefined,
    clears_cooldown_for: clearsCooldown,
    credential_family: credentialFamily,
    family_driver: args.includes('--family-driver') ? true : undefined,
    auto_relogin: args.includes('--auto-relogin') ? true : undefined,
  };
  upsertProfile(provider, profile);
  console.log(JSON.stringify({ ok: true, provider, shape: profile.shape }));
  return 0;
}

/* --------------------------- pa auth relogin --------------------------- */

/**
 * The production `ReloginIO` the driver orchestrates over — a structural
 * copy of WP-2b's interface (pinned via the orchestrator 2026-09-23; the
 * driver file itself is WP-2b's and is imported dynamically below so this
 * file compiles before it lands).
 */

/** Child environment allowlist (spec: never inherit process.env wholesale —
 * the driver's own env carries secrets; a login child must not). */
const CHILD_ENV_ALLOWLIST = [
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMROOT',
  'SystemDrive',
  'windir',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'TEMP',
  'TMP',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'PA_HOME',
  'PA_AUTH_TENANT',
];

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of CHILD_ENV_ALLOWLIST) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

/** Line-buffered async iterator over a child stdout — the driver's contract
 * is raw lines with ANSI escapes INTACT (it strips them itself, per the
 * OSC-8-wrapped claude URL probe). An 'error' on the stream is treated like
 * 'end': without a listener the event is an unhandled 'error' and crashes
 * the pa process mid-relogin, and a wedged iterator would hang a pending
 * next() forever. */
function lineIterator(stream: NodeJS.ReadableStream, onLine?: (line: string) => void): AsyncIterable<string> {
  const queue: string[] = [];
  let notify: (() => void) | undefined;
  let ended = false;
  let buf = '';
  // `onLine` sees each line at ARRIVAL time (the relogin debug log) — the
  // driver pulls lazily, so a pull-side tee would timestamp lines late.
  const push = (line: string) => {
    queue.push(line);
    onLine?.(line);
  };
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) !== -1) {
      push(buf.slice(0, i).replace(/\r$/, ''));
      buf = buf.slice(i + 1);
    }
    notify?.();
  });
  stream.on('end', () => {
    if (buf.length) push(buf.replace(/\r$/, ''));
    ended = true;
    notify?.();
  });
  stream.on('error', () => {
    if (buf.length) push(buf.replace(/\r$/, ''));
    ended = true;
    notify?.();
  });
  return {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<string>> {
          if (queue.length) return Promise.resolve({ value: queue.shift() as string, done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((res) => {
            notify = () => {
              notify = undefined;
              res(
                queue.length
                  ? { value: queue.shift() as string, done: false }
                  : { value: undefined, done: true }
              );
            };
          });
        },
      };
    },
  };
}

/** Two-stream variant for `stderr_capture` profiles (2026-09-28 wave, spec
 * §2h): BOTH `child.stdout` and `child.stderr` line-buffer into ONE shared
 * FIFO queue — per-stream partial-line buffers (a stderr fragment can never
 * split an stdout line), lines dequeued in completed-line arrival order.
 * 'end'/'error' marks that stream ended; the iterator reports done only
 * when BOTH ended (and the queue drained). */
function mergedLineIterator(
  streamA: NodeJS.ReadableStream | null | undefined,
  streamB: NodeJS.ReadableStream | null | undefined,
  onLine?: (line: string) => void
): AsyncIterable<string> {
  const queue: string[] = [];
  let notify: (() => void) | undefined;
  let endedA = streamA == null;
  let endedB = streamB == null;
  const push = (line: string) => {
    queue.push(line);
    onLine?.(line);
  };
  const attach = (stream: NodeJS.ReadableStream | null | undefined, side: 'A' | 'B') => {
    if (!stream) return;
    let buf = '';
    const flush = () => {
      if (buf.length) push(buf.replace(/\r$/, ''));
      buf = '';
    };
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) !== -1) {
        push(buf.slice(0, i).replace(/\r$/, ''));
        buf = buf.slice(i + 1);
      }
      notify?.();
    });
    const markEnded = () => {
      flush();
      if (side === 'A') endedA = true;
      else endedB = true;
      notify?.();
    };
    stream.on('end', markEnded);
    stream.on('error', markEnded);
  };
  attach(streamA, 'A');
  attach(streamB, 'B');
  return {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<string>> {
          if (queue.length) return Promise.resolve({ value: queue.shift() as string, done: false });
          if (endedA && endedB) return Promise.resolve({ value: undefined, done: true });
          return new Promise((res) => {
            const wait = () => {
              notify = () => {
                notify = undefined;
                // Re-check on wake: a notify from one stream's end while the
                // other is still open must NOT report done — only the queue
                // and the both-ended condition decide.
                if (queue.length) res({ value: queue.shift() as string, done: false });
                else if (endedA && endedB) res({ value: undefined, done: true });
                else wait();
              };
            };
            wait();
          });
        },
      };
    },
  };
}

/** Relogin diagnostic log (2026-09-30 live test): every child output line
 * and every console injection's result, per run, under
 * `<PA_HOME>/auth/relogin-debug/<run-start-iso>-<pid>.log`. The driver never
 * persisted child output, so a child that ignored a pasted code left no trace
 * of what it printed. Redacted before every write (OAuth `code`/
 * `code_challenge`/`state` values, every registered answer, the shared
 * secret scrubber); capped at 256 KB; the directory keeps the newest 20.
 * Every fs call swallows its error — the log must never fail a sign-in. */
const RELOGIN_DEBUG_MAX_BYTES = 256 * 1024;
const RELOGIN_DEBUG_KEEP = 20;

interface ReloginDebugLog {
  /** Register a value that must never reach the file (the pasted answer). */
  addSecret(value: string): void;
  write(iteration: number, text: string): void;
}

function openReloginDebugLog(): ReloginDebugLog {
  const dir = join(paHome(), 'auth', 'relogin-debug');
  // ':' is illegal in Windows filenames — the ISO stamp swaps it for '-'.
  const file = join(dir, `${new Date().toISOString().replace(/:/g, '-')}-${process.pid}.log`);
  const secrets: string[] = [];
  let bytes = 0;
  let ok = false;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, '');
    ok = true;
    // Newest 20 INCLUDING this run's file; the ISO prefix sorts by time.
    const logs = readdirSync(dir)
      .filter((f) => f.endsWith('.log'))
      .sort()
      .reverse();
    for (const f of logs.slice(RELOGIN_DEBUG_KEEP)) {
      try {
        unlinkSync(join(dir, f));
      } catch {
        // pruning is best-effort
      }
    }
  } catch {
    // no log for this run — the sign-in proceeds regardless
  }
  const redact = (text: string): string => {
    let out = text.replace(/\b(code_challenge|code|state)=[^&\s#"']*/g, '$1=<redacted>');
    for (const s of secrets) out = out.split(s).join('<redacted>');
    return redactSecrets(out) as string;
  };
  return {
    addSecret(value: string) {
      const v = value.replace(/[\r\n]+$/, '');
      if (v.length > 0 && !secrets.includes(v)) secrets.push(v);
    },
    write(iteration: number, text: string) {
      if (!ok) return;
      let line: string;
      try {
        // redact() lives outside the append try/catch's original protection —
        // a throw inside it must degrade to a dropped line, never crash the
        // relogin. On failure we append NOTHING (raw text is never written).
        const safe = redact(text);
        line = `${new Date().toISOString()} [iter ${iteration}] ${safe}\n`;
      } catch {
        return; // redaction failed — drop the line
      }
      const len = Buffer.byteLength(line, 'utf8');
      if (bytes + len > RELOGIN_DEBUG_MAX_BYTES) return; // cap reached — stop appending
      try {
        appendFileSync(file, line);
        bytes += len;
      } catch {
        // best-effort
      }
    },
  };
}

interface ReloginChild {
  pid?: number;
  stdout: AsyncIterable<string>;
  writeStdin(text: string): void;
  wait(): Promise<{ code: number | null; signal: string | null }>;
  kill(): void;
}

function spawnInteractive(
  argv: string[],
  opts?: { env?: Record<string, string>; mergeStderr?: boolean; consoleInput?: boolean },
  doSpawn: typeof spawn = spawn,
  debug?: { log: ReloginDebugLog; iteration: number }
): ReloginChild {
  const dbg = debug ? (text: string) => debug.log.write(debug.iteration, text) : undefined;
  const [cmd, ...rest] = argv;
  const child = doSpawn(cmd, rest, {
    shell: true, // .cmd/.bat worker shims need a shell to resolve
    windowsHide: true, // repo invariant — no console window flash
    env: { ...childEnv(), ...(opts?.env ?? {}) },
  });
  // stderr is drained-and-discarded UNLESS `mergeStderr` is armed: the
  // contract exposes only stdout, and an unconsumed stderr pipe can block
  // the child once its buffer fills. With mergeStderr the merged iterator
  // drains stderr itself (the `stderr_capture` profile flag — which stream
  // a `-p` child prints its challenge on is unverified and must not matter).
  if (!opts?.mergeStderr) {
    child.stderr?.resume();
    child.stderr?.on('error', () => {});
  }
  // stdin gets an 'error' listener up front — writing into a dead child's
  // stdin emits 'error' on the stream, and an unhandled 'error' crashes the
  // process even though the driver deliberately swallows the write path.
  child.stdin?.on('error', () => {});
  const waitP = new Promise<{ code: number | null; signal: string | null }>((res) => {
    let settled = false;
    child.once('error', (err: Error) => {
      dbg?.(`child spawn error: ${err.message}`);
      if (!settled) {
        settled = true;
        res({ code: null, signal: 'SPAWN_ERROR' });
      }
    });
    child.once('exit', (code, signal) => {
      dbg?.(`child exit: code ${code ?? 'null'} signal ${signal ?? 'none'}`);
      if (!settled) {
        settled = true;
        res({ code, signal });
      }
    });
  });
  return {
    pid: child.pid,
    stdout: opts?.mergeStderr
      ? mergedLineIterator(child.stdout, child.stderr, dbg)
      : child.stdout
        ? lineIterator(child.stdout, dbg)
        : (async function* () {})(),
    writeStdin(text: string) {
      // The written text IS the operator's answer — it must never reach the
      // debug log, including when the child echoes it back.
      debug?.log.addSecret(text);
      if (opts?.consoleInput === true && process.platform === 'win32' && child.pid !== undefined) {
        // Console-input channel (2026-09-29 agy E2E): the child's paste prompt
        // reads the conhost input buffer, so a stdin-pipe write is silently
        // ignored. FreeConsole+AttachConsole+CONIN$+WriteConsoleInputW, run in
        // a console-free powershell (an injector holding our console cannot
        // attach). Line submits on \r, not \n — the driver appends '\n'; the
        // console channel needs CR, so translate.
        const pid = child.pid;
        // Compiled at pa/dist/src/commands/auth.js — three levels up reaches
        // the pa package root, then pa/scripts/console-inject.ps1.
        // (repoRootFromModule is async — cannot run inside sync writeStdin.)
        const script = join(__dirname, '..', '..', '..', 'scripts', 'console-inject.ps1');
        const keys = text.replace(/\n$/, '') + '\r';
        // The injector's one result line ("wrote N events" / "AttachConsole
        // failed: …") goes to the debug log beside the expected count — one
        // key-down + one key-up per character — so a partial write shows.
        // Non-blocking: the output is collected by listeners, never awaited.
        dbg?.(`inject into pid ${pid}: expected ${2 * keys.length} events`);
        const inj = doSpawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-TargetPid', String(pid), '-Text', keys], {
          // NEVER `detached: true` (2026-09-30 live E2E): DETACHED_PROCESS makes
          // powershell.exe exit 0 in ~160 ms without running the script — no
          // output, no injection. Every production paste was silently dropped.
          // windowsHide alone gives it a hidden console the script FreeConsole()s.
          windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        const collect = (chunk: Buffer | string) => {
          if (out.length < 4096) out += String(chunk);
        };
        inj.stdout?.on('data', collect);
        inj.stdout?.on('error', () => {});
        inj.stderr?.on('data', collect);
        inj.stderr?.on('error', () => {});
        inj.on('error', (err) => dbg?.(`inject result: spawn error — ${err.message}`));
        inj.on('close', (code) => {
          const result = out.trim().replace(/\s*\r?\n\s*/g, ' | ');
          dbg?.(`inject result: ${result || '(no output)'} (exit ${code ?? 'null'})`);
        });
        inj.unref();
        // unref() releases only the process handle — the pipes stay ref'd and
        // can hold the CLI at exit. Unref them too, and bound the injector:
        // a hung powershell.exe must never hang `pa auth relogin`. (Node types
        // child stdio as Readable; the pipe handles carry unref at runtime.)
        (inj.stdout as unknown as { unref?: () => void } | null)?.unref?.();
        (inj.stderr as unknown as { unref?: () => void } | null)?.unref?.();
        setTimeout(() => {
          try {
            inj.kill();
          } catch {
            // already gone
          }
        }, 15_000).unref();
        return;
      }
      child.stdin?.write(text);
    },
    wait() {
      return waitP;
    },
    kill() {
      dbg?.('kill requested');
      try {
        if (process.platform === 'win32' && typeof child.pid === 'number') {
          // 2026-09-29 churn fix: child.kill() reaches only the cmd.exe shell
          // `shell:true` spawned — the login CLI and its grandchildren
          // survived every re-drive. taskkill /T /F takes the whole tree, so
          // it must run BEFORE the shell dies: killing cmd.exe first leaves
          // taskkill nothing to walk (exit 128) and the grandchild survives.
          // child.kill() is only the fallback when taskkill cannot run or
          // fails. An already-exited child gets nothing — its pid may have
          // been reused by an unrelated process.
          if (child.exitCode !== null || child.signalCode !== null) return;
          let tk: ReturnType<typeof spawn>;
          try {
            tk = doSpawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            });
          } catch {
            child.kill();
            return;
          }
          tk.on('error', () => {
            try {
              child.kill();
            } catch {
              // already gone
            }
          });
          tk.on('exit', (code) => {
            if (code !== 0) {
              try {
                child.kill();
              } catch {
                // already gone
              }
            }
          });
          tk.unref?.();
          return;
        }
        child.kill();
      } catch {
        // already gone — kill is best-effort
      }
    },
  };
}

const RELOGIN_DRIVER_SPEC = '../lib/auth/relogin-driver.js';

/** `--wait` — the OPT-IN join on a live run (spec §0 arm step 6, D10). Instead
 *  of exiting 3, poll the run-state file until the holder we joined is gone,
 *  then report its TERMINAL row. This arm runs no driver, takes no slot, and
 *  prints exactly one JSON line.
 *
 *  The run is over when `active[runKey]` no longer holds the holder's pid, or
 *  holds a record `verifyRunLive` can no longer call live (AI-380 pid reuse).
 *  The terminal row is that holder's own LAST `runs[]` row — a sibling run's
 *  row is never read (D10); a holder that died without `finishRun` has no row
 *  at all, which is reported honestly as `holder exited without finishing`
 *  rather than hanging or misreading someone else's outcome. */
async function joinRun(
  runKey: string,
  holder: RunHolder,
  requestedTimeoutSeconds: number | undefined,
  deps: Partial<AuthCommandDeps>
): Promise<number> {
  const readStateFn = deps.readRunStateFn ?? readRunState;
  // One poll cadence, and it is deliberately REF'd: the wait IS this CLI
  // invocation's reason to stay alive, so the timer must never be unref'd.
  const POLL_MS = 2_000;
  const timeoutSeconds = requestedTimeoutSeconds ?? RUN_MAX_AGE_MS / 1000;
  // The deadline is ONE armed timer, not a clock comparison inside the loop:
  // `min(--timeout, RUN_MAX_AGE_MS)` is bounded by a constant, so the loop
  // needs no `Date.now() >=` due-check at all — which also keeps this file
  // clear of the AI-100 timer-inventory gate's `due-check` pattern (a
  // due-check here would require an exact-count TIMER_ALLOWLIST entry in
  // pa/tests/timer-inventory.test.ts, a file this work package does not own).
  // Cleared in the `finally`, so an early terminal answer never leaves a
  // 45-minute handle behind the returned exit code.
  const deadlineMs = Math.min(timeoutSeconds * 1000, RUN_MAX_AGE_MS);
  let expired = false;
  const deadlineTimer = setTimeout(() => {
    expired = true;
  }, deadlineMs);
  try {
    for (;;) {
      const state = await readStateFn();
      const cur = state.active[runKey];
      const over =
        cur === undefined ||
        cur.pid !== holder.pid ||
        !(await verifyRunLive(cur, { isAlive: deps.isAlive, snapshotFn: deps.snapshotFn }));
      if (over) {
        const row = state.runs.filter((r) => r.provider === runKey && r.pid === holder.pid).at(-1);
        if (row === undefined) {
          console.log(
            JSON.stringify({
              ok: false,
              status: 'failed',
              error: 'holder exited without finishing',
              provider: runKey,
              joined: true,
            })
          );
          return 4;
        }
        const ok = RELOGIN_SUCCESS_STATUSES.has(row.status ?? '');
        console.log(
          JSON.stringify({
            ok,
            status: row.status,
            provider: runKey,
            ...(holder.requested_by !== undefined ? { requested_by: holder.requested_by } : {}),
            joined: true,
          })
        );
        return ok ? 0 : 4;
      }
      if (expired) {
        console.log(JSON.stringify({ ok: false, status: 'timeout', provider: runKey, joined: true }));
        return 4;
      }
      await new Promise((res) => setTimeout(res, POLL_MS));
    }
  } finally {
    clearTimeout(deadlineTimer);
  }
}

async function reloginSubcommand(args: string[], deps: Partial<AuthCommandDeps>): Promise<number> {
  const parsed = parseFlags(args, RELOGIN_FLAGS);
  if (parsed.unknown.length > 0) {
    console.error(USAGE);
    console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  // `let`: the credential-family rewrite below rebinds it to the family
  // driver (spec §0 arm step 3).
  let provider = parsed.values['--provider'];
  if (!provider) {
    console.error(USAGE);
    return 2;
  }

  if (parsed.values['--timeout'] !== undefined && !Number.isFinite(Number(parsed.values['--timeout']))) {
    console.error(USAGE);
    console.error('Error: --timeout must be a number of seconds');
    return 2;
  }

  const sourceFlag = parsed.values['--source'] ?? 'manual';
  if (sourceFlag !== 'manual' && sourceFlag !== 'auto') {
    console.error(USAGE);
    console.error('Error: --source must be manual|auto');
    return 2;
  }
  const source = sourceFlag as 'manual' | 'auto';
  const force = args.includes('--force');
  const waitRequested = args.includes('--wait');

  const originalProvider = provider;
  let profile = resolveCliAuthProfile(provider);
  if (!profile) {
    console.error(
      `pa auth relogin: unknown provider '${provider}' — known: ${Object.keys(CLI_AUTH_PROFILES).join(', ')} (plus learned rows in auth-profiles.yaml)`
    );
    return 3;
  }

  // 2026-09-30 credential-family wave (spec §0 arm, order is load-bearing):
  // a family's members write the SAME gemini credential store, so only ONE relogin
  // run may exist for the family. A non-driver member's request is rewritten
  // onto the family driver BEFORE the run slot is taken, so the slot is keyed
  // on the family (`runKeyFor` semantics — one lock, one child, one card).
  // `familyDriverFor` returns undefined for a familyless provider or a
  // non-drivable driver row: those keep member behavior unchanged.
  const driver = familyDriverFor(provider);
  let rewrote = false;
  if (driver !== undefined && driver !== provider) {
    console.error(
      `pa auth relogin: ${provider} shares the ${profile.credential_family ?? 'gemini'} credential store — driving the ${driver} sign-in`
    );
    provider = driver;
    // Belt: `familyDriverFor` already proved the driver row resolves drivable,
    // so the `?? profile` is unreachable in practice — if it ever is, the
    // driver profile is the one that must drive.
    profile = resolveCliAuthProfile(driver) ?? profile;
    rewrote = true;
  }
  // The triggering member, recorded on the run only when it is NOT the driver
  // key itself (an explicit `--requested-by agy` on a plain agy run would
  // otherwise be noise). The rewrite's own origin is the default requester.
  const requestedBy = parsed.values['--requested-by'] ?? (rewrote ? originalProvider : undefined);
  const runKey = provider;

  // F7/F8: one live relogin run per credential family across ALL entry points
  // (the manual arm and the auto-spawned `--source auto` child share this
  // lock). Acquire BEFORE the driver import — a busy run exits 3 naming the
  // holder, or (with `--wait`) joins the live run instead.
  const acquireRunFn: NonNullable<AuthCommandDeps['acquireRunFn']> =
    deps.acquireRunFn ??
    (async (p: string, holder: { pid: number; source: 'manual' | 'auto' }, opts?: AcquireRunOpts) =>
      (await import('../lib/auth/relogin-run-state.js')).acquireRun(p, holder, opts));
  let acquired: Awaited<ReturnType<typeof acquireRunFn>>;
  try {
    acquired = await acquireRunFn(
      runKey,
      { pid: process.pid, source },
      {
        // Dropped when the requester IS the driver key — the run row then
        // carries no redundant `requested_by`.
        requestedBy: requestedBy !== runKey ? requestedBy : undefined,
        isAlive: deps.isAlive,
        snapshotFn: deps.snapshotFn,
      }
    );
  } catch (err) {
    console.error(`pa auth relogin: run-state lock failed — ${err instanceof Error ? err.message : String(err)}`);
    return 3;
  }
  if (!acquired.ok) {
    console.error(
      `pa auth relogin: another relogin run is active for ${provider} (pid ${acquired.holder.pid} since ${acquired.holder.started_at})`
    );
    // The refusal is almost always a PHONE question already in the operator's
    // inbox, not a lost lock: name the card so the second requester knows the
    // sign-in is under way instead of starting a rival run.
    console.error('pa auth relogin: a sign-in card for this credential family is already live in the voice inbox');
    if (!waitRequested) return 3;
    // `--wait` joins the run this family already owns. The arm passes the
    // parsed timeout through UNCHANGED (undefined when the flag is absent) so
    // the driver's own default semantics are untouched; only the join's own
    // deadline falls back to RUN_MAX_AGE_MS.
    return await joinRun(
      runKey,
      acquired.holder,
      parsed.values['--timeout'] !== undefined ? Number(parsed.values['--timeout']) : undefined,
      deps
    );
  }

  let outcomeStatus: string | undefined;
  // 2026-10-05 silent-death wave: did THIS run ever put a sign-in card in front
  // of the operator? Set the instant a mint resolves — the live truth the
  // terminal page reads. The run-state `minted` stamp is the durable mirror of
  // the same fact (for the forensics read of `relogin-runs.json`); it is
  // deliberately NOT the page's input, because that write is best-effort and a
  // lost annotation must never turn a card the operator DID see into a page.
  let mintedCard = false;
  const mintFn = deps.mintRequestFn ?? mintRequest;
  // One diagnostic log per run (2026-09-30): child lines + injector results,
  // tagged with the spawn ordinal (the driver's re-drive iteration).
  const debugLog = openReloginDebugLog();
  let spawnIteration = 0;
  try {
    // WP-2b's driver — dynamic import on a computed specifier so this file
    // compiles before it lands; a missing module degrades to the stub below.
    // deps.runReloginFn injects the test seam (T-D).
    let runRelogin:
      | ((p: unknown, io: unknown, opts: unknown) => Promise<{ status?: string } & Record<string, unknown>>)
      | undefined = deps.runReloginFn;
    if (runRelogin === undefined) {
      try {
        const mod = (await import(RELOGIN_DRIVER_SPEC)) as { runRelogin?: typeof runRelogin };
        runRelogin = mod.runRelogin;
      } catch {
        runRelogin = undefined;
      }
    }
    if (typeof runRelogin !== 'function') {
      console.error('pa auth relogin: relogin driver not yet landed');
      return 3;
    }

    const io = {
      spawnInteractive: (
        argv: string[],
        opts?: { env?: Record<string, string>; mergeStderr?: boolean; consoleInput?: boolean }
      ) => spawnInteractive(argv, opts, deps.spawnFn, { log: debugLog, iteration: ++spawnIteration }),
      // Silent-death evidence (2026-10-05): a resolved mint IS the proof the
      // operator was shown something, so it flips the run's flag and stamps the
      // holder row — fire-and-forget, never awaited here and never allowed to
      // fail the mint it is annotating (`noteMint` swallows its own errors too).
      mintRequest: async (input: Parameters<typeof mintRequest>[0]) => {
        const minted = await mintFn(input, deps);
        mintedCard = true;
        void noteMint(runKey, process.pid).catch((err: unknown) => {
          console.error(
            `pa auth relogin: mint note failed — ${err instanceof Error ? err.message : String(err)}`
          );
        });
        return minted;
      },
      // Evergreen sign-in card (2026-09-28): the re-drive loop rotates the
      // run's ONE card in place instead of minting a fresh row per iteration,
      // and publishes the live child's URL for the phone's tap-time read.
      updateRequestAuthUrl: (requestId: string, url: string, opts?: { expiresSeconds?: number }) =>
        updateRequestAuthUrl(requestId, url, opts ?? {}, deps),
      publishRunLink: (p: string, pid: number, url: string) => publishRunLink(p, pid, url),
      // Tap-gap un-publish (2026-09-30): the re-drive loop calls this at the
      // TOP of every iteration, before spawning the next login child, so the
      // previous iteration's PKCE-bound URL is never handed to a reader who
      // taps in between. Holder-only and never-throwing inside
      // `clearRunLink`, so iteration 0's no-URL call is a defined no-op.
      clearRunLink: (p: string, pid: number) => clearRunLink(p, pid),
      // The signal rides through so the driver can cancel a superseded poll
      // (2026-09-29): `pa auth wait` on the CLI never passes one, and the
      // poll loop treats an already-aborted signal as an immediate
      // `{status:'aborted'}`.
      waitRequest: (requestId: string, timeoutSeconds?: number, opts?: { signal?: AbortSignal }) =>
        waitRequest(requestId, timeoutSeconds, deps, opts ?? {}),
      deliverAnswer: (requestId: string, value: string) => deliverAnswer(requestId, value, parsed.values['--tenant'], deps),
      closeRequest: (requestId: string, mark: 'answered' | 'expired') => closeRequest(requestId, mark, deps),
      readSecretAnswer: (pointerPath: string) => {
        const value = readSecretAnswer(pointerPath);
        debugLog.addSecret(value); // before any echo of it can reach the log
        return value;
      },
      setEnvSecret: (key: string, value: string) => setSecretValue(key, value),
      // Wrapped, not passed through (spec §0 arm step 8 / D6): the driver's
      // push runs `quiet: true`, which by design suppresses notifyAttention's
      // own stdout result line — so the run's relogin-debug log is the ONLY
      // place the web-push outcome is observable. That line is the live E2E's
      // `webPushSent` evidence. Redaction already happens inside
      // notifyAttention; nothing secret is added here, and a result that
      // carries no such fields still logs a well-formed line.
      notifyAttention: (title: string, body: string, opts?: Parameters<typeof notifyAttention>[2]) =>
        notifyAttention(title, body, opts).then((r) => {
          debugLog.write(
            spawnIteration || 1,
            `notify result: ${JSON.stringify({
              toastOk: r?.toast?.ok,
              pingSent: r?.ping?.sent,
              webPushSent: r?.webPush?.sent,
              webPushReason: r?.webPush?.reason,
            })}`
          );
          return r;
        }),
      now: () => Date.now(),
    };

    try {
      const outcome = await runRelogin(profile, io, {
        tenantId: parsed.values['--tenant'],
        timeoutSeconds: parsed.values['--timeout'] !== undefined ? Number(parsed.values['--timeout']) : undefined,
        source,
        force,
      });
      outcomeStatus = outcome.status;
      // The DRIVER owns the one-JSON-line outcome contract (pinned seam,
      // 2026-09-23): runRelogin prints the single outcome line itself; this
      // arm only maps status → exit code. Never print here — a second line
      // breaks the frozen contract.
      switch (outcome.status) {
        case 'completed':
        case 'already_logged_in':
        case 'quota_exhausted':
          return 0;
        case 'local_only':
          return 3;
        default:
          return 4;
      }
    } catch (err) {
      console.error(`pa auth relogin: ${err instanceof Error ? err.message : String(err)}`);
      return 4;
    }
  } finally {
    // F8: finishRun clears `active` when the pid still matches and appends
    // the run record the §7 backoff counts — in finally so even a driver
    // throw releases the slot. Keyed on `runKey` (the family driver), which is
    // the SAME name the slot was taken under — `provider` is the same value
    // here post-rewrite, spelled through the run key so the acquire/finish
    // pair can never drift.
    const finishRunFn =
      deps.finishRunFn ??
      (async (p: string, pid: number, o: { status: string; request_id?: string }) =>
        (await import('../lib/auth/relogin-run-state.js')).finishRun(p, pid, o));
    const terminalStatus = outcomeStatus ?? 'failed';
    await finishRunFn(runKey, process.pid, { status: terminalStatus }).catch(() => {});

    // 2026-10-05 silent-death wave: the run is over and nothing was ever shown.
    // On 2026-10-04 two auto runs died exactly here — agy printed no OAuth URL,
    // so no card, no push, and the operator saw nothing at all. `source` is NOT
    // a gate: the unattended `auto` source is the one that goes unnoticed, and a
    // manual run that dies silently deserves the same page. Placed after
    // finishRun so the run row is durable before anyone is told, and inside the
    // finally so a driver THROW pages too.
    if (!mintedCard && NO_MINT_PAGE_STATUSES.has(terminalStatus)) {
      try {
        const notifyFn = deps.notifyFn ?? notifyAttention;
        await notifyFn(
          `${provider} sign-in produced no card`,
          `The run ended ${terminalStatus} without ever showing a sign-in card, so there is ` +
            `nothing to tap in the inbox. Recover by running: pa auth relogin --provider ${provider}`,
          { webPush: true, pwaCard: false, quiet: false }
        );
      } catch (err) {
        console.error(
          `pa auth relogin: no-mint page failed — ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // F11: a completed re-auth clears the rate-limit cooldowns the profile
    // names (the profile's clears_cooldown_for list). Dynamic
    // import like the other deps in this file; never throws, failure logged.
    // Only `auth-error` benches clear (2026-10-06): a sign-in proves auth, not quota.
    if (outcomeStatus !== undefined && RELOGIN_SUCCESS_STATUSES.has(outcomeStatus)) {
      for (const name of profile.clears_cooldown_for ?? []) {
        try {
          const clearFn =
            deps.clearCooldownFn ??
            ((w: string) =>
              import('../lib/worker-availability.js').then((m) =>
                m.retireNegative({ worker: w, onlyClassification: 'auth-error' }, 'operator', { source: 'auth-relogin' })
              ));
          await clearFn(name).catch((err: unknown) => {
            console.error(
              `pa auth relogin: cooldown clear failed for ${name} — ${err instanceof Error ? err.message : String(err)}`
            );
          });
        } catch {
          // clearing is best-effort; the outcome stands
        }
      }
    }
  }
}

export async function authCommand(args: string[], deps: Partial<AuthCommandDeps> = {}): Promise<number> {
  const sub = args[0];
  switch (sub) {
    case 'request':
      return requestSubcommand(args.slice(1), deps);
    case 'wait':
      return waitSubcommand(args.slice(1), deps);
    case 'answer':
      return answerSubcommand(args.slice(1), deps);
    case 'learn':
      return learnSubcommand(args.slice(1));
    case 'relogin':
      return reloginSubcommand(args.slice(1), deps);
    default:
      console.error(USAGE);
      return 2;
  }
}
