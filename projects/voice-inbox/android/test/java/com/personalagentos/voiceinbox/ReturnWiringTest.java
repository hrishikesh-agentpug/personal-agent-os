package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

/**
 * Wiring pins for the auto-return to the direct path (operator decision
 * 2026-12-01; amends the cloud-gateway contract 13.5 correction C-5).
 * MainActivity and NotificationService are Android classes — a plain-JVM
 * harness cannot run them — so this test pins the SOURCE wiring the way
 * A11yBubbleWiringTest does:
 *
 *  - the screen: landing on the relay arms a ticker, leaving the relay (or the
 *    screen going away) disarms it; every probe is gated by ReturnPolicy; a
 *    switch needs the policy's confirmation, a resumed screen, no dictation
 *    capture in flight AND the page's own "safe" answer; the switch itself
 *    goes through applyPath, so the strip, the stored lastPath and the page
 *    load are the same as for a chosen path;
 *  - 2026-12-01 review fixes: the page's answer is re-checked when it lands
 *    (resumed screen, no dictation capture in flight, the confirmation still
 *    standing), a look with no WebView re-arms the ticker, and armReturn
 *    posts the tick only while the screen is resumed;
 *  - the page side is installed after every load and the answer is never
 *    trusted without SwitchSafetyShim.parse;
 *  - the notification watcher probes on the same policy and moves its poll
 *    and socket to the direct origin only after the confirmation;
 *  - the C-5 resume probe itself is untouched.
 *
 * Sources are read with line endings normalised, so a pin never depends on
 * the checkout's EOL style. A missing file reads as empty so every check
 * names its own FAIL line.
 */
public final class ReturnWiringTest {

  private static int failures = 0;
  private static int checks = 0;

  private static final Path PKG = Paths.get("app", "src", "main", "java",
      "com", "personalagentos", "voiceinbox");  // android namespace com/personalagentos/voiceinbox

