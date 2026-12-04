package com.personalagentos.voiceinbox;

/**
 * JVM tests for WsNudge — no Android, no device: run with android/test.ps1.
 * The parser decides which WebSocket text frames become a refresh nudge, so
 * the exact frame vocabulary and the hostile-input contract are pinned here.
 */
public final class WsNudgeParserTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    parsesChanged();
    parsesReload();
    ignoresKeepalive();
    rejectsJunk();
    returnsUnknownEventsForCallerFilter();
    neverThrowsOnHostileInput();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void parsesChanged() {
    check("changed frame parses",
        "changed".equals(WsNudge.parse("{\"event\":\"changed\"}")));
    check("changed frame tolerates whitespace",
        "changed".equals(WsNudge.parse("{ \"event\" : \"changed\" }")));
    check("changed frame tolerates sibling fields",
        "changed".equals(WsNudge.parse("{\"event\":\"changed\",\"seq\":41}")));
  }

  private static void parsesReload() {
    check("reload frame parses",
        "reload".equals(WsNudge.parse("{\"event\":\"reload\"}")));
  }

  private static void ignoresKeepalive() {
    // The liveness pair is bare text, not JSON — both directions must be null.
    check("client ping text is not an event", WsNudge.parse("ping") == null);
    check("server pong text is not an event", WsNudge.parse("pong") == null);
  }

  private static void rejectsJunk() {
    check("empty frame is null", WsNudge.parse("") == null);
    check("null frame is null", WsNudge.parse(null) == null);
    check("whitespace frame is null", WsNudge.parse("   \n\t ") == null);
    check("plain junk is null", WsNudge.parse("hello world") == null);
    check("empty object is null", WsNudge.parse("{}") == null);
    check("numeric event is null", WsNudge.parse("{\"event\":123}") == null);
    check("unterminated event is null", WsNudge.parse("{\"event\":\"changed") == null);
    check("bare fragment without braces is null",
        WsNudge.parse("\"event\":\"changed\"") == null);
    check("truncated json is null", WsNudge.parse("{\"event\":") == null);
    check("empty event value is null", WsNudge.parse("{\"event\":\"\"}") == null);
  }

  private static void returnsUnknownEventsForCallerFilter() {
    // parse() extracts the token; NotificationService acts only on
    // changed/reload — an unrecognized event surfaces here and is ignored there.
    check("unknown event token is extracted, not dropped",
        "heartbeat".equals(WsNudge.parse("{\"event\":\"heartbeat\"}")));
  }

  private static void neverThrowsOnHostileInput() {
    String[] hostile = {
      null,
      "",
      "{",
      "}",
      "{\"event\"",
      "{\"event\":",
      "{\"event\":}",
      "{\"event\":\"",
      "\0\1\2",
      "{\"event\":null}",
      "{\"event\":true}",
      "{\"event\":[\"changed\"]}",
      "{\"event\":{\"x\":1}}",
      new String(new char[64 * 1024]).replace('\0', 'x'),
      "{\"event\":\"\u0000\"}",
      "((((((((((",
      "{\"ev\\ent\":\"changed\"}",
    };
    for (String s : hostile) {
      try {
        WsNudge.parse(s); // return value is irrelevant — the pin is no throw
      } catch (Throwable t) {
        check("hostile input threw: " + describe(s) + " -> " + t, false);
      }
    }
    check("hostile inputs never threw", true);
  }

  private static String describe(String s) {
    if (s == null) return "null";
    return s.length() <= 40 ? ("\"" + s + "\"") : ("\"" + s.substring(0, 40) + "...\"");
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
