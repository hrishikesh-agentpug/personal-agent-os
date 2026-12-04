/**
 * `pa routing-policy` — the operator's terminal surface for the routing policy
 * (WP-RP17, SPEC §2.13, §4.20).
 *
 * One command, one funnel: every decision verb (`keep|undo|apply|discard|
 * recompile|mute`) reaches the state through `decideRoutingPolicy`, never
 * through a second implementation of what a card press does. `undo --force`
 * is the card's "Undo anyway"; `undo --force-snapshot` is the CLI-only
 * emergency restore of PT6, injected through `decideRoutingPolicy`'s own
 * `undo` dep so even that path stays inside the funnel.
 *
 * `append`/`replace` write ONLY the operator's own words (RP-C4): the ledger
 * row for `--task`, the newest recent line of the conversation archive for
 * `--topic`, stdin for `--stdin`. A worker can trigger the command but never
 * supplies the text.
 *
 * Exit codes are §2.13's contract: 0 ok, 1 refused/failed (exactly one plain
 * line on stderr), 2 usage (the pinned usage text on stderr). stdout carries
 * results only, so `--json` on any verb parses even when the run failed.
 *
 * Every effect is injectable, which is what the WP's tests drive: the ledger
 * read, the archive text, the cycle tick, the decide funnel, the grid, the
 * quota store and the clock.
 */

import { readFile } from 'fs/promises';
import { readdir } from 'fs/promises';
import { join } from 'path';
import { parseConfigTextCapturingWarnings } from '../config.js';
import { configPath, paHome } from '../paths.js';
import type { ModelRouterPolicyConfig, PaConfig } from '../types.js';
import {
  classifiableRequestText,
  voiceInboxTaskRequests,
  type VoiceInboxTaskRequest,
} from '../lib/voice-inbox-ledger.js';
import { runPolicyCycle } from '../lib/maintenance/jobs/routing-policy-cycle.js';
import type { MaintenanceJobResult } from '../lib/maintenance/types.js';
import { decideRoutingPolicy } from '../lib/model-router/policy/decide.js';
import type { DecideDeps, DecideInput, DecisionOutcome } from '../lib/model-router/policy/decide.js';
import { undoApply } from '../lib/model-router/policy/apply.js';
import { appendPolicyText, readPolicyFile, replacePolicyText, TB4, TB5, type PolicyFile } from '../lib/model-router/policy/text.js';
import { mutatePolicyState, readApplyRecord, readPolicyState, withPolicyLock, appliesDir } from '../lib/model-router/policy/store.js';
import { narrowAssertions, readCompiledArtifact } from '../lib/model-router/policy/compile.js';
import { targetsHash } from '../lib/model-router/policy/artifact.js';
import { runPolicyGrid } from '../lib/model-router/policy/simulate.js';
import { shippedOnlyProfiles, type MergedProfiles } from '../lib/model-router/profiles.js';
import { computeHeadroom, readQuotaStates, type QuotaStateFile } from '../lib/model-router/quota-headroom.js';

// ---------------------------------------------------------------------------
// §2.13 — the pinned usage text
// ---------------------------------------------------------------------------

export const ROUTING_POLICY_USAGE = [
  'Usage: pa routing-policy show',
  '       pa routing-policy status [--json]',
  '       pa routing-policy append (--task <vi-id> | --topic <chatId>_<threadId> | --stdin)',
  '       pa routing-policy replace (--task <vi-id> | --topic <chatId>_<threadId> | --stdin)',
  '       pa routing-policy compile',
  '       pa routing-policy check [--json]',
  '       pa routing-policy keep|undo|apply|discard <ra-id> [--force] [--force-snapshot]',
  '       pa routing-policy recompile',
  '       pa routing-policy mute <assertion-id>',
].join('\n');

/** §2.13: an operator's words in a conversation stop counting after this. */
export const TOPIC_WORDS_MAX_AGE_MS = 30 * 60_000;

/** §2.13's one pinned refusal line for `--topic`. */
export const NO_RECENT_WORDS = 'no recent operator words in that conversation';

