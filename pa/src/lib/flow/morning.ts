/** The morning check and the backup observation behind it (build-spec 2.9 check 9, 10.2 `morning`, 2.12).
 *  Status refs keep only the latest phase, so the watch records every `backup-done` it sees in
 *  detector-state.json; the morning detector then asks whether each machine's backup landed since 22:00. */
import { type DetectorState } from './detector-state.js';
import { backupMachines, evalMorning, FLOW_SUBJECTS, localDate, applyLadder, clearAlarms, type LadderOutcome } from './detectors.js';
import { page } from './page.js';
import { getStatus, StatusError } from './status.js';
import { type FlowContext } from './run-git.js';

/** Record a `backup-done` status of any machine (only between 22:00 and 07:00 local). */
export function observeBackups(ctx: FlowContext, st: DetectorState, now: Date): void {
  const h = now.getHours();
  if (h < 22 && h >= 7) return;
  for (const m of backupMachines(ctx)) {
    try {
      const s = getStatus(ctx, m, now);
      if (s && s.phase === 'backup-done') st.backupSeen[m] = s.at;
    } catch (e) { if (!(e instanceof StatusError)) throw e; }
  }
}

export interface MorningResult { alarms: string[]; paged: LadderOutcome[]; notePaged: boolean; items: number; night: string | null }

/** The live morning check: alarms page at once (it runs once a day, so there is no "next evaluation"), and a
 *  minor item list becomes the info note. */
export function runMorning(ctx: FlowContext, st: DetectorState, now: Date): MorningResult {
  const ev = evalMorning(ctx, now, st);
  const night = localDate(new Date(now.getTime() - 12 * 3_600_000));
  const paged: LadderOutcome[] = [];
  for (const a of ev.alarms) {
    paged.push(applyLadder(ctx, st, now, {
      detector: 'morning', reason: a.reason, night, major: true,
      subject: FLOW_SUBJECTS.alarm(`morning ${a.reason}`), dedupKey: `flow:alarm:morning-${a.reason}:${night}`,
    }));
  }
  clearAlarms(st, 'morning', ev.alarms.map((a) => a.reason));
  const items = ev.items ?? [];
  let notePaged = false;
  if (items.length > 0) {
    const list = items.map((r) => `- ${r.night}: ${r.result ?? 'none'} ${r.reason ?? 'none'}`).join('\n');
    notePaged = page({
      subject: FLOW_SUBJECTS.morning(items.length), severity: 'info', dedupKey: `flow:morning:${localDate(now)}`,
      body: `check: morning\nnight: ${items[0].night}\nreason: minor-items\n${list}\n`,
    });
  }
  return { alarms: ev.alarms.map((a) => a.reason), paged, notePaged, items: items.length, night: ev.items ? items[0]?.night ?? null : null };
}
