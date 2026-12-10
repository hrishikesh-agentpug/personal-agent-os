package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

/** Pins how MainActivity keeps back inside the current profile. */
public final class ProfileHistoryWiringTest {
  private static int failures = 0;
  private static int checks = 0;
  private static final Path PKG = Paths.get("app", "src", "main", "java",
      "com", "personalagentos", "voiceinbox");

  public static void main(String[] args) throws Exception {
    Path f = PKG.resolve("MainActivity.java");
    String src = Files.isRegularFile(f)
        ? new String(Files.readAllBytes(f), StandardCharsets.UTF_8).replace("\r\n", "\n") : "";
    check("MainActivity.java present", !src.isEmpty());

    check("no clearHistory left in MainActivity", !src.contains("clearHistory"));
    check("no clear-on-finish fields left",
        !src.contains("historyProfileKey") && !src.contains("clearHistoryOnFinish"));

    String back = slice(src, "public void onBackPressed() {", "super.onBackPressed();");
    int list = back.indexOf("web.copyBackForwardList()");
    int pol = back.indexOf("ProfileHistoryPolicy.backStaysInProfile(");
    int go = back.indexOf("web.goBack()");
    check("onBackPressed reads copyBackForwardList", list >= 0);
    check("onBackPressed consults the policy after the list and before goBack",
        list >= 0 && pol > list && go > pol);
    check("onBackPressed checks the previous item via isCurrentProfileHost",
        back.contains("getItemAtIndex(idx - 1)") && back.contains("isCurrentProfileHost(host)"));

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static String slice(String s, String from, String to) {
    int a = s.indexOf(from);
    if (a < 0) return "";
    int b = s.indexOf(to, a);
    return b < 0 ? "" : s.substring(a, b + to.length());
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) { failures++; System.out.println("FAIL: " + name); }
  }
}
