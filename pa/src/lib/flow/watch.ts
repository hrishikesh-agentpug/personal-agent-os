/** The Mac watch cycle (build-spec 2.9): eleven checks, each one output line
 *  `FLOW WATCH <check> <OK|ALARM|SKIP|DONE> <detail>`. The cycle is the live path of the detectors: it applies the
 *  escalation ladder of 10.3 (one safe recovery, a page when the alarm still stands at the next evaluation,
 *  major events at once) and keeps its memory in detector-state.json. A check that throws prints
 *  `ALARM error` and never stops the cycle. */
import { statfsSync } from 'fs';
import { loadState, saveState, type DetectorState } from './detector-state.js';
import {
  applyLadder, clearAlarms, countFailure, currentWindow, detectDry, dispatchNow, evalFreshness, evalOnHost, evalPublicState, evalQueue,
  evalRulesets, evalScans, FLOW_SUBJECTS, localDate, resetCapsCache, resumeNow, stopRunner, otherMachines, type Alarm, type Evaluation,
} from './detectors.js';
import { observeBackups, runMorning } from './morning.js';
import { page } from './page.js';
import { writePathProbe, probeNames } from './probe.js';
import { publishPending, publisherGitDir, recoverLedger } from './publish.js';
import { expectedRulesets, ghReady, runGh } from './rulesets.js';
import { isoOf } from './records.js';
import { flowNow, type FlowContext } from './run-git.js';
import { pageBody } from './detectors.js';

export type Emit = (line: string) => void;
const MIN = 60_000;
export const PR_COMMENT = 'Pull requests go to the merge branch; this one was re-targeted. main moves only by the nightly release.';

/** Free GiB on the volume of PA_HOME; PA_FLOW_DISK_FREE_GB replaces the measurement (2.5 seams). */
export function diskFreeGb(paHome: string): number {
  const seam = process.env.PA_FLOW_DISK_FREE_GB;
  if (seam !== undefined && seam.trim() !== '' && Number.isFinite(Number(seam))) return Number(seam);
  try { const s = statfsSync(paHome); return (Number(s.bavail) * Number(s.bsize)) / 2 ** 30; } catch { return Number.POSITIVE_INFINITY; }
}

/** Check 1 of both cycles. Pages and returns true when below the floor. */
export function diskBelowFloor(ctx: FlowContext): { below: boolean; free: number } {
  const free = diskFreeGb(ctx.paHome);
  const floor = ctx.flow.disk_floor_gb;
  if (free >= floor) return { below: false, free };
  page({
    subject: FLOW_SUBJECTS.disk(floor, ctx.refs.machine), dedupKey: `flow:disk:${ctx.refs.machine}`,
    body: pageBody(ctx, 'disk', localDate(flowNow()), `disk-below-${floor}-gib`, `free GiB: ${Math.floor(free * 10) / 10}`),
  });
  return { below: true, free };
}

/** True when `detector` was last evaluated at least `everyMin` minutes before `now` (29 for a 30-minute cadence: cycles are 5 minutes apart). */
export function evalDue(st: DetectorState, detector: string, now: Date, everyMin = 30): boolean {
  const last = st.lastEval[detector];
  return !last || now.getTime() - new Date(last).getTime() >= (everyMin - 1) * MIN;
}
const dailyDue = (st: DetectorState, name: string, now: Date): boolean => st.lastDay[name] !== localDate(now);

/** The most recent Sunday 12:00 local at or before `now`. */
export function lastSunday1200(now: Date): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0, 0);
  d.setDate(d.getDate() - d.getDay());
  if (d.getTime() > now.getTime()) d.setDate(d.getDate() - 7);
  return d;
}

const names = (alarms: Alarm[]): string => alarms.map((a) => a.reason).join(',');

/** Apply the ladder to an evaluation of a non-window detector. Returns the printed kind and detail. */
function ladderAll(ctx: FlowContext, st: DetectorState, now: Date, detector: string, ev: Evaluation, opts: {
  night: string; major?: (reason: string) => boolean; recover?: (reason: string) => (() => void) | undefined;
  subject?: (reason: string) => string; dedup?: (reason: string) => string;
}): void {
  for (const a of ev.alarms) {
    applyLadder(ctx, st, now, {
      detector, reason: a.reason, night: opts.night, major: opts.major?.(a.reason) ?? false, recover: opts.recover?.(a.reason),
      subject: opts.subject?.(a.reason) ?? FLOW_SUBJECTS.alarm(`${detector} ${a.reason}`),
      dedupKey: opts.dedup?.(a.reason) ?? `flow:alarm:${detector}-${a.reason}:${opts.night}`,
    });
  }
  clearAlarms(st, detector, ev.alarms.map((a) => a.reason));
}

