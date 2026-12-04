import { stat, readFile, readdir } from 'fs/promises';
import { join } from 'path';
import { platform } from 'os';
import { paHome } from '../paths.js';
import { loadConfig } from '../config.js';
import { resolveChannels } from '../lib/channels.js';
import { channelSecretRequirements } from '../lib/bot-mode.js';
import { listSkills } from '../skills.js';
import { checkWorkerDetailed, isWorkerCoolingDown } from '../workers.js';
import { loadSecrets } from '../secrets.js';
import { describeServingRung } from '../lib/model-router/ladder.js';
import { resolvePythonCommand } from '../lib/python.js';
import { probeInterpreter, type InterpreterProbeFn } from '../lib/voice-inbox-transcribe.js';
import { voiceInboxLedgerPath } from '../lib/voice-inbox-ledger.js';
import { openSqliteDb } from '../lib/sqlite-driver.js';
import { spawnSync } from 'child_process';

// ---- Types ----

type CheckStatus = 'OK' | 'WARN' | 'FAIL';

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

// ---- Helpers ----

async function fileSize(path: string): Promise<number | null> {
  try {
    const s = await stat(path);
    return s.size;
  } catch {
    return null;
  }
}

async function fileMtime(path: string): Promise<Date | null> {
  try {
    const s = await stat(path);
    return s.mtime;
  } catch {
    return null;
  }
}

function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${(bytes / 1024).toFixed(0)}KB`;
}

function fmtAge(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  return `${Math.round(ms / 3_600_000)}h ago`;
}

// ---- Individual checks ----

// The bot-process check (lock file + `pa bot restart` pointers + the W5 D13
// mode arms) and the bot-log check died with the bot at WP-12
// (telegram-elimination): there is no supervised bot process or bot log to
// probe any more.

export async function checkBlackboard(): Promise<CheckResult> {
  const bbPath = join(paHome(), 'blackboard.json');
  try {
    const content = await readFile(bbPath, 'utf8');
    const data = JSON.parse(content) as { active_locks: any[] };
    const now = Date.now();
    const stale4h: string[] = [];
    const stale1h: string[] = [];

    if (!data.active_locks || !Array.isArray(data.active_locks)) {
      return { name: 'blackboard', status: 'OK', detail: 'no active locks' };
    }

    for (const lock of data.active_locks) {
      const heartbeatAt = new Date(lock.heartbeat).getTime();
      const ageMs = now - heartbeatAt;
      if (ageMs > 4 * 3_600_000) stale4h.push(lock.resource);
      else if (ageMs > 1 * 3_600_000) stale1h.push(lock.resource);
    }

    if (stale4h.length > 0) return { name: 'blackboard', status: 'FAIL', detail: `${stale4h.length} lock(s) stale >4h: ${stale4h.join(', ')}. Fix: \`pa purge-locks\`. If they reappear, check app.log.jsonl for repeated crashes.` };
    if (stale1h.length > 0) return { name: 'blackboard', status: 'WARN', detail: `${stale1h.length} lock(s) stale >1h: ${stale1h.join(', ')}. Consider \`pa purge-locks\` if these persist.` };
    return { name: 'blackboard', status: 'OK', detail: `${data.active_locks.length} lock(s)` };
  } catch {
    return { name: 'blackboard', status: 'OK', detail: 'no active locks' };
  }
}

export async function checkConversationLog(): Promise<CheckResult> {
  // The W5 D13 mode arms (exit → OK 'no traffic expected'; control-only →
  // scaled absent WARN) died with the bot at WP-12 — there is no mode any
  // more, and the archive is the permanent conversation history.
  const logPath = join(paHome(), 'conversation-history.jsonl');
  const size = await fileSize(logPath);
  if (size === null) {
    return { name: 'conversation-log', status: 'WARN', detail: 'missing — normal on a fresh install; it is created on the first conversation turn' };
  }
  const label = fmtSize(size);
  if (size > 5 * 1024 * 1024) return { name: 'conversation-log', status: 'FAIL', detail: `${label} (>5MB). Fix: move to ~/.pa/archive/ and recreate an empty file. See docs/TROUBLESHOOTING.md §"conversation-log FAIL".` };
  if (size > 1024 * 1024) return { name: 'conversation-log', status: 'WARN', detail: `${label} (1–5MB) — consider archiving soon` };
  return { name: 'conversation-log', status: 'OK', detail: label };
}

