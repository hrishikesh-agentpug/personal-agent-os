/** Detectors and the escalation ladder of the release flow (build-spec 10.2, 10.3, 2.12). Every detector is an
 *  evaluation of one question that returns alarms (never throws for "could not check": a CannotCheck is a
 *  result). `pa flow detect` is the dry path (never recovers, never pages); the watch and peer cycles feed the
 *  same evaluators through `applyLadder`, which carries "one safe recovery, then page if it still stands" in
 *  detector-state.json. Staged inputs (10.5) replace the live reads of one evaluation. */
import { spawn, spawnSync } from 'child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { readLedger, type LedgerRow } from './ledger.js';
import { pidAlive } from './lock.js';
import { appendNight, readNights, type NightRow } from './nights.js';
import { page } from './page.js';
import { mergedPullRequest } from './privacy.js';
import { fetchPrivate, fetchPublic, publisherGitDir } from './publish.js';
import { isoOf, parseApproval, readTagBody, type StatusRecord } from './records.js';
import { CannotCheck, checkRulesets, ghReady, readLiveKeys, type LiveRulesets } from './rulesets.js';
import { getStatus, StatusError } from './status.js';
import { loadState, type DetectorState } from './detector-state.js';
import { lsRemoteTip, runGit, scriptsDir, type FlowContext } from './run-git.js';

// ------------------------------------------------------------------------------------ subjects ----
/** The seven page subjects of 2.12 (exact prefixes). None may be demoted by alert-demotion.ts. */
export const FLOW_SUBJECTS = {
  stopped: (reason: string): string => `Nightly release stopped: ${reason}`,
  skipped2: (reason: string): string => `Nightly release skipped two nights: ${reason}`,
  queued24: (approval: string): string => `Publication waiting over 24 hours: ${approval}`,
  alarm: (check: string): string => `Release flow alarm: ${check}`,
  disk: (floorGb: number, machine: string): string => `Release flow alarm: disk below ${floorGb} GiB on ${machine}`,
  unexplained: (ref: string): string => `Public branch moved outside the flow: ${ref}`,
  rulesets: (what: string): string => `Public repo rules changed: ${what}`,
  morning: (n: number): string => `Release flow morning note: ${n} item(s)`,
} as const;

export interface Alarm { reason: string; /** Text printed by `detect` when it differs from the reason key. */ display?: string }
export interface Evaluation {
  alarms: Alarm[];
  /** A read failed: the detector could not check. */
  cannotCheck?: boolean;
  explained?: string[];
  items?: NightRow[];
  /** Public-state only: the tip of every public branch read. */
  tips?: Record<string, string>;
}

/** Staged inputs of `detect --input` (10.5). */
export interface DetectInput {
  status?: unknown;
  ledger?: LedgerRow[];
  nights?: NightRow[];
  rulesets?: unknown;
  scans?: Array<{ label?: string; pid?: number; started?: string; progressAt?: string }>;
  approvals?: Array<{ tag: string; requestedAt: string; outcome?: boolean }>;
}

export const DETECTORS = ['on-host', 'off-host', 'freshness', 'public-state', 'rulesets', 'morning', 'scans', 'queue'] as const;
export type DetectorName = (typeof DETECTORS)[number];

// ----------------------------------------------------------------------------------------- time ----
const pad = (n: number): string => String(n).padStart(2, '0');
export const localDate = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const MIN = 60_000;
export const HEARTBEAT_MAX_MIN = 20;
export const DISPATCH_GRACE_MIN = 15;
export const WINDOW_TAIL_MIN = 30;

