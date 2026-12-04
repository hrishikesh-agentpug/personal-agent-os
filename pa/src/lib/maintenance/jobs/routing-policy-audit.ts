/**
 * routing-policy-audit — the nightly check on yesterday's routing decisions
 * (routing-policy-as-prose WP-RP15, SPEC §2.14 row 2 + §4.18 Edit 2).
 *
 * Once a night, in the small hours, the audit asks `auditDecisions` one question
 * about the last 24 h of `model-router-shadow.jsonl`: did anything break a rule
 * the operator wrote, and did any assistant run into a wall the router should
 * have seen coming?
 *
 * Five steps, and the order is the contract:
 *   1. `policy.enabled !== true` → `{touched: 0, detail: {skipped: 'disabled'}}`
 *   2. no PT2 (nothing has been compiled yet) → `{skipped: 'no-compiled-artifact'}`
 *   3. read the window's shadow lines, the `getCooldownStatus()` snapshot and the
 *      merged profiles, and reduce them
 *   4. ≥ 1 violation OR ≥ 1 quota wall → ONE `violation` card (T5; a TB9 line per
 *      broken rule, a TB10 line per wall, the contradictions appended because a
 *      card is already open). A quiet night opens NOTHING.
 *   5. `state.lastAuditAt` stamped, and the card's `assertionIds` stored on the PT3
 *      row so the decide funnel can later Mute them.
 *
 * Two deliberate non-behaviours, both from §4.18:
 *   - PROFILE CONTRADICTIONS NEVER OPEN A CARD ALONE. They are a fit mismatch, not
 *     a broken rule; they ride the job detail always, and a card body only when a
 *     card was opening anyway.
 *   - NO DEDUPLICATION KEY. The drift card is keyed by `targetsHash` because a
 *     compile can be re-asked; this job runs once a day by construction, so a
 *     second card the next night is the intended behaviour, not a repeat.
 *
 * LOCK SCOPE (§2.2 LK1, binding — the same rule RP14's cycle job runs under): an
 * LK1 section wraps ONLY the PT3 read-modify-write. Card opening runs BEFORE the
 * section, because `withTopicRegistryLock` refuses a nested section on a different
 * target and the card transport may reach the topic registry's own lock.
 *
 * NOT registered here: `MAINTENANCE_JOBS` is WP-RP18's file (RP-C21). This module
 * exports the job; WP-RP18 adds the entry, the `jobs/index.ts` re-export and the
 * count/doc lines together.
 */

import { readFile } from 'fs/promises';
import { join } from 'path';
import { parseConfigTextCapturingWarnings } from '../../../config.js';
import { toIST } from '../../../ist.js';
import { paHome } from '../../../paths.js';
import type { PaConfig } from '../../../types.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';
import {
  openDecisionCard,
  type OpenDecisionCardInput,
  type OpenDecisionCardResult,
} from '../../decision-card.js';
import { deliverOperatorOutput } from '../../operator-output.js';
import { getCooldownStatus } from '../../../rate-limits.js';
import { auditDecisions, type AuditCooldowns, type AuditReport } from '../../model-router/policy/audit.js';
import type { CompiledArtifact } from '../../model-router/policy/artifact.js';
import { readCompiledArtifact } from '../../model-router/policy/compile.js';
import { mergeProfiles, readProfileStore, shippedOnlyProfiles, type MergedProfiles } from '../../model-router/profiles.js';
import { readModelCatalogFile } from '../../model-catalog.js';
import {
  mutatePolicyState,
  newViolationId,
  readPolicyState,
  withPolicyLock,
  type PolicyCard,
} from '../../model-router/policy/store.js';
import type { ShadowRecord } from '../../model-router/shadow.js';
import { ASK_PROMPT, KIND_CHOICES, T5, T_CLI, TB9, TB10 } from '../../model-router/policy/text.js';

const HOUR_MS = 3_600_000;
/** §2.14 row 2: the audit reads the last 24 h. A knob is not specified, and an
 *  audit window that silently follows the cadence is not an audit window. */
export const AUDIT_WINDOW_MS = 24 * HOUR_MS;
const SKILL = 'routing-policy';
const MAX_CARDS = 100;

