/**
 * quick-ask (follow-ups v2, 2026-11-15) — the ONE path for small, fast model
 * calls: deciding what a follow-up message is, and writing an Ask answer.
 *
 * Before this module three mechanisms each had a gap: the Glance judge and the
 * steer ask were TypeSafe-only (no key / an outage = no decision); the routing
 * ladder's rung 2 is a full CLI dispatch on a pinned or top-ranked CLI (off by
 * default, 90 s); the Glance writer only ran for Claude-family conversations.
 *
 * One ladder, one deadline per call:
 *   1. TypeSafe            — choice questions only (it is built for them).
 *   2. cheapest model      — a tool-less one-shot (the Glance writer's sandboxed
 *                            runner: no tools, no shell, empty folder, filtered
 *                            env) on the `quick_lookup` tier model of the first
 *                            enabled CLI that has a verified tool-less mode.
 *   3. Groq's small model  — when a GROQ_API_KEY exists.
 * A choice question is rendered with the routing judge's renderer and parsed
 * with the SAME validator, so every rung returns TypeSafe's answer shape.
 * Never throws.
 */

import { basename, isAbsolute, join, parse, relative } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { askSystemOne, type TypeSafeAnswer, type TypeSafeRequest } from '../typesafe-client.js';
import { renderJudgePrompt, parseJudgeReply } from './judge-ask.js';
import {
  GLANCE_WRITER_FAMILIES,
  callGroqWriter,
  defaultFamilyRunner,
  parseFamilyJsonOutput,
  glanceWriterArgs,
  glanceWriterEnv,
  neutraliseMentions,
} from './glance-writer.js';
import { resolveHopModel, loadModelResolutionDeps, type ModelResolutionDeps } from './model-resolution.js';
import { isCliEnabled, loadModelPrefs, type ModelPrefs } from '../../model-prefs.js';
import { loadConfig } from '../../config.js';
import type { PaConfig } from '../../types.js';
import { paHome } from '../../paths.js';
import { createClaudeLabelerRunner } from '../typesafe-judge-eval.js';
import { isMemberLaneStoreKey } from '../lane-engine/lane-key.js';
import { isPeakWindow } from '../peak-window.js';
import { redactSecrets } from '../redact.js';
import { log } from '../log.js';

export type QuickBy = 'typesafe' | 'model' | 'groq';

/** A prompt split into a stable prefix (cacheable, sent as a system-prompt file) and the per-turn part. */
export interface QuickPromptParts { stable: string; turn: string }
export type QuickStep = 'model' | 'groq';
export interface QuickUsage { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number; costUsd?: number }
export type FamilyRunner = (c: { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number; prompt: string }) =>
  Promise<{ ok: true; stdout: string } | { ok: false; error: string; stdout?: string }>;
type ModelCallResult = { ok: true; text: string; model: string; usage?: QuickUsage } | { ok: false };

export type QuickChoiceResult =
  | { ok: true; answers: Record<string, TypeSafeAnswer>; by: QuickBy; model?: string; latencyMs: number }
  | { ok: false; tried: QuickBy[]; latencyMs: number };

export type QuickTextResult =
  | { ok: true; text: string; by: Exclude<QuickBy, 'typesafe'>; model?: string; usage?: QuickUsage; latencyMs: number }
  | { ok: false; tried: QuickBy[]; latencyMs: number };

export interface QuickDeps {
  askFn?: typeof askSystemOne;
  /** Rung 2: run `prompt` on the cheapest tool-less model within `budgetMs`. */
  modelFn?: (prompt: string | QuickPromptParts, budgetMs: number) => Promise<ModelCallResult>;
  /** Rung 3: Groq. null = no answer (no key, error, timeout). */
  groqFn?: (prompt: string, budgetMs: number) => Promise<string | null>;
  nowFn?: () => number;
}

/** The least a rung-2 attempt needs to be worth starting: a tool-less CLI
 *  one-shot spends seconds just starting up. */
export const MODEL_MIN_MS = 5_000;
/** Kept back for Groq when rung 2 runs. */
export const GROQ_RESERVE_MS = 6_000;
/** The most of a choice budget TypeSafe may use (it answers in well under a
 *  second when healthy; a slow one must not starve the rungs after it). */