export async function checkAppLog(): Promise<CheckResult> {
  const logPath = join(paHome(), 'app.log.jsonl');
  const size = await fileSize(logPath);
  if (size === null) return { name: 'app-log', status: 'WARN', detail: 'no structured log yet — normal on a fresh install' };
  const label = fmtSize(size);
  if (size > 5 * 1024 * 1024) return { name: 'app-log', status: 'FAIL', detail: `${label} (>5MB). Fix: move ~/.pa/app.log.jsonl to ~/.pa/archive/.` };
  if (size > 1024 * 1024) return { name: 'app-log', status: 'WARN', detail: `${label} (1–5MB)` };
  return { name: 'app-log', status: 'OK', detail: label };
}

export async function checkWorkers(
  deps: { checkFn?: typeof checkWorkerDetailed } = {}
): Promise<CheckResult> {
  let config;
  try {
    config = await loadConfig();
  } catch {
    return { name: 'workers', status: 'FAIL', detail: 'config unavailable' };
  }
  const checkFn = deps.checkFn ?? checkWorkerDetailed;
  const results = await Promise.all(config.workers.map(async (w) => {
    const detail = await checkFn(w);
    const cooling = await isWorkerCoolingDown(w.name);
    return { name: w.name, detail, cooling };
  }));

  const spawnErrorWorkers = results.filter((r) => !r.detail.ok && r.detail.reason === 'spawn-error').map((r) => r.name);
  const nonzeroExitWorkers = results.filter((r) => !r.detail.ok && r.detail.reason === 'nonzero-exit').map((r) => r.name);
  const timeoutWorkers = results.filter((r) => !r.detail.ok && r.detail.reason === 'timeout').map((r) => r.name);
  const cooling = results.filter((r) => r.cooling).map((r) => r.name);
  const activeCount = results.filter((r) => r.detail.ok && !r.cooling).length;
  const unavailableTotal = spawnErrorWorkers.length + nonzeroExitWorkers.length + timeoutWorkers.length;

  if (unavailableTotal === results.length) {
    return {
      name: 'workers',
      status: 'WARN',
      detail: `all unavailable: ${results.map((r) => r.name).join(', ')}. Fix: install at least one of Claude Code or openai-codex and update ~/.pa/config.yaml's \`command\` paths. See docs/WORKERS_GUIDE.md.`,
    };
  }

  if (activeCount === 0) {
    return {
      name: 'workers',
      status: 'FAIL',
      detail: `all available workers cooling / rate-limited (${cooling.join(', ')}). No active worker ready to take dispatches.`,
    };
  }

  const details: string[] = [];
  if (spawnErrorWorkers.length > 0) details.push(`unavailable: ${spawnErrorWorkers.join(', ')} (command not found — install/fix command path in config.yaml)`);
  if (nonzeroExitWorkers.length > 0) {
    const exitCodes = results.filter((r) => !r.detail.ok && r.detail.reason === 'nonzero-exit').map((r) => String(r.detail.exitCode)).join(',');
    details.push(`unavailable: ${nonzeroExitWorkers.join(', ')} (check exited nonzero: ${exitCodes})`);
  }
  if (timeoutWorkers.length > 0) details.push(`unavailable: ${timeoutWorkers.join(', ')} (availability probe timed out under load — CLI is installed and on PATH; the check ran longer than check_timeout)`);
  if (cooling.length > 0) details.push(`cooling: ${cooling.join(', ')} (rate-limited; use \`--worker <other>\` or wait)`);
  if (activeCount < 2 && results.length >= 2) details.push(`fleet capacity degraded (${activeCount}/${results.length} active non-cooling worker candidate ready)`);

  if (details.length > 0) return { name: 'workers', status: 'WARN', detail: details.join('; ') };
  return { name: 'workers', status: 'OK', detail: `all ${results.length} available` };
}