function atLocal(date: string, hm: string): number {
  const [y, mo, da] = date.split('-').map(Number);
  const [h, m] = hm.split(':').map(Number);
  return new Date(y, mo - 1, da, h, m, 0, 0).getTime();
}
const addDays = (date: string, n: number): string => {
  const [y, mo, da] = date.split('-').map(Number);
  return localDate(new Date(y, mo - 1, da + n, 12, 0, 0));
};
export interface NightWindow { night: string; startMs: number; deadlineMs: number }
/** The window of night `night` (the date of its start). */
export function windowOf(ctx: FlowContext, night: string): NightWindow | null {
  const n = ctx.flow.nightly;
  if (!n) return null;
  const startMs = atLocal(night, n.start);
  let deadlineMs = atLocal(night, n.deadline);
  if (deadlineMs <= startMs) deadlineMs = atLocal(addDays(night, 1), n.deadline);
  return { night, startMs, deadlineMs };
}
/** The night whose window (plus a 30 minute tail) contains `now`, or null outside every window. */
export function currentWindow(ctx: FlowContext, now: Date): NightWindow | null {
  const today = localDate(now);
  for (const night of [today, addDays(today, -1)]) {
    const w = windowOf(ctx, night);
    if (w && now.getTime() >= w.startMs && now.getTime() < w.deadlineMs + WINDOW_TAIL_MIN * MIN) return w;
  }
  return null;
}
/** The latest night whose deadline has passed at `now` (the night the morning check reports on). */
export function lastFinishedNight(ctx: FlowContext, now: Date): NightWindow | null {
  const today = localDate(now);
  for (const night of [today, addDays(today, -1), addDays(today, -2)]) {
    const w = windowOf(ctx, night);
    if (w && w.deadlineMs <= now.getTime()) return w;
  }
  return null;
}

// ------------------------------------------------------------------------------------- on-host ----
/** Step caps have ONE home: the runner's `push-flow-run.mjs --print-caps` (O33), which reports the 2.8
 *  defaults in minutes; `flow.caps` overrides single entries exactly as the runner merges them. Spawned
 *  once per cycle and cached — never a copied table. */
export interface RunnerCaps { caps: Record<string, number>; order: string[] }
let capsCache: RunnerCaps | null = null;
/** Every watch/peer cycle starts with a fresh spawn (the cache lives for one cycle). */
export function resetCapsCache(): void { capsCache = null; }

/** The runner's step caps, or null when the runner cannot be read (then no step cap can be judged). */
export function runnerCaps(ctx: FlowContext): RunnerCaps | null {
  if (capsCache) return capsCache;
  try {
    const r = spawnSync(process.execPath, [join(scriptsDir(), 'push-flow-run.mjs'), '--print-caps'], {
      cwd: ctx.trunk, encoding: 'utf8', windowsHide: true, timeout: 60_000,
      env: { ...process.env, PA_HOME: ctx.paHome },
    });
    if (r.status !== 0) return null;
    const line = (r.stdout ?? '').split('\n').find((l) => l.trim() !== '');
    const doc = JSON.parse(line ?? '') as { base?: Record<string, unknown>; fix?: Record<string, unknown> };
    const nums = (o: Record<string, unknown> | undefined): Record<string, number> =>
      Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => typeof v === 'number') as Array<[string, number]>);
    const base = nums(doc.base);
    const fix = nums(doc.fix);
    capsCache = { caps: { ...base, ...fix }, order: [...Object.keys(base), ...Object.keys(fix)] };
    return capsCache;
  } catch { return null; }
}

export function journalDir(ctx: FlowContext): string {
  return join(ctx.paHome, 'push-flow-journal', 'framework.release');
}
export interface JournalDoc { runId?: string; status?: string; pid?: number; startedAtMs?: number; heartbeatAtMs?: number; currentStep?: string; steps?: Record<string, { status?: string; completedAtMs?: number }> }
export function readJournals(ctx: FlowContext): Array<{ path: string; doc: JournalDoc }> {
  const dir = journalDir(ctx);
  if (!existsSync(dir)) return [];
  const out: Array<{ path: string; doc: JournalDoc }> = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const doc = JSON.parse(readFileSync(join(dir, f), 'utf8')) as JournalDoc;
      if (doc && typeof doc === 'object' && typeof doc.startedAtMs === 'number') out.push({ path: join(dir, f), doc });
    } catch { /* unreadable journal: skipped */ }
  }
  return out.sort((a, b) => (b.doc.startedAtMs ?? 0) - (a.doc.startedAtMs ?? 0));
}