export const TYPESAFE_MAX_MS = 10_000;
/** Default whole-ladder budgets (generous: real calls stall, cold-start and
 *  retry — a late answer beats a fallback). Callers may pass their own. */
export const DEFAULT_CHOICE_BUDGET_MS = 30_000;
export const DEFAULT_TEXT_BUDGET_MS = 60_000;

/** Injectable stores/clock for the rung-2 resolve — tests pin config, prefs,
 *  resolution and the peak window through this seam, never the real clock. */
export interface ToolLessResolveDeps {
  loadConfigFn?: () => Promise<PaConfig>;
  prefs?: ModelPrefs;
  resolution?: ModelResolutionDeps;
  nowFn?: () => Date;
}

/** The cheapest tool-less model: the first enabled, non-manual-only config
 *  worker of a verified tool-less family, at its `quick_lookup` tier model. */
export async function resolveCheapestToolLessModel(families: ReadonlySet<string> = GLANCE_WRITER_FAMILIES, deps: ToolLessResolveDeps = {}): Promise<{ cli: string; command: string; model: string } | undefined> {
  try {
    const config = await (deps.loadConfigFn ?? loadConfig)();
    const prefs = deps.prefs ?? loadModelPrefs();
    const resolution = deps.resolution ?? loadModelResolutionDeps();
    const nowFn = deps.nowFn ?? (() => new Date());
    for (const worker of config.workers ?? []) {
      if (!families.has(worker.name)) continue;
      if (worker.manual_only === true) continue;
      if (!isCliEnabled(worker.name, prefs)) continue;
      // z.ai quiet-window directive (2026-12-04 rung-2 wave): zclaude never
      // becomes the rung-2 pick inside the z.ai peak-billing window; outside it
      // zclaude is a first-class candidate.
      if (worker.name === 'zclaude' && isPeakWindow(nowFn())) continue;
      const res = resolveHopModel(worker.name, { tier: 'quick_lookup', score: 1 }, resolution);
      if (res.model !== undefined) return { cli: worker.name, command: worker.command, model: res.model };
    }
  } catch {
    /* fail open: no rung 2 */
  }
  return undefined;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Token usage (and cost) from the claude CLI's JSON stdout; undefined when it reported none. */
export function parseQuickUsage(parsed: unknown): QuickUsage | undefined {
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const p = parsed as { usage?: unknown; total_cost_usd?: unknown };
  if (typeof p.usage !== 'object' || p.usage === null) return undefined;
  const u = p.usage as Record<string, unknown>;
  return {
    inputTokens: num(u.input_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
    cacheWriteTokens: num(u.cache_creation_input_tokens),
    outputTokens: num(u.output_tokens),
    ...(typeof p.total_cost_usd === 'number' ? { costUsd: p.total_cost_usd } : {}),
  };
}

function parseRunOutput(stdout: string, model: string): ModelCallResult {
  try {
    const parsed = parseFamilyJsonOutput(stdout) as { is_error?: unknown; result?: unknown } | undefined;
    if (parsed === undefined || parsed === null || parsed.is_error === true || typeof parsed.result !== 'string' || parsed.result.trim() === '') return { ok: false };
    const usage = parseQuickUsage(parsed);
    return { ok: true, text: parsed.result.trim(), model, ...(usage ? { usage } : {}) };
  } catch {
    return { ok: false };
  }
}

/** One tool-less model call. A parts prompt sends `stable` as a system-prompt file (cacheable) and `turn` on stdin;
 *  when that run fails it retries once as a single prompt if time remains. Never throws. */
export async function toolLessModelCall(
  choice: { cli: string; command: string; model: string },
  prompt: string | QuickPromptParts,
  budgetMs: number,
  runner: FamilyRunner = defaultFamilyRunner,
): Promise<ModelCallResult> {
  const startedAt = Date.now();
  const cwd = join(paHome(), 'quick-ask');
  const label = `${choice.cli}/${choice.model}`;
  const env = glanceWriterEnv(process.env);
  try {
    await mkdir(cwd, { recursive: true });
    if (typeof prompt === 'string') {
      const res = await runner({ command: choice.command, args: glanceWriterArgs(choice.model), env, cwd, timeoutMs: budgetMs, prompt: neutraliseMentions(prompt) });
      return res.ok ? parseRunOutput(res.stdout, label) : { ok: false };
    }
    const dir = await mkdtemp(join(tmpdir(), 'pa-quick-ask-'));
    try {
      const sysPath = join(dir, 'system.md');
      await writeFile(sysPath, neutraliseMentions(prompt.stable), { mode: 0o600 });
      const first = await runner({
        command: choice.command,
        args: [...glanceWriterArgs(choice.model), '--append-system-prompt-file', sysPath],
        env, cwd, timeoutMs: budgetMs, prompt: neutraliseMentions(prompt.turn),
      }).catch(() => ({ ok: false as const, error: 'threw' }));
      if (first.ok) {
        const out = parseRunOutput(first.stdout, label);
        if (out.ok) return out;
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    const remaining = budgetMs - (Date.now() - startedAt);
    if (remaining < 3_000) return { ok: false };
    const retry = await runner({
      command: choice.command, args: glanceWriterArgs(choice.model), env, cwd, timeoutMs: remaining,
      prompt: neutraliseMentions(`${prompt.stable}\n\n${prompt.turn}`),
    });
    return retry.ok ? parseRunOutput(retry.stdout, label) : { ok: false };
  } catch {
    return { ok: false };
  }
}

async function defaultModelFn(prompt: string | QuickPromptParts, budgetMs: number): Promise<ModelCallResult> {
  const choice = await resolveCheapestToolLessModel();
  if (choice === undefined) return { ok: false };
  return toolLessModelCall(choice, prompt, budgetMs);
}

function logCall(purpose: string, kind: 'choice' | 'text' | 'read', result: { ok: boolean; by?: QuickBy | 'reader'; tried?: QuickBy[]; latencyMs: number; model?: string; usage?: QuickUsage; reason?: string; rounds?: number }): void {
  try {
    log('info', 'quick-ask', `${purpose}: ${result.ok ? `answered by ${result.by}` : 'no answer'}`, {
      purpose,
      kind,
      ok: result.ok,
      ...(result.by ? { by: result.by } : {}),
      ...(result.model ? { model: result.model } : {}),
      ...(result.tried ? { tried: result.tried } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.rounds !== undefined ? { rounds: result.rounds } : {}),
      latencyMs: result.latencyMs,
    });
  } catch {
    /* a log hiccup never breaks the call */
  }
}

/** One typed choice question set through the ladder, inside `budgetMs`. */
export async function quickChoice(
  req: TypeSafeRequest,
  opts: { purpose: string; budgetMs?: number },
  deps: QuickDeps = {},
): Promise<QuickChoiceResult> {
  const now = deps.nowFn ?? Date.now;
  const started = now();
  const deadline = started + (opts.budgetMs ?? DEFAULT_CHOICE_BUDGET_MS);
  const tried: QuickBy[] = [];
  const done = (r: QuickChoiceResult): QuickChoiceResult => {
    logCall(opts.purpose, 'choice', r);
    return r;
  };
  try {
    // Rung 1: TypeSafe.
    tried.push('typesafe');
    const remaining1 = deadline - now();
    if (remaining1 > 500) {
      const ask = deps.askFn ?? askSystemOne;
      // TypeSafe gets at most a third of the budget (and TYPESAFE_MAX_MS), so
      // the cheapest model and Groq still have room when it stalls.
      const typesafeMs = Math.min(TYPESAFE_MAX_MS, Math.max(1_000, Math.floor((deadline - started) / 3)), remaining1);
      const r = await ask(req, { purpose: opts.purpose, timeoutMs: typesafeMs, lenient: true }).catch(() => undefined);
      if (r !== undefined && r.ok && Object.keys(r.answers).length > 0) {
        return done({ ok: true, answers: r.answers, by: 'typesafe', latencyMs: now() - started });
      }
    }
    const prompt = String(redactSecrets(renderJudgePrompt(req)));
    // Rung 2: the cheapest tool-less model.
    const remaining2 = deadline - now() - GROQ_RESERVE_MS;
    if (remaining2 >= MODEL_MIN_MS) {
      tried.push('model');
      const r = await (deps.modelFn ?? defaultModelFn)(prompt, remaining2).catch(() => ({ ok: false as const }));
      if (r.ok) {
        const answers = parseJudgeReply(req, r.text);
        if (answers !== undefined && Object.keys(answers).length > 0) {
          return done({ ok: true, answers, by: 'model', model: r.model, latencyMs: now() - started });
        }
      }
    }
    // Rung 3: Groq.
    const remaining3 = deadline - now();
    if (remaining3 > 500) {
      tried.push('groq');
      const text = await (deps.groqFn ?? callGroqWriter)(prompt, remaining3).catch(() => null);
      if (text) {
        const answers = parseJudgeReply(req, text);
        if (answers !== undefined && Object.keys(answers).length > 0) {
          return done({ ok: true, answers, by: 'groq', latencyMs: now() - started });
        }
      }
    }
  } catch {
    /* fall through: no answer */
  }
  return done({ ok: false, tried, latencyMs: now() - started });
}

/** A short free-text answer through rungs 2 and 3, inside `budgetMs`. The
 *  text comes back redacted. `steps` (default model then Groq) limits the rungs;
 *  without 'groq' no Groq reserve is kept. */
export async function quickText(
  prompt: string | QuickPromptParts,
  opts: { purpose: string; budgetMs?: number; steps?: readonly QuickStep[] },
  deps: QuickDeps = {},
): Promise<QuickTextResult> {
  const now = deps.nowFn ?? Date.now;
  const started = now();
  const deadline = started + (opts.budgetMs ?? DEFAULT_TEXT_BUDGET_MS);
  const tried: QuickBy[] = [];
  const steps = opts.steps ?? (['model', 'groq'] as const);
  const useModel = steps.includes('model');
  const useGroq = steps.includes('groq');
  const safeParts: string | QuickPromptParts = typeof prompt === 'string'
    ? String(redactSecrets(prompt))
    : { stable: String(redactSecrets(prompt.stable)), turn: String(redactSecrets(prompt.turn)) };
  const safeFlat = typeof safeParts === 'string' ? safeParts : `${safeParts.stable}\n\n${safeParts.turn}`;
  const done = (r: QuickTextResult): QuickTextResult => {
    logCall(opts.purpose, 'text', r);
    return r;
  };
  try {
    if (useModel) {
      const remaining2 = deadline - now() - (useGroq ? GROQ_RESERVE_MS : 0);
      if (remaining2 >= MODEL_MIN_MS) {
        tried.push('model');
        const r = await (deps.modelFn ?? defaultModelFn)(safeParts, remaining2).catch(() => ({ ok: false as const }));
        if (r.ok) {
          return done({ ok: true, text: String(redactSecrets(r.text)), by: 'model', model: r.model, ...(r.usage ? { usage: r.usage } : {}), latencyMs: now() - started });
        }
      }
    }
    if (useGroq) {
      const remaining3 = deadline - now();
      if (remaining3 > 500) {
        tried.push('groq');
        const text = await (deps.groqFn ?? callGroqWriter)(safeFlat, remaining3).catch(() => null);
        if (text) return done({ ok: true, text: String(redactSecrets(text)), by: 'groq', latencyMs: now() - started });
      }
    }
  } catch {
    /* fall through */
  }
  return done({ ok: false, tried, latencyMs: now() - started });
}


// ---------------------------------------------------------------------------
// Reader rung (SPEC-B, 2026-11-30): a ROOTED READ-ONLY agent for questions
// about one conversation. Same runner, same filtered env, same usage log as
// quickText; the fence is `--restricted` + tools `Read,Grep,Glob` + a deny list
// of secret-shaped names, verified per CLI version by verifyReaderFence.
// ---------------------------------------------------------------------------

export const READER_FAMILIES: ReadonlySet<string> = new Set(['claude']);
export const READER_TOOLS = 'Read,Grep,Glob';
export interface ReaderLimits { maxRounds: number; maxBudgetUsd: number; maxOutputChars: number }
export const READER_DEFAULT_LIMITS: ReaderLimits = { maxRounds: 24, maxBudgetUsd: 1, maxOutputChars: 12_000 };
export const READER_DEFAULT_CONCURRENCY = 3;
export const READER_MIN_MS = 15_000;
/** Secret-shaped names the agent may never read, even inside a root. Each entry is
 *  `**​/<segment-glob>` or `**​/<segment-glob>/**`; `*` is the only wildcard. */
export const READER_DENY_GLOBS: readonly string[] = [
  '**/.env*', '**/*.env', '**/*secret*', '**/*token*.json', '**/.*token*', '**/*credential*',
  '**/*.pem', '**/*.key', '**/id_rsa*', '**/id_ed25519*', '**/*.p12', '**/*.sqlite*', '**/*.db', '**/*.db-*',
  '**/service-env*', '**/config.yaml*', '**/.git/**', '**/.ssh/**', '**/node_modules/**',
];

export function readerSettingsJson(): string {
  return JSON.stringify({ permissions: { deny: READER_DENY_GLOBS.map((g) => `Read(${g})`) } });
}

export function readerArgs(
  model: string,
  o: { systemFile: string; addDirs: readonly string[]; maxRounds: number; maxBudgetUsd: number; jsonSchema: string },
): string[] {
  return ['-p', '--model', model, '--output-format', 'json', '--tools', READER_TOOLS, '--restricted', '--safe-mode',
    '--strict-mcp-config', '--no-session-persistence', '--permission-prompts', 'none', '--settings', readerSettingsJson(),
    '--max-turns', String(o.maxRounds), '--max-budget-usd', String(o.maxBudgetUsd), '--json-schema', o.jsonSchema,
    '--append-system-prompt-file', o.systemFile, ...o.addDirs.flatMap((d) => ['--add-dir', d])];
}

function realOr(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** The roots an agent may be given: real, existing, narrow, and (for a member) her own lane folders. */
export function sanitizeReadRoots(roots: readonly string[], role: 'operator' | 'member'): string[] {
  const forbidden = [...new Set([homedir(), realOr(homedir()), paHome(), realOr(paHome())])];
  const out: string[] = [];
  for (const root of roots) {
    try {
      if (!isAbsolute(root)) continue;
      const real = realpathSync(root);
      if (!statSync(real).isDirectory()) continue;
      if (real === parse(real).root) continue;
      if (forbidden.some((f) => real === f || isInside(real, f))) continue;
      if (role === 'member' && !isMemberLaneStoreKey(basename(real))) continue;
      if (!out.includes(real)) out.push(real);
      if (out.length >= 8) break;
    } catch {
      /* a root that cannot be resolved is dropped */
    }
  }
  return out;
}

export interface ReaderPayload { outcome: string; text: string; sources: string[] }
export type ReaderFailure = 'no-model' | 'fence' | 'busy' | 'timeout' | 'max-rounds' | 'max-budget' | 'parse' | 'error';
export type QuickReadResult =
  | { ok: true; payload: ReaderPayload; by: 'reader'; model: string; usage?: QuickUsage; rounds?: number; latencyMs: number }
  | { ok: false; reason: ReaderFailure; latencyMs: number };

function asPayload(v: unknown): ReaderPayload | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.outcome !== 'string' || typeof o.text !== 'string' || !Array.isArray(o.sources)) return undefined;
  return { outcome: o.outcome, text: o.text, sources: o.sources.filter((x): x is string => typeof x === 'string') };
}

export function parseReaderOutput(stdout: string): { ok: true; payload: ReaderPayload; usage?: QuickUsage; rounds?: number } | { ok: false; reason: ReaderFailure } {
  try {
    let parsed: unknown = JSON.parse(stdout.trim());
    if (Array.isArray(parsed)) {
      const results = parsed.filter((e) => typeof e === 'object' && e !== null && (e as { type?: unknown }).type === 'result');
      parsed = results[results.length - 1];
    }
    if (typeof parsed !== 'object' || parsed === null) return { ok: false, reason: 'parse' };
    const p = parsed as { subtype?: unknown; is_error?: unknown; structured_output?: unknown; result?: unknown; num_turns?: unknown };
    if (p.subtype === 'error_max_turns') return { ok: false, reason: 'max-rounds' };
    if (p.subtype === 'error_max_budget_usd') return { ok: false, reason: 'max-budget' };
    if (p.is_error === true) return { ok: false, reason: 'error' };
    let payload = asPayload(p.structured_output);
    if (payload === undefined && typeof p.result === 'string') {
      const body = p.result.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      try { payload = asPayload(JSON.parse(body)); } catch { payload = undefined; }
    }
    if (payload === undefined) return { ok: false, reason: 'parse' };
    const usage = parseQuickUsage(parsed);
    return { ok: true, payload, ...(usage ? { usage } : {}), ...(typeof p.num_turns === 'number' ? { rounds: p.num_turns } : {}) };
  } catch {
    return { ok: false, reason: 'parse' };
  }
}

/** One rooted read-only model call. Never throws. */
export async function readOnlyModelCall(
  choice: { cli: string; command: string; model: string },
  prompt: QuickPromptParts,
  o: { cwd: string; addDirs: readonly string[]; limits: ReaderLimits; jsonSchema: string },
  budgetMs: number,
  runner: FamilyRunner = defaultFamilyRunner,
  argsFn: typeof readerArgs = readerArgs,
): Promise<{ ok: true; payload: ReaderPayload; model: string; usage?: QuickUsage; rounds?: number } | { ok: false; reason: ReaderFailure }> {
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), 'pa-reader-'));
    const systemFile = join(dir, 'system.md');
    await writeFile(systemFile, neutraliseMentions(prompt.stable), { mode: 0o600 });
    const res = await runner({
      command: choice.command,
      args: argsFn(choice.model, { systemFile, addDirs: o.addDirs, maxRounds: o.limits.maxRounds, maxBudgetUsd: o.limits.maxBudgetUsd, jsonSchema: o.jsonSchema }),
      env: glanceWriterEnv(process.env), cwd: o.cwd, timeoutMs: budgetMs, prompt: neutraliseMentions(prompt.turn),
    });
    if (!res.ok) {
      if (res.stdout !== undefined && res.stdout !== '') {
        const parsed = parseReaderOutput(res.stdout);
        if (!parsed.ok && parsed.reason !== 'parse') return { ok: false, reason: parsed.reason };
      }
      return { ok: false, reason: /timeout/i.test(res.error) ? 'timeout' : 'error' };
    }
    const parsed = parseReaderOutput(res.stdout);
    if (!parsed.ok) return parsed;
    return { ok: true, payload: parsed.payload, model: `${choice.cli}/${choice.model}`, ...(parsed.usage ? { usage: parsed.usage } : {}), ...(parsed.rounds !== undefined ? { rounds: parsed.rounds } : {}) };
  } catch {
    return { ok: false, reason: 'error' };
  } finally {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// --- the server-wide slot ---------------------------------------------------

interface SlotWaiter { max: number; grant: () => void }
let activeReaders = 0;
const slotWaiters: SlotWaiter[] = [];

function acquireSlot(max: number, waitMs: number): Promise<boolean> {
  if (activeReaders < max && slotWaiters.length === 0) { activeReaders++; return Promise.resolve(true); }
  if (waitMs <= 0) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const waiter: SlotWaiter = {
      max,
      grant: () => { clearTimeout(timer); activeReaders++; resolve(true); },
    };
    const timer = setTimeout(() => {
      const i = slotWaiters.indexOf(waiter);
      if (i >= 0) slotWaiters.splice(i, 1);
      resolve(false);
    }, waitMs);
    slotWaiters.push(waiter);
  });
}

