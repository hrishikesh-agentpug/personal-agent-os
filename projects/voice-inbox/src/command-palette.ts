/**
 * W4 command palette (plan Contract 5; spec plans/2026-09-27-telegram-
 * optional-channel-W4-SPEC.md §1.1–1.7): the server half of the PWA
 * "Commands" sheet. POST /api/v1/commands runs one of FOUR fixed
 * git-workflow skills by spawning `pa run <skill>` detached — the same
 * fire-and-forget shape lane-executor.ts's run_skill action uses (the
 * verbatim spawn precedent), plus a bounded settle so the HTTP answer is
 * honest about whether the child even started.
 *
 * Contracts:
 *  - The allowlist is a frozen constant map NAME → {skill,label} mirroring
 *    command-router.ts's regex → dispatchGitWorkflowSkill mapping 1:1.
 *    A name not in the map is 404 (the map is the whole surface — never a
 *    400-with-echo).
 *  - client_id dedup: `${tenant_id}\x00${client_id}` in an in-memory Map,
 *    600 s TTL, lazy sweep — covers the relay's at-most-once-claim →
 *    client-retry window; the `pa run` git-workflow lock is the second
 *    moat. A server restart forgets the window (accepted, documented).
 *  - Rate limit: 6 accepted POSTs / 60 s sliding per tenant. Dedup runs
 *    BEFORE the limit so a suppressed retry never spends budget; a request
 *    rejected before the record point never enters the window.
 *  - Audit: every POST that passed auth, parsed as an object, and reached a
 *    command decision appends one JSONL line to command-audit.jsonl —
 *    outcomes {started, dedup-suppressed, rate-limited, unknown-command,
 *    spawn-failed}, ref_id always s-<12hex>, never-throw writes (the
 *    request outcome is already decided; same doctrine as request-log.ts).
 *    A `client_id` wire-validation 400 reaches no command decision and is
 *    therefore not audited — the five-outcome enum is closed, and audit
 *    `client_id: null` only ever appears on `unknown-command` lines where
 *    the field itself was missing/non-string. Audited `command`/`client_id`/
 *    `detail` fields are clamped to AUDIT_FIELD_MAX chars at the writer
 *    (§7 amendment — an authenticated client cannot grow the log unboundedly).
 *  - Zero import cycle with routes.ts: this module defines its own
 *    {status, body} response literals; routes.ts adapts them onto its
 *    ApiResponse. Import direction is routes → palette only.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// --- Frozen constants (spec §1.13) -------------------------------------------

export const COMMAND_DEDUP_TTL_MS = 600_000;
export const COMMAND_RATE_LIMIT = 6;
export const COMMAND_RATE_WINDOW_MS = 60_000;
export const COMMAND_SPAWN_SETTLE_MS = 3_000;
export const CLIENT_ID_MAX = 128;
/** §7 amendment (WP-1 verifier LOW, accepted for WP-4): audit `command`/
 *  `client_id`/`detail` fields are clamped at the writer — an authenticated
 *  client can otherwise write unbounded audit volume outside the rate budget.
 *  The wire response is NEVER clamped; only the audited copy is. */
export const AUDIT_FIELD_MAX = 200;

/** The whole command surface (frozen §1.2): NAME → {skill, label}.
 *  `skill` is the `pa run` argument — verbatim the dispatchGitWorkflowSkill
 *  call's string. `label` is the contract's `ack` renamed for the wire —
 *  the palette row text and the operator-facing descriptor; plain language,
 *  no technical symbology, Telegram never named (answer-register). */
export const COMMAND_ALLOWLIST: Readonly<Record<string, { skill: string; label: string }>> = {
  'commit':              { skill: 'commit',              label: 'Commit pending changes' },
  'push':                { skill: 'push',                label: 'Publish (merge now, main tonight)' },
  'push-public':         { skill: 'push-public',         label: 'Push the public mirror' },
  'investigate-flagged': { skill: 'investigate-flagged', label: 'Investigate flagged changes' },
};

// --- Types --------------------------------------------------------------------

/** Structural twin of routes.ts's ApiResponse — declared here so this module
 *  never imports routes.js (the import direction is routes → palette). */
export interface CommandResponse {
  status: number;
  body: unknown;
}

/** The only request field run() reads — ApiRequest satisfies this. */
export interface CommandRequest {
  body: Buffer;
}

/** The only tenant field run() reads — ledger.ts's TenantRow satisfies this. */
export interface CommandTenant {
  tenant_id: string;
}