/** §2.14's cycle cadence — what `compile` ticks at. */
const CYCLE_EVERY_MS = 5 * 60_000;

/** `status` prints at most this many recent applies (§4.20 Edit 1). */
const RECENT_APPLIES_MAX = 5;

const TOPIC_KEY_RE = /^(-?\d+)_(\d+)$/;

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface RoutingPolicyCommandDeps {
  print?: (line: string) => void;
  printErr?: (line: string) => void;
  /** Wall clock. Fixture time only ever arrives through this. */
  clock?: () => number;
  loadConfig?: () => Promise<PaConfig>;
  /** `--task`: the ledger read seam. */
  readTaskRequests?: (ids: readonly string[]) => Map<string, VoiceInboxTaskRequest>;
  /** `--topic`: the archive read seam. Unreadable text reads as empty. */
  readArchiveText?: (path: string) => Promise<string>;
  archivePath?: () => string;
  readStdin?: () => Promise<string>;
  /** The ONE decision funnel. */
  decide?: (input: DecideInput, deps?: DecideDeps) => Promise<DecisionOutcome>;
  undo?: typeof undoApply;
  /** `compile`: the in-process cycle tick. */
  runCycle?: (ctx: { now: number; everyMs: number }) => Promise<MaintenanceJobResult>;
  grid?: typeof runPolicyGrid;
  readArtifact?: typeof readCompiledArtifact;
  readPolicy?: (path: string) => Promise<PolicyFile>;
  profiles?: () => Promise<MergedProfiles>;
  readQuotaStates?: () => Promise<Record<string, QuotaStateFile>>;
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function routingPolicyCommand(args: string[], deps: RoutingPolicyCommandDeps = {}): Promise<number> {
  const print = deps.print ?? ((line: string) => console.log(line));
  const printErr = deps.printErr ?? ((line: string) => console.error(line));
  const verb = args[0];
  const rest = args.slice(1);

  if (verb === undefined) return usage(printErr);
  switch (verb) {
    case 'show':
      return showVerb(rest, deps, print, printErr);
    case 'status':
      return statusVerb(rest, deps, print, printErr);
    case 'append':
    case 'replace':
      return wordsVerb(verb, rest, deps, print, printErr);
    case 'compile':
      return compileVerb(rest, deps, print, printErr);
    case 'check':
      return checkVerb(rest, deps, print, printErr);
    case 'keep':
    case 'undo':
    case 'apply':
    case 'discard':
      return decisionVerb(verb, rest, deps, print, printErr);
    case 'recompile':
      return recompileVerb(rest, deps, print, printErr);
    case 'mute':
      return muteVerb(rest, deps, print, printErr);
    default:
      return usage(printErr);
  }
}

function usage(printErr: (line: string) => void): number {
  printErr(ROUTING_POLICY_USAGE);
  return 2;
}

function refuse(printErr: (line: string) => void, line: string): number {
  printErr(line);
  return 1;
}

// ---------------------------------------------------------------------------
// Flag parsing
// ---------------------------------------------------------------------------

interface Flags {
  json: boolean;
  task?: string;
  topic?: string;
  stdin: boolean;
  force: boolean;
  forceSnapshot: boolean;
  positional: string[];
}

class UsageError extends Error {}

/** A value may legitimately start with `-` (a Telegram chat id is negative), so
 *  a flag value is refused only when it is another FLAG or missing. */
const FLAG_TOKENS: ReadonlySet<string> = new Set([
  '--json',
  '--stdin',
  '--task',
  '--topic',
  '--force',
  '--force-snapshot',
]);

/**
 * The argv grammar. Every unknown flag, missing flag value, surplus
 * positional and disallowed combination is a usage error (exit 2) — the
 * command never guesses which verb the operator meant.
 */
function parseFlags(argv: readonly string[], allowed: Set<keyof Omit<Flags, 'positional'>>): Flags {
  const flags: Flags = { json: false, stdin: false, force: false, forceSnapshot: false, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string => {
      const next = argv[i + 1];
      if (next === undefined || FLAG_TOKENS.has(next)) throw new UsageError(`${arg} requires a value`);
      i += 1;
      return next;
    };
    switch (arg) {
      case '--json':
        flags.json = true;
        break;
      case '--stdin':
        flags.stdin = true;
        break;
      case '--task':
        flags.task = value();
        break;
      case '--topic':
        flags.topic = value();
        break;
      case '--force':
        flags.force = true;
        break;
      case '--force-snapshot':
        flags.forceSnapshot = true;
        break;
      default:
        if (arg.startsWith('-')) throw new UsageError(`unrecognized option: ${arg}`);
        flags.positional.push(arg);
    }
  }
  for (const [name, on] of [
    ['json', flags.json],
    ['task', flags.task !== undefined],
    ['topic', flags.topic !== undefined],
    ['stdin', flags.stdin],
    ['force', flags.force],
    ['forceSnapshot', flags.forceSnapshot],
  ] as Array<[keyof Omit<Flags, 'positional'>, boolean]>) {
    if (on && !allowed.has(name)) throw new UsageError(`--${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} is not available for this verb`);
  }
  return flags;
}

// ---------------------------------------------------------------------------
// Config / policy file
// ---------------------------------------------------------------------------

function policyConfigOf(cfg: PaConfig): ModelRouterPolicyConfig | undefined {
  return cfg.model_router?.policy;
}

/** §2.2 PT1 — the configured path, else the install default. */
function policyPathOf(policy: ModelRouterPolicyConfig | undefined, home: string): string {
  return policy?.path ?? join(home, 'routing-policy.md');
}

async function defaultArchiveText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return '';
  }
}

