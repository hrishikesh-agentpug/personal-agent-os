/**
 * Glance answer writer (2026-11-10, audit G4/G5/G12): text in, text out. The
 * family one-shot runs the claude CLI tool-less (typesafe-judge-eval.ts
 * labelerArgs/createClaudeLabelerRunner: no shell, no tools, safe mode), with
 * the OS-variable allowlist plus the profile's filtered cli_env (the labeler's
 * drop list is applied to it) and an empty working folder; every other family is
 * skipped (argv adds --restricted --strict-mcp-config: the CLI pre-reads any
 * @path mention, so @ is also neutralised in the prompt). Groq is the fallback. One hard deadline covers the whole chain.
 */
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { log } from '../log.js';
import { paHome } from '../../paths.js';
import { loadConfig } from '../../config.js';
import { loadSecrets } from '../../secrets.js';
import { redactSecrets } from '../redact.js';
import { openReadonly } from '../voice-inbox-transcribe.js';
import { createClaudeLabelerRunner } from '../typesafe-judge-eval.js';
import { MEMBER_SECRET_ALLOWLIST } from '../member-env.js';
import { quoteArg, quoteCommandForShell } from '../../worker-exec.js';
import { resolveHopModel, loadModelResolutionDeps, type ModelResolutionDeps } from './model-resolution.js';
import { isCliEnabled, loadModelPrefs, type ModelPrefs } from '../../model-prefs.js';
import type { PaConfig } from '../../types.js';

/** Families that speak the tool-less claude-CLI dialect (glanceWriterArgs).
 *  zclaude joined 2026-12-04 (rung-2-dead wave): the claude CLI stays
 *  operator-reserved/prefs-off, so without zclaude quick-ask rung 2 never
 *  fired machine-wide. */
export const GLANCE_WRITER_FAMILIES: ReadonlySet<string> = new Set(['claude', 'zclaude']);
export const GLANCE_WRITER_CHAIN_MS = 20_000;
const FAMILY_WRITER_MIN_MS = 3_000; // a family attempt needs at least this
const GROQ_RESERVE_MS = 5_000; // kept back for the Groq fallback
const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
const GROQ_MODEL = 'openai/gpt-oss-20b';
const GLANCE_WRITER_ENV_KEYS = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'ComSpec', 'COMSPEC',
  'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData',
  'ProgramFiles', 'ProgramFiles(x86)', 'SystemDrive', 'USERNAME', 'LANG', 'USER', 'LOGNAME'] as const;

export function glanceWriterArgs(model: string): string[] {
  return ['-p', '--model', model, '--output-format', 'json', '--tools', '', '--safe-mode', '--restricted', '--strict-mcp-config', '--no-session-persistence'];
}

/**
 * claude 2.1.322 expands any `@<path>` mention in the prompt into a file
 * attachment BEFORE the model runs, even with `--tools ""`; the prompt carries
 * untrusted conversation text, so every `@` is neutralised on the family call.
 */
export function neutraliseMentions(text: string): string {
  return text.replace(/@/g, '(at)');
}

/**
 * The OS-variable allowlist that is the family child's env base. The child's
 * real env is this allowlist ∪ the profile cli_env filtered through the
 * labeler drop list (applied inside createClaudeLabelerRunner) — never the
 * full process environment.
 */
export function glanceWriterEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of GLANCE_WRITER_ENV_KEYS) {
    const v = base[key];
    if (typeof v === 'string') env[key] = v;
  }
  // Secrets an AI CLI reads at launch (a wrapper such as zclaude.bat needs its API key).
  for (const key of MEMBER_SECRET_ALLOWLIST) {
    const v = base[key];
    if (typeof v === 'string') env[key] = v;
  }
  return env;
}

/**
 * Parse a family CLI's `--output-format json` stdout. A wrapper (zclaude.bat)
 * may echo banner lines first, so when the whole text is not JSON the LAST line
 * that starts with '{' is tried. undefined when nothing parses.
 */