// ---------------------------------------------------------------------------
// The declared job (§2.14 row 2)
// ---------------------------------------------------------------------------

export const routingPolicyAuditJob: MaintenanceJob = {
  name: 'routing-policy-audit',
  host: 'pa',
  everyMs: 24 * HOUR_MS,
  description:
    "Routing policy audit: once a night, check the last day of routing decisions against the operator's own rules and report the first breaks, one card.",
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  runWhen: 'idle',
  dueAtClock: '04:30',
  deadlineClock: '09:00',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runPolicyAudit(ctx, {});
  },
};

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface AuditDeps {
  /** The parsed live config. */
  loadConfig?: () => Promise<PaConfig>;
  /** PT2 — the compiled assertions to judge against, or `null`. */
  readCompiled?: () => Promise<CompiledArtifact | null>;
  /** The window's shadow lines. The default reads the router's own JSONL file. */
  readShadowLines?: (sinceMs: number) => Promise<ShadowRecord[]>;
  /** The rate-limit snapshot (RP-C18 reads a SNAPSHOT, F20). */
  cooldowns?: () => Promise<AuditCooldowns>;
  /** The merged profiles the contradiction reading needs. */
  profiles?: () => MergedProfiles | Promise<MergedProfiles>;
  /** The reduction itself, for the can-fail proofs. */
  audit?: typeof auditDecisions;
  /** The card transport + the §2.8 fallback door. */
  openCard?: typeof openDecisionCard;
  deliver?: typeof deliverOperatorOutput;
  /** PT3. `mutateState` is always reached through `withLock`. */
  readState?: typeof readPolicyState;
  mutateState?: typeof mutatePolicyState;
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** The clock. §1 F23: no `Date.now()` in new code — time comes from `ctx`. */
  clock?: () => number;
  /** The audit window. Defaults to §2.14's 24 h. */
  windowMs?: number;
}

interface Resolved {
  loadConfig: () => Promise<PaConfig>;
  readCompiled: () => Promise<CompiledArtifact | null>;
  readShadowLines: (sinceMs: number) => Promise<ShadowRecord[]>;
  cooldowns: () => Promise<AuditCooldowns>;
  profiles: () => Promise<MergedProfiles>;
  audit: typeof auditDecisions;
  openCard: typeof openDecisionCard;
  deliver: typeof deliverOperatorOutput;
  readState: typeof readPolicyState;
  mutateState: typeof mutatePolicyState;
  withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  nowMs: () => number;
  windowMs: number;
}

function configPath(): string {
  return join(paHome(), 'config.yaml');
}