async function readStdinDefault(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

async function loadConfigDefault(): Promise<PaConfig> {
  const path = configPath();
  return parseConfigTextCapturingWarnings(await readFile(path, 'utf8'), path).config;
}

async function resolvePolicy(deps: RoutingPolicyCommandDeps): Promise<{ policy: PolicyFile; path: string }> {
  const cfg = await (deps.loadConfig ?? loadConfigDefault)();
  const path = policyPathOf(policyConfigOf(cfg), paHome());
  const policy = await (deps.readPolicy ?? readPolicyFile)(path);
  return { policy, path };
}

// ---------------------------------------------------------------------------
// show
// ---------------------------------------------------------------------------

async function showVerb(
  argv: readonly string[],
  deps: RoutingPolicyCommandDeps,
  print: (line: string) => void,
  printErr: (line: string) => void,
): Promise<number> {
  try {
    parseFlags(argv, new Set());
  } catch (err) {
    if (err instanceof UsageError) return usage(printErr);
    throw err;
  }
  const { policy } = await resolvePolicy(deps);
  if (policy.normalized === '') {
    print('There is no routing policy yet. Add your words with: pa routing-policy append --stdin');
    return 0;
  }
  print(policy.normalized);
  return 0;
}

// ---------------------------------------------------------------------------
// append / replace — the operator's own words
// ---------------------------------------------------------------------------

async function wordsVerb(
  verb: 'append' | 'replace',
  argv: readonly string[],
  deps: RoutingPolicyCommandDeps,
  print: (line: string) => void,
  printErr: (line: string) => void,
): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(argv, new Set(['task', 'topic', 'stdin']));
    const sources = [flags.task !== undefined, flags.topic !== undefined, flags.stdin];
    if (sources.filter(Boolean).length !== 1) {
      throw new UsageError(`${verb} needs exactly one of --task, --topic or --stdin`);
    }
  } catch (err) {
    if (err instanceof UsageError) return usage(printErr);
    throw err;
  }

  const nowMs = (deps.clock ?? Date.now)();
  let text: string;
  let via: 'task' | 'topic' | 'stdin';
  let ref: string | null;

  if (flags.task !== undefined) {
    via = 'task';
    ref = flags.task;
    const read = deps.readTaskRequests ?? voiceInboxTaskRequests;
    const row = read([flags.task]).get(flags.task);
    text = row === undefined ? '' : (classifiableRequestText(row) ?? '');
    if (text.trim() === '') {
      return refuse(printErr, `no operator words on task ${flags.task}`);
    }
  } else if (flags.topic !== undefined) {
    via = 'topic';
    ref = flags.topic;
    const match = TOPIC_KEY_RE.exec(flags.topic);
    if (match === null) return usage(printErr);
    const found = await newestTopicWords(deps, match[2], nowMs);
    if (found === null) return refuse(printErr, NO_RECENT_WORDS);
    text = found;
  } else {
    via = 'stdin';
    ref = null;
    text = await (deps.readStdin ?? readStdinDefault)();
    if (text.trim() === '') return refuse(printErr, 'no operator words on stdin');
  }

  const { path } = await resolvePolicy(deps);
  const words = text.trim();
  if (verb === 'append') await appendPolicyText(path, words);
  else await replacePolicyText(path, words);

  // PT1 writer bookkeeping (`PolicyAppend`). Read-modify-write inside LK1, like
  // every other PT3 write.
  const lock = deps.withLock ?? withPolicyLock;
  await lock(() =>
    mutatePolicyState((s) => {
      s.appends.push({ at: new Date(nowMs).toISOString(), via, ref, chars: words.length });
    }),
  );

  print(
    verb === 'append'
      ? `Added your words to ${path}.`
      : `Replaced the policy in ${path} with your words.`,
  );
  return 0;
}

