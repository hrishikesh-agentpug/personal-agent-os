/**
 * `pa route-filing` — unified routing brain phase C (machine filings). A
 * HOMELESS skill deliverable (task_complete.py --create with no
 * --origin-task, no title-embedded vi- id and no --home-topic) asks the
 * routing brain where it belongs, once, before the card is written. The
 * python writer calls this command and realizes the answer itself (the
 * ledger's sanctioned writer stays task_complete.py). Contract: phase-C spec
 * §2.7 — exactly one JSON line on stdout, exit 0; usage errors exit 2.
 *
 * A born-done card has no worker dispatch, so the answer that matters is the
 * placement: place (a new conversation inside an area), bucket (a new-area
 * proposal: the area_proposed event is written here unless --dry-run) or none.
 * A split realizes its FIRST part. A conversation target NEVER resolves: per
 * the operator ruling of 2026-10-21, a machine-made card never joins an
 * existing conversation — the routing brain's `join` is evidence only (it
 * stays in the shadow journal).
 */
import { readFileSync } from 'node:fs';
import { loadConfig } from '../config.js';
import type { PaConfig } from '../types.js';
import { readTopicRegistry, registryRowOwner } from '../lib/topic-registry.js';
import { readVoiceInboxRoutingFileConfig } from '../lib/voice-inbox-routing-config.js';
import { voiceInboxPlacementCandidates, voiceInboxTenantRole, voiceInboxLedgerPath } from '../lib/voice-inbox-ledger.js';
import { routeWorkItem } from '../lib/model-router/brain.js';
import type { BrainDeps, WorkItem } from '../lib/model-router/brain.js';
import { buildAreaCandidates, conversationCandidatesFromLedger } from '../lib/model-router/brain-placement.js';
import type { ClassifiedUnionPlacement } from '../lib/model-router/needs-classifier.js';
import { recordAreaProposal } from '../lib/voice-inbox-typed-route-action.js';
import { runQuietStdout } from './verify-install.js';

export interface RouteFilingPayload {
  title: string;
  short: string;
  skill: string;
  /** Account-isolation C21b (WP-18, 2026-11-26): the tenant the caller
   *  resolved BEFORE the ask (task_complete.py sends it). Non-empty string;
   *  the CLI command drops any other value. A member tenant is refused
   *  outright; an operator tenant scopes the ledger reads. */
  tenantId?: string;
}

export type FilingPlacement =
  | { kind: 'place'; areaKey: string }
  | { kind: 'bucket' }
  | { kind: 'none' };

export interface RouteFilingResult {
  ok: true;
  rung: 1 | 2 | 3;
  placement: FilingPlacement;
  reason?: string;
}

export interface RouteFilingDeps {
  loadConfigFn?: () => Promise<PaConfig>;
  readFileConfigFn?: typeof readVoiceInboxRoutingFileConfig;
  readRegistryFn?: () => ReturnType<typeof readTopicRegistry>;
  placementCandidatesFn?: typeof voiceInboxPlacementCandidates;
  routeWorkItemFn?: typeof routeWorkItem;
  brainDeps?: BrainDeps;
  recordAreaProposalFn?: typeof recordAreaProposal;
  nowFn?: () => Date;
}

/** The union answer → a born-done card's placement (phase-C spec C-D12, C-D19).
 *  A conversation target intentionally never resolves (operator ruling
 *  2026-10-21: machine deliverables never join an existing conversation). */
export function resolveFilingPlacement(
  union: ClassifiedUnionPlacement | undefined,
  ctx: { conversationIds: ReadonlySet<string>; areaKeys: ReadonlySet<string> },
): FilingPlacement {
  if (!union || union.absentChoice || union.invalidTarget) return { kind: 'none' };
  const part = (t: string | undefined): FilingPlacement => {
    if (t === undefined) return { kind: 'none' };
    if (t === 'new_area') return { kind: 'bucket' };
    if (ctx.areaKeys.has(t)) return { kind: 'place', areaKey: t };
    return { kind: 'none' };
  };
  switch (union.choice) {
    case 'join':
      return { kind: 'none' };
    case 'place': {
      const t = union.targets[0];
      return t !== undefined && ctx.areaKeys.has(t) ? { kind: 'place', areaKey: t } : { kind: 'none' };
    }
    case 'new_area':
      return { kind: 'bucket' };
    case 'split2':
    case 'split3':
      return part(union.targets[0]);
    default:
      return { kind: 'none' };
  }
}