  public static void main(String[] args) throws Exception {
    String main = readSource(PKG.resolve("MainActivity.java"));
    String service = readSource(PKG.resolve("NotificationService.java"));
    String strings = readSource(Paths.get("app", "src", "main", "res", "values", "strings.xml"));

    testMainActivity(main);
    testNotificationService(service);
    testStrings(strings);

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void testMainActivity(String src) {
    check("MainActivity.java present", !src.isEmpty());

    check("the screen owns one return policy",
        occurrences(src, "private final ReturnPolicy returnPolicy = new ReturnPolicy();") == 1);
    check("the return ticker runs on the main thread",
        src.contains("private final Handler returnHandler = new Handler(Looper.getMainLooper());"));
    check("the resumed flag exists", src.contains("private boolean resumed = false;"));
    check("the return toast flag exists", src.contains("private boolean returnToastPending = false;"));

    // --- the page side -----------------------------------------------------
    check("the shim is injected after every page load",
        src.contains("injectSessionShim(view);\n      injectReturnShim(view);\n      syncSessionToken();"));
    check("the shim injection evaluates SHIM_JS",
        src.contains("private void injectReturnShim(WebView view) {")
            && src.contains("view.evaluateJavascript(SwitchSafetyShim.SHIM_JS, null);"));

    // --- landing on / leaving the relay ------------------------------------
    check("landing on the relay is recorded as a fallback",
        occurrences(src, "returnPolicy.recordFallback(now);") == 1);
    check("a landing on the relay arms the ticker",
        src.contains("if (relay) {\n      returnToastPending = false;\n      returnPolicy.recordFallback(now);\n      armReturn(now);"));
    check("the direct path disarms the ticker and announces a return",
        src.contains("} else {\n      if (returnToastPending) {\n        returnToastPending = false;\n"
            + "        Toast.makeText(this, getString(R.string.direct_back_toast), Toast.LENGTH_SHORT).show();"));
    check("applyPath cancels the ticker before re-arming",
        occurrences(src, "returnHandler.removeCallbacks(returnTick);") == 4);
    check("armReturn re-arms only on the relay while the screen is resumed",
        src.contains("private void armReturn(long now) {\n    returnHandler.removeCallbacks(returnTick);\n"
            + "    if (PathChooser.RELAY.equals(currentPath) && resumed) {\n"
            + "      returnHandler.postDelayed(returnTick, returnPolicy.nextDelay(now));"));
    check("armReturn posts the tick only under a condition that includes resumed",
        src.contains("if (PathChooser.RELAY.equals(currentPath) && resumed) {"));

    // --- the ticker --------------------------------------------------------
    check("the ticker stops once the path is no longer the relay",
        src.contains("if (!PathChooser.RELAY.equals(currentPath)) return;\n"
            + "      if (resumed && !DictationService.captureInFlight) {\n        probeReturn();"));
    check("the ticker only re-arms while a capture is in flight or the screen is away",
        src.contains("} else {\n        armReturn(now);\n      }\n    }\n  };"));

    // --- the probe ---------------------------------------------------------
    check("a probe runs only when the policy says so",
        src.contains("|| !returnPolicy.due(at)) {\n      armReturn(at);\n      return;\n    }"));
    check("the probe start is recorded", occurrences(src, "returnPolicy.markProbed(at);") == 1);
    check("the probe uses the pinned direct budget",
        src.contains("final boolean healthy = HealthProbe.probe(p.directOrigin, PathChooser.DIRECT_TIMEOUT_MS);"));
    check("the probe's answer is counted on the UI thread",
        src.contains("if (healthy) returnPolicy.recordPass(now); else returnPolicy.recordFail(now);"));
    check("a stale answer for another profile or path is dropped",
        src.contains("if (!PathChooser.RELAY.equals(currentPath) || !p.key().equals(currentKey)) return;"));
    int drop = src.indexOf("if (!PathChooser.RELAY.equals(currentPath) || !p.key().equals(currentKey)) return;");
    int gate = src.indexOf("if (healthy && returnPolicy.confirmed(now) && resumed && !DictationService.captureInFlight) {");
    check("the stale-answer guard comes before the switch gate", drop >= 0 && gate > drop);
    check("the switch needs confirmation, a resumed screen and no capture",
        gate >= 0);
    check("everything short of a switch re-arms", occurrences(src, "            armReturn(now);\n          }\n        });") == 1);
    check("the switch asks the page first",
        src.contains("web.evaluateJavascript(SwitchSafetyShim.PROBE_JS, new ValueCallback<String>() {"));

    // --- 2026-12-01 review fixes: the answer is re-checked when it lands ----
    check("the switch re-checks resumed, captureInFlight and confirmed when the page answers",
        src.contains("if (!resumed || DictationService.captureInFlight || !returnPolicy.confirmed(now)) {"));
    check("a switch look with no WebView re-arms the ticker",
        src.contains("if (web == null) {\n      armReturn(SystemClock.elapsedRealtime());\n      return;\n    }"));

    // --- the page's answer -------------------------------------------------
    check("the page's answer is parsed, never trusted raw",
        src.contains("SwitchSafetyShim.SwitchSafety s = SwitchSafetyShim.parse(value);"));
    check("the switch needs the policy's safety rule",
        src.contains("if (s != null && returnPolicy.safeToSwitch(s.busy, s.idleMs, s.view)) {"));
    check("an unreadable or unsafe answer is a blocked look",
        src.contains("} else {\n          returnPolicy.recordBlocked(now);\n          armReturn(now);"));
    check("the return is recorded once, by the screen",
        occurrences(src, "returnPolicy.recordReturn(now);") == 1);
    check("the switch goes through applyPath with the page's conversation",
        src.contains("returnToastPending = true;\n          applyPath(p, PathChooser.DIRECT, s.conversationId);"));
    check("the screen never loads the direct origin itself",
        occurrences(src, "web.loadUrl(") == occurrences(src, "web.loadUrl(deepLinkUrl(convId, p.originFor(path)));"));

    // --- lifecycle ---------------------------------------------------------
    check("onResume marks the screen as resumed", occurrences(src, "resumed = true;") == 1);
    check("onResume tries a return when on the relay",
        src.contains("if (PathChooser.RELAY.equals(currentPath)) {\n      returnHandler.removeCallbacks(returnTick);\n"
            + "      returnHandler.postDelayed(returnTick, 250);"));
    // The statement only — the field's own "private boolean resumed = false;" also ends that way.
    check("onStop marks the screen as away", occurrences(src, "\n    resumed = false;") == 1);
    check("onStop disarms the ticker",
        src.contains("NotificationService.setUiVisible(false);\n    resumed = false;\n    returnHandler.removeCallbacks(returnTick);"));
    check("onDestroy clears the return handler",
        src.contains("io.shutdown();\n    returnHandler.removeCallbacksAndMessages(null);"));
    int onStop = src.indexOf("NotificationService.setUiVisible(false);\n    resumed = false;");
    int onResume = src.indexOf("resumed = true;");
    check("resumed is cleared in onStop and set again in onResume (lifecycle order)",
        onStop >= 0 && onResume > onStop);
    check("the C-5 resume probe is still called",
        occurrences(src, "maybeRechooseOnResume();") == 1 && src.contains("private void maybeRechooseOnResume() {"));
    check("the C-5 rule itself is unchanged",
        src.contains("if (!PathChooser.shouldRechooseOnResume(healthy)) return;"));
  }

  private static void testNotificationService(String src) {
    check("NotificationService.java present", !src.isEmpty());
    check("the watcher owns one return policy",
        occurrences(src, "private final ReturnPolicy returnPolicy = new ReturnPolicy();") == 1);
    check("the watcher has a return runnable",
        src.contains("final Runnable returnRunnable = new Runnable() {"));
    check("the runnable stops when the watcher is gone or off the relay",
        src.contains("if (stopped || cancelled || !PathChooser.RELAY.equals(path)) return;"));
    check("the watcher probes only when the policy says so",
        src.contains("if (!profile.directOrigin.isEmpty() && returnPolicy.due(now)) {"));
    check("the watcher records its probe", occurrences(src, "returnPolicy.markProbed(now);") == 1);
    check("the watcher uses the pinned direct budget",
        src.contains("if (HealthProbe.probe(profile.directOrigin, PathChooser.DIRECT_TIMEOUT_MS)) {"));
    check("the watcher counts the answer",
        src.contains("returnPolicy.recordPass(now);\n          } else {\n            returnPolicy.recordFail(now);"));
    check("the watcher moves only after the confirmation",
        src.contains("if (returnPolicy.confirmed(now)) {\n            returnPolicy.recordReturn(now);\n"
            + "            path = PathChooser.DIRECT;\n            origin = profile.originFor(PathChooser.DIRECT);\n"
            + "            dropSocket();\n            doConnectWs();"));
    check("the watcher re-arms after every tick that does not move it",
        src.contains("handler.postDelayed(pollRunnable, 1000);\n            return;\n          }\n        }\n        armReturn();"));
    check("the watcher re-arms on the relay only",
        src.contains("private void armReturn() {\n      handler.removeCallbacks(returnRunnable);\n"
            + "      if (PathChooser.RELAY.equals(path)) {\n"
            + "        handler.postDelayed(returnRunnable, returnPolicy.nextDelay(SystemClock.elapsedRealtime()));"));
    check("a re-choose that lands on the relay is recorded as a fallback",
        occurrences(src, "if (PathChooser.RELAY.equals(path)) returnPolicy.recordFallback(SystemClock.elapsedRealtime());") == 1);
    int choose = src.indexOf("origin = profile.originFor(path);\n");
    int record = src.indexOf("if (PathChooser.RELAY.equals(path)) returnPolicy.recordFallback(SystemClock.elapsedRealtime());");
    int arm = src.indexOf("armReturn();", record);
    check("the re-choose records the fallback and then arms the ticker (in that order)",
        choose >= 0 && record > choose && arm > record);
    check("stopping the watcher disarms the ticker",
        src.contains("handler.removeCallbacks(pathRetryRunnable);\n      handler.removeCallbacks(returnRunnable);"));
  }

  private static void testStrings(String src) {
    check("strings.xml present", !src.isEmpty());
    check("the return toast text exists", src.contains("<string name=\"direct_back_toast\">"));
    check("the backup toast text is unchanged", src.contains("<string name=\"backup_toast\">Using the backup connection</string>"));
  }

  private static String readSource(Path p) throws Exception {
    if (!Files.isRegularFile(p)) return "";
    String raw = new String(Files.readAllBytes(p), StandardCharsets.UTF_8);
    return raw.replace("\r\n", "\n");
  }

  private static int occurrences(String haystack, String needle) {
    int count = 0;
    int idx = 0;
    while ((idx = haystack.indexOf(needle, idx)) >= 0) {
      count++;
      idx += needle.length();
    }
    return count;
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
