package com.personalagentos.voiceinbox;

/**
 * JVM tests for the auto-return policy (operator decision 2026-12-01; amends
 * the cloud-gateway contract 13.5 correction C-5): cadence, the two-pass
 * confirmation, the failure back-off, flip hysteresis and the switch-safety
 * truth table. The clock is the test's own long.
 */
public final class ReturnPolicyTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    testFreshAndColdStart();
    testConfirmation();
    testFailureLadder();
    testFlipHysteresis();
    testFlipOnlyOnRealFallback();
    testSafeToSwitch();
    testConstants();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void testFreshAndColdStart() {
    ReturnPolicy p = new ReturnPolicy();
    check("a fresh policy is due at once", p.due(1_000));
    check("a fresh policy has no history", !p.returned() && p.flips() == 0 && p.passes() == 0 && p.fails() == 0);
    p.recordFallback(1_000);
    check("landing on the relay is not due at once", !p.due(1_000));
    check("landing on the relay waits one back-off step",
        !p.due(1_000 + 29_999) && p.due(1_000 + 30_000));
    check("a cold start on the relay is not a flip", p.flips() == 0 && !p.returned());
    check("the failed direct probe of a landing counts as a failure", p.fails() == 1);
  }

  private static void testConfirmation() {
    ReturnPolicy p = new ReturnPolicy();
    p.recordFallback(1_000);
    long t = 31_000;
    p.markProbed(t);
    p.recordPass(t);
    check("one pass is not confirmed", !p.confirmed(t) && p.passes() == 1);
    check("after a first pass the confirming probe waits the pass gap",
        !p.due(t + 2_999) && p.due(t + 3_000));
    check("a pass clears the failure count", p.fails() == 0);

    // A second probe closer than the gap (a resume-triggered one): counted,
    // but the gap still has to pass.
    p.markProbed(t + 2_000);
    p.recordPass(t + 2_000);
    check("two passes closer than the gap are not confirmed",
        !p.confirmed(t + 2_000) && p.passes() == 2);
    check("the gap is still waited after an early second pass",
        !p.due(t + 2_000 + 2_999) && p.due(t + 2_000 + 3_000));

    long t2 = t + 5_000;
    p.markProbed(t2);
    p.recordPass(t2);
    check("a probe a gap after the first is confirmed", p.confirmed(t2) && p.passes() == 3);

    p.recordBlocked(t2 + 1);
    check("a blocked look keeps the confirmation", p.confirmed(t2 + 1));
    check("a blocked look re-checks after RECHECK_MS",
        !p.due(t2 + ReturnPolicy.RECHECK_MS - 1) && p.due(t2 + ReturnPolicy.RECHECK_MS));

    // The tunnel dies while the page is busy: the next look is a real probe.
    long t3 = t2 + ReturnPolicy.RECHECK_MS;
    p.markProbed(t3);
    p.recordFail(t3);
    check("a failed look after a confirmation drops it", !p.confirmed(t3 + 1) && p.passes() == 0);
    check("after that failure the back-off applies", !p.due(t3 + 29_999) && p.due(t3 + 30_000));
  }

  private static void testFailureLadder() {
    ReturnPolicy f = new ReturnPolicy();
    long v = 0;
    for (int i = 0; i < ReturnPolicy.BACKOFF_MS.length + 2; i++) {
      f.markProbed(v);
      f.recordFail(v);
      long expected = ReturnPolicy.BACKOFF_MS[Math.min(i, ReturnPolicy.BACKOFF_MS.length - 1)];
      check("failure " + (i + 1) + " waits " + expected + " ms",
          !f.due(v + expected - 1) && f.due(v + expected));
      v += expected;
    }
    check("the failure count is capped at the ladder length",
        f.fails() == ReturnPolicy.BACKOFF_MS.length);
    f.markProbed(v);
    f.recordPass(v);
    check("a pass ends the failure streak", f.fails() == 0 && !f.confirmed(v));
  }

  private static void testFlipHysteresis() {
    ReturnPolicy h = new ReturnPolicy();
    h.recordFallback(0);
    h.markProbed(30_000);
    h.recordPass(30_000);
    h.markProbed(33_000);
    h.recordPass(33_000);
    check("confirmed before the return", h.confirmed(33_000));
    long returnedAt = 33_100;
    h.recordReturn(returnedAt);
    check("a return is recorded", h.returned() && h.passes() == 0 && h.fails() == 0);
    check("after a return nothing is due until the relay is back",
        h.nextDelay(returnedAt + 1) == 0 && h.flips() == 0);

    long backInside = returnedAt + ReturnPolicy.FLIP_WINDOW_MS - 1;
    h.recordFallback(backInside);
    check("a fall-back inside the window is a flip", h.flips() == 1);
    long step = ReturnPolicy.FLIP_STEP_MS;
    check("one flip holds the next attempt one step",
        !h.due(backInside + step - 1) && h.due(backInside + step));

    h.recordReturn(backInside + step);
    long backInside2 = backInside + step + 1_000;
    h.recordFallback(backInside2);
    check("a second quick fall-back is a second flip", h.flips() == 2);
    check("two flips hold two steps",
        !h.due(backInside2 + 2 * step - 1) && h.due(backInside2 + 2 * step));

    // A return that held for the whole window clears the flips.
    h.recordReturn(backInside2 + 2 * step);
    h.recordFallback(backInside2 + 2 * step + ReturnPolicy.FLIP_WINDOW_MS);
    check("a return that held the whole window clears the flip count", h.flips() == 0);
    check("with no flips only the back-off applies", h.due(backInside2 + 2 * step + ReturnPolicy.FLIP_WINDOW_MS + 30_000));

    // The hold is capped.
    ReturnPolicy c = new ReturnPolicy();
    long now = 0;
    for (int i = 0; i < 8; i++) {
      c.recordFallback(now);
      now += 1_000;
      c.recordReturn(now);
      now += 1_000;
    }
    c.recordFallback(now);
    check("the flip hold is capped at FLIP_CAP_MS",
        c.nextDelay(now) == ReturnPolicy.FLIP_CAP_MS);
  }

  /** 2026-12-01 review fix: only a landing that came FROM the direct path is
   *  a flip, and a relay-to-relay landing must not move the probe time. */
  private static void testFlipOnlyOnRealFallback() {
    long T = 1_000_000L;
    ReturnPolicy h = new ReturnPolicy();
    h.recordFallback(0);              // cold start on the relay: not a flip
    h.recordReturn(T);
    long firstFallback = T + 180_000;
    h.recordFallback(firstFallback);
    check("a real fall-back inside the window is a flip", h.flips() == 1);
    check("after the flip the surface is not due at once", !h.due(firstFallback + 1));
    long heldUntil = firstFallback + ReturnPolicy.FLIP_STEP_MS;
    check("one flip holds one step from the landing",
        !h.due(heldUntil - 1) && h.due(heldUntil));

    // A relay-to-relay landing (a failed relay poll re-choosing): no flip, no
    // hold movement.
    long waitBefore = h.nextDelay(T + 240_000);
    h.recordFallback(T + 240_000);
    check("a relay-to-relay landing is not a flip", h.flips() == 1);
    check("a relay-to-relay landing does not move the probe time",
        h.nextDelay(T + 240_000) == waitBefore && !h.due(heldUntil - 1) && h.due(heldUntil));

    h.recordReturn(T + 800_000);
    h.recordFallback(T + 900_000);
    check("a second real fall-back is a second flip", h.flips() == 2);

    h.recordReturn(T + 1_600_000);    // this return held longer than the window
    h.recordFallback(T + 2_200_000);  // the fall-back comes FLIP_WINDOW_MS later
    check("a return that held longer than the window clears the flips", h.flips() == 0);
  }

  private static void testSafeToSwitch() {
    check("idle list page is safe", ReturnPolicy.safeToSwitch(false, ReturnPolicy.IDLE_MS, "list"));
    check("idle conversation view is safe (it reopens)",
        ReturnPolicy.safeToSwitch(false, 60_000, "conversation"));
    check("idle sign-in sheet is safe", ReturnPolicy.safeToSwitch(false, 60_000, "login"));
    check("an unknown view name is safe", ReturnPolicy.safeToSwitch(false, 60_000, ""));
    check("a busy page is never safe", !ReturnPolicy.safeToSwitch(true, 60_000, "list"));
    check("a page touched a moment ago is not safe", !ReturnPolicy.safeToSwitch(false, ReturnPolicy.IDLE_MS - 1, "list"));
    check("exactly IDLE_MS is safe", ReturnPolicy.safeToSwitch(false, ReturnPolicy.IDLE_MS, "list"));
    check("a negative idle time is not safe", !ReturnPolicy.safeToSwitch(false, -5, "list"));
    check("settings waits", !ReturnPolicy.safeToSwitch(false, 60_000, "settings"));
    check("knowledge base waits", !ReturnPolicy.safeToSwitch(false, 60_000, "kb"));
    check("system waits", !ReturnPolicy.safeToSwitch(false, 60_000, "system"));
    check("triage waits", !ReturnPolicy.safeToSwitch(false, 60_000, "triage"));
    check("archive waits", !ReturnPolicy.safeToSwitch(false, 60_000, "archive"));
    check("a busy conversation view is not safe", !ReturnPolicy.safeToSwitch(true, 60_000, "conversation"));
  }

  private static void testConstants() {
    check("back-off ladder is pinned",
        ReturnPolicy.BACKOFF_MS.length == 5
            && ReturnPolicy.BACKOFF_MS[0] == 30_000L && ReturnPolicy.BACKOFF_MS[1] == 60_000L
            && ReturnPolicy.BACKOFF_MS[2] == 120_000L && ReturnPolicy.BACKOFF_MS[3] == 300_000L
            && ReturnPolicy.BACKOFF_MS[4] == 600_000L);
    check("two passes are needed", ReturnPolicy.PASSES_NEEDED == 2);
    check("pass gap is 3 s", ReturnPolicy.PASS_GAP_MS == 3_000L);
    check("idle time is 15 s", ReturnPolicy.IDLE_MS == 15_000L);
    check("flip window is 10 min", ReturnPolicy.FLIP_WINDOW_MS == 600_000L);
    check("flip step is 10 min", ReturnPolicy.FLIP_STEP_MS == 600_000L);
    check("flip cap is 60 min", ReturnPolicy.FLIP_CAP_MS == 3_600_000L);
    check("re-check is 10 s", ReturnPolicy.RECHECK_MS == 10_000L);
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
