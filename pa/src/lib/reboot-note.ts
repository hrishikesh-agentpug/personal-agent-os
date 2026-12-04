// --- Machine reboot facts (2026-11-29 incident) -------------------------------------
// A server restart mid-run is ordinary and the resume head already says so;
// a MACHINE reboot is not: the run's one-shot step (restart the machine, a
// reboot, a shutdown) may already have TAKEN EFFECT before the resumed worker
// starts. The resume/re-dispatch goal states, from the OS boot time, that the
// reboot already happened, so the worker confirms the machine is up and closes
// instead of restarting it a second time.
//
// Single home of the note text: BOTH the voice-inbox restart-adoption resume /
// re-dispatch heads (vi src imports this module through pa/dist — the
// followup-engine lane-key precedent) and pa's voice-inbox-fallback replay
// arms (the ledger row's ORIGINAL request_text is re-injected verbatim, so
// "Restart the machine" must not survive the reboot it caused) consume the
// SAME strings from here. The helpers moved here verbatim from
// projects/voice-inbox/src/restart-adoption.ts (wave 1, commit 0667a62); the
// vi module re-exports the four so its existing exports and tests keep
// working unchanged.

import os from 'node:os';

/** Wall-clock ms of the machine's current boot (now − OS uptime). A run whose
 *  createdAt predates this instant spans a machine reboot. */
export function machineBootTimeMs(): number {
  return Date.now() - os.uptime() * 1000;
}

/** Marker inside a reboot note: its presence in a restart head line proves a
 *  note was carried there, independent of re-parsing the timestamp. */
export const REBOOT_DONE_MARKER = 'ALREADY HAPPENED';

/** The note's first/last fragments. Exported because vi's `extractRebootNote`
 *  (the carried-note scanner in restart-adoption.ts) extracts the note from a
 *  head line by the same lead/tail — one home for the text, no cross-package
 *  string copy that could drift. */
export const REBOOT_NOTE_LEAD = 'The machine itself rebooted at ';
export const REBOOT_NOTE_TAIL = 'close the task.';

/** The one-sentence reboot fact a resume/re-dispatch head carries when the run
 *  started before the machine's current boot (or when an earlier head carried
 *  it). ONE line, no '\n' — it lives inside the head line. */
export function rebootNote(bootTimeMs: number): string {
  return `The machine itself rebooted at ${new Date(bootTimeMs).toISOString()}, after this run started, so any restart, reboot or shutdown this run was doing has ${REBOOT_DONE_MARKER}: do not restart, reboot or shut down the machine again; confirm it is back up and close the task.`;
}

/** The one-shot guard, appended to EVERY resume head (reboot or not): a
 *  repeated head must never blindly repeat the earlier run's one-shot steps. */
export const ONE_SHOT_GUARD =
  'Before repeating any one-shot step from the earlier run (a restart, a message send, a payment, a deploy), first check whether it already took effect, and never repeat it blindly.';

/** Whether a run that started at `startIso` spans the machine's current boot:
 *  both instants finite and the boot strictly AFTER the run's start. Garbage
 *  or missing start (or no boot) reads as false — the note never applies on a
 *  timestamp this rule cannot read. Never throws. */
export function rebootAppliesSince(startIso: string | undefined, bootTimeMs?: number): boolean {
  const runStart = startIso === undefined ? Number.NaN : Date.parse(startIso);
  return (
    bootTimeMs !== undefined &&
    Number.isFinite(bootTimeMs) &&
    Number.isFinite(runStart) &&
    bootTimeMs > runStart
  );
}
