package com.personalagentos.voiceinbox;

/** Pure decision logic for the one-time dictation setup card. */
public final class SetupPrompt {
  private SetupPrompt() {}

  /** Everything dictation needs is granted (overlay + the accessibility
   *  service enabled) — never ask again (operator note 2026-11-03: "stop
   *  asking once everything is granted"). The second flag is the
   *  accessibility service again since the a11y return (2026-11-18). */
  public static boolean isComplete(boolean overlayGranted, boolean a11yGranted) {
    return overlayGranted && a11yGranted;
  }

  /** Overlay granted but the accessibility service reads not-enabled: it may
   *  simply not be re-bound yet (cold start / force-stop / app update), so
   *  the caller re-checks after a delay instead of showing the card now. */
  public static boolean shouldDeferForA11yBind(boolean overlayGranted, boolean a11yGranted) {
    return overlayGranted && !a11yGranted;
  }

  /** Show the card while the feature is blocked and the operator has not opted out:
   *  toggle on-but-blocked, or never set up with a prerequisite missing. */
  public static boolean shouldShow(boolean toggleKnown, boolean toggleOn,
                                   boolean overlayGranted, boolean a11yGranted) {
    if (isComplete(overlayGranted, a11yGranted)) return false;
    if (toggleKnown && !toggleOn) return false; // explicitly turned off — respect it
    return true;
  }
}