/** Current step of a journal and when it began (the later of the run start and the last completed step).
 *  `order` is the runner's step order (from `--print-caps`), used only when the journal names none. */
export function currentStepOf(doc: JournalDoc, order: string[] = []): { step: string; sinceMs: number } {
  const steps = doc.steps ?? {};
  let since = doc.startedAtMs ?? 0;
  for (const s of Object.values(steps)) if (s.status === 'done' && typeof s.completedAtMs === 'number') since = Math.max(since, s.completedAtMs);
  const step = typeof doc.currentStep === 'string' ? doc.currentStep : order.find((s) => steps[s]?.status !== 'done') ?? 'report';
  return { step, sinceMs: since };
}

/** The cap of `step` in minutes: the runner's own number, overridden by `flow.caps` where the runner
 *  would override it; null when the runner cannot be read or does not know the step. */
export function capMinutes(ctx: FlowContext, step: string): number | null {
  const rc = runnerCaps(ctx);
  if (!rc || !(step in rc.caps)) return null;
  const override = ctx.flow.caps?.[step];
  return typeof override === 'number' && override > 0 ? override : rc.caps[step];
}

export function evalOnHost(ctx: FlowContext, now: Date, input: DetectInput = {}): Evaluation {
  const w = currentWindow(ctx, now);
  if (!w) return { alarms: [] };
  const nowMs = now.getTime();
  const rows = (input.nights ?? readNights(ctx.paHome)).filter((r) => r.night === w.night);
  const dispatched = rows.find((r) => r.event === 'dispatched');
  const terminal = rows.find((r) => r.event === 'terminal');
  if (terminal) return { alarms: [] };
  if (!dispatched) {
    return nowMs >= w.startMs + DISPATCH_GRACE_MIN * MIN ? { alarms: [{ reason: 'not-dispatched' }] } : { alarms: [] };
  }
  if (nowMs >= w.deadlineMs) return { alarms: [{ reason: 'no-terminal' }] };
  const dispatchedMs = new Date(dispatched.at).getTime();
  const j = readJournals(ctx).find((x) => (x.doc.startedAtMs ?? 0) >= dispatchedMs - MIN);
  if (!j) {
    return nowMs - dispatchedMs > HEARTBEAT_MAX_MIN * MIN ? { alarms: [{ reason: 'heartbeat-stale' }] } : { alarms: [] };
  }
  if (j.doc.status !== undefined && j.doc.status !== 'running') return { alarms: [] };
  if (nowMs - (j.doc.heartbeatAtMs ?? 0) > HEARTBEAT_MAX_MIN * MIN) return { alarms: [{ reason: 'heartbeat-stale' }] };
  const cur = currentStepOf(j.doc, runnerCaps(ctx)?.order ?? []);
  const cap = capMinutes(ctx, cur.step);
  if (cap !== null && nowMs - cur.sinceMs > cap * MIN) return { alarms: [{ reason: `step-overrun:${cur.step}` }] };
  return { alarms: [] };
}

// ------------------------------------------------------------------------------------ status read ----
export type StatusWithAge = StatusRecord & { ageMin: number };
const isStatusRec = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && typeof (x as Record<string, unknown>).phase === 'string';

/** A staged `status` value: one record, or a map machine -> record. Returns undefined when not staged. */
function stagedStatus(input: DetectInput, machine: string, now: Date): StatusWithAge | null | undefined {
  const s = input.status;
  if (s === undefined) return undefined;
  const rec = isStatusRec(s) ? (s as Record<string, unknown>) : (s as Record<string, unknown> | null)?.[machine];
  if (rec === null || rec === undefined) return null;
  const r = rec as unknown as StatusRecord;
  const hb = new Date(r.heartbeatAt ?? r.at).getTime();
  return { ...r, ageMin: Math.max(0, Math.floor((now.getTime() - hb) / MIN)) };
}

/** Status of `machine`: staged, or read from the private repo. Throws StatusError('unreachable'|...) on a failed read. */
export function readStatus(ctx: FlowContext, machine: string, now: Date, input: DetectInput = {}): StatusWithAge | null {
  const staged = stagedStatus(input, machine, now);
  if (staged !== undefined) return staged;
  return getStatus(ctx, machine, now);
}

