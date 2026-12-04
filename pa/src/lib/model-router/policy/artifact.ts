// WP-RP10 — the compiled artifact, the target whitelist and the compile-output
// validator (plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.4, §4.13).
//
// Three jobs, all pure and all fail-closed:
//
// 1. WHITELIST / EXCLUDED_PREFIXES — the ONLY config paths a policy compile may
//    name. No whitelisted path touches placement, so a filing that already has
//    a home keeps it (RUNBOOK §7 requirement 3, RP-C23); the compiler chooses
//    worker / model / effort and nothing else.
// 2. targetsObject / targetsHash — the drift key. Built from PARSED values, so
//    a comment, a key order or a reformat never moves it, but any real change
//    inside the target set does.
// 3. validateCompileOutput — the reject funnel. Every failure is a
//    `{ code, detail }` pair; the cycle job turns a reject into a card and
//    writes nothing (§4.17 Edit 4, §12 R3-04).
//
// §12 R3-03: RP10 owns EIGHT of §2.4's nine codes. The ninth, `value` (does the
// PROPOSED config actually parse to the intended value?) is the CALLER's to
// decide after the splice + parse, so this module checks STRUCTURE only and
// never rejects a well-shaped value it cannot judge.

import { createHash } from 'node:crypto';
import type { ConstraintRule, ModelRouterPolicyConfig, PaConfig, RoutingPolicyTapClass } from '../../../types.js';
import { validateAssertion, type Assertion } from './assert.js';

/** One change to the config. `set` names a whole value, never a sub-element. */
export type DeltaOp = { op: 'set'; path: string; value: unknown } | { op: 'remove'; path: string };

/** Why the compiler could not express a piece of the operator's policy. */
export type UnexpressibleReason = 'per-request' | 'unknown-worker' | 'outside-whitelist' | 'other';

export const UNEXPRESSIBLE_REASONS: readonly UnexpressibleReason[] = [
  'per-request',
  'unknown-worker',
  'outside-whitelist',
  'other',
];

/** An assertion as the compile skill authored it (structurally typed; `validateCompileOutput`
 *  narrows it through `validateAssertion`, which owns the §2.5 schema). */
export interface CompileOutputAssertion {
  id: string;
  kind: string;
  params: Record<string, unknown>;
  text: string;
  strength: string;
}

export interface CompileOutput {
  understanding: string[];
  delta: { set: Array<{ path: string; value: unknown }>; remove: string[] };
  assertions: CompileOutputAssertion[];
  unexpressible: Array<{ text: string; reason: UnexpressibleReason }>;
  dropsLegacyPeak: { quote: string } | null;
}

/** PT2 `routing-policy-compiled.json` — the compile output plus the provenance the
 *  cycle job computed (`worker` is `logsDir()/routing-policy-compile/latest.json`'s
 *  `latest.worker` when a string, else null; `model` is always null — the compile
 *  runs pinned, never on a routed model). */
export interface CompiledArtifact {
  schemaVersion: 1;
  policyHash: string;
  targetsHash: string;
  compiledAt: string;
  worker: string | null;
  model: null;
  understanding: string[];
  delta: { set: Array<{ path: string; value: unknown }>; remove: string[] };
  assertions: CompileOutputAssertion[];
  unexpressible: Array<{ text: string; reason: UnexpressibleReason }>;
  dropsLegacyPeak: { quote: string } | null;
}

/** §2.4's whitelist table, verbatim. `cls` is the tap class the op belongs to;
 *  `rules` is the one entry that resolves per op (`demote`, or `ban` when the NEW
 *  array holds a ban rule the current one does not). */
export const WHITELIST: ReadonlyArray<{ re: RegExp; cls: RoutingPolicyTapClass | 'rules'; removable: boolean }> = [
  { re: /^model_router\.table$/, cls: 'table', removable: false },
  { re: /^model_router\.zai_workers$/, cls: 'zai_workers', removable: false },
  { re: /^model_router\.effort_projection\.[A-Za-z0-9_-]{1,64}$/, cls: 'effort', removable: true },
  { re: /^model_router\.scoring\.(weights|min_headroom|prefer)$/, cls: 'scoring', removable: true },
  { re: /^cost_tier\.peak_window_utc$/, cls: 'peak_window', removable: true },
  { re: /^cost_tier\.rules$/, cls: 'rules', removable: true },
  { re: /^workers\.[A-Za-z0-9_-]{1,64}\.manual_only$/, cls: 'manual_only', removable: true },
  { re: /^workers\.[A-Za-z0-9_-]{1,64}\.priority$/, cls: 'priority', removable: false },
];

