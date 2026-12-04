/**
 * cooldown-recovery-probe — hourly probe-based recovery for stale worker
 * cooldowns (operator ask 2026-11-13, after the real incident: zclaude was
 * recorded with a FUTURE cooldown_until from a weekly-limit 429 and stayed
 * ineligible for days while the provider was actually serving again; only a
 * hand-clear fixed it).
 *
 * Per run (cap 2 workers, oldest last_event first — a bad day costs at most
 * two tiny calls per hour):
 *  1. Read ~/.pa/rate-limit-state.json through rate-limits' OWN locked reader
 *     (this job is never a second independent writer: clears go through
 *     clearWorkerCooldown, exactly like model-router-cooldown-normalize).
 *  2. Candidate entries: cooldown_until in the FUTURE and a self-healing
 *     classification (the availability module's taxonomy — this job's former
 *     local probe-safe set). EXCLUDED, never probed: 'auth-error' and
 *     'account-exhausted' (terminal auth/billing faults — repair is re-auth or
 *     recharge, and only a signed-in or genuinely successful run clears them),
 *     plus 'unknown', absent classifications (fail closed: the recorded cause
 *     is not known to self-heal on a dated reset).
 *  2b. Measured consult BEFORE any probe (availability-unification WP-B):
 *     a FRESH quota measurement with recovered headroom retires the worker's
 *     self-healing records with NO probe spent; a probe is spent only when
 *     measurements can't answer. Keys the consult retired drop out of the
 *     candidate set; a fully-retired worker records `measured_retired`,
 *     takes no `probes[]` throttle entry and does not count against the cap.
 *  3. Skip workers probed within the last 60 minutes (per-worker timestamps in
 *     this job's ledger detail — ~/.pa/maintenance-state.json per AI-100).
 *  4. Skip workers whose config quota.source is 'zai' while inside the
 *     cost_tier.peak_window_utc window — passive, never a fire (quiet-window
 *     directive).
 *  5. Probe = ONE tiny real dispatch through the worker's configured command
 *     line ("Reply with exactly: OK"), bounded 90 s, shell:true +
 *     windowsHide:true (never a visible console). Exit 0 + non-empty output
 *     clears the cooldown keys that made this worker a candidate (bare
 *     `<worker>` AND `<worker>::<model>` alike). Failure/timeout keeps the
 *     cooldown and records the attempt.
 *
 * Only candidate keys are cleared. A successful probe of a worker whose bare
 * key holds, say, an auth bench alongside a probe-safe model bench clears the
 * model bench and leaves the auth bench to its own repair path — one tiny
 * probe never overrides a class it did not demonstrate (clearWorkerCooldown's
 * targeted-clear rationale, applied per key).
 */
import { spawn } from 'node:child_process';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { loadConfig } from '../../../config.js';
import { paHome } from '../../../paths.js';
import { quoteArg, quoteCommandForShell } from '../../../worker-exec.js';
import { clearWorkerCooldown, getCooldownStatus } from '../../../rate-limits.js';
import type { RateLimitClassification, WorkerCooldown } from '../../../rate-limits.js';
import { classifyCooldownClass, consultMeasuredRetirement } from '../../../lib/worker-availability.js';
import type { RetireResult } from '../../../lib/worker-availability.js';
import { isPeakWindow, resolvePeakWindowUtc } from '../../peak-window.js';
import { loadJobState } from '../state.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';
import type { PaConfig, WorkerConfig } from '../../../types.js';

export const JOB_NAME = 'cooldown-recovery-probe';
const HOUR_MS = 3_600_000;
/** The fixed minimal probe prompt — enough to prove the provider serves. */
export const PROBE_PROMPT = 'Reply with exactly: OK';
/** Hard bound on one probe dispatch. */
export const PROBE_TIMEOUT_MS = 90_000;
/** A worker probed within this window is skipped for this run. */
const PROBE_REINTERVAL_MS = 60 * 60_000;
/** How long a probe attempt stays in the ledger detail (throttle memory). */
const PROBE_HISTORY_MS = 24 * HOUR_MS;
/** At most 2 workers probed per run, oldest last_event first. */
const MAX_PROBES_PER_RUN = 2;