/** Unified routing brain phase C: which fallback-ladder rung serves routing
 *  right now, the floor order and the constraint rules in force (phase-C spec
 *  §2.9). OK except when an ENABLED router is degraded to rung 3 (WARN). */
export async function checkRouting(
  deps: { loadConfigFn?: typeof loadConfig; describeFn?: typeof describeServingRung } = {},
): Promise<CheckResult> {
  let config: Awaited<ReturnType<typeof loadConfig>>;
  try {
    config = await (deps.loadConfigFn ?? loadConfig)();
  } catch {
    return { name: 'routing', status: 'WARN', detail: 'config unavailable — the serving routing rung cannot be read' };
  }
  const r = await (deps.describeFn ?? describeServingRung)({
    ...(config.model_router ? { model_router: config.model_router } : {}),
    ...(config.cost_tier ? { cost_tier: config.cost_tier } : {}),
    workers: config.workers,
  });
  return { name: 'routing', status: r.status, detail: r.detail };
}

export async function checkSkills(): Promise<CheckResult> {
  try {
    const skills = await listSkills();
    return { name: 'skills', status: 'OK', detail: `${skills.length} skills parsed` };
  } catch (err: any) {
    return { name: 'skills', status: 'FAIL', detail: `parse error: ${err.message}. Fix: validate the YAML frontmatter in the named skill file. See docs/SKILLS_GUIDE.md for the schema.` };
  }
}

export async function checkSecrets(): Promise<CheckResult> {
  const secretsFile = join(paHome(), 'secrets.env');
  try {
    await readFile(secretsFile, 'utf8');
    // Reuse loadSecrets' real line-by-line parser (skips comments, strips
    // quotes) instead of a raw substring search — a substring search matches
    // the scaffolded template's own comment text, reporting OK on a totally
    // unconfigured install. Falsy check also catches a present-but-empty
    // "KEY=" line, which loadSecrets treats as an assigned (empty) value.
    const secrets = await loadSecrets();

    // Post-excision matrix (WP-06, telegram-elimination): mode-less, exactly
    // the operator principal. PA_OPERATOR_USER_ID is checked against the
    // principal resolution order (env → secrets.env), matching
    // resolveOperatorPrincipal.
    const rows = channelSecretRequirements();
    const present = (name: string): boolean =>
      name === 'PA_OPERATOR_USER_ID'
        ? Boolean(process.env.PA_OPERATOR_USER_ID || secrets[name])
        : Boolean(secrets[name]);
    const missingRequired = rows.filter((r) => r.required && !present(r.name));
    if (missingRequired.length > 0) {
      return {
        name: 'secrets',
        status: 'FAIL',
        detail: `missing in ~/.pa/secrets.env: ${missingRequired.map((r) => r.name).join(', ')}. ` +
          `Required: ${missingRequired.map((r) => r.why).join('; ')}. ` +
          `Fix: set the key(s) in ~/.pa/secrets.env (or the env var). See docs/CONFIGURATION.md.`,
      };
    }
    return { name: 'secrets', status: 'OK', detail: 'required keys present' };
  } catch {
    // secrets.env missing/unreadable. The principal may still be satisfied by
    // the environment (resolveOperatorPrincipal's env-first order) — report
    // OK-with-note instead of a FAIL on a legible posture.
    const rows = channelSecretRequirements();
    const stillMissing = rows.filter((r) => r.required && !(r.name === 'PA_OPERATOR_USER_ID' && process.env.PA_OPERATOR_USER_ID));
    if (stillMissing.length === 0) {
      return {
        name: 'secrets',
        status: 'OK',
        detail: 'secrets.env missing but all required keys resolve from the environment — run `pa init` to write the scaffold',
      };
    }
    return {
      name: 'secrets',
      status: 'FAIL',
      detail: `secrets.env not found at ~/.pa/secrets.env and required key(s) are unset: ${stillMissing.map((r) => r.name).join(', ')}. Fix: run \`pa init\` then set the key(s).`,
    };
  }
}

