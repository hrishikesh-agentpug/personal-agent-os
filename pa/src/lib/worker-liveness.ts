/**
 * Pure liveness-classification helpers for worker-pids (2026-11-11
 * dispatch-self-adoption incident, plans/2026-11-11-dispatch-self-adoption-fix-briefs/WL-1.md).
 *
 * Root design flaw they close: the old liveness sets only asked "is this pid
 * alive and old enough" — never WHO the process is. After a bot restart,
 * Windows pid recycling put the NEW bot's pid inside a stale entry's
 * `descendants`, the bot adopted its own pid as a "live worker", rewrote
 * `spawnedBy` to itself, refused every dispatch on the resource
 * ("worker already active") and kept the entry alive ~50 minutes. Rule now
 * pinned here: a supervisor never counts as a live worker — a worker's child
 * can never be its parent supervisor, and a supervisor-shaped process never
 * proves a worker is alive.
 *
 * Pure by contract: no imports, no I/O — callers hand in cmdlines from their
 * own process snapshot.
 */

/** Cmdline shapes marking a SUPERVISOR process: the telegram bot's node
 *  process and the `pa catchup` spawner. Neither is ever a member of a
 *  worker's process tree for liveness, adoption, or refusal purposes. */
export const SUPERVISOR_CMDLINE_RE = /telegram-bot|\bcatchup\b/i;

/** Allow-list of worker-executable cmdline tokens. Deliberately EXCLUDES
 *  shells (cmd/conhost/powershell/pwsh/bash) and system images (svchost,
 *  WUDFHost, fontdrvhost, dwm, csrss, RuntimeBroker): a shell-only survivor
 *  set under a dead wrapper is unsupervised leftover work, not a live worker
 *  holding the resource. */
export const WORKER_IMAGE_RE =
  /\b(?:node|bun|deno|python|py|pythonw|claude|zclaude|lclaude|gclaude|gaclaude|agy|devin|codex|gemini|kilo|opencode)\b/i;

export function isSupervisorCmdline(cmdline: string | undefined): boolean {
  return cmdline !== undefined && SUPERVISOR_CMDLINE_RE.test(cmdline);
}

export function isVerifiedWorkerCmdline(cmdline: string | undefined): boolean {
  if (cmdline === undefined) return false;
  if (isSupervisorCmdline(cmdline)) return false;
  return WORKER_IMAGE_RE.test(cmdline);
}
