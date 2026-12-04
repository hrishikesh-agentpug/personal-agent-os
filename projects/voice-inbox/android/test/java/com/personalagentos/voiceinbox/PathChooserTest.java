package com.personalagentos.voiceinbox;

/**
 * JVM tests for the direct/relay path choice (WP-13, cloud gateway).
 * Pins the truth table, the resume re-choice rule (correction C-5: a healthy
 * current path is never switched) and the relay timeout headroom over the
 * Work relay's 5000 ms short-poll (SPEC contract 9.2).
 */
public final class PathChooserTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    check("direct healthy wins over relay", PathChooser.DIRECT.equals(PathChooser.choose(true, false)));
    check("direct healthy wins when both are healthy", PathChooser.DIRECT.equals(PathChooser.choose(true, true)));
    check("relay is the fallback when direct is down", PathChooser.RELAY.equals(PathChooser.choose(false, true)));
    check("none when both are down", PathChooser.NONE.equals(PathChooser.choose(false, false)));
    check("a healthy current path is not re-chosen on resume", !PathChooser.shouldRechooseOnResume(true));
    check("an unhealthy current path is re-chosen on resume", PathChooser.shouldRechooseOnResume(false));
    check("relay timeout leaves headroom over the 5000 ms short-poll",
        PathChooser.RELAY_TIMEOUT_MS > 5000);
    check("direct timeout is pinned at 2500 ms", PathChooser.DIRECT_TIMEOUT_MS == 2500);
    check("relay timeout is pinned at 8000 ms", PathChooser.RELAY_TIMEOUT_MS == 8000);
    check("the path words are pinned",
        "direct".equals(PathChooser.DIRECT) && "relay".equals(PathChooser.RELAY)
            && "none".equals(PathChooser.NONE));

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
