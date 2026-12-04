package com.personalagentos.voiceinbox;

/**
 * Pure bubble-visibility decision for the a11y-owned dictation bubble —
 * no Android types, JVM-tested. Facts are gathered by
 * DictationAccessibilityService per eval (focused node facts, foreground
 * package, toggle pref, capture-state push, keyboard state); this class answers
 * show-or-hide.
 * Denylist/self WINS over capture-in-flight: a mid-capture bubble hides over a
 * denied package. Re-evaluated on every windows-changed event, every pref
 * change, every capture-state push (C2).
 */
public final class A11yBubblePolicy {

  private A11yBubblePolicy() {}

  /**
   * Whether the bubble is on screen: only while the user is typing - a
   * dictatable box AND a keyboard window on screen - or while a capture is in
   * flight, which keeps the bubble whatever the keyboard does. Operator report
   * 2026-12-01: a box that kept input focus after the keyboard closed kept the
   * bubble on until the user left the app.
   */
  public static boolean decide(boolean toggleOn, boolean captureInFlight,
                               boolean fieldEligible, boolean deniedOrSelfPackage,
                               boolean keyboardUp) {
    if (!toggleOn) return false;
    if (deniedOrSelfPackage) return false;
    return captureInFlight || (fieldEligible && keyboardUp);
  }

  /**
   * Whether the bubble may treat a text box as the one the user is typing
   * in, given how the box was found (operator sign-off 2026-11-30).
   *
   * - Nothing holds input focus: never — a window can hold an idle box
   *   the user is not typing into.
   * - The focused box itself is editable: yes (the plain case).
   * - Input focus sits on a NON-editable container: yes, but only when
   *   the window holds an editable box — the one the insertion search
   *   would hand text to. X's post-page reply bar puts focus on a plain
   *   container while the keyboard serves the box beside it.
   */
  public static boolean fieldCounts(boolean focusPresent, boolean focusEditable,
                                    boolean searchFoundEditable) {
    if (!focusPresent) return false;
    return focusEditable || searchFoundEditable;
  }

  /**
   * Whether the bubble may SEARCH the window for a text box instead of only
   * using the box that holds input focus (operator regression report
   * 2026-11-30). With the search ungated the bubble floated over every screen
   * that merely CONTAINS an unused text box - the home screen, a feed, a web
   * page - because input focus there sits on a plain container. X's reply bar
   * and web text boxes leave focus on a container only while a keyboard
   * serves the box; with the keyboard closed nothing is being typed into.
   */
  public static boolean searchAllowed(boolean focusPresent, boolean focusEditable,
                                      boolean keyboardUp) {
    return focusPresent && !focusEditable && keyboardUp;
  }
}
