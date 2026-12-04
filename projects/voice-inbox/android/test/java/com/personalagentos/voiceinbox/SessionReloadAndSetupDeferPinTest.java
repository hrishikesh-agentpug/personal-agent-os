package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;

/**
 * 2026-12-01 source pins on MainActivity.
 * (A) SESSION_SHIM reloads the page ONCE after adopting a native session that
 *     differs from getToken() (app.js booted and drew the login sheet before the
 *     shim ran), guarded by sessionStorage '__viNativeSessionReload'.
 * (B) maybeOfferDictationSetup defers the setup card via
 *     SetupPrompt.shouldDeferForA11yBind with two named re-check delays.
 * Can-fail: each pin runs against the real source AND against a mutated copy
 * that must be rejected (negative controls), so the pin cannot be inert.
 */
public final class SessionReloadAndSetupDeferPinTest {
  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) throws Exception {
    String pkg = System.getProperty("voiceinbox.pkg");
    check("the voiceinbox.pkg property is set", pkg != null && !pkg.trim().isEmpty());
    if (pkg == null || pkg.trim().isEmpty()) { done(); return; }
    Path activity = Paths.get(pkg.trim(), "android", "app", "src", "main", "java",
        "com", "personalagentos", "voiceinbox", "MainActivity.java");
    check("MainActivity.java exists", Files.isRegularFile(activity));
    if (!Files.isRegularFile(activity)) { done(); return; }
    String ma = new String(Files.readAllBytes(activity), StandardCharsets.UTF_8)
        .replace("\r\n", "\n");

    String shim = between(ma, "SESSION_SHIM =", "private void injectSessionShim");
    check("SESSION_SHIM region found", shim != null);
    if (shim != null) {
      List<String> bad = shimProblems(shim);
      check("shim pin passes on the real source: " + bad, bad.isEmpty());
      // negative controls
      check("control: resolver .origin assignment removed -> pin FAILS",
          !shimProblems(shim.replace("pending[ticket].origin=origin;", "")).isEmpty());
      check("control: reload removed -> pin FAILS",
          !shimProblems(shim.replace("location.reload()", "void 0")).isEmpty());
      check("control: guard check removed -> pin FAILS",
          !shimProblems(shim.replace("if(!sessionStorage.getItem('__viNativeSessionReload'))", "if(true)")).isEmpty());
      check("control: guard key renamed -> pin FAILS",
          !shimProblems(shim.replace("__viNativeSessionReload", "__x")).isEmpty());
      check("control: start-of-shim clear removed -> pin FAILS",
          !shimProblems(shim.replace("removeItem(", "removeItemX(")).isEmpty());
      check("control: reload moved before saveSession -> pin FAILS",
          !shimProblems("location.reload();" + shim.replace("location.reload()", "void 0")).isEmpty());
      // safety checks kept
      check("main-frame check kept", shim.contains("window.self===window.top"));
      check("same-origin check kept", shim.contains("location.origin===r.origin"));
    }

    String fn = between(ma, "private void maybeOfferDictationSetup(final int stage)", "\n  }\n");
    check("maybeOfferDictationSetup(int) found", fn != null);
    if (fn != null) {
      List<String> bad = deferProblems(ma, fn);
      check("defer pin passes on the real source: " + bad, bad.isEmpty());
      check("control: deferral call removed -> pin FAILS",
          !deferProblems(ma, fn.replace("SetupPrompt.shouldDeferForA11yBind(overlay, a11y)", "false")).isEmpty());
      check("control: delay constant removed -> pin FAILS",
          !deferProblems(ma, fn.replace("A11Y_BIND_RECHECK_2_MS", "7000L")).isEmpty());
      check("control: delay constant value changed -> pin FAILS",
          !deferProblems(ma.replace("A11Y_BIND_RECHECK_1_MS = 2000L", "A11Y_BIND_RECHECK_1_MS = 0L"), fn).isEmpty());
    }
    done();
  }

  static List<String> shimProblems(String s) {
    List<String> p = new ArrayList<String>();
    int save = s.indexOf("saveSession(token");
    int reload = s.indexOf("location.reload()");
    int get = s.indexOf("sessionStorage.getItem('__viNativeSessionReload')");
    int set = s.indexOf("sessionStorage.setItem('__viNativeSessionReload'");
    int clear = s.indexOf("sessionStorage.removeItem('__viNativeSessionReload')");
    int adopt = s.indexOf("window.adoptNativeSession=function");
    if (save < 0) p.add("no saveSession(token");
    // __viSessionReply rejects unless location.origin === r.origin: the resolver must carry it.
    if (!s.contains("pending[ticket].origin=origin")) p.add("resolver never gets .origin (every reply is rejected)");
    if (reload < 0) p.add("no location.reload()");
    if (s.indexOf("location.reload()", reload + 1) >= 0 && reload >= 0) p.add("more than one reload");
    if (get < 0) p.add("no guard check");
    if (set < 0) p.add("no guard set");
    if (clear < 0 || adopt < 0 || clear > adopt) p.add("guard not cleared at shim start (before adoptNativeSession def)");
    if (save >= 0 && reload >= 0 && !(save < get && get < set && set < reload)) p.add("order must be saveSession < guard check < guard set < reload");
    return p;
  }

  static List<String> deferProblems(String ma, String fn) {
    List<String> p = new ArrayList<String>();
    if (!fn.contains("SetupPrompt.shouldDeferForA11yBind(overlay, a11y)")) p.add("no deferral call");
    if (!fn.contains("A11Y_BIND_RECHECK_1_MS")) p.add("no RECHECK_1 use");
    if (!fn.contains("A11Y_BIND_RECHECK_2_MS")) p.add("no RECHECK_2 use");
    if (!fn.contains("postDelayed")) p.add("no postDelayed");
    if (!ma.contains("A11Y_BIND_RECHECK_1_MS = 2000L")) p.add("RECHECK_1 != 2000");
    if (!ma.contains("A11Y_BIND_RECHECK_2_MS = 6000L")) p.add("RECHECK_2 != 6000");
    if (!ma.contains("a11yRecheckHandler.removeCallbacksAndMessages(null);\n    super.onDestroy()")) p.add("onDestroy does not cancel pending re-checks");
    return p;
  }

  private static String between(String src, String start, String end) {
    int a = src.indexOf(start);
    if (a < 0) return null;
    int b = src.indexOf(end, a + start.length());
    if (b < 0) return null;
    return src.substring(a, b);
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) { failures++; System.out.println("FAIL: " + label); }
  }

  private static void done() {
    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }
}