export async function checkLastCatchup(): Promise<CheckResult> {
  const logsPath = join(paHome(), 'logs');
  try {
    const entries = await readdir(logsPath, { withFileTypes: true });
    let latestMtime: Date | null = null;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillLogsDir = join(logsPath, entry.name);
      try {
        const files = await readdir(skillLogsDir);
        for (const file of files) {
          if (!file.endsWith('.meta')) continue;
          const mt = await fileMtime(join(skillLogsDir, file));
          if (mt && (!latestMtime || mt > latestMtime)) latestMtime = mt;
        }
      } catch {}
    }
    if (!latestMtime) return { name: 'last-catchup', status: 'WARN', detail: 'no run logs found — no skill has executed yet. Try: `pa run <some-skill>`. To enable automatic runs: `pa schedules sync`.' };
    const ageMs = Date.now() - latestMtime.getTime();
    const label = fmtAge(ageMs);
    if (ageMs > 2 * 3_600_000) return { name: 'last-catchup', status: 'FAIL', detail: `last run ${label} (>2h). Catchup scheduler may have stopped — check with \`pa schedules list\`. Re-register: \`pa schedules sync\`.` };
    if (ageMs > 30 * 60_000) return { name: 'last-catchup', status: 'WARN', detail: `last run ${label} (>30m)` };
    return { name: 'last-catchup', status: 'OK', detail: `last run ${label}` };
  } catch {
    return { name: 'last-catchup', status: 'WARN', detail: 'logs dir not found — run `pa init` if this is a fresh install.' };
  }
}

export async function checkDiskLogs(): Promise<CheckResult> {
  const logsPath = join(paHome(), 'logs');
  try {
    let totalBytes = 0;
    const dirs = await readdir(logsPath, { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const files = await readdir(join(logsPath, dir.name)).catch(() => [] as string[]);
      for (const file of files) {
        const size = await fileSize(join(logsPath, dir.name, file));
        if (size) totalBytes += size;
      }
    }
    const label = fmtSize(totalBytes);
    if (totalBytes > 500 * 1024 * 1024) return { name: 'disk-logs', status: 'FAIL', detail: `${label} (>500MB). Fix: bulk-archive old skill logs older than 30d to ~/.pa/archive/.` };
    if (totalBytes > 100 * 1024 * 1024) return { name: 'disk-logs', status: 'WARN', detail: `${label} (100–500MB) — consider archiving old logs` };
    return { name: 'disk-logs', status: 'OK', detail: label };
  } catch {
    return { name: 'disk-logs', status: 'WARN', detail: 'logs dir not found' };
  }
}

export async function checkRefIdLogging(): Promise<CheckResult> {
  // The W5 D13 mode arms died with the bot at WP-12; the scan itself stays —
  // operator-output/notify sends still log "message sent" rows.
  const logPath = join(paHome(), 'app.log.jsonl');
  try {
    const content = await readFile(logPath, 'utf8');
    const lines = content.trim().split('\n').reverse().slice(0, 100);
    let messageSentCount = 0;
    let missingRefIdCount = 0;

    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (entry.message && entry.message.includes('message sent')) {
          messageSentCount++;
          if (!entry.refId) missingRefIdCount++;
        }
      } catch {}
    }

    if (messageSentCount === 0) {
      return { name: 'ref-id-logging', status: 'WARN', detail: 'no "message sent" logs found in last 100 entries' };
    }
    if (missingRefIdCount > 0) return { name: 'ref-id-logging', status: 'FAIL', detail: `${missingRefIdCount}/${messageSentCount} recent messages missing refId. Standards regression!` };
    return { name: 'ref-id-logging', status: 'OK', detail: `last ${messageSentCount} messages verified` };
  } catch {
    return { name: 'ref-id-logging', status: 'WARN', detail: 'app.log.jsonl unreadable' };
  }
}

