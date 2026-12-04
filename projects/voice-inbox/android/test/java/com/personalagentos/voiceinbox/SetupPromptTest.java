package com.personalagentos.voiceinbox;

/**
 * Test for SetupPrompt pure decision logic.
 * NotificationPlannerTest style — plain JVM, no JUnit.
 */
public final class SetupPromptTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    testIsComplete();
    testShouldShowBothGranted();
    testShouldShowToggleKnownOff();
    testShouldShowToggleOnBlocked();
    testShouldShowNeverSet();
    testDeferForA11yBind();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void testIsComplete() {
    check("both granted", SetupPrompt.isComplete(true, true));
    check("overlay missing", !SetupPrompt.isComplete(false, true));
    check("a11y missing", !SetupPrompt.isComplete(true, false));
    check("both missing", !SetupPrompt.isComplete(false, false));
  }

  private static void testShouldShowBothGranted() {
    check("both granted -> never ask", !SetupPrompt.shouldShow(true, true, true, true));
    check("never set + both granted -> false", !SetupPrompt.shouldShow(false, false, true, true));
  }

  private static void testShouldShowToggleKnownOff() {
    check("toggle known+off + overlay missing", !SetupPrompt.shouldShow(true, false, false, true));
    check("toggle known+off + a11y missing", !SetupPrompt.shouldShow(true, false, true, false));
    check("toggle known+off + both missing", !SetupPrompt.shouldShow(true, false, false, false));
    check("toggle known+off + both granted", !SetupPrompt.shouldShow(true, false, true, true));
  }

  private static void testShouldShowToggleOnBlocked() {
    check("toggle on + overlay missing + a11y granted", SetupPrompt.shouldShow(true, true, false, true));
    check("toggle on + a11y missing + overlay granted", SetupPrompt.shouldShow(true, true, true, false));
    check("toggle on + both missing", SetupPrompt.shouldShow(true, true, false, false));
  }

  private static void testDeferForA11yBind() {
    check("defer: overlay + no a11y", SetupPrompt.shouldDeferForA11yBind(true, false));
    check("no defer: overlay missing + no a11y", !SetupPrompt.shouldDeferForA11yBind(false, false));
    check("no defer: overlay missing + a11y", !SetupPrompt.shouldDeferForA11yBind(false, true));
    check("no defer: both granted", !SetupPrompt.shouldDeferForA11yBind(true, true));
  }

  private static void testShouldShowNeverSet() {
    check("never set + both missing", SetupPrompt.shouldShow(false, false, false, false));
    check("never set + overlay missing", SetupPrompt.shouldShow(false, false, false, true));
    check("never set + a11y missing", SetupPrompt.shouldShow(false, false, true, false));
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}