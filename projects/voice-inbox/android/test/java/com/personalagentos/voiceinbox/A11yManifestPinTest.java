package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.List;
import java.util.stream.Collectors;
import java.util.stream.Stream;

/**
 * Manifest + resource pins for the a11y return (dictation-a11y wave, WP-02):
 * the IME declaration is gone wholesale, the accessibility service declares
 * the MINIMAL Wispr-Flow shape (typeWindowsChanged + typeViewFocused since the
 * operator sign-off of 2026-11-30 — the deleted typeAllMask block was the
 * screen-reader signature banks reacted to), and no source file anywhere
 * under app/src/main may still name the IME architecture.
 *
 * The Android manifest/resources cannot be exercised by a plain-JVM harness,
 * so this suite pins the SOURCE the way the repo's other source-pin suites do
 * (ImeBubbleWiringTest shape): plain file reads, cwd-pinned to android/ (the
 * harness Push-Location's there). A missing file reads as empty so every
 * contains-check names its own FAIL line (red-first evidence needs FAILs, not
 * a thrown not-found).
 */
public final class A11yManifestPinTest {

  private static int failures = 0;
  private static int checks = 0;

  private static final Path MAIN = Paths.get("app", "src", "main");
  private static final Path PKG = MAIN.resolve(
      Paths.get("java", "com", "personalagentos", "voiceinbox"));  // android namespace com/personalagentos/voiceinbox