// -------------------------------------------------------------------------------------- the cycle ----
export async function watchCycle(ctx: FlowContext, emit: Emit): Promise<void> {
  const now = flowNow();
  resetCapsCache(); // one runner `--print-caps` spawn per cycle (O33)
  const st = loadState(ctx.paHome);
  const today = localDate(now);
  const line = (check: string, kind: 'OK' | 'ALARM' | 'SKIP' | 'DONE', detail: string): void => emit(`FLOW WATCH ${check} ${kind} ${detail}`);
  const step = async (check: string, fn: () => Promise<void> | void): Promise<void> => {
    try { await fn(); } catch (e) { line(check, 'ALARM', `error ${(e as Error).name}`); }
  };
  try {
    // (1) disk floor
    const disk = diskBelowFloor(ctx);
    if (disk.below) { line('disk', 'ALARM', `free=${Math.floor(disk.free * 10) / 10}GiB floor=${ctx.flow.disk_floor_gb}GiB`); return; }
    line('disk', 'OK', `free=${Number.isFinite(disk.free) ? Math.floor(disk.free) : 'unknown'}GiB`);

    // (2) recover
    await step('recover', async () => {
      const r = await recoverLedger(ctx);
      if (r.busy) line('recover', 'SKIP', `lock-busy holder=${r.busy.holder}`);
      else if (r.unreachable > 0) line('recover', 'SKIP', `unreachable=${r.unreachable}`);
      else if (r.unexplained > 0) line('recover', 'ALARM', `done=${r.done} void=${r.void} unexplained=${r.unexplained}`);
      else line('recover', r.done + r.void > 0 ? 'DONE' : 'OK', `done=${r.done} void=${r.void} unexplained=0`);
    });

    // (3) publish --pending --wait-min 0
    await step('publish-pending', async () => {
      if (!publisherGitDir(ctx)) { line('publish-pending', 'SKIP', 'no-publisher-clone'); return; }
      const r = await publishPending(ctx, { waitMin: 0 });
      line('publish-pending', r.code === 0 ? 'DONE' : 'ALARM', (r.lines[r.lines.length - 1] ?? '').replace(/^FLOW PUBLISH /, ''));
    });

    // (4) pull requests aimed at the release branch are re-targeted to the merge branch
    await step('pr-retarget', () => {
      const repo = ctx.flow.public_repo;
      if (!repo) { line('pr-retarget', 'SKIP', 'no-public-repo'); return; }
      if (!ghReady(ctx)) { line('pr-retarget', 'SKIP', 'gh-unavailable'); return; }
      const l = runGh(ctx, ['pr', 'list', '-R', repo, '--base', ctx.refs.release_branch, '--state', 'open', '--json', 'number']);
      let nums: number[];
      try { nums = (JSON.parse(l.stdout || '[]') as Array<{ number: number }>).map((p) => p.number).filter((n) => Number.isInteger(n)); } catch { nums = []; }
      if (l.code !== 0) { line('pr-retarget', 'SKIP', 'gh-list-failed'); return; }
      let failed = 0;
      for (const n of nums) {
        const e = runGh(ctx, ['pr', 'edit', String(n), '-R', repo, '--base', ctx.refs.merge_branch]);
        const c = e.code === 0 ? runGh(ctx, ['pr', 'comment', String(n), '-R', repo, '--body', PR_COMMENT]) : e;
        if (e.code !== 0 || c.code !== 0) failed++;
      }
      if (failed > 0) line('pr-retarget', 'ALARM', `failed=${failed} of ${nums.length}`);
      else line('pr-retarget', nums.length > 0 ? 'DONE' : 'OK', `retargeted=${nums.length}`);
    });

    // (5) public state
    await step('public-state', () => {
      const ev = evalPublicState(ctx, st);
      const standing = publicStanding(ctx, st, ev);
      if (ev.cannotCheck) {
        const n = st.failedFetches['public-state'] ?? 0;
        if (!standing) { line('public-state', 'SKIP', `cannot-check ${n}/12`); return; }
      } else {
        const mainRef = `refs/heads/${ctx.refs.release_branch}`;
        if (ev.tips && !ev.alarms.some((a) => a.reason === `unexplained:${mainRef}`)) st.seenTips[mainRef] = ev.tips[mainRef];
        st.explained = [...new Set([...st.explained, ...(ev.explained ?? [])])].slice(-500);
      }
      const eff = standing ? [{ reason: 'cannot-check' }] : ev.alarms;
      ladderAll(ctx, st, now, 'public-state', { alarms: eff }, {
        night: today,
        major: (r) => r.startsWith('unexplained:'),
        subject: (r) => (r.startsWith('unexplained:') ? FLOW_SUBJECTS.unexplained(r.slice('unexplained:'.length)) : FLOW_SUBJECTS.alarm(`public-state ${r}`)),
        dedup: (r) => (r.startsWith('unexplained:') ? `flow:unexplained:${(ev.tips?.[r.slice('unexplained:'.length)] ?? 'unknown').slice(0, 12)}` : `flow:alarm:public-state-${r}:${today}`),
      });
      if (eff.length > 0) line('public-state', 'ALARM', names(eff)); else line('public-state', 'OK', 'tips explained');
    });

    // (6) rulesets
    let rulesetsChanged = false;
    let rulesetsSeen = 0;
    await step('rulesets', () => {
      const ev = evalRulesets(ctx);
      const n = countFailure(st, 'rulesets', !!ev.cannotCheck, 12);
      if (ev.cannotCheck && !n) { line('rulesets', 'SKIP', `cannot-check ${st.failedFetches['rulesets']}/12`); return; }
      if (ev.live) {
        for (const e of expectedRulesets(ctx.refs)) {
          const l = ev.live.rulesets.find((r) => r.name === e.name);
          const u = typeof l?.updated_at === 'string' ? l.updated_at : undefined;
          if (u !== undefined) { rulesetsSeen++; if (st.rulesetsUpdatedAt[e.short] !== u) { rulesetsChanged = true; st.rulesetsUpdatedAt[e.short] = u; } }
        }
      }
      ladderAll(ctx, st, now, 'rulesets', ev, {
        night: today, major: (r) => r.startsWith('differ:'),
        subject: (r) => (r.startsWith('differ:') ? FLOW_SUBJECTS.rulesets(r) : FLOW_SUBJECTS.alarm(`rulesets ${r}`)),
        dedup: (r) => (r.startsWith('differ:') ? `flow:rulesets:${today}` : `flow:alarm:rulesets-${r}:${today}`),
      });
      if (ev.alarms.length > 0) line('rulesets', 'ALARM', names(ev.alarms)); else line('rulesets', 'OK', 'EQUAL');
    });

    // (7) queue age: an approval with no outcome older than 24 hours pages at once
    await step('queue', () => {
      const ev = evalQueue(ctx, now);
      ladderAll(ctx, st, now, 'queue', ev, {
        night: today, major: () => true,
        subject: (r) => (r.startsWith('approval-age:') ? FLOW_SUBJECTS.queued24(r.slice('approval-age:'.length)) : FLOW_SUBJECTS.alarm(`queue ${r}`)),
        dedup: (r) => (r.startsWith('approval-age:') ? `flow:queued24:${r.slice('approval-age:'.length)}` : `flow:alarm:queue-${r}:${today}`),
      });
      if (ev.alarms.length > 0) line('queue', 'ALARM', ev.alarms.map((a) => a.display ?? a.reason).join(',')); else line('queue', 'OK', 'none over 24h');
    });

    // scans (10.2: every cycle): a stalled scan is killed; its state carries and the next run restarts it
    await step('scans', () => {
      const ev = evalScans(ctx, now);
      for (const s of ev.stalled) {
        applyLadder(ctx, st, now, {
          detector: 'scans', reason: `scan-stalled:${s.label}`, night: today,
          recover: () => { if (s.pid > 1) { try { process.kill(s.pid, 'SIGTERM'); } catch { /* gone */ } } },
          subject: FLOW_SUBJECTS.alarm(`scans scan-stalled:${s.label}`), dedupKey: `flow:alarm:scans-${s.label}:${today}`,
        });
      }
      clearAlarms(st, 'scans', ev.alarms.map((a) => a.reason));
      if (ev.alarms.length > 0) line('scans', 'ALARM', names(ev.alarms)); else line('scans', 'OK', 'none stalled');
    });

    // (8) on-host detector, every 30 minutes inside the window
    await step('on-host', () => {
      const w = currentWindow(ctx, now);
      if (!w) { line('on-host', 'SKIP', 'outside-window'); return; }
      if (!evalDue(st, 'on-host', now)) { line('on-host', 'SKIP', 'not-due'); return; }
      st.lastEval['on-host'] = isoOf(now);
      const ev = evalOnHost(ctx, now);
      ladderAll(ctx, st, now, 'on-host', ev, {
        night: w.night, major: (r) => r === 'no-terminal',
        recover: (r) => (r === 'not-dispatched' ? () => { dispatchNow(ctx, w.night, now); }
          : r === 'no-terminal' ? () => stopRunner(ctx, w.night, now) : () => { resumeNow(ctx); }),
      });
      if (ev.alarms.length > 0) line('on-host', 'ALARM', names(ev.alarms)); else line('on-host', 'OK', `night=${w.night}`);
    });

    // (9) morning check at the first cycle at or after 06:30
    await step('morning', () => {
      observeBackups(ctx, st, now);
      if (!ctx.flow.nightly) { line('morning', 'SKIP', 'no-nightly'); return; }
      if (now.getHours() * 60 + now.getMinutes() < 6 * 60 + 30) { line('morning', 'SKIP', 'before-06:30'); return; }
      if (!dailyDue(st, 'morning', now)) { line('morning', 'SKIP', 'done-today'); return; }
      st.lastDay['morning'] = today;
      const r = runMorning(ctx, st, now);
      if (r.alarms.length > 0) line('morning', 'ALARM', r.alarms.join(','));
      else line('morning', 'DONE', `items=${r.items}`);
    });

    // (10) write-path probe: first cycle at or after Sunday 12:00, and when a ruleset was edited
    await step('probe', () => {
      const sun = lastSunday1200(now);
      const weekly = !st.lastProbe || new Date(st.lastProbe).getTime() < sun.getTime();
      const due = rulesetsSeen > 0 && (weekly || rulesetsChanged);
      if (!due) { line('probe', 'SKIP', rulesetsSeen === 0 ? 'no-rulesets' : 'not-due'); return; }
      st.lastProbe = isoOf(now);
      const r = writePathProbe(ctx);
      const accepted = probeNames(r);
      const unknown = (['main', 'merge', 'create'] as const).filter((k) => r[k] === 'unknown');
      if (accepted.length > 0) {
        applyLadder(ctx, st, now, { detector: 'probe', reason: `probe-accepted:${accepted.join(',')}`, night: today, major: true,
          subject: FLOW_SUBJECTS.rulesets(`probe-accepted:${accepted.join(',')}`), dedupKey: `flow:rulesets:${today}` });
        line('probe', 'ALARM', `accepted=${accepted.join(',')}`);
      } else if (unknown.length > 0) {
        line('probe', 'ALARM', `cannot-check ${unknown.join(',')}`);
      } else {
        clearAlarms(st, 'probe', []);
        line('probe', 'OK', 'REFUSED main=refused merge=refused create=refused');
      }
    });

    // (11) daily freshness of the other machines' status refs
    await step('freshness', () => {
      if (!dailyDue(st, 'freshness', now)) { line('freshness', 'SKIP', 'done-today'); return; }
      if (otherMachines(ctx).length === 0) { line('freshness', 'SKIP', 'no-other-machine'); return; }
      const ev = evalFreshness(ctx, now);
      const n = countFailure(st, 'freshness', !!ev.cannotCheck, 2);
      if (ev.cannotCheck && !n) { st.lastDay['freshness'] = today; line('freshness', 'SKIP', `cannot-check ${st.failedFetches['freshness']}/2`); return; }
      st.lastDay['freshness'] = today;
      ladderAll(ctx, st, now, 'freshness', ev, { night: today });
      if (ev.alarms.length > 0) line('freshness', 'ALARM', names(ev.alarms)); else line('freshness', 'OK', 'fresh');
    });
  } finally {
    try { saveState(ctx.paHome, st); } catch { /* the next cycle starts its counters over */ }
  }
}

/** public-state counter: true when 12 failed cycles in a row have passed (then `cannot-check` stands as an alarm). */
function publicStanding(_ctx: FlowContext, st: DetectorState, ev: Evaluation): boolean {
  return countFailure(st, 'public-state', !!ev.cannotCheck, 12);
}

// re-exported so the dry path and the cycles share one list of detectors
export { detectDry };