/** The public half of the off-host read (O18): the merge and release tips by `git ls-remote`. True when both answered. */
export function publicReadable(ctx: FlowContext): boolean {
  try {
    lsRemoteTip({ cwd: ctx.trunk }, ctx.refs.public_remote, `refs/heads/${ctx.refs.merge_branch}`);
    lsRemoteTip({ cwd: ctx.trunk }, ctx.refs.public_remote, `refs/heads/${ctx.refs.release_branch}`);
    return true;
  } catch { return false; }
}

// ------------------------------------------------------------------------------------ off-host ----
export interface OffHostRead { failed: boolean; status: StatusWithAge | null }
/** The two reads of the off-host detector (O18). A staged `status` replaces both. */
export function offHostRead(ctx: FlowContext, now: Date, input: DetectInput = {}): OffHostRead {
  const machine = ctx.flow.publisher_machine ?? 'mac';
  if (input.status !== undefined) return { failed: false, status: stagedStatus(input, machine, now) ?? null };
  let status: StatusWithAge | null = null;
  let failed = false;
  try { status = getStatus(ctx, machine, now); } catch (e) { if (!(e instanceof StatusError)) throw e; failed = true; }
  if (!publicReadable(ctx)) failed = true;
  return { failed, status };
}

/** The off-host judgement of an obtained status (O14 order: not-started, heartbeat-stale, no-terminal). */
export function judgeOffHost(ctx: FlowContext, now: Date, status: StatusWithAge | null): Evaluation {
  const w = currentWindow(ctx, now);
  if (!w) return { alarms: [] };
  const nowMs = now.getTime();
  const started = !!status && status.night === w.night && status.phase.startsWith('release-');
  if (!started) return nowMs >= w.startMs + DISPATCH_GRACE_MIN * MIN ? { alarms: [{ reason: 'not-started' }] } : { alarms: [] };
  const st = status as StatusWithAge;
  if (st.phase.startsWith('release-done:')) return { alarms: [] };
  if (nowMs - new Date(st.heartbeatAt).getTime() > HEARTBEAT_MAX_MIN * MIN) return { alarms: [{ reason: 'heartbeat-stale' }] };
  if (nowMs >= w.deadlineMs) return { alarms: [{ reason: 'no-terminal' }] };
  return { alarms: [] };
}

/** Dry off-host evaluation: any failed read is `cannot-check` (the two-in-a-row rule belongs to the cycle). */
export function evalOffHost(ctx: FlowContext, now: Date, input: DetectInput = {}): Evaluation {
  if (!currentWindow(ctx, now)) return { alarms: [] };
  const r = offHostRead(ctx, now, input);
  if (r.failed) return { alarms: [{ reason: 'cannot-check' }], cannotCheck: true };
  return judgeOffHost(ctx, now, r.status);
}

// ------------------------------------------------------------------------------------- freshness ----
export const FRESH_MAX_MIN = 26 * 60;
export function otherMachines(ctx: FlowContext): string[] {
  return (ctx.flow.machines ?? []).filter((m) => m !== ctx.refs.machine);
}
export function evalFreshness(ctx: FlowContext, now: Date, input: DetectInput = {}): Evaluation {
  const alarms: Alarm[] = [];
  let failed = false;
  for (const m of otherMachines(ctx)) {
    let st: StatusWithAge | null;
    try { st = readStatus(ctx, m, now, input); } catch (e) { if (!(e instanceof StatusError)) throw e; failed = true; continue; }
    if (st === null || st.ageMin > FRESH_MAX_MIN) alarms.push({ reason: `stale:${m}` });
  }
  if (failed && alarms.length === 0) return { alarms: [{ reason: 'cannot-check' }], cannotCheck: true };
  return { alarms };
}