export type CommandAuditOutcome =
  | 'started'
  | 'dedup-suppressed'
  | 'rate-limited'
  | 'unknown-command'
  | 'spawn-failed';

export type CommandLogFn = (
  level: 'info' | 'warn' | 'error',
  msg: string,
  ctx?: Record<string, unknown>,
) => void;

export interface CommandPaletteDeps {
  /** JSONL audit path — routes.ts resolves deps.commandAuditPath ??
   *  config.commandAuditLogPath(); tests point it at a temp dir. */
  auditPath: string;
  /** Spawn seam (tests never fork the real pa). Omitted ⇒ node:child_process
   *  spawn — 'pa' resolves on the server PATH (lane-executor precedent). */
  spawnFn?: typeof nodeSpawn;
  /** Clock for ts stamps + TTL/window math; omitted ⇒ real Date. */
  now?: () => Date;
  /** `pa`'s cwd — the lane-executor precedent's `cwd: repo`. */
  repoRoot: string;
  /** Omitted ⇒ the module console writer (channel-engine's consoleLog idiom). */
  logFn?: CommandLogFn;
}

export interface CommandPalette {
  list(): CommandResponse;
  run(req: CommandRequest, tenant: CommandTenant): Promise<CommandResponse>;
}

// --- Internals -----------------------------------------------------------------

const MODULE = 'command-palette';

function consoleLog(level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>): void {
  const line = `[${MODULE}] ${msg}${ctx !== undefined ? ` ${JSON.stringify(ctx)}` : ''}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function resp(status: number, body: unknown): CommandResponse {
  return { status, body };
}

/** The `s-<12hex>` mint — same grammar as pa's run.ts `randomBytes(6)`. */
function mintRefId(): string {
  return `s-${randomBytes(6).toString('hex')}`;
}

/** routes.ts's asObject contract: object-only JSON; null/array/primitive/garbage ⇒ null. */
function asObject(body: Buffer): Record<string, unknown> | null {
  if (body.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/** Never-throw append: the request outcome is already decided — an audit
 *  failure only ever reaches console.error (request-log doctrine). mkdir is
 *  recursive-per-write so a first-run missing logs/ dir self-heals. */
function appendAuditLine(auditPath: string, entry: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(auditPath), { recursive: true });
    appendFileSync(auditPath, JSON.stringify(entry) + '\n', 'utf8');
  } catch (err) {
    console.error(
      `[${MODULE}] command audit write failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

type SpawnSettle = { outcome: 'spawn' | 'error' | 'timeout'; error?: Error };

/** §1.3: the lane-executor's verbatim detached spawn PLUS the additive
 *  bounded settle — resolves on the FIRST of 'spawn' / 'error' /
 *  COMMAND_SPAWN_SETTLE_MS. The permanent .on('error') keeps logging
 *  post-settle failures (a detached child can error after 'spawn'); the
 *  settle listeners are .once and a wedged child never holds the request. */
function spawnAndSettle(
  spawnFn: typeof nodeSpawn,
  repoRoot: string,
  skill: string,
  refId: string,
  log: CommandLogFn,
): Promise<SpawnSettle> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (outcome: SpawnSettle['outcome'], error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve({ outcome, error });
    };
    let child;
    try {
      child = spawnFn('pa', ['run', skill], {
        cwd: repoRoot,
        detached: true,
        stdio: 'ignore',
        shell: true,
        windowsHide: true,
      });
    } catch (err) {
      finish('error', err instanceof Error ? err : new Error(String(err)));
      return;
    }
    child
      .on('error', (err: Error) => {
        log('warn', `pa run failed: ${err.message}`, { skill, ref_id: refId });
      })
      .unref();
    child.once('spawn', () => finish('spawn'));
    child.once('error', (err: Error) => finish('error', err));
    timer = setTimeout(() => finish('timeout'), COMMAND_SPAWN_SETTLE_MS);
    // The timer alone must never keep the process alive for a wedged spawn.
    timer.unref();
  });
}

// --- Factory ---------------------------------------------------------------------

