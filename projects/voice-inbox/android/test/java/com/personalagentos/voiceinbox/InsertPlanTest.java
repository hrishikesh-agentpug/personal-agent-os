package com.personalagentos.voiceinbox;

/**
 * Test for InsertPlan pure decision logic — the a11y insertText's routing
 * table: SET_TEXT first, PASTE next, clipboard notice when neither action is
 * advertised. NotificationPlannerTest style — plain JVM, no JUnit. Real cases
 * since the dictation-a11y return (2026-11-18): InsertPlan is finally consumed
 * by a real caller.
 */
public class InsertPlanTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    check("canSetText + canPaste -> SET_TEXT",
        InsertPlan.decide(true, true) == InsertPlan.Method.SET_TEXT);
    check("canSetText only -> SET_TEXT",
        InsertPlan.decide(true, false) == InsertPlan.Method.SET_TEXT);
    check("canPaste only -> PASTE",
        InsertPlan.decide(false, true) == InsertPlan.Method.PASTE);
    check("neither -> CLIPBOARD_NOTICE",
        InsertPlan.decide(false, false) == InsertPlan.Method.CLIPBOARD_NOTICE);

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