// ---------------------------------------------------------------------------------- public-state ----
const EXPLAINED_KINDS = new Set(['publish', 'fix']);
export function evalPublicState(ctx: FlowContext, state: DetectorState | null, input: DetectInput = {}): Evaluation {
  const { refs } = ctx;
  const gd = publisherGitDir(ctx);
  if (!gd) return { alarms: [{ reason: 'cannot-check' }], cannotCheck: true };
  if (!fetchPublic(ctx, gd)) return { alarms: [{ reason: 'cannot-check' }], cannotCheck: true };
  const heads = runGit(['ls-remote', '--heads', refs.public_remote], { gitDir: gd });
  if (heads.code !== 0) return { alarms: [{ reason: 'cannot-check' }], cannotCheck: true };
  const tips = new Map<string, string>();
  for (const line of heads.stdout.split('\n')) {
    const [sha, name] = line.split('\t');
    if (sha && name) tips.set(name, sha);
  }
  const mergeRef = `refs/heads/${refs.merge_branch}`;
  const mainRef = `refs/heads/${refs.release_branch}`;
  const mergeTip = tips.get(mergeRef);
  const mainTip = tips.get(mainRef);
  if (!mergeTip || !mainTip) return { alarms: [{ reason: 'cannot-check' }], cannotCheck: true };

  const rows = input.ledger ?? readLedger(ctx.paHome);
  const cache = new Set(input.ledger ? [] : state?.explained ?? []);
  const newlyExplained: string[] = [];
  const alarms: Alarm[] = [];
  const known = (x: string): boolean => rows.some((r) => r.new === x && r.status !== 'void' && EXPLAINED_KINDS.has(r.kind));
  let ghOk: boolean | undefined;

  // 1. every first-parent commit of release..merge is a ledger publication or a merged pull request
  const range = runGit(['rev-list', '--first-parent', '-n', '300', `${mainTip}..${mergeTip}`], { gitDir: gd });
  if (range.code !== 0) return { alarms: [{ reason: 'cannot-check' }], cannotCheck: true };
  for (const x of range.stdout.split('\n').filter(Boolean)) {
    if (cache.has(x) || known(x)) { newlyExplained.push(x); continue; }
    ghOk ??= ghReady(ctx);
    if (!ghOk) return { alarms: [{ reason: 'cannot-check' }], cannotCheck: true };
    if (mergedPullRequest(ctx, x)) { newlyExplained.push(x); continue; }
    alarms.push({ reason: `unexplained:${mergeRef}`, display: `unexplained:${mergeRef}` });
    break;
  }
  // 2. the release branch only moves through `promote` (ledger), or stays where it was last seen
  const promoteRows = rows.filter((r) => r.kind === 'promote' && r.status !== 'void');
  const seenMain = state?.seenTips[mainRef];
  const mainExplained = promoteRows.some((r) => r.new === mainTip || r.old === mainTip) || mainTip === seenMain
    || (seenMain === undefined && !rows.some((r) => r.kind === 'promote'));
  if (!mainExplained) alarms.push({ reason: `unexplained:${mainRef}` });
  else newlyExplained.push(mainTip);
  // 3. ancestry
  if (runGit(['merge-base', '--is-ancestor', mainTip, mergeTip], { gitDir: gd }).code !== 0) alarms.push({ reason: 'main-not-ancestor' });
  // 4. the branch list
  for (const name of tips.keys()) {
    const short = name.replace(/^refs\/heads\//, '');
    if (short === refs.merge_branch || short === refs.release_branch || short.startsWith('dependabot/')) continue;
    alarms.push({ reason: `extra-branch:${short}` });
  }
  return { alarms, explained: newlyExplained, tips: Object.fromEntries(tips) };
}

// ------------------------------------------------------------------------------------- rulesets ----
export function evalRulesets(ctx: FlowContext, input: DetectInput = {}): Evaluation & { live?: LiveRulesets } {
  try {
    let staged: LiveRulesets | undefined;
    if (input.rulesets !== undefined) {
      const given = input.rulesets as unknown;
      const list = Array.isArray(given) ? given : (given as { rulesets?: unknown[] }).rulesets ?? [];
      const keys = !Array.isArray(given) && (given as { deploy_keys?: unknown }).deploy_keys
        ? (given as { deploy_keys: LiveRulesets['keys'] }).deploy_keys : readLiveKeys(ctx);
      staged = { rulesets: list as Array<Record<string, unknown>>, keys };
    }
    const r = checkRulesets(ctx, staged);
    return { alarms: r.keys.length ? [{ reason: `differ:${r.keys.join(',')}` }] : [], live: r.live };
  } catch (e) {
    if (e instanceof CannotCheck) return { alarms: [{ reason: 'cannot-check' }], cannotCheck: true };
    throw e;
  }
}

// ---------------------------------------------------------------------------------------- scans ----
export const SCAN_STALL_MIN = 30;
export const scansRunningDir = (paHome: string): string => join(paHome, 'flow', 'scans', 'running');
export interface RunningScan { label: string; pid: number; startedMs: number; progressMs: number; file: string | null }

export function readRunningScans(ctx: FlowContext, input: DetectInput = {}): RunningScan[] {
  if (input.scans) {
    return input.scans.map((s, i) => {
      const startedMs = s.started ? new Date(s.started).getTime() : 0;
      return { label: s.label ?? `staged-${i}`, pid: Number(s.pid ?? 0), startedMs, progressMs: s.progressAt ? new Date(s.progressAt).getTime() : startedMs, file: null };
    });
  }
  const dir = scansRunningDir(ctx.paHome);
  if (!existsSync(dir)) return [];
  const out: RunningScan[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const doc = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { pid?: number; started?: string; progress?: string };
      const startedMs = doc.started ? new Date(doc.started).getTime() : statSync(join(dir, f)).mtimeMs;
      let progressMs = startedMs;
      if (doc.progress && existsSync(doc.progress)) progressMs = Math.max(progressMs, statSync(doc.progress).mtimeMs);
      out.push({ label: f.replace(/\.json$/, ''), pid: Number(doc.pid ?? 0), startedMs, progressMs, file: join(dir, f) });
    } catch { /* a half-written file is skipped */ }
  }
  return out;
}

