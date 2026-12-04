package com.personalagentos.voiceinbox;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Parses one text frame off the inbox's /api/v1/ws nudge channel.
 *
 * The wire vocabulary (ws-push wave, 2026-11-04): server-to-client frames are
 * exactly {"event":"changed"} or {"event":"reload"}; liveness is the bare text
 * 'ping'/'pong' pair. parse() returns the extracted event token, or null when
 * the frame is not a {"event":"..."} object — 'ping'/'pong', junk and empty
 * input all come back null, and the helper never throws on hostile input.
 *
 * Deliberately pure JVM — no Android, no org.json — so the ONE shipped parser
 * is compiled by both the APK build (bootclasspath android.jar) and the
 * plain-JDK unit-test run (test.ps1). A nested class inside
 * NotificationService could not ride the test classpath (the service's Android
 * imports will not compile without android.jar); a copy inside the test file
 * would test a duplicate, not the code that ships.
 */
public final class WsNudge {

  private static final Pattern EVENT =
      Pattern.compile("\\\"event\\\"\\s*:\\s*\\\"([A-Za-z_]+)\\\"");

  private WsNudge() {}

  /** The frame's event token ('changed', 'reload', anything else the sender
   *  wrote), or null when the frame is not a JSON {"event":"..."} object.
   *  Callers decide which tokens act — unknown ones are ignored there. */
  public static String parse(String frame) {
    if (frame == null || frame.isEmpty()) return null;
    // Require a JSON object somewhere: a bare '"event":"x"' fragment is not a
    // frame — keeps the parser honest about shape, not just substrings.
    if (frame.indexOf('{') < 0) return null;
    try {
      Matcher m = EVENT.matcher(frame);
      return m.find() ? m.group(1) : null;
    } catch (RuntimeException e) {
      return null; // hostile input is a soft miss, never a crash
    }
  }
}