/**
 * §2.13's `--topic` predicate: the newest `conversation-history.jsonl` line
 * with `role === 'user'`, `thread_id` this thread and no `via` field, no older
 * than 30 minutes. A synthetic turn (a button press, a bridge injection, a
 * reminder) is not the operator's words, and an empty line is nothing.
 */
async function newestTopicWords(deps: RoutingPolicyCommandDeps, threadId: string, nowMs: number): Promise<string | null> {
  const path = (deps.archivePath ?? (() => join(paHome(), 'conversation-history.jsonl')))();
  const text = await (deps.readArchiveText ?? defaultArchiveText)(path);
  const want = Number(threadId);
  let newest: { at: number; text: string } | null = null;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.role !== 'user') continue;
    if (entry.via !== undefined && entry.via !== null && entry.via !== '') continue;
    if (typeof entry.thread_id === 'number' ? entry.thread_id !== want : String(entry.thread_id ?? '') !== threadId) continue;
    const body = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (body === '') continue;
    const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    if (!Number.isFinite(at)) continue;
    if (at > nowMs || nowMs - at > TOPIC_WORDS_MAX_AGE_MS) continue;
    if (newest === null || at >= newest.at) newest = { at, text: body };
  }
  return newest?.text ?? null;
}

// ---------------------------------------------------------------------------
// compile
// ---------------------------------------------------------------------------

async function compileVerb(
  argv: readonly string[],
  deps: RoutingPolicyCommandDeps,
  print: (line: string) => void,
  printErr: (line: string) => void,
): Promise<number> {
  try {
    parseFlags(argv, new Set());
  } catch (err) {
    if (err instanceof UsageError) return usage(printErr);
    throw err;
  }
  const nowMs = (deps.clock ?? Date.now)();
  const lock = deps.withLock ?? withPolicyLock;
  // forceCompile is set BEFORE the tick, inside LK1, so the tick that runs now
  // is the one that compiles.
  await lock(() =>
    mutatePolicyState((s) => {
      s.forceCompile = true;
    }),
  );
  const cycle = await (deps.runCycle ?? runPolicyCycle)({ now: nowMs, everyMs: CYCLE_EVERY_MS });
  const detail = (cycle.detail ?? {}) as Record<string, unknown>;
  if (detail.skipped === 'disabled') {
    print('Routing policy is not enabled in your settings, so nothing was compiled.');
    return 0;
  }
  print(`cycle: ${describeDetail(detail)}`);
  return 0;
}