export function evalScans(ctx: FlowContext, now: Date, input: DetectInput = {}): Evaluation & { stalled: RunningScan[] } {
  const stalled = readRunningScans(ctx, input).filter((s) => !pidAlive(s.pid) || now.getTime() - s.progressMs > SCAN_STALL_MIN * MIN);
  return { alarms: stalled.map((s) => ({ reason: `scan-stalled:${s.label}` })), stalled };
}

// ----------------------------------------------------------------------------------------- queue ----
export const QUEUE_MAX_H = 24;
export interface PendingApproval { tag: string; requestedAt: string }

/** Approvals without an outcome tag, oldest first (needs the private tags in the publisher clone). */
export function pendingApprovals(ctx: FlowContext, input: DetectInput = {}): PendingApproval[] | null {
  if (input.approvals) return input.approvals.filter((a) => !a.outcome).map((a) => ({ tag: a.tag, requestedAt: a.requestedAt })).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  const gd = publisherGitDir(ctx);
  if (!gd || !fetchPrivate(ctx, gd)) return null;
  const names = runGit(['for-each-ref', '--format=%(refname:strip=2)', 'refs/tags/approval/', 'refs/tags/outcome/'], { gitDir: gd }).stdout.split('\n').filter(Boolean);
  const outcomes = new Set(names.filter((n) => n.startsWith('outcome/')).map((n) => n.slice('outcome/'.length)));
  const out: PendingApproval[] = [];
  for (const n of names.filter((x) => x.startsWith('approval/'))) {
    if (outcomes.has(n.slice('approval/'.length))) continue;
    const body = readTagBody({ gitDir: gd }, n);
    if (body === null) continue;
    try { out.push({ tag: n, requestedAt: parseApproval(body).requestedAt }); } catch { /* malformed: publish refuses it with bad-approval */ }
  }
  return out.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}

