package com.personalagentos.voiceinbox;

/**
 * Auto-return to the direct path (operator decision 2026-12-01, voice task
 * vi-6836d97998e9). It amends the cloud-gateway contract 13.5 correction C-5
 * ("a working path is never switched"): while a surface — the app screen
 * (MainActivity) or a notification watcher (NotificationService) — is on the
 * RELAY, it keeps probing the direct origin on this policy's cadence and goes
 * back to the direct path once that origin has answered
 * {@link #PASSES_NEEDED} probes in a row and the surface is idle
 * ({@link #safeToSwitch}). Until then the relay is left exactly as it is, so
 * the operator is never left without a route.
 *
 * Why the shape: before this, one slow or missing answer at start parked the
 * app on the relay until it was closed and opened again — on 2026-12-01 that
 * was three hours. Two passes in a row keep a marginal tunnel (one lucky
 * answer inside the 2.5 s budget) from triggering a reload, and a fall-back
 * to the relay soon after a return lengthens the next wait, so a flapping
 * tunnel cannot make the page reload back and forth.
 *
 * Pure state machine: no Android types, the caller supplies the clock
 * (SystemClock.elapsedRealtime() on the device, any long in tests). Not
 * thread-safe — one instance per surface, touched from that surface's thread
 * only.
 */
public final class ReturnPolicy {

  /** Wait after consecutive FAILED direct probes (index = fails - 1; the last repeats). */
  public static final long[] BACKOFF_MS = { 30_000L, 60_000L, 120_000L, 300_000L, 600_000L };
  /** Healthy probes in a row before a return: a marginal tunnel can pass one. */
  public static final int PASSES_NEEDED = 2;
  /** The confirming probe must come at least this long after the first. */
  public static final long PASS_GAP_MS = 3_000L;
  /** The page must have seen no user input for this long before it is reloaded. */
  public static final long IDLE_MS = 15_000L;
  /** A fall-back to the relay within this window after a return is a flip. */
  public static final long FLIP_WINDOW_MS = 10 * 60_000L;
  /** Each flip lengthens the wait before the next return attempt, up to the cap. */
  public static final long FLIP_STEP_MS = 10 * 60_000L;
  public static final long FLIP_CAP_MS = 60 * 60_000L;
  /** Once the direct origin is confirmed but the page may not be reloaded,
   *  look again this often (each look is a live probe). */
  public static final long RECHECK_MS = 10_000L;

  private int fails = 0;
  private int passes = 0;
  private int flips = 0;
  private boolean probed = false;
  private boolean returned = false;
  /** True after {@link #recordReturn}, false after any {@link #recordFallback}:
   *  only a landing that came FROM the direct path is a flip — a relay-to-relay
   *  landing (a failed relay poll re-choosing) is not. */
  private boolean wasDirect = false;
  private long firstPassAt = 0;
  private long lastPassAt = 0;
  private long lastProbeAt = 0;
  private long holdUntil = 0;
  private long lastReturnAt = 0;

  /** Whether a probe may run now. */
  public boolean due(long now) {
    return nextDelay(now) <= 0;
  }

  /**
   * Milliseconds until the next probe is due (0 = now): the longest of any
   * flip hold, the confirming gap after a first pass, the re-check interval
   * after a confirmation, and the failure back-off.
   */
  public long nextDelay(long now) {
    long wait = holdUntil - now;
    if (!probed) return Math.max(0L, wait);
    long base;
    if (passes > 0 && !confirmed(now)) {
      base = PASS_GAP_MS;
    } else if (passes > 0) {
      base = RECHECK_MS;
    } else {
      base = BACKOFF_MS[Math.min(fails, BACKOFF_MS.length) - 1];
    }
    return Math.max(wait, lastProbeAt + base - now);
  }

  /** A probe of the direct origin is starting now. */
  public void markProbed(long now) {
    probed = true;
    lastProbeAt = now;
  }

  /** The direct origin did not answer in time. */
  public void recordFail(long now) {
    fails = Math.min(fails + 1, BACKOFF_MS.length);
    passes = 0;
  }

  /** The direct origin answered. */
  public void recordPass(long now) {
    fails = 0;
    if (passes == 0) firstPassAt = now;
    lastPassAt = now;
    passes++;
  }

  /** Enough healthy probes, the newest one at least {@link #PASS_GAP_MS} after
   *  the first — a second answer that came sooner does not count as proof. */
  public boolean confirmed(long now) {
    return passes >= PASSES_NEEDED && lastPassAt - firstPassAt >= PASS_GAP_MS;
  }

  /** The direct origin is confirmed but the surface is not idle: nothing to
   *  reset — the cadence becomes the re-check interval, each one a live probe. */
  public void recordBlocked(long now) {
    // no state change: nextDelay reads the confirmed state
  }

  /** The surface went back to the direct path. */
  public void recordReturn(long now) {
    returned = true;
    wasDirect = true;
    lastReturnAt = now;
    probed = false;
    passes = 0;
    fails = 0;
    holdUntil = 0;
  }

  /**
   * The surface landed on the relay: a cold start, a re-choose, or a fall-back
   * after a return. ONLY a landing that came from the direct path (a real
   * fall-back after a return) is a flip: a relay-to-relay landing — a failed
   * relay poll making the watcher re-choose and re-land — leaves the flip
   * count and the hold exactly as they were, so a flaky relay cannot slide
   * the hold forward. The direct probe that just failed counts as the first
   * failure, so the first return probe waits one back-off step. A fall-back
   * soon after a return is a flip and holds the next attempt longer; a return
   * that held for the whole window clears the flip count.
   */
  public void recordFallback(long now) {
    if (returned && wasDirect) {
      if (now - lastReturnAt < FLIP_WINDOW_MS) {
        flips++;
      } else {
        flips = 0;
      }
      holdUntil = Math.max(holdUntil, now + Math.min((long) flips * FLIP_STEP_MS, FLIP_CAP_MS));
    }
    fails = Math.max(fails, 1);
    passes = 0;
    probed = true;
    lastProbeAt = now;
    wasDirect = false;
  }

  /** Whether the surface may switch now: the page (or watcher) is not busy,
   *  it has been idle long enough, and the page sits on a view that survives
   *  a reload — the list, a conversation (it reopens) or the sign-in sheet.
   *  Any other view (settings, knowledge base, ...) waits for a later look. */
  public static boolean safeToSwitch(boolean busy, long idleMs, String view) {
    if (busy || idleMs < IDLE_MS) return false;
    return "".equals(view) || "list".equals(view) || "conversation".equals(view) || "login".equals(view);
  }

  public int fails() {
    return fails;
  }

  public int passes() {
    return passes;
  }

  public int flips() {
    return flips;
  }

  public boolean returned() {
    return returned;
  }
}
