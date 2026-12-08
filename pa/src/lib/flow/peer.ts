/** The Windows peer cycle (build-spec 2.9): six checks, each one output line
 *  `FLOW PEER <check> <OK|ALARM|SKIP|DONE> <detail>`. It scans the oldest approval that has no outcome and no
 *  verdict of this machine, watches the Mac's nightly run from outside (off-host detector, O14/O18), checks the
 *  daily freshness of the Mac's status, and writes `peer-alive` at most once an hour. */
import { spawn } from 'child_process';
import { existsSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { loadState, saveState, type DetectorState } from './detector-state.js';
import {
  applyLadder, clearAlarms, countFailure, currentWindow, evalFreshness, evalScans, FLOW_SUBJECTS, judgeOffHost, localDate, offHostRead,
  otherMachines, readRunningScans, type Alarm,
} from './detectors.js';
import { isoOf, parseApprovalName, outcomeName, verdictName } from './records.js';
import { setStatus, StatusError } from './status.js';
import { diskBelowFloor, evalDue, type Emit } from './watch.js';
import { flowNow, runGit, scriptsDir, type FlowContext } from './run-git.js';
import { pidAlive } from './lock.js';

export const scanMirrorPath = (paHome: string): string => join(paHome, 'flow', 'scan-repo.git');
const MIN = 60_000;

/** Oldest approval (any machine, including `fix`) with no outcome and no verdict of `scanner`, from `git ls-remote` tag names. */
export function nextApprovalToScan(ctx: FlowContext): { tag: string | null; ok: boolean } {
  const r = runGit(['ls-remote', '--tags', ctx.refs.private_remote, 'refs/tags/approval/*', 'refs/tags/outcome/*', `refs/tags/verdict/${ctx.refs.machine}/*`], { cwd: ctx.trunk });
  if (r.code !== 0) return { tag: null, ok: false };
  const tags = new Set<string>();
  for (const l of r.stdout.split('\n')) {
    const name = l.split('\t')[1];
    if (name && !name.endsWith('^{}')) tags.add(name.replace(/^refs\/tags\//, ''));
  }
  const approvals = [...tags].filter((t) => t.startsWith('approval/'))
    .map((t) => { try { return { tag: t, ...parseApprovalName(t) }; } catch { return null; } })
    .filter((x): x is { tag: string; machine: string; stamp: string } => x !== null)
    .sort((a, b) => (a.stamp + a.machine).localeCompare(b.stamp + b.machine));
  for (const a of approvals) {
    if (tags.has(outcomeName(a.machine, a.stamp))) continue;
    if (tags.has(verdictName(ctx.refs.machine, a.machine, a.stamp))) continue;
    return { tag: a.tag, ok: true };
  }
  return { tag: null, ok: true };
}

/** Refresh the scan mirror (section 1) and unset `remote.<private>.mirror` (O26: the clone sets it and it breaks tag pushes). */
export function refreshScanMirror(ctx: FlowContext): boolean {
  const mirror = scanMirrorPath(ctx.paHome);
  if (!existsSync(join(mirror, 'HEAD'))) {
    const url = runGit(['remote', 'get-url', ctx.refs.private_remote], { cwd: ctx.trunk });
    if (url.code !== 0) return false;
    mkdirSync(join(ctx.paHome, 'flow'), { recursive: true });
    if (runGit(['clone', '--quiet', '--mirror', url.stdout.trim(), mirror], { cwd: ctx.paHome }).code !== 0) return false;
    if (ctx.refs.private_remote !== 'origin' && runGit(['remote', 'rename', 'origin', ctx.refs.private_remote], { gitDir: mirror }).code !== 0) return false;
  }
  runGit(['config', '--unset', `remote.${ctx.refs.private_remote}.mirror`], { gitDir: mirror }); // exit 5 when already unset: fine
  return runGit(['remote', 'update', '--prune', ctx.refs.private_remote], { gitDir: mirror }).code === 0;
}

/** Spawn scan_verdict.py detached, recording the verdict tag in the private repo. */
export function spawnScan(ctx: FlowContext, approval: string): boolean {
  const mirror = scanMirrorPath(ctx.paHome);
  const args = [join(scriptsDir(), 'scan_verdict.py'), '--repo', mirror, '--approval', approval, '--scanner', ctx.refs.machine, '--record-tag', ctx.refs.private_remote,
    '--engine', ctx.flow.scan.engine, '--jobs', String(ctx.flow.scan.jobs)];
  if (ctx.flow.scan.engine_cmd) args.push('--engine-cmd', ctx.flow.scan.engine_cmd);
  try {
    const c = spawn(ctx.flow.python_bin, args, { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, PA_HOME: ctx.paHome } });
    c.on('error', () => undefined);
    c.unref();
    return true;
  } catch { return false; }
}

export async function peerCycle(ctx: FlowContext, emit: Emit): Promise<void> {
  const now = flowNow();
  const st = loadState(ctx.paHome);
  const today = localDate(now);
  const line = (check: string, kind: 'OK' | 'ALARM' | 'SKIP' | 'DONE', detail: string): void => emit(`FLOW PEER ${check} ${kind} ${detail}`);
  const step = async (check: string, fn: () => Promise<void> | void): Promise<void> => {
    try { await fn(); } catch (e) { line(check, 'ALARM', `error ${(e as Error).name}`); }
  };
  try {
    // (1) disk floor
    const disk = diskBelowFloor(ctx);
    if (disk.below) { line('disk', 'ALARM', `free=${Math.floor(disk.free * 10) / 10}GiB floor=${ctx.flow.disk_floor_gb}GiB`); return; }
    line('disk', 'OK', `free=${Number.isFinite(disk.free) ? Math.floor(disk.free) : 'unknown'}GiB`);

    // (2) + (3) the private tags, then the oldest approval that needs this machine's verdict
    await step('scan', () => {
      const running = readRunningScans(ctx);
      const stalled = evalScans(ctx, now).stalled;
      for (const s of stalled) {
        applyLadder(ctx, st, now, {
          detector: 'scans', reason: `scan-stalled:${s.label}`, night: today,
          recover: () => { if (s.pid > 1 && pidAlive(s.pid)) { try { process.kill(s.pid, 'SIGTERM'); } catch { /* gone */ } } if (s.file) rmSync(s.file, { force: true }); },
          subject: FLOW_SUBJECTS.alarm(`scans scan-stalled:${s.label}`), dedupKey: `flow:alarm:scans-${s.label}:${today}`,
        });
      }
      clearAlarms(st, 'scans', stalled.map((s) => `scan-stalled:${s.label}`));
      const live = running.filter((s) => !stalled.includes(s));
      if (live.length > 0) { line('scan', 'SKIP', `running=${live.map((s) => s.label).join(',')}`); return; }
      const next = nextApprovalToScan(ctx);
      if (!next.ok) { line('scan', 'SKIP', 'cannot-read-private-tags'); return; }
      if (!next.tag) { line('scan', 'OK', 'no approval needs a verdict'); return; }
      const spawned = st.scanSpawnedAtMs[next.tag];
      if (spawned && Date.now() - spawned < 2 * MIN) { line('scan', 'SKIP', `starting ${next.tag}`); return; }
      if (!refreshScanMirror(ctx)) { line('scan', 'ALARM', 'mirror-refresh-failed'); return; }
      if (!spawnScan(ctx, next.tag)) { line('scan', 'ALARM', 'spawn-failed'); return; }
      st.scanSpawnedAtMs[next.tag] = Date.now();
      line('scan', 'DONE', `started ${next.tag}`);
    });

    // (4) off-host detector on the Mac's status, every 30 minutes inside the Mac's window
    await step('off-host', () => {
      const w = currentWindow(ctx, now);
      if (!w) { line('off-host', 'SKIP', 'outside-window'); return; }
      if (!evalDue(st, 'off-host', now)) { line('off-host', 'SKIP', 'not-due'); return; }
      st.lastEval['off-host'] = isoOf(now);
      const r = offHostRead(ctx, now);
      let alarms: Alarm[];
      if (r.failed) {
        // O14/O18: a failed status read or a failed public ls-remote counts; two in a row are `cannot-check`, the only reason then evaluated.
        if (!countFailure(st, 'off-host', true, 2)) { line('off-host', 'SKIP', `fetch-failed ${st.failedFetches['off-host']}/2`); return; }
        alarms = [{ reason: 'cannot-check' }];
      } else {
        countFailure(st, 'off-host', false, 2);
        alarms = judgeOffHost(ctx, now, r.status).alarms;
      }
      for (const a of alarms) {
        applyLadder(ctx, st, now, {
          detector: 'off-host', reason: a.reason, night: w.night,
          subject: FLOW_SUBJECTS.alarm(`off-host ${a.reason}`), dedupKey: `flow:alarm:off-host-${a.reason}:${w.night}`,
        });
      }
      clearAlarms(st, 'off-host', alarms.map((a) => a.reason));
      if (alarms.length > 0) line('off-host', 'ALARM', alarms.map((a) => a.reason).join(',')); else line('off-host', 'OK', `night=${w.night}`);
    });

    // (5) daily freshness of the other machine's status
    await step('freshness', () => {
      if (st.lastDay['freshness'] === today) { line('freshness', 'SKIP', 'done-today'); return; }
      if (otherMachines(ctx).length === 0) { line('freshness', 'SKIP', 'no-other-machine'); return; }
      const ev = evalFreshness(ctx, now);
      const n = countFailure(st, 'freshness', !!ev.cannotCheck, 2);
      st.lastDay['freshness'] = today;
      if (ev.cannotCheck && !n) { line('freshness', 'SKIP', `cannot-check ${st.failedFetches['freshness']}/2`); return; }
      for (const a of ev.alarms) {
        applyLadder(ctx, st, now, { detector: 'freshness', reason: a.reason, night: today, subject: FLOW_SUBJECTS.alarm(`freshness ${a.reason}`), dedupKey: `flow:alarm:freshness-${a.reason}:${today}` });
      }
      clearAlarms(st, 'freshness', ev.alarms.map((a) => a.reason));
      if (ev.alarms.length > 0) line('freshness', 'ALARM', ev.alarms.map((a) => a.reason).join(',')); else line('freshness', 'OK', 'fresh');
    });

    // (6) peer-alive, at most once an hour
    await step('peer-alive', () => {
      if (st.lastPeerAlive && now.getTime() - new Date(st.lastPeerAlive).getTime() < 60 * MIN) { line('peer-alive', 'SKIP', 'within-the-hour'); return; }
      try {
        setStatus(ctx, { phase: 'peer-alive' }, now);
        st.lastPeerAlive = isoOf(now);
        line('peer-alive', 'DONE', `machine=${ctx.refs.machine}`);
      } catch (e) {
        line('peer-alive', 'ALARM', `status-set-failed ${e instanceof StatusError ? e.message : 'error'}`);
      }
    });
  } finally {
    try { saveState(ctx.paHome, st); } catch { /* the next cycle starts over */ }
  }
}

export type { DetectorState };