export function evalQueue(ctx: FlowContext, now: Date, input: DetectInput = {}): Evaluation {
  const pending = pendingApprovals(ctx, input);
  if (pending === null) return { alarms: [{ reason: 'cannot-check' }], cannotCheck: true };
  const alarms: Alarm[] = [];
  for (const a of pending) {
    const ageMs = now.getTime() - new Date(a.requestedAt).getTime();
    if (ageMs > QUEUE_MAX_H * 3_600_000) alarms.push({ reason: `approval-age:${a.tag}`, display: `approval=${a.tag} ageH=${Math.floor(ageMs / 3_600_000)}` });
  }
  return { alarms };
}

// ---------------------------------------------------------------------------------------- morning ----
/** The machines whose nightly backup the morning check expects: `flow.backup_machines`, else every machine. */
export function backupMachines(ctx: FlowContext): string[] {
  return ctx.flow.backup_machines ?? ctx.flow.machines ?? [];
}

export function evalMorning(ctx: FlowContext, now: Date, state: DetectorState | null, input: DetectInput = {}): Evaluation {
  const w = lastFinishedNight(ctx, now);
  if (!w) return { alarms: [] };
  const rows = (input.nights ?? readNights(ctx.paHome)).filter((r) => r.night === w.night);
  const alarms: Alarm[] = [];
  const terminal = rows.find((r) => r.event === 'terminal');
  if (!terminal) alarms.push({ reason: 'no-terminal' });
  // every backup machine's backup done since 22:00 of that night (flow.backup_machines; default every machine).
  // A machine left out has no nightly push: its branch reaches the private repo through the 15-minute exchange,
  // whose own absence detector pages after 2 hours of failed exchanges.
  const since = atLocal(w.night, '22:00');
  for (const m of backupMachines(ctx)) {
    let seen = state?.backupSeen[m] ? new Date(state.backupSeen[m]).getTime() : 0;
    const staged = stagedStatus(input, m, now);
    if (staged && staged.phase === 'backup-done') seen = Math.max(seen, new Date(staged.at).getTime());
    if (seen < since) alarms.push({ reason: `backup-missing:${m}` });
  }
  const items = rows.filter((r) => r.event === 'terminal' && r.class === 'minor');
  return { alarms, items };
}

// -------------------------------------------------------------------------------------- dispatch ----
/** Detached `push-cadence.mjs` for the framework release flow (the release-nightly dispatch and the resume recovery). */
export function spawnCadence(ctx: FlowContext, extra: string[]): boolean {
  try {
    const c = spawn(process.execPath, [join(scriptsDir(), 'push-cadence.mjs'), '--repo', 'framework', '--flow', 'release', ...extra], {
      cwd: ctx.trunk, detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, PA_HOME: ctx.paHome, PA_PUSH_FLOW_REPO: process.env.PA_PUSH_FLOW_REPO ?? ctx.trunk },
    });
    c.on('error', () => undefined);
    c.unref();
    return true;
  } catch { return false; }
}

/** Safe recovery of `not-dispatched`: dispatch the run now and record the `dispatched` row. */
export function dispatchNow(ctx: FlowContext, night: string, now: Date): boolean {
  if (!spawnCadence(ctx, [])) return false;
  appendNight(ctx.paHome, { v: 1, night, event: 'dispatched', at: isoOf(now), runId: `detector-${isoOf(now)}`, result: null, class: null, reason: null, detail: 'detector-dispatch' });
  return true;
}

/** Safe recovery of heartbeat-stale and step-overrun: resume the newest journal. */
export function resumeNow(ctx: FlowContext): boolean {
  const j = readJournals(ctx)[0];
  return j ? spawnCadence(ctx, ['--resume', j.path]) : false;
}