function describeDetail(detail: Record<string, unknown>): string {
  const parts = Object.entries(detail).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  return parts.length === 0 ? 'nothing to do' : parts.join(', ');
}

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------

async function checkVerb(
  argv: readonly string[],
  deps: RoutingPolicyCommandDeps,
  print: (line: string) => void,
  printErr: (line: string) => void,
): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(argv, new Set(['json']));
    if (flags.positional.length > 0) throw new UsageError(`check takes no arguments: ${flags.positional[0]}`);
  } catch (err) {
    if (err instanceof UsageError) return usage(printErr);
    throw err;
  }
  const nowMs = (deps.clock ?? Date.now)();
  const cfg = await (deps.loadConfig ?? loadConfigDefault)();
  const artifact = await (deps.readArtifact ?? readCompiledArtifact)();
  const { policy } = await resolvePolicy(deps);
  const assertions = artifact === null ? [] : narrowAssertions(artifact);
  const report = await (deps.grid ?? runPolicyGrid)({
    proposed: cfg,
    current: cfg,
    assertions,
    policyText: policy.normalized,
    dropsLegacyPeak: artifact?.dropsLegacyPeak ?? null,
    profiles: await (deps.profiles ?? (async () => shippedOnlyProfiles()))(),
    nowMs: () => nowMs,
  });

  if (flags.json) {
    print(JSON.stringify(report, null, 2));
    return report.passed ? 0 : 1;
  }

  const ids = [...new Set(report.failed.map((f) => f.assertionId))];
  const texts = new Map((artifact?.assertions ?? []).map((a) => [a.id, a.text]));
  if (report.failed.length > 0) {
    // §2.13: a refusal is ONE plain line on stderr.
    printErr(
      TB5.replace('<F>', String(report.failed.length))
        .replace('<A>', String(ids.length))
        .replace('<assertion text>', texts.get(ids[0]) ?? ids[0] ?? 'a rule of yours'),
    );
    return 1;
  }
  if (ids.length === 0 && assertions.length === 0) {
    print('No compiled assertions yet, so only the built-in always-resolvable and legacy-peak checks ran.');
    return 0;
  }
  print(TB4.replace('<A>', String(assertions.length)).replace('<C>', String(report.cells)));
  return 0;
}

// ---------------------------------------------------------------------------
// The decision verbs
// ---------------------------------------------------------------------------

/** Verb → the funnel's (kind, choice) pair. `undo` is the only one with flags. */
const DECISION_ARITY: Record<string, { kind: DecideInput['kind']; choice: string }> = {
  keep: { kind: 'applied', choice: 'keep' },
  undo: { kind: 'applied', choice: 'undo' },
  apply: { kind: 'tap', choice: 'apply' },
  discard: { kind: 'tap', choice: 'discard' },
};

async function decisionVerb(
  verb: string,
  argv: readonly string[],
  deps: RoutingPolicyCommandDeps,
  print: (line: string) => void,
  printErr: (line: string) => void,
): Promise<number> {
  const spec = DECISION_ARITY[verb];
  let flags: Flags;
  try {
    flags = parseFlags(argv, verb === 'undo' ? new Set(['force', 'forceSnapshot']) : new Set());
    if (flags.positional.length === 0) throw new UsageError(`${verb} needs an <ra-id>`);
    if (flags.positional.length > 1) throw new UsageError(`too many arguments: ${flags.positional[1]}`);
    if (flags.force && flags.forceSnapshot) {
      throw new UsageError('--force and --force-snapshot ask for two different undos; pick one');
    }
  } catch (err) {
    if (err instanceof UsageError) return usage(printErr);
    throw err;
  }
  const key = flags.positional[0];
  const input: DecideInput = flags.force
    ? { kind: 'undo-drift', key, choice: 'undo-anyway', via: 'cli' }
    : { kind: spec.kind, key, choice: spec.choice, via: 'cli' };

  const decide = deps.decide ?? decideRoutingPolicy;
  const decideDeps: DecideDeps = {};
  if (flags.forceSnapshot) {
    const undo = deps.undo ?? undoApply;
    decideDeps.undo = (id, opts) => undo(id, { ...opts, forceSnapshot: true });
  } else if (deps.undo) {
    decideDeps.undo = deps.undo;
  }
  const outcome = await decide(input, decideDeps);
  return reportDecision(outcome, print, printErr);
}

