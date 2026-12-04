package com.personalagentos.voiceinbox;

import java.security.SecureRandom;

/**
 * JVM tests for the gateway hand-off (WP-13, cloud gateway; SPEC contract 7).
 * Pins the PKCE verifier shape, the RFC 7636 appendix B challenge vector, the
 * /start URL shape with its encodeURIComponent-encoding, and the strict
 * https://<gatewayHost>/app/return?code=<...> acceptance rule.
 */
public final class GatewayHandoffTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    verifierShape();
    challengeVector();
    startUrlCases();
    gatewayHostCases();
    handoffCodeAccepts();
    handoffCodeRejects();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void verifierShape() {
    SecureRandom r = new SecureRandom();
    String v1 = GatewayHandoff.newVerifier(r);
    String v2 = GatewayHandoff.newVerifier(r);
    check("the verifier is 43 chars (32 bytes base64url, no padding)", v1.length() == 43);
    check("the verifier is base64url only", v1.matches("[A-Za-z0-9_-]{43}"));
    check("two verifiers differ", !v1.equals(v2));
    check("the gateway path constants are pinned",
        "/start".equals(GatewayHandoff.START_PATH)
            && "/app/return".equals(GatewayHandoff.APP_RETURN_PATH)
            && "/api/app/redeem".equals(GatewayHandoff.APP_REDEEM_PATH)
            && "/api/directory".equals(GatewayHandoff.DIRECTORY_PATH)
            && "/api/v1/auth/pass".equals(GatewayHandoff.PASS_PATH)
            && "/api/v1/health".equals(GatewayHandoff.HEALTH_PATH));
  }

  private static void challengeVector() {
    check("the RFC 7636 appendix B vector matches",
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM".equals(
            GatewayHandoff.challengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")));
    check("a null verifier gives a defined challenge", GatewayHandoff.challengeOf(null) != null);
  }

  private static void startUrlCases() {
    check("the bare start url",
        "https://gw.example/start?return=app&app_challenge=C".equals(
            GatewayHandoff.startUrl("https://gw.example", null, "C", null)));
    check("a trailing slash on the gateway url is stripped",
        "https://gw.example/start?return=app&app_challenge=C".equals(
            GatewayHandoff.startUrl("https://gw.example/", null, "C", null)));
    // Expected values are the url-encoding of the synthetic inputs (an earlier
    // export scrub had replaced them with unrelated tokens; restored 2026-11-29).
    check("dest is appended url-encoded (+ and @)",
        "https://gw.example/start?return=app&app_challenge=C&dest=work%2Bmac%40x".equals(
            GatewayHandoff.startUrl("https://gw.example", "work+mac@x", "C", null)));
    check("hint is appended url-encoded (+ and @)",
        "https://gw.example/start?return=app&app_challenge=C&hint=a%2Bb%40c.example".equals(
            GatewayHandoff.startUrl("https://gw.example", null, "C", "a+b@c.example")));
    check("dest and hint ride together in that order",
        "https://gw.example/start?return=app&app_challenge=C&dest=w%2Bx%40y&hint=h%40x.example".equals(
            GatewayHandoff.startUrl("https://gw.example", "w+x@y", "C", "h@x.example")));
    check("empty dest and hint are omitted",
        "https://gw.example/start?return=app&app_challenge=C".equals(
            GatewayHandoff.startUrl("https://gw.example", "", "C", "")));
  }

  private static void gatewayHostCases() {
    check("the host is lowercased", "gw.example".equals(GatewayHandoff.gatewayHost("https://Gw.Example/")));
    check("a host with a non-default port keeps it",
        "gw.example:8443".equals(GatewayHandoff.gatewayHost("https://gw.example:8443")));
    check("the scheme's default port is elided (JS url.host parity)",
        "gw.example".equals(GatewayHandoff.gatewayHost("https://gw.example:443")));
    check("a garbage url gives no host", "".equals(GatewayHandoff.gatewayHost("not a url")));
    check("an empty url gives no host", "".equals(GatewayHandoff.gatewayHost("")));
    check("a null url gives no host", "".equals(GatewayHandoff.gatewayHost(null)));
  }

  private static void handoffCodeAccepts() {
    String code = "Abcdefghij0123456789-_xyz";
    check("the exact shape is accepted",
        code.equals(GatewayHandoff.handoffCode("https://gw.example/app/return?code=" + code, "gw.example")));
    check("an upper-case host still matches a lower-case gateway host",
        code.equals(GatewayHandoff.handoffCode("https://GW.Example/app/return?code=" + code, "gw.example")));
    check("a minimum-length code (20 chars) is accepted",
        "abcdefghijklmnopqrst".equals(
            GatewayHandoff.handoffCode("https://gw.example/app/return?code=abcdefghijklmnopqrst", "gw.example")));
  }

  private static void handoffCodeRejects() {
    String code = "Abcdefghij0123456789-_xyz";
    check("http is refused",
        GatewayHandoff.handoffCode("http://gw.example/app/return?code=" + code, "gw.example") == null);
    check("another host is refused",
        GatewayHandoff.handoffCode("https://evil.example/app/return?code=" + code, "gw.example") == null);
    check("another path is refused",
        GatewayHandoff.handoffCode("https://gw.example/other?code=" + code, "gw.example") == null);
    check("extra params are refused",
        GatewayHandoff.handoffCode("https://gw.example/app/return?code=" + code + "&x=1", "gw.example") == null);
    check("a param before code is refused",
        GatewayHandoff.handoffCode("https://gw.example/app/return?x=1&code=" + code, "gw.example") == null);
    check("a fragment is refused",
        GatewayHandoff.handoffCode("https://gw.example/app/return?code=" + code + "#f", "gw.example") == null);
    check("a short code (19 chars) is refused",
        GatewayHandoff.handoffCode("https://gw.example/app/return?code=abcdefghijklmnopqrs", "gw.example") == null);
    check("an over-long code (8193 chars) is refused",
        GatewayHandoff.handoffCode("https://gw.example/app/return?code=" + repeat('a', 8193), "gw.example") == null);
    check("an empty code is refused",
        GatewayHandoff.handoffCode("https://gw.example/app/return?code=", "gw.example") == null);
    check("a missing code param is refused",
        GatewayHandoff.handoffCode("https://gw.example/app/return", "gw.example") == null);
    check("an empty gateway host refuses everything",
        GatewayHandoff.handoffCode("https://gw.example/app/return?code=" + code, "") == null);
  }

  private static String repeat(char c, int n) {
    StringBuilder sb = new StringBuilder(n);
    for (int i = 0; i < n; i++) sb.append(c);
    return sb.toString();
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