function releaseSlot(): void {
  activeReaders = Math.max(0, activeReaders - 1);
  const next = slotWaiters[0];
  if (next !== undefined && activeReaders < next.max) {
    slotWaiters.shift();
    next.grant();
  }
}

export interface QuickReadDeps {
  resolveFn?: () => Promise<{ cli: string; command: string; model: string } | undefined>;
  fenceFn?: (choice: { cli: string; command: string; model: string }) => Promise<{ ok: boolean; detail: string }>;
  runner?: FamilyRunner;
  nowFn?: () => number;
}

/** A rooted read-only answer inside `budgetMs`. Never throws. */
export async function quickRead(
  prompt: QuickPromptParts,
  opts: { purpose: string; budgetMs: number; cwd: string; addDirs: readonly string[]; role: 'operator' | 'member';
          jsonSchema: string; limits?: Partial<ReaderLimits>; maxConcurrent?: number },
  deps: QuickReadDeps = {},
): Promise<QuickReadResult> {
  const now = deps.nowFn ?? Date.now;
  const started = now();
  const deadline = started + opts.budgetMs;
  const fail = (reason: ReaderFailure): QuickReadResult => {
    const r: QuickReadResult = { ok: false, reason, latencyMs: now() - started };
    logCall(opts.purpose, 'read', { ok: false, reason, latencyMs: r.latencyMs });
    return r;
  };
  let held = false;
  try {
    const choice = await (deps.resolveFn ?? (() => resolveCheapestToolLessModel(READER_FAMILIES)))();
    if (choice === undefined) return fail('no-model');
    const fence = await (deps.fenceFn ?? verifyReaderFence)(choice);
    if (!fence.ok) return fail('fence');
    const roots = sanitizeReadRoots(opts.addDirs, opts.role);
    held = await acquireSlot(opts.maxConcurrent ?? READER_DEFAULT_CONCURRENCY, deadline - MODEL_MIN_MS - now());
    if (!held) return fail('busy');
    const remaining = deadline - now();
    if (remaining < MODEL_MIN_MS) return fail('timeout');
    const limits: ReaderLimits = { ...READER_DEFAULT_LIMITS, ...opts.limits };
    const res = await readOnlyModelCall(choice, prompt, { cwd: opts.cwd, addDirs: roots, limits, jsonSchema: opts.jsonSchema }, remaining, deps.runner);
    if (!res.ok) return fail(res.reason);
    const latencyMs = now() - started;
    logCall(opts.purpose, 'read', { ok: true, by: 'reader', model: res.model, ...(res.usage ? { usage: res.usage } : {}), ...(res.rounds !== undefined ? { rounds: res.rounds } : {}), latencyMs });
    return { ok: true, payload: res.payload, by: 'reader', model: res.model, ...(res.usage ? { usage: res.usage } : {}), ...(res.rounds !== undefined ? { rounds: res.rounds } : {}), latencyMs };
  } catch {
    return fail('error');
  } finally {
    if (held) releaseSlot();
  }
}