/**
 * Channel-engine verdict (telegram-optional channel program, W2 WP-5). Always
 * emitted: a hidden row on rollback is worse than a visible OK, so the posture
 * is always reported. WARN (not a new INFO tier — CheckStatus has none) when
 * PA_VOICE_INBOX_ENGINE=0 so the rollback posture is visible without paging;
 * the detail names it explicitly. A config-load failure resolves channels to
 * null and reports WARN 'unreadable' — informative, never a fabricated FAIL.
 */
export async function checkChannelEngine(): Promise<CheckResult> {
  const config = await loadConfig().catch(() => null);
  const channels = config ? resolveChannels(config.channels) : null;
  if (channels === null) {
    return { name: 'engine', status: 'WARN', detail: 'config unreadable — channel engine state unknown' };
  }
  if (!channels.pwa.enabled) {
    return { name: 'engine', status: 'OK', detail: 'pwa channel not enabled — engine off by design' };
  }
  if (process.env.PA_VOICE_INBOX_ENGINE === '0') {
    return { name: 'engine', status: 'WARN', detail: 'PA_VOICE_INBOX_ENGINE=0 — engine disabled, rollback posture' };
  }
  return { name: 'engine', status: 'OK', detail: 'pwa channel engine enabled' };
}

/** Python liveness: resolves the interpreter pa will use and runs a 10 s capped
 *  `print(1)`. A launch-blocked interpreter (Store build, zero CPU) FAILs with
 *  the hang signature. `probe`/`versionFn`/`resolveFn` are injectable for tests. */
export async function checkPythonInterpreter(
  probe: InterpreterProbeFn = probeInterpreter,
  versionFn: (cmd: string) => string = defaultPythonVersion,
  resolveFn: () => string = () => resolvePythonCommand()
): Promise<CheckResult> {
  const cmd = resolveFn();
  const result = await probe(cmd, 10_000);
  if (!result.ok) {
    // No interpreter at all is a WARN (Python is optional, docs/INSTALL.md); a hung or crashing one is a FAIL.
    if (result.reason === 'spawn-failed') {
      return { name: 'python-interpreter', status: 'WARN', detail: `${cmd} — no interpreter: ${result.detail}` };
    }
    const detail =
      result.reason === 'hung'
        ? 'interpreter hung >10s (zero-CPU launch block; see machine-notes § Python)'
        : `${result.reason}: ${result.detail}`;
    return { name: 'python-interpreter', status: 'FAIL', detail: `${cmd} — ${detail}` };
  }
  return { name: 'python-interpreter', status: 'OK', detail: `${cmd} ${versionFn(cmd)}`.trim() };
}