export function parseFamilyJsonOutput(stdout: string): unknown | undefined {
  try { return JSON.parse(stdout.trim()); } catch { /* fall through to the last json line */ }
  const lines = stdout.split('\n').map((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try { return JSON.parse(lines[i]); } catch { return undefined; }
  }
  return undefined;
}

function chainMs(): number {
  const n = Number(process.env.PA_GLANCE_WRITER_CHAIN_MS);
  return Number.isFinite(n) && n > 0 ? n : GLANCE_WRITER_CHAIN_MS;
}

export interface GlanceWriterDeps {
  loadConfigFn?: () => Promise<PaConfig>;
  resolutionDeps?: ModelResolutionDeps;
  prefs?: ModelPrefs;
  familyRunnerFn?: (call: { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number; prompt: string }) =>
    Promise<{ ok: true; stdout: string } | { ok: false; error: string }>;
}

export type GlanceWriterChoice = { cli: string; command: string; model: string } | { skip: string };

export async function resolveGlanceWriter(
  input: { ledgerPath: string; conversationId: string; tenantId: string; liveTaskIds: string[] },
  deps: GlanceWriterDeps = {}
): Promise<GlanceWriterChoice> {
  try {
    if (input.liveTaskIds.length === 0) return { skip: 'no-live-work' };
    let cli: string | undefined;
    const db = openReadonly(input.ledgerPath);
    try {
      const row = db
        .prepare(
          'SELECT worker_cli FROM tasks WHERE tenant_id = ? AND conversation_id = ? AND worker_cli IS NOT NULL ORDER BY created_at DESC LIMIT 1'
        )
        .get(input.tenantId, input.conversationId) as { worker_cli?: string } | undefined;
      cli = row?.worker_cli ?? undefined;
    } finally {
      db.close();
    }
    if (!cli) return { skip: 'no-family' };
    if (!GLANCE_WRITER_FAMILIES.has(cli)) return { skip: 'no-tool-less-mode' };
    const worker = (await (deps.loadConfigFn ?? loadConfig)()).workers.find((w) => w.name === cli);
    if (!worker) return { skip: 'no-worker-config' };
    if (worker.manual_only === true) return { skip: 'manual-only' };
    if (!isCliEnabled(cli, deps.prefs ?? loadModelPrefs())) return { skip: 'cli-disabled' };
    const res = resolveHopModel(cli, { tier: 'quick_lookup', score: 1 }, deps.resolutionDeps ?? loadModelResolutionDeps());
    if (res.model === undefined) return { skip: 'no-catalog-model' };
    return { cli, command: worker.command, model: res.model };
  } catch {
    return { skip: 'error' };
  }
}

type FamilyCall = { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number; prompt: string };

/**
 * The chain's real family call. `env` is always passed: omitting it would make
 * the runner fall back to the full process environment. The supplied env stays
 * the child's base — the runner merges the filtered profile cli_env underneath
 * it (its own values win; fill-only for keys it lacks).
 */
export function defaultFamilyRunner(c: FamilyCall): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  // Node >= 18.20.2 refuses to spawn a .bat/.cmd without a shell (EINVAL); the prompt stays on stdin.
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(c.command)) {
    return createClaudeLabelerRunner(quoteCommandForShell(c.command), c.cwd, c.timeoutMs, c.args.map(quoteArg), c.env, { shell: true })(c.prompt);
  }
  return createClaudeLabelerRunner(c.command, c.cwd, c.timeoutMs, c.args, c.env)(c.prompt);
}

async function callToolLessWriter(
  choice: { cli: string; command: string; model: string },
  prompt: string,
  timeoutMs: number,
  deps: GlanceWriterDeps
): Promise<string | null> {
  const cwd = join(paHome(), 'glance-writer');
  await mkdir(cwd, { recursive: true });
  const call = { command: choice.command, args: glanceWriterArgs(choice.model), env: glanceWriterEnv(process.env), cwd, timeoutMs, prompt: neutraliseMentions(prompt) };
  const run = deps.familyRunnerFn ?? defaultFamilyRunner;
  let res;
  try {
    res = await run(call);
  } catch (err) {
    // A REJECTED runner (W13) is a family failure like a non-ok result, never a
    // chain failure: the catch in chainBody would skip the Groq fallback.
    log('warn', 'glance', `family writer ${choice.cli} threw: ${err instanceof Error ? err.message : String(err)}`, {});
    return null;
  }
  if (!res.ok) {
    log('warn', 'glance', `family writer ${choice.cli} failed: ${res.error}`, {});
    return null;
  }
  try {
    const parsed = parseFamilyJsonOutput(res.stdout) as { is_error?: unknown; result?: unknown } | undefined;
    if (parsed !== undefined && parsed !== null && parsed.is_error !== true && typeof parsed.result === 'string' && parsed.result.trim() !== '') {
      return parsed.result.trim();
    }
  } catch {
    /* unparseable stdout is no answer */
  }
  return null;
}

export async function callGroqWriter(prompt: string, timeoutMs: number): Promise<string | null> {
  if (timeoutMs <= 0) return null;
  try {
    const key = process.env.GROQ_API_KEY ?? (await loadSecrets()).GROQ_API_KEY;
    if (!key) return null;
    const base = process.env.GROQ_BASE_URL ?? GROQ_BASE_URL;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: GROQ_MODEL,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2,
          max_tokens: 500,
          reasoning_effort: 'low',
        }),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data.choices?.[0]?.message?.content?.trim() ?? null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

/**
 * Redacts `prompt`, tries the family one-shot then Groq inside ONE deadline; raw answer text or null. Never throws.
 * The ANSWER is returned raw (ST-9): the caller must run `redactSecrets` on it before delivering or recording it.
 * The whole body (resolve, mkdir, secrets load, both calls) is raced against the chain deadline.
 */
export async function runGlanceWriterChain(
  input: { prompt: string; ledgerPath: string; conversationId: string; tenantId: string; liveTaskIds: string[] },
  deps: GlanceWriterDeps = {}
): Promise<string | null> {
  const total = chainMs();
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), total);
  });
  try {
    return await Promise.race([chainBody(input, deps, Date.now() + total), expiry]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function chainBody(
  input: { prompt: string; ledgerPath: string; conversationId: string; tenantId: string; liveTaskIds: string[] },
  deps: GlanceWriterDeps,
  deadline: number
): Promise<string | null> {
  try {
    const prompt = String(redactSecrets(input.prompt));
    const choice = await resolveGlanceWriter(input, deps);
    let answer: string | null = null;
    if ('skip' in choice) {
      log('info', 'glance', `family writer skipped: ${choice.skip}`, {});
    } else {
      const budget = deadline - Date.now() - GROQ_RESERVE_MS;
      if (budget >= FAMILY_WRITER_MIN_MS) {
        answer = await callToolLessWriter(choice, prompt, budget, deps);
        if (answer) log('info', 'glance', `family writer answered via ${choice.cli}/${choice.model}`, {});
      }
    }
    if (!answer) {
      answer = await callGroqWriter(prompt, deadline - Date.now());
      if (answer) log('info', 'glance', 'Groq writer answered', {});
    }
    return answer;
  } catch {
    return null;
  }
}
