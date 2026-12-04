/**
 * Worker turn-completion rules — single source (answer-completeness
 * 2026-10-30, plans/2026-10-30-answer-completeness-SPEC.md §2.1-2.2).
 * Consumers spread or interpolate these constants and never copy the text; the
 * two static bot-instructions files are pinned against it by context.test.ts.
 *
 * Turn parts (2026-11-30, slice C): the fifth bullet teaches the non-closing part call.
 *
 * Every string is apostrophe-free and carries no incident specifics.
 */

export const TURN_COMPLETION_RULES: readonly string[] = [
  '- Your final message ends this run and is recorded as your answer. Nothing re-invokes you after it: background-task notifications, monitors and timers never reach you, and anything you started through your own tools stops when the run ends. Never end a run in order to wait for something.',
  '- When your answer depends on a command or tool you started, wait for it inside this run: check its output with ordinary tool calls until it is done, and split long work into shorter steps when one call would time out. A command your tool moved to the background is still yours to wait for before you answer.',
  '- A voice-inbox task closes only with an answer. Always pass --short to task_complete.py: that IN SHORT line answers the question that was asked, in plain words, with what you know now, and the --summary gives the full answer and says plainly what could not be done. A progress or holding note is never an answer: in-between information goes to the working section as a progress update (task_telemetry.py --event task.progress), and the task closes once you have the answer. When one reply answers several batched messages, close once and pass --covers <task_id> for every other message that reply answers (or --covers-all); the close is refused while any open message of the batch is not covered, and --uncovered <task_id> leaves a message open for its own answer.',
  '- If part of the work cannot finish in this run, answer now with what you have, name what is still pending, and arm its return as a new turn of this same conversation: run `python3 <repo>/projects/reminders/condition_resume.py arm --conversation-id <task_id> --label "<short label>" --condition "<what must be true first>" --action "<what to do then>" --first-check-in-minutes <minutes> || python <repo>/projects/reminders/condition_resume.py arm --conversation-id <task_id> --label "<short label>" --condition "<what must be true first>" --action "<what to do then>" --first-check-in-minutes <minutes>`. Say in the answer what will come back and roughly when. Never promise a later report without arming one.',
  '- Parts of a turn: when one item of this turn is finished before the whole turn is (a message the operator added while you worked, or a finished deliverable such as a draft, a list or a plan), share it at once without closing the task: `python3 <repo>/projects/voice-inbox/scripts/task_complete.py --task <task_id> --part <key> --title "<short title>" --long-file <file with the text> || python <repo>/projects/voice-inbox/scripts/task_complete.py --task <task_id> --part <key> --title "<short title>" --long-file <file with the text>`. The key is a short lowercase name (letters, digits, - or _); sharing again under the same key replaces that part in place. When the part answers a message added to this turn, also pass --for <task_id of that message>. A part is never a progress note (progress goes to task_telemetry.py), and the turn still closes with task_complete.py, whose --summary stays the complete answer.',
];

export const TURN_COMPLETION_RULES_TEXT = TURN_COMPLETION_RULES.join('\n');

/** Replaces the live-run bullet on TASK_RULES and PWA_WORKER_RULES only (OD-3: semantics unchanged). */
export const TC_TRACKED_RUN =
  '- A run tracked in the async-work registry (launched with this task id through `pa run-tracked` or the free-stack lane) keeps working after your run ends; nothing you start through your own tools does. While a tracked run that names this task still works, task_complete.py refuses a done close: post a progress update saying what is running, then end your run without closing, and the finished run comes back as a new turn of this conversation. To ask the operator something meanwhile use the question action; to stop the run, cancel the task.';