/** §2.4's excluded keys. Naming any of them rejects the compile with `path` even
 *  though no whitelist regex matches. A block entry covers its sub-keys
 *  (`model_router.surfaces.fallback` is excluded by `model_router.surfaces`). */
export const EXCLUDED_PREFIXES: readonly string[] = [
  'model_router.enabled',
  'model_router.surfaces',
  'model_router.channels',
  'model_router.deprecate_pins',
  'model_router.shadow_path',
  'model_router.sticky',
  'model_router.effort_ratchet',
  'model_router.placement',
  'model_router.availability_ttl_ms',
  'model_router.ladder',
  'model_router.policy',
  'model_router.profiles',
  'model_router.scoring.enabled',
  'channels',
  'voice_inbox',
  'git_workflow',
  'maintenance',
  'bot',
  'topics',
];

/** The only two `workers.<name>.<field>` keys a compile may touch. */
const WORKER_FIELDS: readonly string[] = ['manual_only', 'priority'];

/** Tap classes applied when `policy.tap_required` is absent (§2.4). */
export const DEFAULT_TAP_REQUIRED: readonly RoutingPolicyTapClass[] = ['ban', 'manual_only', 'priority'];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A `workers.<name>.<field>` path, or undefined. */
function workerPathParts(path: string): { name: string; field: string } | undefined {
  const m = /^workers\.([A-Za-z0-9_-]{1,64})\.([^.]+)$/.exec(path);
  return m ? { name: m[1], field: m[2] } : undefined;
}

export function isExcludedPath(path: string): boolean {
  if (EXCLUDED_PREFIXES.some((p) => path === p || path.startsWith(`${p}.`))) return true;
  const wp = workerPathParts(path);
  return wp !== undefined && !WORKER_FIELDS.includes(wp.field);
}

function whitelistEntry(path: string) {
  return WHITELIST.find((e) => e.re.test(path));
}

export function isWhitelisted(path: string): boolean {
  return whitelistEntry(path) !== undefined;
}

export function isRemovablePath(path: string): boolean {
  return whitelistEntry(path)?.removable === true;
}

/** §2.4's `rules` resolution: `ban` when the NEW array holds a ban rule that is
 *  not deep-equal to a ban rule of the current array, else `demote`. A `remove`
 *  restores the legacy (demote) rule, so it is a `demote`. */
function rulesClass(op: DeltaOp, current: PaConfig): RoutingPolicyTapClass {
  const next = op.op === 'remove' ? undefined : op.value;
  if (Array.isArray(next)) {
    const currentBans = new Set(
      (current.cost_tier?.rules ?? [])
        .filter((r) => r.action === 'ban')
        .map((r) => JSON.stringify(r)),
    );
    const addsBan = next.some(
      (r) => isPlainObject(r) && r.action === 'ban' && !currentBans.has(JSON.stringify(r)),
    );
    if (addsBan) return 'ban';
  }
  return 'demote';
}

/** The tap class an op belongs to. Throws for a path outside the whitelist — the
 *  caller cannot reach here after `validateCompileOutput`, and a throw (rather than
 *  a silent default) is what keeps an unclassifiable op from ever auto-applying. */
export function opClass(op: DeltaOp, current: PaConfig): RoutingPolicyTapClass {
  const entry = whitelistEntry(op.path);
  if (!entry) throw new Error(`op path not in the routing-policy whitelist: ${op.path}`);
  return entry.cls === 'rules' ? rulesClass(op, current) : entry.cls;
}

/** An op is tap-required when its class is in `policy.tap_required` (default
 *  `ban, manual_only, priority`), or when `policy.auto_apply === false` — then
 *  EVERY op waits for a tap. */
export function isTapRequired(
  op: DeltaOp,
  current: PaConfig,
  policyCfg: ModelRouterPolicyConfig | undefined,
): boolean {
  if (policyCfg?.auto_apply === false) return true;
  const classes = policyCfg?.tap_required ?? DEFAULT_TAP_REQUIRED;
  return classes.includes(opClass(op, current));
}

/** Canonical JSON: keys sorted recursively, arrays left in order, absent keys
 *  (`undefined`) omitted. This is what makes the hash a value hash, not a text hash. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** §2.4's target object, built from PARSED values. Absent blocks are omitted
 *  entirely (the canonical serializer drops `undefined`). */