/** One brain ask for one homeless filing. Never throws. */
export async function runRouteFiling(
  payload: RouteFilingPayload,
  opts: { dryRun: boolean; noJudge: boolean },
  deps: RouteFilingDeps = {},
): Promise<RouteFilingResult> {
  // Account-isolation C21b (WP-18, 2026-11-26): a member tenant's filing is
  // refused BEFORE anything loads — no config read, no registry read, no
  // ledger read, no brain ask. The role comes from the path-based fail-closed
  // reader (route-filing holds no ledger handle). A direct CLI call that
  // carries no tenantId but runs in a member worker's env
  // (PA_WORKER_TENANT_ROLE=member) is refused the same way.
  if (payload.tenantId !== undefined) {
    const role = voiceInboxTenantRole(voiceInboxLedgerPath(), payload.tenantId);
    if (role !== 'operator') {
      return { ok: true, rung: 3, placement: { kind: 'none' }, reason: 'member-tenant' };
    }
  } else if (process.env.PA_WORKER_TENANT_ROLE === 'member') {
    return { ok: true, rung: 3, placement: { kind: 'none' }, reason: 'member-tenant' };
  }
  let config: PaConfig;
  try {
    config = await (deps.loadConfigFn ?? loadConfig)();
  } catch {
    return { ok: true, rung: 3, placement: { kind: 'none' }, reason: 'config-unavailable' };
  }
  const mr = config.model_router;
  if (!mr || !mr.table || mr.table.length === 0) {
    return { ok: true, rung: 3, placement: { kind: 'none' }, reason: 'brain-not-configured' };
  }
  const fileConfig = (deps.readFileConfigFn ?? readVoiceInboxRoutingFileConfig)();
  const registry = (deps.readRegistryFn ?? (() => readTopicRegistry()))();
  const cap = mr.placement?.candidate_cap ?? 25;
  let rows: ReturnType<typeof voiceInboxPlacementCandidates>;
  if (payload.tenantId !== undefined) {
    // Present + operator (by the check above): the tenant-scoped read.
    rows = (deps.placementCandidatesFn ?? voiceInboxPlacementCandidates)(cap, undefined, payload.tenantId);
  } else if (deps.placementCandidatesFn) {
    // The injected seam (tests) keeps its legacy (cap, currentConversationId) call.
    rows = deps.placementCandidatesFn(cap, undefined);
  } else {
    // S9 (WP-18): a filing with no tenant NEVER takes the unscoped all-tenant
    // ledger read — the ask runs with no conversation candidates until the
    // caller resolves its tenant (task_complete.py, WP-9/W3).
    rows = [];
  }
  const conversations = conversationCandidatesFromLedger(rows);
  // Areas stay operator-shaped for every filing: member-owned registry rows
  // (WP-7 §3.9.2, tenant set) are dropped before the candidate builder.
  const areas = buildAreaCandidates(registry.filter((e) => registryRowOwner(e) === null), {
    originChannel: 'pwa',
    excludeKeys: fileConfig.inboxTopic ? [fileConfig.inboxTopic] : [],
  });
  const text = `${payload.title}\n\n${payload.short}`.trim();
  const topicKey = `filing:${payload.skill}`;
  const item: WorkItem = {
    id: topicKey,
    kind: 'filing',
    origin: { channel: 'pwa' },
    text,
    textSource: 'turn-text',
    askPlacement: true,
    hasOrigin: false,
    candidates: { conversations, areas },
    store: 'voice-inbox',
    topicKey,
    threadId: '0',
    conversationKey: topicKey,
    baselineWorker: config.workers.find((w) => w.manual_only !== true)?.name ?? 'none',
    now: (deps.nowFn ?? (() => new Date()))(),
    ladderMode: opts.noJudge ? 'no-judge' : 'full',
  };
  const decision = await (deps.routeWorkItemFn ?? routeWorkItem)(
    item,
    { model_router: mr, ...(config.cost_tier ? { cost_tier: config.cost_tier } : {}), workers: config.workers },
    deps.brainDeps ?? {},
  );
  if (!decision) return { ok: true, rung: 3, placement: { kind: 'none' }, reason: 'brain-unavailable' };
  const placement = resolveFilingPlacement(decision.union, {
    conversationIds: new Set(conversations.map((c) => c.id)),
    areaKeys: new Set(areas.map((a) => a.id)),
  });
  if (placement.kind === 'bucket' && !opts.dryRun) {
    await (deps.recordAreaProposalFn ?? recordAreaProposal)(topicKey, text, registry, config, {});
  }
  return {
    ok: true,
    rung: decision.rung,
    placement,
    ...(placement.kind === 'none' ? { reason: 'no-placement' } : {}),
  };
}

const USAGE_REQUIRED = 'route-filing: --payload-file <path> is required';
const USAGE_PAYLOAD =
  'route-filing: the payload needs a non-empty "title" string, a "short" string and a "skill" string';

/** `pa route-filing --payload-file <path> [--dry-run] [--no-judge]` → the exit code. */
export async function routeFilingCommand(args: string[], deps: RouteFilingDeps = {}): Promise<number> {
  const at = args.indexOf('--payload-file');
  const path = at >= 0 ? args[at + 1] : undefined;
  if (!path || path.startsWith('--')) {
    console.error(USAGE_REQUIRED);
    return 2;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    console.error(`route-filing: cannot read the payload file: ${(err as Error).message}`);
    return 2;
  }
  const p = raw as Partial<RouteFilingPayload> | null;
  if (
    !p || typeof p !== 'object' || typeof p.title !== 'string' || !p.title.trim()
    || typeof p.short !== 'string' || typeof p.skill !== 'string'
  ) {
    console.error(USAGE_PAYLOAD);
    return 2;
  }
  let result: RouteFilingResult;
  try {
    // pa's log() prints info lines to STDOUT; the contract is ONE JSON line,
    // so everything the ask prints goes to stderr while it runs.
    result = await runQuietStdout(() =>
      runRouteFiling(
        {
          title: p.title as string,
          short: p.short as string,
          skill: p.skill as string,
          // C21b (WP-18): forward the caller's tenant — only a non-empty
          // string; any other value means absent.
          ...(typeof p.tenantId === 'string' && p.tenantId !== '' ? { tenantId: p.tenantId } : {}),
        },
        { dryRun: args.includes('--dry-run'), noJudge: args.includes('--no-judge') },
        deps,
      ),
    );
  } catch {
    result = { ok: true, rung: 3, placement: { kind: 'none' }, reason: 'error' };
  }
  console.log(JSON.stringify(result));
  return 0;
}
