// WP-RP12 — the policy store: PT3 state, the LK1 lock, PT5 apply records and the
// two id minters (plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.2 PT3 /
// PT5 / PT6 / PT10, §2.7, §4.15 Edit 1).
//
// Three jobs:
// 1. PT3 `routing-policy/state.json` — the whole-file state the cycle job, the
//    decide funnel and the CLI share. Read-modify-write runs ONLY inside LK1,
//    so two writers never serialize a stale whole snapshot over each other.
// 2. LK1 itself — `withTopicRegistryLock(fn, join(policyDir(), 'lock.json'))`,
//    the same cross-process lock the topic registry uses (F30). The scope is
//    binding (§2.2): a section wraps ONLY the PT3/PT5 read-modify-write and the
//    `config.yaml` snapshot+write+re-read — never a card opening, an answer read
//    or a spawn. The lock is reentrant for the SAME target, which is what lets
//    `applyPolicyDelta` hold a section and call `mutatePolicyState` inside it.
// 3. PT5 apply records + the `ra-` / `rv-` id minters. §12 R3-08 pins BOTH
//    prefixes here so RP14's drift card and RP15's audit card mint identically.
//
// Every path resolves at RUN time through `paHome()` (never at import time), so
// a test's temp PA_HOME is honoured.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename } from 'fs/promises';
import { join } from 'node:path';
import { paHome } from '../../../paths.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { withTopicRegistryLock } from '../../topic-registry-lock.js';

// ---------------------------------------------------------------------------
// PT3 — the state file
// ---------------------------------------------------------------------------

/** One open (or closed) decision card. `key` is the §2.8 card key: an apply id,
 *  a violation id or a notice key. */
export interface PolicyCard {
  kind: 'applied' | 'tap' | 'undo-drift' | 'violation' | 'notice';
  key: string;
  requestId: string | null;
  taskId: string | null;
  tenantId: string | null;
  conversationId: string | null;
  openedAt: string;
  status: 'pending' | 'closed';
  assertionIds?: string[];
}

/** One recorded `pa routing-policy append` (PT1 writer bookkeeping). */
export interface PolicyAppend {
  at: string;
  via: 'task' | 'topic' | 'stdin';
  ref: string | null;
  chars: number;
}

export interface PolicyState {
  schemaVersion: 1;
  lastCompiledPolicyHash: string | null;
  expectedTargetsHash: string | null;
  compile: null | {
    startedAt: string;
    pid: number | null;
    policyHash: string;
    targetsHash: string;
    attempt: 1 | 2;
  };
  forceCompile: boolean;
  cards: PolicyCard[];
  mutes: Record<string, string>;
  planAskShownFor: string[];
  lastDriftCardForTargetsHash: string | null;
  backlogFiledFor: string[];
  lastAuditAt: string | null;
  appends: PolicyAppend[];
}

/** Caps applied on every read, so a hand-edited or long-lived file cannot grow
 *  without bound. The NEWEST entries are the ones kept. */
const MAX_CARDS = 100;
const MAX_APPENDS = 50;

/** A fresh, fully-populated state — the shape every reader may assume. */
export function defaultPolicyState(): PolicyState {
  return {
    schemaVersion: 1,
    lastCompiledPolicyHash: null,
    expectedTargetsHash: null,
    compile: null,
    forceCompile: false,
    cards: [],
    mutes: {},
    planAskShownFor: [],
    lastDriftCardForTargetsHash: null,
    backlogFiledFor: [],
    lastAuditAt: null,
    appends: [],
  };
}

/** PT3 directory: `paHome()/routing-policy`, resolved at RUN time. */
export function policyDir(): string {
  return join(paHome(), 'routing-policy');
}

export function policyStatePath(): string {
  return join(policyDir(), 'state.json');
}

/** PT10 — the LK1 lock target. Never read, only locked. */
export function policyLockPath(): string {
  return join(policyDir(), 'lock.json');
}

/** PT5 — one JSON record per apply/undo decision. */
export function appliesDir(): string {
  return join(policyDir(), 'applies');
}

/** PT6 — the pre-edit config bytes, one per apply id. */
export function snapshotsDir(): string {
  return join(policyDir(), 'snapshots');
}

export function applyRecordPath(id: string): string {
  return join(appliesDir(), `${id}.json`);
}

export function applySnapshotPath(id: string): string {
  return join(snapshotsDir(), `${id}.yaml`);
}