export function createCommandPalette(deps: CommandPaletteDeps): CommandPalette {
  const spawnFn = deps.spawnFn ?? nodeSpawn;
  const now = deps.now ?? (() => new Date());
  const log = deps.logFn ?? consoleLog;
  const auditPath = deps.auditPath;
  const repoRoot = deps.repoRoot;

  /** In-memory dedup window (D-dedup-persistence: restart forgets it). */
  const dedup = new Map<string, { ref_id: string; command: string; firstSeenAt: number }>();
  /** Sliding-window limiter — the exchangeHits shape verbatim (routes.ts:908). */
  const rateHits = new Map<string, number[]>();

  /** §7 audit-field clamp: strings past AUDIT_FIELD_MAX are truncated at the
   *  writer; null passes through verbatim. The clamp lives HERE, never at a
   *  call site, so every outcome's line is bounded regardless of caller. */
  const auditField = (value: string | null): string | null =>
    typeof value === 'string' && value.length > AUDIT_FIELD_MAX
      ? value.slice(0, AUDIT_FIELD_MAX)
      : value;

  const audit = (tenant: CommandTenant, fields: {
    command: string | null;
    client_id: string | null;
    ref_id?: string;
    outcome: CommandAuditOutcome;
    detail?: string;
  }): void => {
    appendAuditLine(auditPath, {
      ts: now().toISOString(),
      tenant: tenant.tenant_id,
      command: auditField(fields.command),
      client_id: auditField(fields.client_id),
      ref_id: fields.ref_id ?? mintRefId(),
      outcome: fields.outcome,
      ...(fields.detail !== undefined ? { detail: auditField(fields.detail) } : {}),
    });
  };

  return {
    list(): CommandResponse {
      return resp(200, {
        ok: true,
        commands: Object.entries(COMMAND_ALLOWLIST).map(([name, v]) => ({ name, label: v.label })),
      });
    },

    async run(req: CommandRequest, tenant: CommandTenant): Promise<CommandResponse> {
      const body = asObject(req.body);
      if (body === null) return resp(400, { ok: false, error: 'invalid json' });

      const name = body['name'];
      if (typeof name !== 'string' || !Object.hasOwn(COMMAND_ALLOWLIST, name)) {
        audit(tenant, {
          command: typeof name === 'string' ? name : null,
          client_id: typeof body['client_id'] === 'string' ? (body['client_id'] as string) : null,
          outcome: 'unknown-command',
        });
        return resp(404, { ok: false, error: 'unknown command' });
      }

      const clientId = body['client_id'];
      if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > CLIENT_ID_MAX) {
        return resp(400, { ok: false, error: 'client_id required' });
      }

      const nowMs = now().getTime();
      // Lazy dedup sweep before the lookup (§1.4).
      for (const [k, e] of dedup) {
        if (nowMs - e.firstSeenAt >= COMMAND_DEDUP_TTL_MS) dedup.delete(k);
      }
      const dedupKey = `${tenant.tenant_id}\x00${clientId}`;
      if (dedup.has(dedupKey)) {
        audit(tenant, { command: name, client_id: clientId, outcome: 'dedup-suppressed' });
        return resp(409, { ok: false, error: 'command already in flight' });
      }

      // Per-tenant sliding window (§1.5): a rejected request never enters;
      // a request reaching spawn always records first.
      const hits = (rateHits.get(tenant.tenant_id) ?? []).filter((t) => nowMs - t < COMMAND_RATE_WINDOW_MS);
      rateHits.set(tenant.tenant_id, hits);
      if (hits.length >= COMMAND_RATE_LIMIT) {
        audit(tenant, { command: name, client_id: clientId, outcome: 'rate-limited' });
        return resp(429, { ok: false, error: 'rate limited' });
      }
      hits.push(nowMs);

      const refId = mintRefId();
      dedup.set(dedupKey, { ref_id: refId, command: name, firstSeenAt: nowMs });

      const settle = await spawnAndSettle(spawnFn, repoRoot, COMMAND_ALLOWLIST[name].skill, refId, log);
      if (settle.outcome === 'error') {
        // A never-started run may be retried by the same client_id — the
        // dedup covers relay duplicates, not retries (D-spawn-settle).
        dedup.delete(dedupKey);
        audit(tenant, {
          command: name,
          client_id: clientId,
          ref_id: refId,
          outcome: 'spawn-failed',
          detail: settle.error?.message ?? 'spawn failed',
        });
        return resp(500, { ok: false, error: 'could not start command' });
      }
      if (settle.outcome === 'timeout') {
        log('warn', `pa run produced no spawn/error within ${COMMAND_SPAWN_SETTLE_MS}ms — answering started`, {
          skill: name,
          ref_id: refId,
        });
      }
      audit(tenant, { command: name, client_id: clientId, ref_id: refId, outcome: 'started' });
      return resp(200, { ok: true, command: name, ref_id: refId, status: 'started' });
    },
  };
}