async function readConfigRawDefault(): Promise<string> {
  return readFile(configPath(), 'utf8');
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The router's own shadow file — resolved through the config's `shadow_path` when
 * it carries one, so the audit reads wherever the router actually writes instead
 * of a second guess at the location.
 *
 * Read-only and total: a missing file, an unreadable line and a line without a
 * readable `at` are all skipped, so an install that has never routed a turn audits
 * as a quiet night rather than failing. The window pre-filter here is a cheap
 * bound on the parse; `auditDecisions` re-checks the window itself.
 */
async function readShadowLinesDefault(sinceMs: number, cfg: PaConfig): Promise<ShadowRecord[]> {
  const path = cfg?.model_router?.shadow_path ?? join(paHome(), 'model-router-shadow.jsonl');
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return [];
  }
  const out: ShadowRecord[] = [];
  for (const lineText of raw.split('\n')) {
    const trimmed = lineText.trim();
    if (trimmed === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;
    const atMs = Date.parse(typeof parsed.at === 'string' ? parsed.at : '');
    if (!Number.isFinite(atMs) || atMs < sinceMs) continue;
    out.push(parsed as unknown as ShadowRecord);
  }
  return out;
}

/** PT8 merged against the SAME clock the audit reads — §1 F23: no `Date.now()` in
 *  new code, so a test's literal `nowMs` reaches the age arithmetic too. */
async function profilesDefault(nowMs: number): Promise<MergedProfiles> {
  return mergeProfiles(await readProfileStore(), nowMs, { catalog: readModelCatalogFile() });
}

function resolveDeps(ctx: MaintenanceJobContext, deps: AuditDeps, cfg: PaConfig): Resolved {
  const nowMs = deps.clock ?? (() => ctx.now);
  return {
    loadConfig:
      deps.loadConfig ??
      (async () => parseConfigTextCapturingWarnings(await readConfigRawDefault(), configPath()).config),
    readCompiled: deps.readCompiled ?? readCompiledArtifact,
    readShadowLines:
      deps.readShadowLines ?? (async (sinceMs: number) => readShadowLinesDefault(sinceMs, cfg)),
    cooldowns: deps.cooldowns ?? (async () => (await getCooldownStatus()) as unknown as AuditCooldowns),
    profiles: async () => (deps.profiles ? deps.profiles() : profilesDefault(nowMs())),
    audit: deps.audit ?? auditDecisions,
    openCard: deps.openCard ?? openDecisionCard,
    deliver: deps.deliver ?? deliverOperatorOutput,
    readState: deps.readState ?? readPolicyState,
    mutateState: deps.mutateState ?? mutatePolicyState,
    withLock: deps.withLock ?? withPolicyLock,
    nowMs,
    windowMs: deps.windowMs ?? AUDIT_WINDOW_MS,
  };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** §2.2's `homeTopic` for a policy card. Resolved per call, never at import. */
function homeTopic(): string {
  return process.env.PA_ROUTING_POLICY_TOPIC ?? '0_0';
}

/** `HH:MM` in the operator's timezone — TB9's third placeholder. The shadow line
 *  is stamped in UTC; the operator reads their own clock. */
function istHm(iso: string): string {
  const d = toIST(new Date(iso));
  if (Number.isNaN(d.getTime())) return '--:--';
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function tb9(text: string, count: number, firstAt: string): string {
  return TB9.replace('<assertion text>', text).replace('<N>', String(count)).replace('<HH:MM>', istHm(firstAt));
}

function tb10(worker: string): string {
  return TB10.replace('<worker>', worker);
}

/** The contradiction line. Its wording is this module's own — §2.8 pins TB9 and
 *  TB10, not this — so it stays in the same plain voice: no ids, no YAML. */
function contradictionLine(worker: string, tier: string, count: number): string {
  return `- ${worker} was picked for ${tier} asks it fits less well than another option (${count} time(s)).`;
}

function appendCard(state: { cards: PolicyCard[] }, card: PolicyCard): void {
  state.cards.push(card);
  if (state.cards.length > MAX_CARDS) state.cards = state.cards.slice(state.cards.length - MAX_CARDS);
}

/** One card, or the §2.8 fallback when the transport refuses. Both carry the same
 *  title and body; the fallback adds the CLI line, the only place a command
 *  appears in operator text. */
async function openOrDeliver(
  D: Resolved,
  input: Omit<OpenDecisionCardInput, 'skill' | 'homeTopic'>,
): Promise<OpenDecisionCardResult> {
  const full: OpenDecisionCardInput = { ...input, skill: SKILL, homeTopic: homeTopic() };
  let result: OpenDecisionCardResult;
  try {
    result = await D.openCard(full);
  } catch (err) {
    result = { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (result.ok) return result;
  try {
    await D.deliver({ subject: full.title, body: `${full.body}\n\n${T_CLI}` });
  } catch {
    // Nothing further can be done; the findings themselves are in the job detail.
  }
  return result;
}

/** The card body: one TB9 line per broken rule, one TB10 line per wall, then the
 *  contradictions — which ride along because a card is already open. */
function buildAuditBody(report: AuditReport): string {
  const lines: string[] = [
    ...report.violations.map((v) => tb9(v.text, v.count, v.firstAt)),
    ...report.quotaWalls.map((w) => tb10(w.worker)),
    ...report.profileContradictions.map((c) => contradictionLine(c.worker, String(c.tier), c.count)),
  ];
  return lines.join('\n');
}

/** The one line the ledger's task request carries — ids only, never the whole
 *  body, and never an operator-facing sentence the card already says better. */
function requestTextFor(report: AuditReport): string {
  const ids = report.violations.map((v) => v.assertionId);
  if (ids.length > 0) return `Routing policy check found a problem: ${ids.join(', ')}.`;
  const workers = report.quotaWalls.map((w) => w.worker);
  return `Routing policy check found a problem: ran out of allowance on ${workers.join(', ')}.`;
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

export async function runPolicyAudit(
  ctx: MaintenanceJobContext,
  deps: AuditDeps = {},
): Promise<MaintenanceJobResult> {
  const nowMs = deps.clock ?? (() => ctx.now);
  const windowMs = deps.windowMs ?? AUDIT_WINDOW_MS;

  // --- step 1: the knob ----------------------------------------------------
  let cfg: PaConfig;
  try {
    cfg = await (deps.loadConfig ?? (async () => parseConfigTextCapturingWarnings(await readConfigRawDefault(), configPath()).config))();
  } catch (err) {
    return { touched: 0, detail: { skipped: 'config-unreadable', error: (err as Error).message } };
  }
  if (cfg?.model_router?.policy?.enabled !== true) {
    return { touched: 0, detail: { skipped: 'disabled' } };
  }

  // --- step 2: something to judge against ----------------------------------
  const D = resolveDeps(ctx, deps, cfg);
  const compiled = await D.readCompiled();
  if (compiled === null || compiled === undefined) {
    return { touched: 0, detail: { skipped: 'no-compiled-artifact' } };
  }

  // --- step 3: the three reads ---------------------------------------------
  const [lines, cooldowns, profiles] = await Promise.all([
    D.readShadowLines(nowMs() - windowMs).catch(() => [] as ShadowRecord[]),
    D.cooldowns().catch(() => ({}) as AuditCooldowns),
    D.profiles().catch(() => shippedOnlyProfiles()),
  ]);
  const state = await D.readState();
  const report = await D.audit({
    shadowLines: lines,
    cooldowns,
    compiled,
    cfg,
    profiles,
    mutes: state.mutes,
    nowMs: nowMs(),
    windowMs,
  });

  // --- step 4: ONE card, only when something broke --------------------------
  const found = report.violations.length > 0 || report.quotaWalls.length > 0;
  const openedAt = new Date(nowMs()).toISOString();
  let opened: OpenDecisionCardResult | null = null;
  if (found) {
    const key = newViolationId();
    const assertionIds = report.violations.map((v) => v.assertionId);
    opened = await openOrDeliver(D, {
      title: T5,
      short: T5,
      body: buildAuditBody(report),
      ask: { prompt: ASK_PROMPT, options: [...KIND_CHOICES.violation] },
      requestText: requestTextFor(report),
    });
    // --- step 5: PT3, inside LK1 and nothing else --------------------------
    await D.withLock(async () => {
      await D.mutateState((s) => {
        s.lastAuditAt = openedAt;
        if (opened?.ok === true && opened.requestId !== undefined && opened.taskId !== undefined) {
          appendCard(s, {
            kind: 'violation',
            key,
            requestId: opened.requestId,
            taskId: opened.taskId,
            tenantId: opened.tenantId ?? null,
            conversationId: opened.conversationId ?? null,
            openedAt,
            status: 'pending',
            assertionIds,
          });
        }
      });
    });
  } else {
    // A quiet night still records that it ran, so a silent night is never a
    // missed one.
    await D.withLock(async () => {
      await D.mutateState((s) => {
        s.lastAuditAt = openedAt;
      });
    });
  }

  return {
    touched: found ? 1 : 0,
    detail: {
      windowMs,
      decisions: report.counts.decisions,
      freshResolves: report.counts.freshResolves,
      rung2: report.counts.rung2,
      failOpen: report.counts.failOpen,
      floor: report.counts.floor,
      unknownHeadroom: report.counts.unknownHeadroom,
      violations: report.violations.map((v) => ({ assertionId: v.assertionId, count: v.count, firstAt: v.firstAt })),
      quotaWalls: report.quotaWalls.map((w) => ({ worker: w.worker, at: w.at })),
      profileContradictions: report.profileContradictions,
      ...(opened === null ? {} : { card: opened.ok ? 'opened' : 'delivery-fallback', ...(opened.ok ? {} : { reason: opened.reason }) }),
      lastAuditAt: openedAt,
    },
  };
}
