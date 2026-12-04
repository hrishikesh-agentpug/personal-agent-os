package com.personalagentos.voiceinbox;

/**
 * The direct/relay path choice (WP-13, cloud gateway; SPEC contract 13.5,
 * correction C-5): direct wins when healthy, relay is the fallback, none when
 * both are down; on resume the path is re-chosen only when the CURRENT path's
 * health probe fails — a working path is never switched.
 *
 * Amended 2026-12-01 (operator decision, voice task vi-6836d97998e9): the
 * relay is the one working path that IS left — a surface on it keeps probing
 * the direct path and returns to it once it answers again and nothing is in
 * flight (ReturnPolicy). The direct path is never left while it works.
 */
public final class PathChooser {

  public static final String DIRECT = "direct";
  public static final String RELAY = "relay";
  public static final String NONE = "none";

  /** HealthProbe timeouts: 8000 ms > the Work relay's 5000 ms short-poll + round trip. */
  public static final int DIRECT_TIMEOUT_MS = 2500;
  public static final int RELAY_TIMEOUT_MS = 8000;

  private PathChooser() {
  }

  /** DIRECT if directOk, else RELAY if relayOk, else NONE. */
  public static String choose(boolean directOk, boolean relayOk) {
    if (directOk) return DIRECT;
    if (relayOk) return RELAY;
    return NONE;
  }

  /** Correction C-5: re-choose on resume only when the current path is unhealthy. */
  public static boolean shouldRechooseOnResume(boolean currentHealthy) {
    return !currentHealthy;
  }
}