/**
 * Probe-safe classifications — single-sourced since availability-unification
 * WP-B (2026-11-13): the module taxonomy's SELF_HEALING set, imported from
 * lib/worker-availability.js (the former local export is deleted). Selection
 * keeps the job's fail-closed rule: an entry with NO recorded classification
 * is still never probed (absent means the cause is unknown, even though the
 * module classifies absent as SELF_HEALING for verdict purposes).
 */

export interface CooldownProbeOutcome {
  ok: boolean;
  exitCode: number | null;
  output: string;
  error?: string;
}

export interface CooldownProbeDeps {
  loadConfigFn?: () => Promise<PaConfig>;
  getCooldownStatusFn?: () => Promise<Record<string, WorkerCooldown>>;
  /** Ledger reader for the 60-min re-probe throttle (lastDetail.probes). */
  loadJobStateFn?: (name: string) => Promise<{ lastDetail?: Record<string, unknown> } | undefined>;
  probeWorkerFn?: (worker: WorkerConfig, prompt: string) => Promise<CooldownProbeOutcome>;
  clearCooldownFn?: (key: string) => Promise<boolean>;
  /** Pass-1 measured consult (availability-unification WP-B): run BEFORE any
   *  probe dispatch; keys it retires are dropped from the candidate set.
   *  Default: the module consult with the loaded config + ctx.now. */
  consultMeasuredFn?: (worker: string) => Promise<RetireResult>;
}

interface ProbeRecord { at: string; outcome: string }

interface ProbedDetail {
  outcome: 'cleared' | 'kept';
  cleared?: string[];
  exitCode?: number | null;
  outputPreview?: string;
  error?: string;
}

function priorProbes(detail: Record<string, unknown> | undefined): Record<string, ProbeRecord> {
  const probes = (detail as { probes?: unknown } | undefined)?.probes;
  return probes && typeof probes === 'object' ? (probes as Record<string, ProbeRecord>) : {};
}

