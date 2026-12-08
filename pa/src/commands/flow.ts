/** `pa flow <verb>` (branch-merge-flow, build-spec 2.5). Verbs are added one
 *  per work package to FLOW_VERBS; every verb returns its exit code and a
 *  usage error is always exit 2. */
import { spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import { loadConfig } from '../config.js';
import { paHome } from '../paths.js';
import { frameworkRootSync } from '../lib/roots.js';
import { resolveTrunkRefs, resolveFlow, isDegenerate } from '../lib/git-cadence.js';
import type { GitWorkflowConfig } from '../types.js';
import type { FlowContext } from '../lib/flow/run-git.js';
import { handover } from '../lib/flow/handover.js';
import { acquireLock, lockStatus, releaseLock } from '../lib/flow/lock.js';
import { privacyCheck } from '../lib/flow/privacy.js';
import { promote } from '../lib/flow/promote.js';
import { publishOne, publishPending, recoverLedger } from '../lib/flow/publish.js';
import { setupPublisher } from '../lib/flow/setup-publisher.js';
import { getStatus, setStatus, StatusError } from '../lib/flow/status.js';
import { flowNow } from '../lib/flow/run-git.js';
import { DETECTORS, detectDry, FLOW_SUBJECTS, localDate, pageBody, type DetectInput, type DetectorName } from '../lib/flow/detectors.js';
import { page } from '../lib/flow/page.js';
import { peerCycle } from '../lib/flow/peer.js';
import { probeNames, writePathProbe } from '../lib/flow/probe.js';
import { CannotCheck, checkRulesets } from '../lib/flow/rulesets.js';
import { watchCycle } from '../lib/flow/watch.js';

export const FLOW_USAGE =
  'Usage: pa flow <config --json | handover | publish | promote | lock | recover | status | privacy-check | setup-publisher | detect | ruleset-check | probe | watch | peer>';

/** Trunk root (O10): PA_FRAMEWORK_ROOT, else `git rev-parse --show-toplevel`
 *  of the cwd, else the framework root the pa install resolves. */
export function resolveFlowTrunk(cwd: string = process.cwd()): string {
  const env = process.env.PA_FRAMEWORK_ROOT;
  if (env && env.trim().length > 0) return env;
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const top = r.status === 0 ? r.stdout.trim() : '';
  return top.length > 0 ? top : frameworkRootSync();
}

async function flowConfigVerb(args: string[]): Promise<number> {
  if (args.length !== 1 || args[0] !== '--json') {
    console.error(FLOW_USAGE);
    return 2;
  }
  let gw: GitWorkflowConfig | undefined;
  try {
    gw = (await loadConfig()).git_workflow;
  } catch (err) {
    console.error(`[config] ${(err as Error).message}; using the single-remote defaults`);
  }
  const refs = resolveTrunkRefs(gw);
  const out = {
    refs,
    flow: resolveFlow(gw),
    degenerate: isDegenerate(refs),
    paHome: paHome(),
    trunk: resolveFlowTrunk(),
  };
  console.log(JSON.stringify(out));
  return 0;
}

/** The resolved context of a flow verb: trunk (O10), ref map, flow block, PA_HOME. */
export async function loadFlowContext(): Promise<FlowContext> {
  let gw: GitWorkflowConfig | undefined;
  try {
    gw = (await loadConfig()).git_workflow;
  } catch (err) {
    console.error(`[config] ${(err as Error).message}; using the single-remote defaults`);
  }
  const refs = resolveTrunkRefs(gw);
  return { trunk: resolveFlowTrunk(), refs, flow: resolveFlow(gw), paHome: paHome(), degenerate: isDegenerate(refs) };
}

interface OptSpec { values?: string[]; flags?: string[] }
interface Parsed { v: Record<string, string>; f: Set<string>; pos: string[] }

/** Strict option parser: unknown options, a missing value or a repeated option make it return null (usage error). */
function parseArgs(args: string[], spec: OptSpec): Parsed | null {
  const out: Parsed = { v: {}, f: new Set(), pos: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (spec.flags?.includes(a)) { out.f.add(a); continue; }
    if (spec.values?.includes(a)) {
      const val = args[i + 1];
      if (val === undefined || a in out.v) return null;
      out.v[a] = val;
      i++;
      continue;
    }
    if (a.startsWith('--')) return null;
    out.pos.push(a);
  }
  return out;
}

function usage(msg: string): number {
  console.error(msg);
  return 2;
}
function emit(lines: string[]): void {
  for (const l of lines) console.log(l);
}
const nonNeg = (s: string | undefined): number | null => {
  if (s === undefined) return 0;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

async function handoverVerb(args: string[]): Promise<number> {
  const p = parseArgs(args, { values: ['--message-file', '--task', '--commit', '--branch'], flags: ['--fix'] });
  if (!p || p.pos.length > 0 || !p.v['--message-file']) return usage('Usage: pa flow handover --message-file <f> [--task <id>] | --fix --commit <F> --branch fix/<d>-<n> --message-file <f>');
  const fix = p.f.has('--fix');
  if (fix !== ('--commit' in p.v) || fix !== ('--branch' in p.v)) return usage('Usage: --fix needs --commit and --branch; they are not valid without --fix');
  const ctx = await loadFlowContext();
  const r = handover(ctx, { messageFile: p.v['--message-file'], task: p.v['--task'], fix: fix ? { commit: p.v['--commit'], branch: p.v['--branch'] } : undefined });
  emit(r.lines);
  return r.code;
}

async function publishVerb(args: string[]): Promise<number> {
  const p = parseArgs(args, { values: ['--approval', '--wait-min', '--lock-holder'], flags: ['--pending'] });
  const wait = p ? nonNeg(p.v['--wait-min']) : null;
  if (!p || p.pos.length > 0 || wait === null) return usage('Usage: pa flow publish --approval <tag> [--wait-min <n>] [--lock-holder <h>] | publish --pending [--wait-min <n>]');
  const pending = p.f.has('--pending');
  if (pending === ('--approval' in p.v) || (pending && '--lock-holder' in p.v)) return usage('Usage: publish takes --approval <tag> or --pending, not both');
  const ctx = await loadFlowContext();
  if (pending) {
    const r = await publishPending(ctx, { waitMin: wait });
    emit(r.lines);
    return r.code;
  }
  const r = await publishOne(ctx, p.v['--approval'], { waitMin: wait, lockHolder: p.v['--lock-holder'] });
  console.log(r.line);
  return r.code;
}

async function promoteVerb(args: string[]): Promise<number> {
  const p = parseArgs(args, { values: ['--to', '--expect', '--lock-holder'] });
  if (!p || p.pos.length > 0 || !p.v['--to'] || !p.v['--expect']) return usage('Usage: pa flow promote --to <M> --expect <R> [--lock-holder <h>]');
  const r = await promote(await loadFlowContext(), { to: p.v['--to'], expect: p.v['--expect'], lockHolder: p.v['--lock-holder'] });
  console.log(r.line);
  return r.code;
}

async function lockVerb(args: string[]): Promise<number> {
  const sub = args[0];
  const U = 'Usage: pa flow lock acquire --holder <h> --pid <n> [--wait-sec <s>] | release --holder <h> | status';
  const ctxPaHome = paHome();
  if (sub === 'acquire') {
    const p = parseArgs(args.slice(1), { values: ['--holder', '--pid', '--wait-sec'] });
    const pid = p ? Number(p.v['--pid']) : NaN;
    const wait = p ? nonNeg(p.v['--wait-sec']) : null;
    if (!p || p.pos.length > 0 || !p.v['--holder'] || !Number.isInteger(pid) || pid <= 0 || wait === null) return usage(U);
    const r = await acquireLock(ctxPaHome, p.v['--holder'], pid, wait);
    if (r.ok) { console.log(`FLOW LOCK ACQUIRED holder=${p.v['--holder']}`); return 0; }
    console.log(`FLOW LOCK BUSY holder=${r.holder} pid=${r.pid}`);
    return 9;
  }
  if (sub === 'release') {
    const p = parseArgs(args.slice(1), { values: ['--holder'] });
    if (!p || p.pos.length > 0 || !p.v['--holder']) return usage(U);
    console.log(releaseLock(ctxPaHome, p.v['--holder']) === 'released' ? `FLOW LOCK RELEASED holder=${p.v['--holder']}` : 'FLOW LOCK NOT-HELD');
    return 0;
  }
  if (sub === 'status') {
    if (args.length !== 1) return usage(U);
    const st = lockStatus(ctxPaHome);
    console.log(st.held ? `FLOW LOCK HELD holder=${st.info.holder} pid=${st.info.pid} ageMin=${st.ageMin}` : 'FLOW LOCK NOT-HELD');
    return 0;
  }
  return usage(U);
}

async function recoverVerb(args: string[]): Promise<number> {
  if (args.length !== 0) return usage('Usage: pa flow recover');
  const ctx = await loadFlowContext();
  const r = await recoverLedger(ctx);
  if (r.busy) { console.log(`FLOW LOCK BUSY holder=${r.busy.holder} pid=${r.busy.pid}`); return 9; }
  if (r.unreachable > 0) { console.log(`FLOW RECOVER FAILED unreachable=${r.unreachable}`); return 1; }
  console.log(`FLOW RECOVER done=${r.done} void=${r.void} unexplained=${r.unexplained}`);
  return r.unexplained > 0 ? 8 : 0;
}

async function statusVerb(args: string[]): Promise<number> {
  const U = 'Usage: pa flow status set --phase <p> [--run <id>] [--night <d>] [--result <r>] | status get <machine> --json';
  if (args[0] === 'set') {
    const p = parseArgs(args.slice(1), { values: ['--phase', '--run', '--night', '--result'] });
    if (!p || p.pos.length > 0 || !p.v['--phase']) return usage(U);
    const ctx = await loadFlowContext();
    try {
      const rec = setStatus(ctx, { phase: p.v['--phase'], run: p.v['--run'], night: p.v['--night'], result: p.v['--result'] }, flowNow());
      console.log(`FLOW STATUS SET machine=${rec.machine} phase=${rec.phase}`);
      return 0;
    } catch (e) {
      console.log(`FLOW STATUS FAILED ${e instanceof StatusError ? e.message : 'error'}`);
      return 1;
    }
  }
  if (args[0] === 'get') {
    const p = parseArgs(args.slice(1), { flags: ['--json'] });
    if (!p || !p.f.has('--json') || p.pos.length !== 1) return usage(U);
    const ctx = await loadFlowContext();
    try {
      const rec = getStatus(ctx, p.pos[0], flowNow());
      if (!rec) { console.log(`FLOW STATUS MISSING ${p.pos[0]}`); return 1; }
      console.log(JSON.stringify(rec));
      return 0;
    } catch (e) {
      console.log(`FLOW STATUS FAILED ${e instanceof StatusError ? e.message : 'error'}`);
      return 1;
    }
  }
  return usage(U);
}

async function privacyVerb(args: string[]): Promise<number> {
  const p = parseArgs(args, { values: ['--commit', '--since'] });
  if (!p || p.pos.length > 0 || !p.v['--commit'] || !p.v['--since']) return usage('Usage: pa flow privacy-check --commit <M> --since <R>');
  const r = privacyCheck(await loadFlowContext(), { commit: p.v['--commit'], since: p.v['--since'] });
  console.log(r.line);
  return r.code;
}

async function setupPublisherVerb(args: string[]): Promise<number> {
  if (args.length !== 0) return usage('Usage: pa flow setup-publisher');
  const r = setupPublisher(await loadFlowContext());
  console.log(r.line);
  return r.code;
}

async function detectVerb(args: string[]): Promise<number> {
  const U = `Usage: pa flow detect <${DETECTORS.join('|')}> [--as-of <ISO>] [--input <json>]`;
  const p = parseArgs(args, { values: ['--as-of', '--input'] });
  if (!p || p.pos.length !== 1 || !(DETECTORS as readonly string[]).includes(p.pos[0])) return usage(U);
  let now = flowNow();
  if ('--as-of' in p.v) {
    const d = new Date(p.v['--as-of']);
    if (Number.isNaN(d.getTime())) return usage(U);
    now = d;
  }
  let input: DetectInput = {};
  if ('--input' in p.v) {
    try { input = JSON.parse(readFileSync(p.v['--input'], 'utf8')) as DetectInput; } catch { return usage(`${U}\n--input must name a readable JSON file`); }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return usage(`${U}\n--input must hold a JSON object`);
  }
  const name = p.pos[0] as DetectorName;
  const alarms = detectDry(await loadFlowContext(), name, now, input);
  if (alarms.length === 0) { console.log(`FLOW DETECT ${name} OK`); return 0; }
  console.log(`FLOW DETECT ${name} ALARM ${alarms[0].display ?? alarms[0].reason}`);
  return 8;
}

async function rulesetCheckVerb(args: string[]): Promise<number> {
  if (args.length !== 0) return usage('Usage: pa flow ruleset-check');
  try {
    const r = checkRulesets(await loadFlowContext());
    if (r.keys.length === 0) { console.log('FLOW RULESETS EQUAL'); return 0; }
    console.log(`FLOW RULESETS DIFFER ${r.keys.join(',')}`);
    return 8;
  } catch (e) {
    if (e instanceof CannotCheck) { console.log(`FLOW RULESETS CANNOT-CHECK ${e.why}`); return 8; }
    throw e;
  }
}

async function probeVerb(args: string[]): Promise<number> {
  if (args.length !== 1 || args[0] !== 'write-path') return usage('Usage: pa flow probe write-path');
  const ctx = await loadFlowContext();
  let r;
  try { r = writePathProbe(ctx); } catch {
    console.log('FLOW PROBE write-path ALARM cannot-check probe-setup');
    return 8;
  }
  const accepted = probeNames(r);
  if (accepted.length > 0) {
    const what = `probe-accepted:${accepted.join(',')}`;
    page({ subject: FLOW_SUBJECTS.rulesets(what), dedupKey: `flow:rulesets:${localDate(flowNow())}`, body: pageBody(ctx, 'probe write-path', localDate(flowNow()), what) });
    console.log(`FLOW PROBE write-path ACCEPTED ${accepted.join(',')}`);
    return 8;
  }
  if (r.main === 'refused' && r.merge === 'refused' && r.create === 'refused') {
    console.log('FLOW PROBE write-path REFUSED main=refused merge=refused create=refused');
    return 0;
  }
  console.log(`FLOW PROBE write-path ALARM cannot-check main=${r.main} merge=${r.merge} create=${r.create}`);
  return 8;
}

async function watchVerb(args: string[]): Promise<number> {
  if (args.length !== 0) return usage('Usage: pa flow watch');
  await watchCycle(await loadFlowContext(), (l) => console.log(l));
  return 0;
}

async function peerVerb(args: string[]): Promise<number> {
  if (args.length !== 0) return usage('Usage: pa flow peer');
  await peerCycle(await loadFlowContext(), (l) => console.log(l));
  return 0;
}

function guarded(name: string, fn: (args: string[]) => Promise<number>): (args: string[]) => Promise<number> {
  return async (args) => {
    try { return await fn(args); } catch (err) {
      // Fixed form only: a thrown error may carry an absolute path or scanned text in its message.
      const code = (err as NodeJS.ErrnoException)?.code;
      console.log(`FLOW ${name.toUpperCase()} FAILED reason=${typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'internal'}`);
      return 1;
    }
  };
}

const FLOW_VERBS: Record<string, (args: string[]) => Promise<number>> = {
  config: flowConfigVerb,
  handover: guarded('handover', handoverVerb),
  publish: guarded('publish', publishVerb),
  promote: guarded('promote', promoteVerb),
  lock: guarded('lock', lockVerb),
  recover: guarded('recover', recoverVerb),
  status: guarded('status', statusVerb),
  'privacy-check': guarded('privacy-check', privacyVerb),
  'setup-publisher': guarded('setup-publisher', setupPublisherVerb),
  detect: guarded('detect', detectVerb),
  'ruleset-check': guarded('ruleset-check', rulesetCheckVerb),
  probe: guarded('probe', probeVerb),
  watch: guarded('watch', watchVerb),
  peer: guarded('peer', peerVerb),
};

export async function flowCommand(args: string[]): Promise<number> {
  const verb = args[0];
  const fn = verb ? FLOW_VERBS[verb] : undefined;
  if (!fn) {
    console.error(FLOW_USAGE);
    return 2;
  }
  return fn(args.slice(1));
}
