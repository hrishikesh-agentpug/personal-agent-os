package com.personalagentos.voiceinbox;

/**
 * Test for WebPermissionPolicy — persisted web permission triage (1.4.5).
 * Plain JVM (ImeFieldPolicy pattern): no Android types; keys/values/decisions
 * are pure strings and ints.
 */
public final class WebPermissionPolicyTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    testPrefKeyShape();
    testRecordValues();
    testDecideTriage();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void testPrefKeyShape() {
    // Exact string: the persisted format MainActivity reads back on cold start.
    check("key shape",
        "webperm.https://example.com/|android.webkit.resource.AUDIO_CAPTURE"
            .equals(WebPermissionPolicy.prefKey("https://example.com/", "android.webkit.resource.AUDIO_CAPTURE")));
    check("key prefix constant", WebPermissionPolicy.KEY_PREFIX.equals("webperm."));
    check("pipe separator present",
        WebPermissionPolicy.prefKey("o", "r").equals("webperm.o|r"));
    check("empty parts still form a key",
        WebPermissionPolicy.prefKey("", "").equals("webperm.|"));
  }

  private static void testRecordValues() {
    check("granted value", WebPermissionPolicy.record(true).equals("granted"));
    check("denied value", WebPermissionPolicy.record(false).equals("denied"));
    check("GRANTED constant", WebPermissionPolicy.GRANTED.equals("granted"));
    check("DENIED constant", WebPermissionPolicy.DENIED.equals("denied"));
  }

  private static void testDecideTriage() {
    check("granted -> ALLOW", WebPermissionPolicy.decide("granted") == WebPermissionPolicy.ALLOW);
    check("denied -> REFUSE", WebPermissionPolicy.decide("denied") == WebPermissionPolicy.REFUSE);
    // Anything else must PROMPT — a silently wrong fallback here would answer
    // an unseen origin without the operator ever being asked (and a PROMPT
    // fallback can never accidentally grant or deny).
    check("null -> PROMPT", WebPermissionPolicy.decide(null) == WebPermissionPolicy.PROMPT);
    check("absent -> PROMPT", WebPermissionPolicy.decide("") == WebPermissionPolicy.PROMPT);
    check("corrupt -> PROMPT", WebPermissionPolicy.decide("maybe") == WebPermissionPolicy.PROMPT);
    check("case mismatch -> PROMPT", WebPermissionPolicy.decide("GRANTED") == WebPermissionPolicy.PROMPT);
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