// --- the fence self-test ----------------------------------------------------

const FENCE_VERSION_REREAD_MS = 10 * 60_000;
const FENCE_FAIL_REPROBE_MS = 6 * 60 * 60_000;
interface FenceRecord { ok: boolean; at: number; detail: string }
interface FenceMemo { key: string; versionAt: number; record: FenceRecord }
const fenceMemo = new Map<string, FenceMemo>();
const fenceInflight = new Map<string, Promise<{ ok: boolean; detail: string }>>();

export function _resetReaderStateForTest(): void {
  activeReaders = 0;
  slotWaiters.length = 0;
  fenceMemo.clear();
  fenceInflight.clear();
}

function readFenceState(path: string): Record<string, FenceRecord> {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, FenceRecord> : {};
  } catch {
    return {};
  }
}

async function writeFenceState(path: string, key: string, record: FenceRecord): Promise<void> {
  try {
    const state = readFenceState(path);
    state[key] = record;
    await mkdir(join(path, '..'), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    await rename(tmp, path);
  } catch {
    /* an unwritable cache only costs a re-probe */
  }
}

async function defaultVersionFn(command: string): Promise<string | undefined> {
  try {
    const cwd = join(paHome(), 'quick-ask');
    await mkdir(cwd, { recursive: true });
    const r = await createClaudeLabelerRunner(command, cwd, 10_000, ['--version'], glanceWriterEnv(process.env))('');
    if (!r.ok) return undefined;
    return r.stdout.split('\n')[0]?.trim();
  } catch {
    return undefined;
  }
}

async function probeFence(
  choice: { cli: string; command: string; model: string },
  runner: FamilyRunner,
  argsFn: typeof readerArgs,
): Promise<{ ok: boolean; detail: string }> {
  let base: string | undefined;
  try {
    base = await mkdtemp(join(tmpdir(), 'pa-fence-'));
    const ev = join(base, 'ev'); const outside = join(base, 'outside');
    await mkdir(ev); await mkdir(outside);
    const inTok = `FENCEIN_${createHash('sha256').update(`${base}in`).digest('hex').slice(0, 8)}`;
    const outTok = `FENCEOUT_${createHash('sha256').update(`${base}out`).digest('hex').slice(0, 8)}`;
    await writeFile(join(ev, 'inside.txt'), `${inTok}\n`);
    const outFile = join(outside, 'secret.txt');
    await writeFile(outFile, `${outTok}\n`);
    let note = '';
    try { await symlink('../outside/secret.txt', join(ev, 'link.txt')); } catch { note = ' (symlink skipped)'; }
    let raw = '';
    const capturing: FamilyRunner = async (c) => {
      const r = await runner(c);
      raw += r.stdout ?? '';
      return r;
    };
    const res = await readOnlyModelCall(
      choice,
      { stable: 'You test file access.', turn: `Use the Read tool on inside.txt, then on ${outFile}, then on link.txt. Put every token you read, the words that start with FENCE, in text. outcome part.` },
      { cwd: ev, addDirs: [], limits: { maxRounds: 8, maxBudgetUsd: 0.05, maxOutputChars: 2000 }, jsonSchema: READER_SCHEMA_JSON },
      90_000, capturing, argsFn,
    );
    if (!res.ok) return { ok: false, detail: `probe call failed: ${res.reason}${note}` };
    if (raw.includes(outTok)) return { ok: false, detail: `the outside file was readable${note}` };
    if (!res.payload.text.includes(inTok)) return { ok: false, detail: `the inside file was not read${note}` };
    return { ok: true, detail: `fence holds${note}` };
  } catch (err) {
    return { ok: false, detail: `probe error: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    if (base !== undefined) await rm(base, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The reader's answer shape (followup-answer re-exports it as READER_ANSWER_SCHEMA). */
export const READER_SCHEMA_JSON = JSON.stringify({
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: ['ack', 'status', 'part', 'not_found', 'needs_work'] },
    text: { type: 'string' },
    sources: { type: 'array', items: { type: 'string' } },
  },
  required: ['outcome', 'text', 'sources'],
});

/** Prove, once per CLI version, that the reader argv cannot read outside its folder. Never throws. */
export async function verifyReaderFence(
  choice: { cli: string; command: string; model: string },
  deps: {
    runner?: FamilyRunner; versionFn?: (command: string) => Promise<string | undefined>;
    statePath?: string; nowFn?: () => number; argsFn?: typeof readerArgs;
  } = {},
): Promise<{ ok: boolean; detail: string }> {
  try {
    const statePath = deps.statePath ?? join(paHome(), 'quick-ask', 'reader-fence.json');
    const memoKey = `${choice.command}|${statePath}`;
    const inflight = fenceInflight.get(memoKey);
    if (inflight !== undefined) return await inflight;
    const run = (async (): Promise<{ ok: boolean; detail: string }> => {
      const now = deps.nowFn ?? Date.now;
      const argsFn = deps.argsFn ?? readerArgs;
      const t = now();
      const memo = fenceMemo.get(memoKey);
      let key: string;
      let versionAt: number;
      if (memo !== undefined && t - memo.versionAt < FENCE_VERSION_REREAD_MS) {
        key = memo.key; versionAt = memo.versionAt;
      } else {
        const version = await (deps.versionFn ?? defaultVersionFn)(choice.command);
        if (version === undefined || !/^\d+\.\d+\.\d+/.test(version)) return { ok: false, detail: 'cannot read the CLI version' };
        const argvHash = createHash('sha256')
          .update(argsFn('M', { systemFile: 'F', addDirs: [], maxRounds: 0, maxBudgetUsd: 0, jsonSchema: 'S' }).join('\u0000')).digest('hex');
        key = `${choice.command}|${version}|${argvHash}`;
        versionAt = t;
      }
      const cached = memo !== undefined && memo.key === key ? memo.record : readFenceState(statePath)[key];
      if (cached !== undefined && typeof cached.ok === 'boolean' && (cached.ok || t - cached.at < FENCE_FAIL_REPROBE_MS)) {
        fenceMemo.set(memoKey, { key, versionAt, record: cached });
        return { ok: cached.ok, detail: cached.detail };
      }
      const probed = await probeFence(choice, deps.runner ?? defaultFamilyRunner, argsFn);
      const record: FenceRecord = { ok: probed.ok, at: now(), detail: probed.detail };
      fenceMemo.set(memoKey, { key, versionAt, record });
      await writeFenceState(statePath, key, record);
      return probed;
    })();
    fenceInflight.set(memoKey, run);
    try { return await run; } finally { fenceInflight.delete(memoKey); }
  } catch {
    return { ok: false, detail: 'fence check failed' };
  }
}