/** §2.13's exit mapping for a decision outcome. */
function reportDecision(
  outcome: DecisionOutcome,
  print: (line: string) => void,
  printErr: (line: string) => void,
): number {
  if (outcome.status === 'applied') {
    print(outcome.text);
    return 0;
  }
  return refuse(printErr, outcome.text);
}

async function recompileVerb(
  argv: readonly string[],
  deps: RoutingPolicyCommandDeps,
  print: (line: string) => void,
  printErr: (line: string) => void,
): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(argv, new Set());
    if (flags.positional.length > 1) throw new UsageError(`too many arguments: ${flags.positional[1]}`);
  } catch (err) {
    if (err instanceof UsageError) return usage(printErr);
    throw err;
  }
  // With an id the decision is the funnel's (the card that is waiting). Without
  // one there is no card to name, and the ask is the same one thing: compile
  // again from the policy file.
  if (flags.positional[0] !== undefined) {
    const decide = deps.decide ?? decideRoutingPolicy;
    const outcome = await decide({ kind: 'violation', key: flags.positional[0], choice: 'recompile', via: 'cli' }, deps.undo ? { undo: deps.undo } : {});
    return reportDecision(outcome, print, printErr);
  }
  await (deps.withLock ?? withPolicyLock)(() =>
    mutatePolicyState((s) => {
      s.forceCompile = true;
    }),
  );
  print('Recompiling from your policy.');
  return 0;
}

async function muteVerb(
  argv: readonly string[],
  deps: RoutingPolicyCommandDeps,
  print: (line: string) => void,
  printErr: (line: string) => void,
): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(argv, new Set());
    if (flags.positional.length === 0) throw new UsageError('mute needs an <assertion-id>');
    if (flags.positional.length > 1) throw new UsageError(`too many arguments: ${flags.positional[1]}`);
  } catch (err) {
    if (err instanceof UsageError) return usage(printErr);
    throw err;
  }
  const assertionId = flags.positional[0];
  const state = await readPolicyState();
  const card = [...state.cards]
    .reverse()
    .find((c) => c.status === 'pending' && c.kind === 'violation' && (c.assertionIds ?? []).includes(assertionId));
  if (card === undefined) {
    return refuse(printErr, `No open card is waiting on ${assertionId}.`);
  }
  const decide = deps.decide ?? decideRoutingPolicy;
  const outcome = await decide({ kind: 'violation', key: card.key, choice: 'mute', via: 'cli' }, deps.undo ? { undo: deps.undo } : {});
  return reportDecision(outcome, print, printErr);
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

interface StatusShape {
  enabled: boolean;
  policyHash: string;
  lastCompiledPolicyHash: string | null;
  expectedTargetsHash: string | null;
  currentTargetsHash: string;
  drift: boolean;
  compile: unknown;
  pendingCards: Array<{ kind: string; key: string; openedAt: string; assertionIds: string[] }>;
  recentApplies: Array<{ id: string; at: string; status: string; cardKind: string | null }>;
  mutes: Record<string, string>;
  quota: Record<string, { source: string; headroom: number | 'unknown'; at: string }>;
}

