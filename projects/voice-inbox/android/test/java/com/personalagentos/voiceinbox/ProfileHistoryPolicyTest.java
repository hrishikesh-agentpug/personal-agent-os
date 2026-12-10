package com.personalagentos.voiceinbox;

public final class ProfileHistoryPolicyTest {
  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    ProfileHistoryPolicy.HostCheck cur = new ProfileHistoryPolicy.HostCheck() {
      @Override public boolean isCurrentProfileHost(String h) {
        return "a-direct.example.com".equals(h) || "a-relay.example.com".equals(h);
      }
    };
    String direct = ProfileHistoryPolicy.hostOf("https://a-direct.example.com/app?c=1");
    String relay = ProfileHistoryPolicy.hostOf("https://a-relay.example.com/app#c=2");
    String other = ProfileHistoryPolicy.hostOf("https://b-direct.example.com/app");
    check("prev entry on current direct host goes back",
        ProfileHistoryPolicy.backStaysInProfile(true, 2, direct, cur));
    check("prev entry on current relay host goes back",
        ProfileHistoryPolicy.backStaysInProfile(true, 1, relay, cur));
    check("prev entry on another profile host does not",
        !ProfileHistoryPolicy.backStaysInProfile(true, 1, other, cur));
    check("canGoBack false does not",
        !ProfileHistoryPolicy.backStaysInProfile(false, 2, direct, cur));
    check("index 0 does not",
        !ProfileHistoryPolicy.backStaysInProfile(true, 0, direct, cur));
    check("null prev host does not",
        !ProfileHistoryPolicy.backStaysInProfile(true, 1, null, cur));
    check("null url -> null host", ProfileHistoryPolicy.hostOf(null) == null);
    check("garbage url -> null host", ProfileHistoryPolicy.hostOf("ht tp://bad host/ x") == null);
    check("garbage url does not go back",
        !ProfileHistoryPolicy.backStaysInProfile(true, 1,
            ProfileHistoryPolicy.hostOf("::: not a url"), cur));
    check("pipe in query -> host", "a.example".equals(ProfileHistoryPolicy.hostOf("https://a.example/x?q=a|b")));
    check("braces in fragment -> host", "a.example".equals(ProfileHistoryPolicy.hostOf("https://a.example/#c={x}")));
    check("underscore host kept", "my_host.ts.net".equals(ProfileHistoryPolicy.hostOf("https://my_host.ts.net/")));
    check("port dropped and lowercased", "a.example".equals(ProfileHistoryPolicy.hostOf("https://A.Example:8443/p")));
    check("userinfo dropped", "a.example".equals(ProfileHistoryPolicy.hostOf("https://u:p@a.example:1/p")));
    check("ipv6 bracket host", "[::1]".equals(ProfileHistoryPolicy.hostOf("http://[::1]:8080/p")));
    check("about:blank -> null", ProfileHistoryPolicy.hostOf("about:blank") == null);
    check("data: -> null", ProfileHistoryPolicy.hostOf("data:text/html,x") == null);
    check("null -> null", ProfileHistoryPolicy.hostOf(null) == null);
    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) { failures++; System.out.println("FAIL: " + name); }
  }
}