export async function runCooldownRecoveryProbe(
  ctx: MaintenanceJobContext,
  depsInput: CooldownProbeDeps = {},
): Promise<MaintenanceJobResult> {
  const load = depsInput.loadConfigFn ?? loadConfig;
  const readStatus = depsInput.getCooldownStatusFn ?? getCooldownStatus;
  const readLedger = depsInput.loadJobStateFn ?? ((name: string) => loadJobState(name));
  const clear = depsInput.clearCooldownFn ?? clearWorkerCooldown;
  const probe = depsInput.probeWorkerFn ?? probeWorkerDefault;

  const skipped: Record<string, string> = {};
  const probed: Record<string, ProbedDetail> = {};
  const measuredRetired: Array<{ worker: string; keys: string[] }> = [];
  let config: PaConfig | undefined;
  try {
    config = await load();
  } catch {
    return { touched: 0, detail: { skipped: { config: 'unreadable' } } };
  }
  const consultMeasured = depsInput.consultMeasuredFn
    ?? ((name: string) => consultMeasuredRetirement(name, { config, nowMs: ctx.now }));
  const workers = Array.isArray(config?.workers) ? config.workers : [];

  let status: Record<string, WorkerCooldown>;
  try {
    status = await readStatus();
  } catch {
    return { touched: 0, detail: { skipped: { 'rate-limit-state': 'unreadable' } } };
  }

  // Pass 1 — partition live entries into candidates and excluded-by-class.
  const candidates = new Map<string, { keys: string[]; oldestEventMs: number }>();
  const excludedWorkers = new Set<string>();
  for (const [key, entry] of Object.entries(status)) {
    if (!entry || typeof entry.cooldown_until !== 'string') continue;
    const untilMs = Date.parse(entry.cooldown_until);
    if (!Number.isFinite(untilMs) || untilMs <= ctx.now) continue; // expired or unparseable — not a candidate
    const worker = key.split('::')[0] ?? key;
    // Fail-closed selection over the module taxonomy: absent classification is
    // still excluded (the module maps absent to SELF_HEALING for verdict
    // purposes, but this job never probes an unknown cause).
    if (!entry.classification || classifyCooldownClass(entry.classification) !== 'SELF_HEALING') {
      excludedWorkers.add(worker);
      continue;
    }
    const lastEventMs = Date.parse(entry.last_event ?? '');
    const cand = candidates.get(worker) ?? { keys: [], oldestEventMs: Number.isFinite(lastEventMs) ? lastEventMs : ctx.now };
    cand.keys.push(key);
    if (Number.isFinite(lastEventMs) && lastEventMs < cand.oldestEventMs) cand.oldestEventMs = lastEventMs;
    candidates.set(worker, cand);
  }
  for (const name of excludedWorkers) {
    if (!candidates.has(name)) skipped[name] = 'excluded-classification';
  }

  // Pass 2 — order, gate, probe (cap 2, oldest last_event first).
  const ordered = [...candidates.entries()]
    .sort((a, b) => a[1].oldestEventMs - b[1].oldestEventMs)
    .map(([name]) => name);

  let prior: Record<string, ProbeRecord> = {};
  try {
    prior = priorProbes((await readLedger(JOB_NAME))?.lastDetail);
  } catch {
    prior = {}; // ledger unreadable — throttle fails open, the cap still bounds the run
  }
  const peakWindow = resolvePeakWindowUtc(config?.cost_tier?.peak_window_utc);
  const byName = new Map(workers.map((w) => [w.name, w]));

  const probes: Record<string, ProbeRecord> = {};
  for (const [name, rec] of Object.entries(prior)) {
    const atMs = Date.parse(rec?.at ?? '');
    if (Number.isFinite(atMs) && ctx.now - atMs < PROBE_HISTORY_MS) probes[name] = rec;
  }

  let probedCount = 0;
  for (const name of ordered) {
    if (probedCount >= MAX_PROBES_PER_RUN) {
      skipped[name] = 'cap';
      continue;
    }
    const lastAtMs = Date.parse(prior[name]?.at ?? '');
    if (Number.isFinite(lastAtMs) && ctx.now - lastAtMs < PROBE_REINTERVAL_MS) {
      skipped[name] = 'throttled';
      continue;
    }
    const worker = byName.get(name);
    if (!worker) {
      skipped[name] = 'no-config';
      continue;
    }
    if (worker.quota?.source === 'zai' && isPeakWindow(new Date(ctx.now), peakWindow)) {
      skipped[name] = 'peak-window';
      continue;
    }

    // Pass-1 measured consult (WP-B): fresh quota measurements retire first —
    // a probe is spent only when measurements can't answer. A fully-retired
    // worker takes NO probes[] throttle entry and does NOT count against the
    // cap; a partially-retired one is probed for the remainder keys only.
    const cand = candidates.get(name)!;
    let liveKeys = cand.keys;
    try {
      const consulted = await consultMeasured(name);
      if (consulted.retired.length > 0) {
        liveKeys = cand.keys.filter((k) => !consulted.retired.includes(k));
        if (liveKeys.length === 0) {
          measuredRetired.push({ worker: name, keys: [...consulted.retired] });
          continue;
        }
      }
    } catch {
      // consult failure — probe as today (the consult never gates the probe)
    }

    probedCount++;
    let outcome: CooldownProbeOutcome;
    try {
      outcome = await probe(worker, PROBE_PROMPT);
    } catch (err: any) {
      outcome = { ok: false, exitCode: null, output: '', error: err?.message ?? String(err) };
    }
    probes[name] = { at: new Date(ctx.now).toISOString(), outcome: outcome.ok ? 'cleared' : 'kept' };
    if (!outcome.ok) {
      probed[name] = {
        outcome: 'kept',
        exitCode: outcome.exitCode,
        outputPreview: outcome.output.slice(0, 80),
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      };
      continue;
    }
    const cleared: string[] = [];
    for (const key of liveKeys) {
      try {
        if (await clear(key)) cleared.push(key);
      } catch {
        // lock contention or write failure — the entry stands; next pass retries
      }
    }
    probed[name] = { outcome: 'cleared', cleared, exitCode: outcome.exitCode, outputPreview: outcome.output.slice(0, 80) };
  }

  const touched = Object.values(probed).reduce((n, p) => n + (p.cleared?.length ?? 0), 0);
  return {
    touched,
    detail: { candidates: ordered.length, probed, skipped, probes, measured_retired: measuredRetired },
  };
}

/**
 * The default probe: a lean spawn of the worker's own command line, mirroring
 * worker-exec's arg-building contract ({prompt}/{prompt_file} substitution in
 * arg mode, stream-json/plain text on stdin) and its console-shape rule
 * (shell:true + windowsHide:true, never a visible console). Secrets ride the
 * same allowlist filter a real dispatch applies. Success = exit 0 + non-empty
 * output; a timeout kills the child and resolves as a failure.
 */
