/**
 * Log-only alert demotion (operator directive 2026-11-17, card-noise wave Fix C).
 *
 * Background-run machinery and machine-internal system-health alerts must NEVER
 * page the operator as cards — they belong in the work log / activity
 * observation channel only. The alert census keeps recording them regardless:
 * `notifyUser` (lib/notify.ts) emits its forensic 'attempting'/'result' rows
 * BEFORE this gate is consulted, so the census feed (built from those rows —
 * lib/alert-census.ts processLine) stays intact and the weekly digest still
 * sees the family. The gate only removes the PAGE/CARD leg.
 *
 * This is the SEAM, not the emitters: every demoted family's emitter already
 * routes through `notifyUser` (lane-silence-watchdog, quota-source-drift,
 * nonpaged-pool-watch, staleness-check, reminders-liveness, clobber-sentinel,
 * bus-deliver, the maintenance runner, worker-exec, run.ts, catchup.ts), so one
 * table here demotes all of them without splitting the census emit from the
 * page at N call sites. New emitters for these families inherit the demotion
 * automatically; a family that must page again is removed from this table.
 *
 * Failing maintenance jobs surface on the System screen's attention list
 * (voice-inbox deriveAttention, consecutiveFailures > 0 from the maintenance
 * ledger: "Job X keeps failing"), so the per-job failure page is redundant.
 * Skipped/suppressed jobs do NOT reach that list: they appear only as activity
 * rows plus the alert census (2026-11-17, WP-N).
 *
 * The check runs BEFORE dedup/breaker state: a demoted family writes no
 * alert-state files and never enters the (retired 2026-11-18) digest store — the
 * census's 'result' row reads sent:false, reason 'log-only'.
 */

/**
 * One anchored pattern per demoted family, keyed on the alert SUBJECT (the
 * census's family identity is the dedupKey/subject pair; subjects here are
 * stable emitter strings). KEEP-PAGING families — daily-mail-brief failures,
 * doctor BLOCKED/DEGRADED verdicts, async-escalation needs-attention,
 * voice-inbox stuck/waiting pages, 'Skill failed: <skill>', 'Worker auth
 * expired: <worker>' (the agy re-auth page), and the nonpaged-pool EARLY
 * WARNING — must never match; see pa/tests/alert-demotion.test.ts.
 */
export const LOG_ONLY_ALERT_FAMILIES: readonly RegExp[] = [
  // --- Background-run machinery (brief directive 4, first block) ---
  /^Lane silent\b/,                                          // lane-silence-watchdog: hung-run + incomplete-wave variants
  /^bg-orphan: /,                                            // worker-exec orphaned-descendant sweep
  /^Skill still running past its catchup budget: /,          // catchup loop stuck-skill escalator
  /^Worker exited with code \d+: /,                          // worker-exec non-zero exit page (auth-expired sibling keeps paging)
  /^Skill report unreliable \(lock lost\)$/,                 // run.ts lock-lost downgrade
  /^Skill skipped \(lock busy\): /,                          // run.ts lock-skip info page
  /^Maintenance job failed: /,                               // maintenance runner — every job; the System screen lists failing jobs from the maintenance ledger
  /^Maintenance job suppressed: /,                           // maintenance runner suppression notice (activity row + census only, not the attention list)
  /^Catchup loop restarted\b/,                               // catchup watchdog restart notice (scheduler launcher `pa notify`)
  /^Catchup aborted \(/,                                     // catchup.ts lock-lost / budget-exceeded aborts
  /^Worker \S+ benched — account quota\/balance exhausted$/, // rate-limits.ts quota bench; the authentication-failure bench KEEPS paging (needs re-sign-in)
  /^clobber-sentinel cannot run$/,                           // clobber-sentinel detect-failed (tamper detection down)
  // --- Machine-internal system health (brief directive 4, second block) ---
  /^Quota source drift: /,                                   // quota-source-drift job
  /^Quota state stale\b/,                                    // lane-silence-watchdog quota-freshness check (separator is '·')
  /^Nonpaged kernel pool crossed its alert threshold$/,      // nonpaged-pool-watch breach (the early warning is NOT in the wave's demote list)
  /^Maintenance ledger stale$/,                              // staleness-check ledger freshness
  /^reminders-liveness FAILURE/,                             // reminders-liveness, incl. the skipped-due variant
  /^bus-deliver: cannot inject mail at /,                    // bus-deliver opencode injection failure
];

/** True when this alert's subject names a demoted (log-only) family. */
export function isLogOnlyAlertFamily(subject: string): boolean {
  return LOG_ONLY_ALERT_FAMILIES.some((re) => re.test(subject));
}