/** LK1 — run `fn` holding the routing-policy lock (§2.2). */
export function withPolicyLock<T>(fn: () => Promise<T>): Promise<T> {
  return withTopicRegistryLock(fn, policyLockPath());
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Cap the two list fields. Applied on READ so a file written by an older build
 *  (or by hand) is normalized for every consumer, not only for writers. */
function normalizeState(raw: unknown): PolicyState {
  const base = defaultPolicyState();
  if (!isPlainObject(raw)) return base;
  const state: PolicyState = {
    ...base,
    ...(raw as Partial<PolicyState>),
    schemaVersion: 1,
    cards: Array.isArray(raw.cards) ? (raw.cards as PolicyCard[]) : base.cards,
    appends: Array.isArray(raw.appends) ? (raw.appends as PolicyAppend[]) : base.appends,
    mutes: isPlainObject(raw.mutes) ? (raw.mutes as Record<string, string>) : base.mutes,
    planAskShownFor: Array.isArray(raw.planAskShownFor) ? (raw.planAskShownFor as string[]) : base.planAskShownFor,
    backlogFiledFor: Array.isArray(raw.backlogFiledFor) ? (raw.backlogFiledFor as string[]) : base.backlogFiledFor,
  };
  if (state.cards.length > MAX_CARDS) state.cards = state.cards.slice(state.cards.length - MAX_CARDS);
  if (state.appends.length > MAX_APPENDS) state.appends = state.appends.slice(state.appends.length - MAX_APPENDS);
  return state;
}

/**
 * Read PT3. A missing file, `{}` and any non-object read as the defaults. A file
 * that is not parseable JSON — or that carries a `schemaVersion` this build does
 * not know — is QUARANTINED first (`state.json.corrupt-<ms>`) so the operator can
 * still read what was there; the caller gets defaults, never a throw.
 */
export async function readPolicyState(): Promise<PolicyState> {
  const path = policyStatePath();
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return defaultPolicyState();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await quarantine(path);
    return defaultPolicyState();
  }
  if (!isPlainObject(parsed)) {
    await quarantine(path);
    return defaultPolicyState();
  }
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== 1) {
    await quarantine(path);
    return defaultPolicyState();
  }
  return normalizeState(parsed);
}

async function quarantine(path: string): Promise<void> {
  const stamp = Date.now();
  try {
    await rename(path, `${path}.corrupt-${stamp}`);
  } catch {
    // A state file we cannot move is still read as defaults; never throw here.
  }
}

/**
 * Read-modify-write PT3 inside LK1 and persist atomically. `fn` receives the
 * normalized state and may return a value (handed back to the caller) or mutate
 * in place. Reentrant: a section already holding LK1 for the SAME target calls
 * straight through (`withTopicRegistryLock` allows it), which is how the apply
 * path updates `expectedTargetsHash` without deadlocking on itself.
 */
export async function mutatePolicyState<T>(fn: (state: PolicyState) => T | Promise<T>): Promise<T> {
  return withPolicyLock(async () => {
    const state = await readPolicyState();
    const result = await fn(state);
    await mkdir(policyDir(), { recursive: true });
    await writeFileAtomic(policyStatePath(), `${JSON.stringify(normalizeState(state), null, 2)}\n`);
    return result;
  });
}

// ---------------------------------------------------------------------------
// Id minters (§12 R3-08 — both prefixes are owned HERE)
// ---------------------------------------------------------------------------

function mintId(prefix: string): string {
  return `${prefix}${randomBytes(6).toString('hex')}`;
}

/** PT5 record id (`ra-<12 hex>`). */
export function newApplyId(): string {
  return mintId('ra-');
}

/** The §2.8 `violation` card key (`rv-<12 hex>`) — the same id shape in RP14's
 *  drift card and RP15's audit card, so `decideRoutingPolicy` can look the record
 *  up by the key it printed. */
export function newViolationId(): string {
  return mintId('rv-');
}

// ---------------------------------------------------------------------------
// PT5 — apply records
// ---------------------------------------------------------------------------

export interface ApplyOpValue {
  present: boolean;
  value?: unknown;
}

export interface ApplyOpRecord {
  path: string;
  tap: boolean;
  applied: boolean;
  before: ApplyOpValue;
  after: ApplyOpValue;
}

export interface ApplyRecord {
  schemaVersion: 1;
  id: string;
  at: string;
  policyHash: string;
  compiledTargetsHash: string;
  preTargetsHash: string;
  postTargetsHash: string | null;
  ops: ApplyOpRecord[];
  /** PT6 path, RELATIVE to `policyDir()` (e.g. `snapshots/ra-….yaml`). */
  snapshot: string;
  cardKind: 'applied' | 'tap' | 'nothing' | null;
  status:
    | 'applied'
    | 'pending-tap'
    | 'partially-applied'
    | 'restored'
    | 'undone'
    | 'discarded'
    | 'superseded';
  decidedAt?: string;
  decidedVia?: 'pwa' | 'cli';
}

/** Read PT5 by id. Missing or unreadable reads as null (never throws). */
export async function readApplyRecord(id: string): Promise<ApplyRecord | null> {
  let raw: string;
  try {
    raw = await readFile(applyRecordPath(id), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as ApplyRecord;
    return isPlainObject(parsed) && parsed.schemaVersion === 1 ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeApplyRecord(rec: ApplyRecord): Promise<void> {
  await mkdir(appliesDir(), { recursive: true });
  await writeFileAtomic(applyRecordPath(rec.id), `${JSON.stringify(rec, null, 2)}\n`);
}

/** The newest record still awaiting an operator tap. A tap Apply computes its
 *  drift base from this record (§2.7 step 2: `postTargetsHash`, or
 *  `preTargetsHash` when nothing was auto-applied), so it is the reader the tap
 *  path needs. `partially-applied` counts as awaiting: its auto part landed, its
 *  tap part did not. */
export async function readPendingTapRecord(): Promise<ApplyRecord | null> {
  let names: string[];
  try {
    names = (await readdir(appliesDir(), { withFileTypes: true }))
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name);
  } catch {
    return null;
  }
  let newest: ApplyRecord | null = null;
  for (const name of names) {
    const rec = await readApplyRecord(name.replace(/\.json$/, ''));
    if (!rec || (rec.status !== 'pending-tap' && rec.status !== 'partially-applied')) continue;
    if (newest === null || Date.parse(rec.at) >= Date.parse(newest.at)) newest = rec;
  }
  return newest;
}