async function buildStatus(deps: RoutingPolicyCommandDeps): Promise<StatusShape> {
  const nowMs = (deps.clock ?? Date.now)();
  const cfg = await (deps.loadConfig ?? loadConfigDefault)();
  const { policy } = await resolvePolicy(deps);
  const state = await readPolicyState();
  const currentTargetsHash = targetsHash(cfg);
  const quota = await (deps.readQuotaStates ?? readQuotaStates)();
  const quotaOut: StatusShape['quota'] = {};
  for (const [worker, file] of Object.entries(quota)) {
    quotaOut[worker] = { source: file.source, headroom: computeHeadroom(file, nowMs), at: file.at };
  }
  return {
    enabled: policyConfigOf(cfg)?.enabled === true,
    policyHash: policy.hash,
    lastCompiledPolicyHash: state.lastCompiledPolicyHash,
    expectedTargetsHash: state.expectedTargetsHash,
    currentTargetsHash,
    // No expected hash yet means no baseline to be out of sync with; the field
    // itself (`expectedTargetsHash: null`) says so.
    drift: state.expectedTargetsHash !== null && state.expectedTargetsHash !== currentTargetsHash,
    compile: state.compile,
    pendingCards: state.cards
      .filter((c) => c.status === 'pending')
      .map((c) => ({ kind: c.kind, key: c.key, openedAt: c.openedAt, assertionIds: c.assertionIds ?? [] })),
    recentApplies: await recentApplies(),
    mutes: state.mutes,
    quota: quotaOut,
  };
}

/** The newest PT5 records, at most `max`. Unreadable records are skipped. */
async function recentApplies(max: number = RECENT_APPLIES_MAX): Promise<StatusShape['recentApplies']> {
  let names: string[];
  try {
    names = (await readdir(appliesDir())).filter((n) => /^ra-[0-9a-f]{12}\.json$/.test(n));
  } catch {
    return [];
  }
  const rows: StatusShape['recentApplies'] = [];
  for (const name of names) {
    const rec = await readApplyRecord(name.replace(/\.json$/, ''));
    if (rec === null) continue;
    rows.push({ id: rec.id, at: rec.at, status: rec.status, cardKind: rec.cardKind });
  }
  rows.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  return rows.slice(0, max);
}

async function statusVerb(
  argv: readonly string[],
  deps: RoutingPolicyCommandDeps,
  print: (line: string) => void,
  printErr: (line: string) => void,
): Promise<number> {
  try {
    parseFlags(argv, new Set(['json']));
  } catch (err) {
    if (err instanceof UsageError) return usage(printErr);
    throw err;
  }
  const status = await buildStatus(deps);
  if (argv.includes('--json')) {
    print(JSON.stringify(status, null, 2));
    return 0;
  }
  print(`routing policy: ${status.enabled ? 'enabled' : 'not enabled'}`);
  print(`policy words: ${status.policyHash.slice(0, 12)} (${status.lastCompiledPolicyHash === null ? 'never compiled' : status.lastCompiledPolicyHash === status.policyHash ? 'matches the last compile' : 'changed since the last compile'})`);
  print(`routing settings: ${status.currentTargetsHash.slice(0, 12)} (${status.drift ? 'moved since the policy was applied' : status.expectedTargetsHash === null ? 'no baseline yet' : 'in sync'})`);
  print(
    status.compile === null
      ? 'compile: none in flight'
      : `compile: in flight since ${(status.compile as { startedAt: string }).startedAt} (attempt ${(status.compile as { attempt: number }).attempt})`,
  );
  print(`open cards: ${status.pendingCards.length}${status.pendingCards.length > 0 ? ` (${status.pendingCards.map((c) => c.key).join(', ')})` : ''}`);
  print(
    status.recentApplies.length === 0
      ? 'recent applies: none'
      : `recent applies: ${status.recentApplies.map((r) => `${r.id} ${r.status}`).join(', ')}`,
  );
  const mutes = Object.entries(status.mutes);
  print(mutes.length === 0 ? 'muted rules: none' : `muted rules: ${mutes.map(([id, until]) => `${id} until ${until}`).join(', ')}`);
  const quota = Object.entries(status.quota);
  print(
    quota.length === 0
      ? 'quota: nothing measured yet'
      : `quota: ${quota.map(([worker, q]) => `${worker} ${q.headroom === 'unknown' ? 'unknown' : `${Math.round(q.headroom * 100)}% left`} (${q.source})`).join(', ')}`,
  );
  return 0;
}