async function probeWorkerDefault(worker: WorkerConfig, prompt: string): Promise<CooldownProbeOutcome> {
  const useStdinJson = worker.input_mode === 'stdin-json';
  const useStdinText = worker.input_mode === 'stdin-text';
  const useStdin = useStdinJson || useStdinText;

  let promptFile: string | null = null;
  try {
    let args: string[];
    if (useStdin) {
      args = [...worker.args];
    } else {
      const needsFile = worker.args.some((a) => a.includes('{prompt_file}'));
      const needsPrompt = worker.args.some((a) => a.includes('{prompt}'));
      if (needsFile || needsPrompt) {
        promptFile = join(tmpdir(), `pa-probe-${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.txt`);
        await writeFile(promptFile, prompt, 'utf8');
      }
      args = worker.args.map((a) => {
        if (a === '{prompt}') return promptFile !== null ? `@${promptFile}` : prompt;
        if (a === '{prompt_file}') return promptFile ?? '';
        return a.replace('{prompt}', promptFile !== null ? `@${promptFile}` : prompt).replace('{prompt_file}', promptFile ?? '');
      });
    }

    let secretsEnv: Record<string, string> = {};
    try {
      const { loadSecrets } = await import('../../../secrets.js');
      const all = await loadSecrets();
      if (Array.isArray(worker.secret_allowlist) && worker.secret_allowlist.length > 0) {
        for (const name of worker.secret_allowlist) {
          if (all[name] !== undefined) secretsEnv[name] = all[name]!;
        }
      } else {
        secretsEnv = all;
      }
    } catch {
      // no secrets file — probe without secret env, like any local CLI call
    }

    return await new Promise<CooldownProbeOutcome>((resolve) => {
      const child = spawn(quoteCommandForShell(worker.command), args.map(quoteArg), {
        shell: true,
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
        env: { ...process.env, ...secretsEnv },
      });
      let out = '';
      child.stdout?.on('data', (d: Buffer) => { out += d.toString('utf8'); });
      child.stderr?.on('data', () => { /* swallowed — output proof comes from stdout */ });
      if (useStdin && child.stdin) {
        child.stdin.on('error', () => {});
        if (useStdinJson) {
          // Same stream-json input shape worker-exec writes (claude/codex dialect).
          child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n');
        } else {
          child.stdin.write(prompt);
        }
        child.stdin.end();
      }
      child.on('error', (err: Error) => resolve({ ok: false, exitCode: null, output: out, error: err.message }));
      child.on('close', (code: number | null) => {
        const ok = code === 0 && out.trim().length > 0;
        resolve({ ok, exitCode: code, output: out });
      });
    });
  } finally {
    if (promptFile) await unlink(promptFile).catch(() => {});
  }
}

export const cooldownRecoveryProbeJob: MaintenanceJob = {
  name: JOB_NAME,
  host: 'pa',
  everyMs: HOUR_MS,
  description:
    'Hourly: probe workers whose cooldown_until is still in the future under probe-safe (self-healing) ' +
    'classifications with one tiny real dispatch ("Reply with exactly: OK", 90 s bound, max 2 workers per run); ' +
    'a successful probe clears their rate-limit cooldown entries (bare + <cli>::<model> keys). Auth, terminal ' +
    'billing and unknown classes are never probed. Operator ask 2026-11-13 after the stale zclaude weekly-limit bench.',
  destructive: true,
  shedWhenDegraded: true,
  targets: [
    {
      resolve: () => join(paHome(), 'rate-limit-state.json'),
      match: /^rate-limit-state\.json$/,
      maxAgeMs: PROBE_HISTORY_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence:
        'Stale cooldown auto-recovery, operator ask 2026-11-13 (real incident: zclaude benched until 2026-11-17 by a ' +
        'weekly-limit 429 while the provider was serving; only a hand-clear fixed it). AI-100 destructive-job rule.',
      note:
        'Selection is per-ENTRY, never per-file: entries whose cooldown_until is in the future under probe-safe ' +
        'classifications are cleared when their worker answers a probe; the FILE is never deleted, so maxAgeMs is the ' +
        'nominal probe-history window, not an mtime rule. The dry-run previewer reports 0 candidates here — the job ' +
        "run is the authority (dictation-prune note precedent).",
    },
  ],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runCooldownRecoveryProbe(ctx);
  },
};