function defaultPythonVersion(cmd: string): string {
  try {
    const r = spawnSync(cmd, ['-c', 'import sys;print(sys.version.split()[0])'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    return (r.stdout ?? '').trim();
  } catch {
    return '';
  }
}

// Operator-tenant standing check (account-isolation WP-15, spec §3.12 item 5).
// WARN only while a BOUND operator (a signed-in one, google_sub set) coexists
// with unbound (paired-only, google_sub NULL) ones; a pre-SSO install where
// every operator row is paired-only is the normal historical posture, so it
// reads OK (ruling S11). Never FAIL — verify-install counts FAIL rows hard.
// "bound" = google_sub IS NOT NULL (the v25 ledger's sign-in identity column;
// projects/voice-inbox/src/ledger.ts LEDGER_SCHEMA_SQL). Read-only open through
// the single-SQLite seam (S18).
export async function checkOperatorTenants(): Promise<CheckResult> {
  const ledgerPath = voiceInboxLedgerPath();
  if ((await fileSize(ledgerPath)) === null) {
    return { name: 'operator-tenants', status: 'OK', detail: 'no ledger' };
  }
  try {
    const db = openSqliteDb(ledgerPath, { readonly: true, fileMustExist: true });
    try {
      const cols = db.prepare('PRAGMA table_info(tenants)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'role')) {
        return { name: 'operator-tenants', status: 'OK', detail: 'pre-v25 ledger' };
      }
      const bound = (db.prepare(
        "SELECT tenant_id FROM tenants WHERE role = 'operator' AND google_sub IS NOT NULL ORDER BY tenant_id",
      ).all() as Array<{ tenant_id: string }>).map((r) => r.tenant_id);
      const unbound = (db.prepare(
        "SELECT tenant_id FROM tenants WHERE role = 'operator' AND google_sub IS NULL ORDER BY tenant_id",
      ).all() as Array<{ tenant_id: string }>).map((r) => r.tenant_id);
      if (bound.length >= 1 && unbound.length >= 1) {
        return {
          name: 'operator-tenants',
          status: 'WARN',
          detail: `${unbound.length} operator account(s) with no sign-in identity: ${unbound.join(', ')}`,
        };
      }
      if (unbound.length >= 1) {
        return { name: 'operator-tenants', status: 'OK', detail: `pre-SSO install: ${unbound.length} paired-only operator account(s)` };
      }
      return { name: 'operator-tenants', status: 'OK', detail: `${bound.length} bound operator account(s)` };
    } finally {
      db.close();
    }
  } catch (err) {
    return { name: 'operator-tenants', status: 'OK', detail: `ledger unreadable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ---- Rendering ----

function statusLabel(s: CheckStatus, useColor: boolean): string {
  if (s === 'OK')   return useColor ? '\x1b[32m[OK]  \x1b[0m' : '[OK]  ';
  if (s === 'WARN') return useColor ? '\x1b[33m[WARN]\x1b[0m' : '[WARN]';
  return                   useColor ? '\x1b[31m[FAIL]\x1b[0m' : '[FAIL]';
}

export async function healthCommand(args: string[] = []): Promise<void> {
  const useColor = !args.includes('--no-color') && !process.env.NO_COLOR;
  const checks = await Promise.all([
    checkBlackboard(),
    checkConversationLog(),
    checkAppLog(),
    checkWorkers(),
    checkRouting(),
    checkSkills(),
    checkSecrets(),
    checkLastCatchup(),
    checkDiskLogs(),
    checkRefIdLogging(),
    checkChannelEngine(),
    checkPythonInterpreter(),
    checkOperatorTenants(),
  ]);

  const nameWidth = Math.max(...checks.map((c) => c.name.length));
  console.log('\nPA Health Check\n' + '─'.repeat(50));
  for (const check of checks) {
    const pad = ' '.repeat(nameWidth - check.name.length);
    console.log(`  ${statusLabel(check.status, useColor)} ${check.name}${pad}  ${check.detail}`);
  }
  console.log('─'.repeat(50));

  const fails = checks.filter((c) => c.status === 'FAIL').length;
  const warns = checks.filter((c) => c.status === 'WARN').length;
  if (fails > 0) {
    console.log(useColor ? `\x1b[31m  ${fails} check(s) failed, ${warns} warning(s)\x1b[0m\n` : `  ${fails} check(s) failed, ${warns} warning(s)\n`);
  } else if (warns > 0) {
    console.log(useColor ? `\x1b[33m  ${warns} warning(s)\x1b[0m\n` : `  ${warns} warning(s)\n`);
  } else {
    console.log(useColor ? `\x1b[32m  All checks passed\x1b[0m\n` : `  All checks passed\n`);
  }
}