  public static void main(String[] args) throws Exception {
    testManifest();
    testAccessibilityXml();
    testMethodXmlAbsent();
    testServiceSource();
    testTreeSweep();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void testManifest() throws Exception {
    String m = readRelaxed(MAIN.resolve("AndroidManifest.xml"));
    check("AndroidManifest.xml present", !m.isEmpty());
    check("manifest declares .DictationAccessibilityService",
        m.contains(".DictationAccessibilityService"));
    check("manifest service binds BIND_ACCESSIBILITY_SERVICE",
        m.contains("android.permission.BIND_ACCESSIBILITY_SERVICE"));
    check("manifest service action is the accessibility-service intent",
        m.contains("android.accessibilityservice.AccessibilityService"));
    check("manifest service meta-data points at @xml/dictation_accessibility",
        m.contains("@xml/dictation_accessibility"));
    int svc = m.indexOf(".DictationAccessibilityService");
    // The pin must bind OUR service's own tag — a fixed char window leaks the
    // next element's exported attr into the check (BootReceiver's "true" once
    // sat inside a 900-char window and let a flipped export sail: verifier
    // 2026-11-18 bonus can-fail). Scope = the <service> element text only.
    String block;
    {
      int open = svc < 0 ? -1 : m.lastIndexOf("<service", svc);
      int close = svc < 0 ? -1 : m.indexOf("</service>", svc);
      block = (open < 0 || close <= open) ? "" : m.substring(open, close);
    }
    check("android:exported=\"true\" on the service's own open tag",
        block.contains("android:exported=\"true\""));
    check("service not exported=false",
        !block.contains("android:exported=\"false\""));
    check("manifest has no DictationImeService", !m.contains("DictationImeService"));
    check("manifest has no BIND_INPUT_METHOD", !m.contains("BIND_INPUT_METHOD"));
    check("manifest has no android.view.InputMethod action",
        !m.contains("android.view.InputMethod"));
    check("manifest has no android.view.im meta-data", !m.contains("android.view.im"));
    check("manifest references no method.xml", !m.contains("method.xml"));
  }

  private static void testAccessibilityXml() throws Exception {
    Path xml = MAIN.resolve(Paths.get("res", "xml", "dictation_accessibility.xml"));
    check("res/xml/dictation_accessibility.xml exists", Files.isRegularFile(xml));
    String x = readRelaxed(xml);
    // Operator sign-off 2026-11-30 (voice task vi-22d66dbe846f): the service may
    // also hear input-focus changes. X's reply box gained focus with no later
    // windows-changed event, so a windows-only listener never looked again and
    // the bubble stayed hidden. EXACTLY these two event types — no third.
    check("xml events = typeWindowsChanged|typeViewFocused",
        x.contains("accessibilityEventTypes=\"typeWindowsChanged|typeViewFocused\""));
    check("xml declares the event list exactly once",
        occurrences(x, "accessibilityEventTypes=") == 1);
    // Operator regression report 2026-11-30 (2.0.7): the bubble must know
    // whether a keyboard is on screen, which needs the window list. EXACTLY
    // this one flag - no touch exploration, no key filtering, no other.
    check("xml flags = flagRetrieveInteractiveWindows",
        x.contains("accessibilityFlags=\"flagRetrieveInteractiveWindows\""));
    check("xml declares the flags exactly once",
        occurrences(x, "accessibilityFlags=") == 1);
    check("xml canRetrieveWindowContent", x.contains("canRetrieveWindowContent=\"true\""));
    check("xml feedbackGeneric", x.contains("accessibilityFeedbackType=\"feedbackGeneric\""));
    check("xml notificationTimeout=10", x.contains("notificationTimeout=\"10\""));
    check("xml description string", x.contains("dictation_accessibility_service_description"));
    check("xml settingsActivity", x.contains("settingsActivity"));
    // The screen-reader signature the banks reacted to must never come back.
    for (String banned : new String[]{"typeAllMask", "canPerformGestures",
        "canTakeScreenshot", "canRequestFilterKeyEvents", "requestA11yButton",
        "flagRequestA11yButton", "typeViewClicked", "typeViewTextChanged",
        "typeViewTextSelectionChanged", "typeWindowStateChanged"}) {
      check("xml has no " + banned, !x.contains(banned));
    }
  }

  private static void testMethodXmlAbsent() {
    check("res/xml/method.xml does not exist",
        !Files.exists(MAIN.resolve(Paths.get("res", "xml", "method.xml"))));
  }

  private static void testServiceSource() throws Exception {
    String s = readRelaxed(PKG.resolve("DictationAccessibilityService.java"));
    check("DictationAccessibilityService.java present", !s.isEmpty());
    // Scoped literal: the banned defect is the CALL setServiceInfo(...) — the
    // spec-mandated class javadoc names the method in prose while forbidding
    // it, so a bare-name pin is unsatisfiable alongside the verbatim contract.
    check("service never calls setServiceInfo (XML is the SOLE declaration)",
        !s.contains("setServiceInfo("));
    check("service never builds AccessibilityServiceInfo",
        !s.contains("AccessibilityServiceInfo"));
    check("service never re-asserts TYPE_WINDOW_STATE_CHANGED",
        !s.contains("TYPE_WINDOW_STATE_CHANGED"));
  }

  /** Every .java under app/src/main and every .xml under app/src/main/res must
   *  be free of the IME architecture's identifiers — one named check per hit. */
  private static void testTreeSweep() throws Exception {
    String[] banned = {"DictationImeService", "ImeFieldPolicy", "ImeBubblePolicy",
        "ImeCommitRouting", "android.inputmethodservice", "InputMethodService",
        "BIND_INPUT_METHOD"};
    List<Path> files;
    try (Stream<Path> walk = Files.walk(MAIN)) {
      files = walk.filter(Files::isRegularFile).collect(Collectors.toList());
    }
    for (Path f : files) {
      String name = f.getFileName().toString();
      boolean isJava = name.endsWith(".java");
      boolean isResXml = name.endsWith(".xml") && f.startsWith(MAIN.resolve("res"));
      if (!isJava && !isResXml) continue;
      String src = readRelaxed(f);
      for (String token : banned) {
        check("sweep: " + MAIN.relativize(f) + " free of " + token,
            !src.contains(token));
      }
    }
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

  private static String readRelaxed(Path p) throws Exception {
    if (!Files.isRegularFile(p)) return "";
    return new String(Files.readAllBytes(p), StandardCharsets.UTF_8);
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
