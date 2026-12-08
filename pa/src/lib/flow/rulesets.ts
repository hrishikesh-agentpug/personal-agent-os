/** Rulesets and deploy keys of the public repo (build-spec 2.13): `expectedRulesets(refs)` builds the four
 *  definitions, `compareRulesets` names every field that differs, `readLiveRulesets` reads them through the
 *  configured gh (`flow.gh_bin`). A gh that is not signed in (`gh auth status --active`, O17) or a failed
 *  read is a CannotCheck, never "equal". */
import { spawnSync } from 'child_process';
import type { TrunkRefs } from '../../types.js';
import type { FlowContext } from './run-git.js';

export interface Ruleset {
  /** Short key used in alarm reasons. */
  short: 'main' | 'merge' | 'integrity' | 'namespace';
  name: string;
  target: string;
  enforcement: string;
  conditions: unknown;
  rules: unknown[];
  bypass_actors: unknown[];
}
export interface DeployKey { title?: string; read_only?: boolean }
export interface LiveRulesets { rulesets: Array<Record<string, unknown>>; keys: DeployKey[] }

export class CannotCheck extends Error {
  constructor(public readonly why: string) { super(why); this.name = 'CannotCheck'; }
}

/** The four 2.13 objects, in table order. */
export function expectedRulesets(refs: Pick<TrunkRefs, 'merge_branch' | 'release_branch'>): Ruleset[] {
  const main = `refs/heads/${refs.release_branch}`;
  const merge = `refs/heads/${refs.merge_branch}`;
  const deployKeyBypass = [{ actor_id: null, actor_type: 'DeployKey', bypass_mode: 'always' }];
  const checks = [
    'Secret + PII scan (contents and paths)', 'Detect affected paths', 'Build + test (ubuntu-24.04)',
    'Build + test (windows-latest)', 'Build + test (macos-latest)',
  ].map((context) => ({ context, integration_id: 15368 }));
  return [
    {
      short: 'main', name: 'main: write path', target: 'branch', enforcement: 'active',
      conditions: { ref_name: { include: [main], exclude: [] } },
      rules: [{ type: 'update' }], bypass_actors: deployKeyBypass,
    },
    {
      short: 'merge', name: 'merge: write path', target: 'branch', enforcement: 'active',
      conditions: { ref_name: { include: [merge], exclude: [] } },
      rules: [
        { type: 'pull_request', parameters: {
          allowed_merge_methods: ['merge', 'squash'], dismiss_stale_reviews_on_push: true, require_code_owner_review: false,
          require_extra_approval_for_unattributed_changes: true, require_last_push_approval: true, required_approving_review_count: 1,
          required_review_thread_resolution: false, required_reviewers: [] } },
        { type: 'required_status_checks', parameters: {
          strict_required_status_checks_policy: false, do_not_enforce_on_create: false, required_status_checks: checks } },
      ],
      bypass_actors: deployKeyBypass,
    },
    {
      short: 'integrity', name: 'integrity: main and merge', target: 'branch', enforcement: 'active',
      conditions: { ref_name: { include: [main, merge], exclude: [] } },
      rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }], bypass_actors: [],
    },
    {
      short: 'namespace', name: 'namespace: no other branches', target: 'branch', enforcement: 'active',
      conditions: { ref_name: { include: ['~ALL'], exclude: [main, merge, 'refs/heads/dependabot/**'] } },
      rules: [{ type: 'creation' }], bypass_actors: [],
    },
  ];
}

/** Canonical form: object keys sorted, arrays sorted by the canonical text of their elements. */
export function canon(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(canon).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0));
  if (x !== null && typeof x === 'object') {
    const o = x as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, canon(o[k])]));
  }
  return x;
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

const FIELDS = ['target', 'enforcement', 'conditions', 'rules', 'bypass_actors'] as const;

/** Names of the differing fields: `<short>.<field>`, `<short>.missing`, and `deploy_keys`. Empty = equal. */
export function compareRulesets(expected: Ruleset[], live: LiveRulesets): string[] {
  const keys: string[] = [];
  for (const e of expected) {
    const l = live.rulesets.find((r) => r.name === e.name);
    if (!l) { keys.push(`${e.short}.missing`); continue; }
    for (const f of FIELDS) if (!same(e[f], l[f] ?? null)) keys.push(`${e.short}.${f}`);
  }
  const ok = live.keys.length === 1 && live.keys[0].title === 'pa-publisher-mac' && live.keys[0].read_only === false;
  if (!ok) keys.push('deploy_keys');
  return keys;
}

// --------------------------------------------------------------------------------------------- gh ----
export interface GhResult { code: number; stdout: string; stderr: string }

export function runGh(ctx: FlowContext, args: string[]): GhResult {
  const r = spawnSync(ctx.flow.gh_bin, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? (r.error ? -1 : 137), stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** gh is ready when `gh auth status --active` exits 0 (O17: plain `gh auth status` fails under cron). */
export function ghReady(ctx: FlowContext): boolean {
  return runGh(ctx, ['auth', 'status', '--active']).code === 0;
}

function ghJson(ctx: FlowContext, args: string[]): unknown {
  const r = runGh(ctx, args);
  if (r.code !== 0) throw new CannotCheck('gh-failed');
  try { return JSON.parse(r.stdout); } catch { throw new CannotCheck('gh-bad-json'); }
}

/** The deploy keys of `flow.public_repo`. Throws CannotCheck. */
export function readLiveKeys(ctx: FlowContext): DeployKey[] {
  const repo = ctx.flow.public_repo;
  if (!repo) throw new CannotCheck('no-public-repo');
  if (!ghReady(ctx)) throw new CannotCheck('gh-unavailable');
  const keys = ghJson(ctx, ['api', `repos/${repo}/keys`]);
  if (!Array.isArray(keys)) throw new CannotCheck('gh-bad-json');
  return keys as DeployKey[];
}

/** The live rulesets (by the expected names) and deploy keys of `flow.public_repo`. Throws CannotCheck. */
export function readLiveRulesets(ctx: FlowContext, expected: Ruleset[]): LiveRulesets {
  const repo = ctx.flow.public_repo;
  if (!repo) throw new CannotCheck('no-public-repo');
  if (!ghReady(ctx)) throw new CannotCheck('gh-unavailable');
  const list = ghJson(ctx, ['api', `repos/${repo}/rulesets`]);
  if (!Array.isArray(list)) throw new CannotCheck('gh-bad-json');
  const names = new Set(expected.map((e) => e.name));
  const rulesets: Array<Record<string, unknown>> = [];
  for (const item of list as Array<Record<string, unknown>>) {
    if (typeof item?.name !== 'string' || !names.has(item.name)) continue;
    const detail = item.id !== undefined ? ghJson(ctx, ['api', `repos/${repo}/rulesets/${String(item.id)}`]) : item;
    if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) throw new CannotCheck('gh-bad-json');
    rulesets.push(detail as Record<string, unknown>);
  }
  const keys = ghJson(ctx, ['api', `repos/${repo}/keys`]);
  if (!Array.isArray(keys)) throw new CannotCheck('gh-bad-json');
  return { rulesets, keys: keys as DeployKey[] };
}

/** `ruleset-check` evaluation: the differing keys, or throws CannotCheck. `staged` replaces the live read. */
export function checkRulesets(ctx: FlowContext, staged?: LiveRulesets): { keys: string[]; live: LiveRulesets } {
  const expected = expectedRulesets(ctx.refs);
  const live = staged ?? readLiveRulesets(ctx, expected);
  return { keys: compareRulesets(expected, live), live };
}
