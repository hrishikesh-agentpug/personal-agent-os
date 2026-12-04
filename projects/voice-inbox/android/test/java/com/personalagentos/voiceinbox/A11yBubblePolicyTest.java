package com.personalagentos.voiceinbox;

/**
 * Test for A11yBubblePolicy — the show-or-hide truth table, all 32 rows:
 * decide(toggleOn, captureInFlight, fieldEligible, deniedOrSelfPackage,
 * keyboardUp) shows iff toggleOn && !deniedOrSelfPackage
 * && (captureInFlight || (fieldEligible && keyboardUp)). Plain JVM, no
 * Android types.
 */
public final class A11yBubblePolicyTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    testFullTruthTable();
    testDeniedWinsOverInFlight();
    testToggleOff();
    testSelfPackageFoldedIn();
    testFieldCounts();
    testSearchAllowed();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void testFullTruthTable() {
    // Keyboard up, the user is typing: the 16 rows as before the keyboard tie
    // (2026-12-01). Toggle off beats everything; deny beats field AND capture.
    check("up off: - - -", !A11yBubblePolicy.decide(false, false, false, false, true));
    check("up off: - - denied", !A11yBubblePolicy.decide(false, false, false, true, true));
    check("up off: - field -", !A11yBubblePolicy.decide(false, false, true, false, true));
    check("up off: - field denied", !A11yBubblePolicy.decide(false, false, true, true, true));
    check("up off: capture - -", !A11yBubblePolicy.decide(false, true, false, false, true));
    check("up off: capture - denied", !A11yBubblePolicy.decide(false, true, false, true, true));
    check("up off: capture field -", !A11yBubblePolicy.decide(false, true, true, false, true));
    check("up off: capture field denied", !A11yBubblePolicy.decide(false, true, true, true, true));
    check("up on: - - denied", !A11yBubblePolicy.decide(true, false, false, true, true));
    check("up on: - field denied", !A11yBubblePolicy.decide(true, false, true, true, true));
    check("up on: capture - denied", !A11yBubblePolicy.decide(true, true, false, true, true));
    check("up on: capture field denied", !A11yBubblePolicy.decide(true, true, true, true, true));
    check("up on: - - -", !A11yBubblePolicy.decide(true, false, false, false, true));
    check("up on: - field -", A11yBubblePolicy.decide(true, false, true, false, true));
    check("up on: capture - -", A11yBubblePolicy.decide(true, true, false, false, true));
    check("up on: capture field -", A11yBubblePolicy.decide(true, true, true, false, true));
    // Keyboard down: a box alone never shows the bubble (operator report
    // 2026-12-01 - it stayed on until the user left the app). Only a capture in
    // flight keeps it, and never over a denied package or with the toggle off.
    check("down off: - - -", !A11yBubblePolicy.decide(false, false, false, false, false));
    check("down off: - - denied", !A11yBubblePolicy.decide(false, false, false, true, false));
    check("down off: - field -", !A11yBubblePolicy.decide(false, false, true, false, false));
    check("down off: - field denied", !A11yBubblePolicy.decide(false, false, true, true, false));
    check("down off: capture - -", !A11yBubblePolicy.decide(false, true, false, false, false));
    check("down off: capture - denied", !A11yBubblePolicy.decide(false, true, false, true, false));
    check("down off: capture field -", !A11yBubblePolicy.decide(false, true, true, false, false));
    check("down off: capture field denied", !A11yBubblePolicy.decide(false, true, true, true, false));
    check("down on: - - denied", !A11yBubblePolicy.decide(true, false, false, true, false));
    check("down on: - field denied", !A11yBubblePolicy.decide(true, false, true, true, false));
    check("down on: capture - denied", !A11yBubblePolicy.decide(true, true, false, true, false));
    check("down on: capture field denied", !A11yBubblePolicy.decide(true, true, true, true, false));
    check("down on: - - -", !A11yBubblePolicy.decide(true, false, false, false, false));
    check("down on: - field - (the fixed case)", !A11yBubblePolicy.decide(true, false, true, false, false));
    check("down on: capture - -", A11yBubblePolicy.decide(true, true, false, false, false));
    check("down on: capture field -", A11yBubblePolicy.decide(true, true, true, false, false));
  }

  private static void testDeniedWinsOverInFlight() {
    check("denied-wins-over-in-flight (no field)",
        !A11yBubblePolicy.decide(true, true, false, true, false));
    check("denied-wins-over-in-flight (with field)",
        !A11yBubblePolicy.decide(true, true, true, true, false));
  }

  private static void testToggleOff() {
    check("toggle-off beats field + capture",
        !A11yBubblePolicy.decide(false, true, true, false, false));
  }

  private static void testSelfPackageFoldedIn() {
    // deniedOrSelfPackage is caller-computed — the self package folds into it
    // upstream in evalBubble; this row documents the self case is covered by
    // the same input.
    check("self package folds into deniedOrSelf",
        !A11yBubblePolicy.decide(true, true, false, true, false));
  }

  /** fieldCounts(focusPresent, focusEditable, searchFoundEditable) — the
   * box-resolution rule added with the focus listening (2026-11-30). */
  private static void testFieldCounts() {
    // Nothing holds input focus: never a field — the window may hold an idle
    // box the user is not typing into.
    check("fieldCounts: no focus, idle box present",
        !A11yBubblePolicy.fieldCounts(false, false, true));
    check("fieldCounts: no focus, no box",
        !A11yBubblePolicy.fieldCounts(false, false, false));
    // The focused box itself is editable: the plain case.
    check("fieldCounts: focused editable box",
        A11yBubblePolicy.fieldCounts(true, true, false));
    // Focus on a plain container, box found by search: X's reply bar.
    check("fieldCounts: container focus, box found by search",
        A11yBubblePolicy.fieldCounts(true, false, true));
    // Focus on a plain container, no box anywhere: nothing to float over.
    check("fieldCounts: container focus, no box",
        !A11yBubblePolicy.fieldCounts(true, false, false));
  }

  /** searchAllowed(focusPresent, focusEditable, keyboardUp) - the search gate
   * added for the all-apps bubble regression of 2026-11-30 (2.0.7). */
  private static void testSearchAllowed() {
    // Nothing holds input focus: never search, keyboard or not.
    check("searchAllowed: nothing focused, keyboard up",
        !A11yBubblePolicy.searchAllowed(false, false, true));
    // Focus on a plain container with the keyboard closed: an idle box on the
    // home screen or a feed - the regression. Never search.
    check("searchAllowed: container focus, keyboard down",
        !A11yBubblePolicy.searchAllowed(true, false, false));
    // Focus on a plain container with the keyboard up: X's reply bar, a web
    // text box. Search for the box the keyboard serves.
    check("searchAllowed: container focus, keyboard up",
        A11yBubblePolicy.searchAllowed(true, false, true));
    // The focused box itself is editable: no search needed, keyboard or not.
    check("searchAllowed: focused box, keyboard up",
        !A11yBubblePolicy.searchAllowed(true, true, true));
    check("searchAllowed: focused box, keyboard down",
        !A11yBubblePolicy.searchAllowed(true, true, false));
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