export function targetsObject(cfg: PaConfig): Record<string, unknown> {
  const mr = cfg.model_router;
  const workers: Record<string, { manual_only?: boolean; priority?: number }> = {};
  for (const w of cfg.workers ?? []) {
    workers[w.name] = { manual_only: w.manual_only, priority: w.priority };
  }
  return {
    table: mr?.table,
    zai_workers: mr?.zai_workers,
    effort_projection: mr?.effort_projection,
    scoring: mr?.scoring
      ? { weights: mr.scoring.weights, min_headroom: mr.scoring.min_headroom, prefer: mr.scoring.prefer }
      : undefined,
    cost_tier: cfg.cost_tier
      ? { peak_window_utc: cfg.cost_tier.peak_window_utc, rules: cfg.cost_tier.rules }
      : undefined,
    workers: Object.keys(workers).length > 0 ? workers : undefined,
  };
}

/** sha256 (64 lowercase hex) of the canonical JSON of `targetsObject(cfg)`. */
export function targetsHash(cfg: PaConfig): string {
  return createHash('sha256').update(canonicalJson(targetsObject(cfg)), 'utf8').digest('hex');
}

function reject(code: string, detail: string): { ok: false; code: string; detail: string } {
  return { ok: false, code, detail };
}

function workerNames(cfg: PaConfig): Set<string> {
  return new Set((cfg.workers ?? []).map((w) => w.name));
}

/** Worker names a `set`/`remove` VALUE names, per path. `min_headroom`'s
 *  `default` key is a floor, not a worker, so it is skipped. */
function valueWorkerNames(path: string, value: unknown): string[] {
  const names: string[] = [];
  if (path === 'model_router.zai_workers' && Array.isArray(value)) {
    for (const v of value) if (typeof v === 'string') names.push(v);
  } else if (path === 'model_router.table' && Array.isArray(value)) {
    for (const row of value) if (isPlainObject(row) && typeof row.worker === 'string') names.push(row.worker);
  } else if (path === 'cost_tier.rules' && Array.isArray(value)) {
    for (const rule of value as ConstraintRule[]) {
      if (Array.isArray(rule?.workers)) for (const w of rule.workers) if (typeof w === 'string') names.push(w);
    }
  } else if (path === 'model_router.scoring.prefer' && Array.isArray(value)) {
    for (const p of value) if (isPlainObject(p) && typeof p.worker === 'string') names.push(p.worker);
  } else if (path === 'model_router.scoring.min_headroom' && isPlainObject(value)) {
    for (const k of Object.keys(value)) if (k !== 'default') names.push(k);
  } else if (path.startsWith('model_router.effort_projection.')) {
    names.push(path.slice('model_router.effort_projection.'.length));
  }
  return names;
}

/** The worker names an assertion names. */
function assertionWorkerNames(a: Assertion): string[] {
  const names: string[] = [];
  const p = a.params as Record<string, unknown>;
  if (typeof p.worker === 'string') names.push(p.worker);
  if (typeof p.over === 'string') names.push(p.over);
  if (Array.isArray(p.workers)) for (const w of p.workers) if (typeof w === 'string') names.push(w);
  return names;
}

function isStr(v: unknown): v is string {
  return typeof v === 'string';
}

/**
 * Validate the compile skill's output (PT4 `compile-output.json`). Every §2.4 rule
 * is implemented here except `value`, which only the caller can decide (it needs the
 * spliced + re-parsed config).
 */