/** Recovery of `no-terminal`: stop the runner's process group and write the terminal row. */
export function stopRunner(ctx: FlowContext, night: string, now: Date): void {
  const j = readJournals(ctx)[0];
  const pid = j?.doc.pid;
  if (typeof pid === 'number' && pid > 1 && pidAlive(pid)) {
    try { process.kill(process.platform === 'win32' ? pid : -pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
  }
  const disp = readNights(ctx.paHome).find((r) => r.night === night && r.event === 'dispatched');
  appendNight(ctx.paHome, { v: 1, night, event: 'terminal', at: isoOf(now), runId: disp?.runId ?? 'none', result: 'STOPPED', class: 'major', reason: 'detector-unrecovered', detail: null });
}

// ---------------------------------------------------------------------------------------- ladder ----
export type LadderOutcome = 'ok' | 'recovering' | 'standing' | 'paged' | 'page-failed';
export interface LadderArgs {
  detector: string;
  reason: string;
  night: string;
  /** Major events page at once. */
  major?: boolean;
  /** The one safe recovery, run the first time the alarm is seen. */
  recover?: () => void;
  subject: string;
  dedupKey: string;
  note?: string;
}

const flowLog = (ctx: FlowContext): string => join(ctx.paHome, 'flow', 'detector-state.json');

export function pageBody(ctx: FlowContext, check: string, night: string, reason: string, note?: string): string {
  return `check: ${check}\nnight: ${night}\nreason: ${reason}\n${note ? `${note}\n` : ''}log: ${flowLog(ctx)}\n`;
}

/** Apply 10.3 to one standing alarm. Mutates `st`; the caller saves it. */
export function applyLadder(ctx: FlowContext, st: DetectorState, now: Date, a: LadderArgs): LadderOutcome {
  const key = `${a.detector}:${a.reason}`;
  const memo = st.alarms[key];
  const iso = isoOf(now);
  const sendPage = (): LadderOutcome => {
    const ok = page({ subject: a.subject, dedupKey: a.dedupKey, body: pageBody(ctx, a.detector, a.night, a.reason, a.note) });
    const m = st.alarms[key] ?? { since: iso, last: iso, paged: false };
    st.alarms[key] = { ...m, last: iso, paged: ok };
    return ok ? 'paged' : 'page-failed';
  };
  if (a.major) {
    if (!memo) { try { a.recover?.(); } catch { /* the page still goes out */ } }
    if (memo?.paged) { st.alarms[key] = { ...memo, last: iso }; return 'standing'; }
    st.alarms[key] = memo ?? { since: iso, last: iso, paged: false };
    return sendPage();
  }
  if (!memo) {
    st.alarms[key] = { since: iso, last: iso, paged: false };
    try { a.recover?.(); } catch { /* nothing safe to do */ }
    return 'recovering';
  }
  if (memo.paged) { st.alarms[key] = { ...memo, last: iso }; return 'standing'; }
  return sendPage();
}

/** Forget the alarms of `detector` that no longer stand. */
export function clearAlarms(st: DetectorState, detector: string, standing: string[]): void {
  const keep = new Set(standing.map((r) => `${detector}:${r}`));
  for (const k of Object.keys(st.alarms)) if (k.startsWith(`${detector}:`) && !keep.has(k)) delete st.alarms[k];
}

/** Failed-read counter: returns true when this evaluation is the `limit`-th failure in a row. A success resets it. */
export function countFailure(st: DetectorState, detector: string, failed: boolean, limit: number): boolean {
  if (!failed) { st.failedFetches[detector] = 0; return false; }
  st.failedFetches[detector] = (st.failedFetches[detector] ?? 0) + 1;
  return st.failedFetches[detector] >= limit;
}

// --------------------------------------------------------------------------------------- dry run ----
/** One dry evaluation (`pa flow detect`): the alarms of detector `name`. Never recovers, never pages, never saves. */
export function detectDry(ctx: FlowContext, name: DetectorName, now: Date, input: DetectInput = {}): Alarm[] {
  const state = loadState(ctx.paHome);
  switch (name) {
    case 'on-host': return evalOnHost(ctx, now, input).alarms;
    case 'off-host': return evalOffHost(ctx, now, input).alarms;
    case 'freshness': return evalFreshness(ctx, now, input).alarms;
    case 'public-state': return evalPublicState(ctx, state, input).alarms;
    case 'rulesets': return evalRulesets(ctx, input).alarms;
    case 'morning': return evalMorning(ctx, now, state, input).alarms;
    case 'scans': return evalScans(ctx, now, input).alarms;
    case 'queue': return evalQueue(ctx, now, input).alarms;
  }
}