export function validateCompileOutput(
  raw: string,
  ctx: { policyText: string; current: PaConfig },
): { ok: true; out: CompileOutput } | { ok: false; code: string; detail: string } {
  // --- json ---------------------------------------------------------------
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return reject('json', `compile output is not parseable JSON: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) return reject('json', 'compile output must be a JSON object');

  // --- shape --------------------------------------------------------------
  const understanding = parsed.understanding;
  if (!Array.isArray(understanding) || understanding.length < 1 || understanding.length > 12) {
    return reject('shape', 'understanding must be an array of 1-12 strings');
  }
  if (!understanding.every((s) => isStr(s) && s.length >= 1 && s.length <= 200)) {
    return reject('shape', 'each understanding line must be a string of 1-200 characters');
  }
  const delta = parsed.delta;
  if (!isPlainObject(delta) || !Array.isArray(delta.set) || !Array.isArray(delta.remove)) {
    return reject('shape', 'delta must carry a set array and a remove array');
  }
  for (const s of delta.set) {
    if (!isPlainObject(s) || !isStr(s.path) || !('value' in s)) {
      return reject('shape', 'every delta.set entry needs a path string and a value');
    }
  }
  for (const r of delta.remove) {
    if (!isStr(r)) return reject('shape', 'every delta.remove entry must be a path string');
  }
  if (!Array.isArray(parsed.assertions) || parsed.assertions.length > 40) {
    return reject('shape', 'assertions must be an array of at most 40 entries');
  }
  const unexpressible = parsed.unexpressible;
  if (!Array.isArray(unexpressible) || unexpressible.length > 20) {
    return reject('shape', 'unexpressible must be an array of at most 20 entries');
  }
  for (const u of unexpressible) {
    if (!isPlainObject(u) || !isStr(u.text) || u.text.length < 1 || u.text.length > 300) {
      return reject('shape', 'every unexpressible entry needs text of 1-300 characters');
    }
    if (!UNEXPRESSIBLE_REASONS.includes(u.reason as UnexpressibleReason)) {
      return reject('shape', `unexpressible reason must be one of ${UNEXPRESSIBLE_REASONS.join(', ')}`);
    }
  }
  const drops = parsed.dropsLegacyPeak;
  if (drops !== null && drops !== undefined) {
    if (!isPlainObject(drops) || !isStr(drops.quote) || drops.quote.length < 8 || drops.quote.length > 300) {
      return reject('shape', 'dropsLegacyPeak must be null or { quote } with 8-300 characters');
    }
  }

  // --- path / remove-not-allowed -----------------------------------------
  const known = workerNames(ctx.current);
  const ops: DeltaOp[] = [
    ...delta.set.map((s) => ({ op: 'set' as const, path: s.path, value: s.value })),
    ...delta.remove.map((p) => ({ op: 'remove' as const, path: p })),
  ];
  for (const op of ops) {
    if (isExcludedPath(op.path)) {
      return reject('path', `${op.path} is excluded — the policy may never change it`);
    }
    if (!isWhitelisted(op.path)) {
      return reject('path', `${op.path} matches no whitelisted target`);
    }
    if (op.op === 'remove' && !isRemovablePath(op.path)) {
      return reject('remove-not-allowed', `${op.path} cannot be removed; it has no default to fall back to`);
    }
  }

  // --- unknown-worker -----------------------------------------------------
  for (const op of ops) {
    const wp = workerPathParts(op.path);
    if (wp && !known.has(wp.name)) {
      return reject('unknown-worker', `worker '${wp.name}' is not configured`);
    }
    if (op.op === 'set') {
      for (const name of valueWorkerNames(op.path, op.value)) {
        if (!known.has(name)) return reject('unknown-worker', `worker '${name}' is not configured`);
      }
    }
  }

  // --- assertion ----------------------------------------------------------
  const seen = new Set<string>();
  const assertions: Assertion[] = [];
  for (const raw_a of parsed.assertions) {
    const got = validateAssertion(raw_a);
    if (!got.ok) return reject('assertion', got.detail);
    const a = got.assertion;
    if (a.id === 'A0') {
      return reject('assertion', 'id A0 is built in (A0a/A0b) and may not be emitted by the compiler');
    }
    if (seen.has(a.id)) return reject('assertion', `duplicate assertion id '${a.id}'`);
    seen.add(a.id);
    for (const name of assertionWorkerNames(a)) {
      if (!known.has(name)) return reject('unknown-worker', `worker '${name}' is not configured`);
    }
    assertions.push(a);
  }

  // --- quote --------------------------------------------------------------
  const quote = (drops as { quote?: unknown } | null | undefined)?.quote;
  if (isStr(quote) && !ctx.policyText.includes(quote)) {
    return reject('quote', 'dropsLegacyPeak.quote is not a verbatim substring of the policy text');
  }

  return {
    ok: true,
    out: {
      understanding: understanding as string[],
      delta: {
        set: delta.set.map((s) => ({ path: s.path, value: s.value })),
        remove: delta.remove as string[],
      },
      assertions: parsed.assertions as CompileOutputAssertion[],
      unexpressible: unexpressible as CompileOutput['unexpressible'],
      dropsLegacyPeak: (drops ?? null) as CompileOutput['dropsLegacyPeak'],
    },
  };
}
