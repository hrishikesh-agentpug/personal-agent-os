package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

/**
 * Wiring pins for the a11y-owned dictation bubble (dictation-a11y wave, WP-02).
 * The accessibility service, capture service and activity are Android classes —
 * a plain-JVM harness cannot run them — so this test pins the SOURCE wiring
 * the way the retired ImeBubbleWiringTest did:
 *
 *  - the bubble may only appear through A11yBubblePolicy.decide over
 *    FieldFocusPolicy node facts + BubbleDenylist, and the capture surface may
 *    only be driven through DictationService's START/STOP_RECORDING intents;
 *  - the bubble re-checks on windows-changed AND view-focus events, and an
 *    event-driven eval that leaves it hidden arms two delayed re-checks
 *    (operator sign-off 2026-11-30);
 *  - DictationService hands text to DictationAccessibilityService.INSTANCE
 *    (self-fallback-complete insertText), pushes capture state via
 *    updateCaptureVisual, and is capture-only (stopSelf — no idle
 *    notification);
 *  - the setup offer reads AccessibilityManager's enabled-service list and
 *    deep-links ACCESSIBILITY_SETTINGS — the Settings.Secure enabled-list
 *    read is banned (restricted-read crash class, C9);
 *  - nothing anywhere may still name the IME architecture.
 *
 * A missing file reads as empty so every contains-check names its own FAIL
 * line (red-first evidence needs FAILs, not a thrown not-found).
 */
public final class A11yBubbleWiringTest {

  private static int failures = 0;
  private static int checks = 0;

  private static final Path MAIN = Paths.get("app", "src", "main");
  private static final Path PKG = MAIN.resolve(
      Paths.get("java", "com", "personalagentos", "voiceinbox"));  // android namespace com/personalagentos/voiceinbox

  public static void main(String[] args) throws Exception {
    String a11y = readSource("DictationAccessibilityService.java");
    String service = readSource("DictationService.java");
    String main = readSource("MainActivity.java");
    String bridge = readSource("NativeBridge.java");
    String bubbleView = readSource("DictationBubbleView.java");

    testA11yService(a11y);
    testCaptureService(service);
    testMainActivity(main);
    testNativeBridge(bridge);
    testBubbleView(bubbleView);
    testManifestAndXml();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void testA11yService(String src) {
    check("DictationAccessibilityService.java present", !src.isEmpty());
    // The gate seams: visibility, eligibility, denylist and insertion all
    // route through the pure policies — a wiring that decides on its own
    // judgment never references these.
    check("bubble visibility gates through A11yBubblePolicy.decide",
        src.contains("A11yBubblePolicy.decide("));
    check("field eligibility gates through FieldFocusPolicy.dictatable",
        src.contains("FieldFocusPolicy.dictatable("));
    // Both deny call sites must exist: evalBubble's deniedOrSelf (hide over a
    // denied surface) AND insertText's refuse (never type into one). A mutant
    // that drops the evalBubble leg while keeping the insertText leg passed
    // the bare contains() pin — occurrence count binds the contract (verifier
    // 2026-11-18).
    check("denylist consulted at both sites (eval + insert)",
        occurrences(src, "BubbleDenylist.isDenied(") == 2);
    check("insertion routes through InsertPlan.decide",
        src.contains("InsertPlan.decide("));
    check("capture-state push entry point updateCaptureVisual",
        src.contains("updateCaptureVisual("));
    // Tap -> capture drive: the SAME intents the IME's toggle drove.
    check("tap reads DictationService.captureActive",
        src.contains("DictationService.captureActive"));
    check("tap stamps DictationService.requestedTargetApp",
        src.contains("DictationService.requestedTargetApp"));
    check("tap drives ACTION_START_RECORDING",
        src.contains("DictationService.ACTION_START_RECORDING"));
    check("tap drives ACTION_STOP_RECORDING",
        src.contains("DictationService.ACTION_STOP_RECORDING"));
    // Processing-window guard (device 2026-11-19): a tap while upload/
    // transcription was in flight opened a SECOND capture (4 s, empty, failed)
    // because the toggle read only captureActive. The guard reads the
    // processing window (captureInFlight && !captureActive) and returns early.
    check("tap ignores the processing window (captureInFlight read)",
        src.contains("DictationService.captureInFlight"));
    check("FGS-from-tap uses startForegroundService",
        src.contains("startForegroundService("));
    // Recursion regression pin (2026-11-19 device crash): the listener's
    // onBubbleTap must qualify to the OUTER service method — an unqualified
    // call resolves to the listener's own method and StackOverflows.
    check("listener tap qualifies to the service method",
        src.contains("DictationAccessibilityService.this.onBubbleTap()"));
    check("toggle pref read via getSharedPreferences",
        src.contains("getSharedPreferences"));
    check("pref change listener registered",
        src.contains("OnSharedPreferenceChangeListener"));
    // Operator sign-off 2026-11-30: X's reply box gained input focus with no
    // later windows-changed event, so a windows-only listener never looked
    // again and the bubble stayed hidden. Both signals must reach evalBubble.
    check("service listens for TYPE_VIEW_FOCUSED",
        src.contains("AccessibilityEvent.TYPE_VIEW_FOCUSED"));
    check("service still listens for TYPE_WINDOWS_CHANGED",
        src.contains("AccessibilityEvent.TYPE_WINDOWS_CHANGED"));
    // A window event can land while a field is still being built, so an
    // event-driven eval that leaves the bubble hidden arms two delayed looks
    // (300 ms, 1000 ms). A re-check never arms another — the token guard is
    // what keeps an idle screen from being polled forever.
    check("hidden-after-event arms the delayed re-checks (scheduleRechecks)",
        occurrences(src, "scheduleRechecks(") == 2);
    check("re-check delays are exactly 300 ms and 1000 ms",
        src.contains("RECHECK_DELAYS_MS = {300, 1000}"));
    check("pending re-checks are cancelled when the bubble shows or the service stops",
        occurrences(src, "cancelRechecks(") == 4);
    check("a stale re-check is dropped by its token",
        src.contains("token == recheckToken"));
    // Every eval and every insertion log the facts that decided them — and
    // the eval log must never read a field's text.
    check("eval facts are logged without field text (bubbleEval)",
        src.contains("\"bubbleEval trigger=") && !src.contains("focus.getText("));
    check("the insertion route and its outcome are logged (dictation insert)",
        src.contains("\"dictation insert method="));
    // The arm flags are the whole safety story: the two EVENT evals arm the
    // delayed looks, the re-check itself never does.
    check("event-driven evals arm the re-checks (windows, focus)",
        src.contains("evalBubble(\"windows\", true)")
            && src.contains("evalBubble(\"focus\", true)"));
    check("a re-check never arms another (idle screen is never polled)",
        src.contains("evalBubble(\"recheck\", false)"));
    // Second finding the same day (device 10:19): on X's post page the reply
    // bar held input focus on a PLAIN container (android.view.View,
    // editable=false) while the keyboard served the box beside it — a
    // focused-only check never offered the bubble there. The bubble resolves
    // its box through the policy rule and the insertion search.
    check("bubble field goes through A11yBubblePolicy.fieldCounts",
        occurrences(src, "A11yBubblePolicy.fieldCounts(") == 1);
    check("bubble eval searches the window like insertion does (findEditableDfs x4)",
        occurrences(src, "findEditableDfs(") == 4);
    check("eval log marks a searched box (via=search)",
        src.contains("\" via=search\""));
    // Regression report 2026-11-30 17:43: with the search ungated the bubble
    // appeared on every screen that merely CONTAINS an unused text box (home
    // screen, feeds, web pages), because input focus there sits on a plain
    // container. The search now runs only while a keyboard is on screen.
    check("the search is gated through A11yBubblePolicy.searchAllowed",
        occurrences(src, "A11yBubblePolicy.searchAllowed(") == 1);
    check("keyboard visibility comes from the window list (TYPE_INPUT_METHOD)",
        src.contains("AccessibilityWindowInfo.TYPE_INPUT_METHOD"));
    check("the eval reads the keyboard state once (isKeyboardUp)",
        occurrences(src, "isKeyboardUp(") == 2);
    check("eval log carries the keyboard state (keyboard=)",
        src.contains("\" keyboard=\" + keyboardUp"));
    // Orchestrator re-check 2026-11-30: the pin above only counted the call. A
    // service that passes a constant in place of the keyboard state -
    // searchAllowed(focusPresent, focusEditable, true) - kept every check green
    // with the gate dead, which is the 2.0.6 regression back. The call is bound
    // to its arguments and to the if that guards the search.
    check("the search gate is passed the keyboard state read for this eval",
        occurrences(src, "if (A11yBubblePolicy.searchAllowed(focusPresent, focusEditable, keyboardUp))") == 1);
    // Orchestrator re-check 2026-11-30 (second hole, same family): the pin
    // above binds the gate to the variable keyboardUp, not to how the variable
    // is read. Three one-line edits inside isKeyboardUp() kept every check
    // green with the gate dead - the reader answering true, the window test
    // inverted, any application window counting as the keyboard. Three more
    // silently switched the bubble OFF on a box that has no formal focus (the
    // reader never asking for the window list, skipping it, or walking none of
    // it). The reader is bound line by line in both directions, and the
    // keyboard state is a closed set: every use of it is on a pinned line.
    check("the eval reads the keyboard state from the window reader",
        occurrences(src, "boolean keyboardUp = isKeyboardUp();") == 1);
    check("the reader starts with the keyboard down",
        occurrences(src, "boolean keyboardUp = false;") == 1);
    check("the reader asks Android for the window list (getWindows)",
        occurrences(src, "List<AccessibilityWindowInfo> windows = getWindows();") == 1);
    check("the reader walks every reported window",
        occurrences(src, "if (windows != null) {") == 1
            && occurrences(src, "for (AccessibilityWindowInfo window : windows) {") == 1);
    check("only an input-method window raises the keyboard state",
        occurrences(src, "if (window.getType() == AccessibilityWindowInfo.TYPE_INPUT_METHOD) keyboardUp = true;") == 1);
    check("the reader returns what the window loop found",
        occurrences(src, "return keyboardUp;") == 1);
    check("the keyboard state has no other source or use (keyboardUp, 7 uses)",
        occurrences(src, "keyboardUp") == 7);
    // Orchestrator re-check 2026-11-30 (third hole, same family): the pins
    // above match TEXT. They stayed green when the raise line was merely
    // commented out (the reader then never sees a keyboard, so the bubble is
    // off on a box that has no formal focus), when a line was added inside
    // the reader or its first line was made to return early (the gate is
    // dead), and when something was added on a pinned line. The reader is
    // now ONE exact block - signature to closing brace, every line in
    // order, nothing added, removed or changed - and the two lines that
    // use its result, the read and the gate, each stand on a line of their
    // own. Line endings are normalised first (CRLF in a checkout, LF in git).
    check("the keyboard reader is one exact block (signature to closing brace)",
        occurrences(src.replace("\r\n", "\n"), "\n" + String.join("\n",
            "  private boolean isKeyboardUp() {",
            "    boolean keyboardUp = false;",
            "    List<AccessibilityWindowInfo> windows = getWindows();",
            "    if (windows != null) {",
            "      for (AccessibilityWindowInfo window : windows) {",
            "        if (window.getType() == AccessibilityWindowInfo.TYPE_INPUT_METHOD) keyboardUp = true;",
            "        window.recycle();",
            "      }",
            "    }",
            "    return keyboardUp;",
            "  }")) == 1);
    check("the eval reads the keyboard state on a line of its own",
        occurrences(src.replace("\r\n", "\n"),
            "\n    boolean keyboardUp = isKeyboardUp();\n") == 1);
    check("the search gate stands on a line of its own",
        occurrences(src.replace("\r\n", "\n"),
            "\n      if (A11yBubblePolicy.searchAllowed(focusPresent, focusEditable, keyboardUp)) {\n") == 1);
    // Keyboard tie (operator report 2026-12-01: with the keyboard closed the
    // bubble stayed on until the user left the app). The show decision reads
    // the keyboard state: its call is bound as whole lines, and every variable
    // it reads is a closed set - a line added anywhere in this file that
    // reassigns one of them changes a count - with the lines that produce them
    // bound as exact text. Line endings are normalised first.
    check("the show decision reads the keyboard state (decide call, whole lines)",
        occurrences(src.replace("\r\n", "\n"),
            "\n    boolean show = A11yBubblePolicy.decide(\n"
            + "        toggleOn, captureInFlight, fieldEligible, deniedOrSelf, keyboardUp);\n") == 1);
    check("the show decision's other inputs are closed sets (fieldEligible 4, deniedOrSelf 3, toggleOn 3, captureInFlight 7)",
        occurrences(src, "fieldEligible") == 4
            && occurrences(src, "deniedOrSelf") == 3
            && occurrences(src, "toggleOn") == 3
            && occurrences(src, "captureInFlight") == 7);
    check("the box verdict starts empty (fieldEligible)",
        occurrences(src.replace("\r\n", "\n"), "\n    boolean fieldEligible = false;\n") == 1);
    check("the box verdict comes from FieldFocusPolicy.dictatable over the box's own facts",
        occurrences(src.replace("\r\n", "\n"),
            "\n        fieldEligible = FieldFocusPolicy.dictatable(\n"
            + "            field.isEditable(), field.isPassword(), field.getInputType());\n") == 1);
    check("the denial covers own package and denylist over the box's package",
        occurrences(src.replace("\r\n", "\n"),
            "\n    boolean deniedOrSelf = fieldPackage != null\n"
            + "        && (getPackageName().equals(fieldPackage)\n"
            + "            || BubbleDenylist.isDenied(fieldPackage));\n") == 1);
    check("the bubble toggle is read from the saved preference (default off)",
        occurrences(src.replace("\r\n", "\n"),
            "\n    boolean toggleOn = prefs != null\n"
            + "        && prefs.getBoolean(\"dictation_bubble_enabled\", false);\n") == 1);
    check("the capture mirror starts empty",
        occurrences(src.replace("\r\n", "\n"), "\n  private boolean captureInFlight = false;\n") == 1);
    check("the capture mirror follows the capture-state push only",
        occurrences(src.replace("\r\n", "\n"), "\n    captureInFlight = recording || processing;\n") == 1);
    // Exactly one bubble construction and one show/hide call site — no
    // bypass path. "new DictationBubbleView.OnTapListener(" does not match
    // the construction needle (the "(" suffix excludes it).
    check("exactly one bubble construction",
        occurrences(src, "new DictationBubbleView(") == 1);
    check("exactly one bubble show call", occurrences(src, "bubble.show()") == 1);
    check("exactly one bubble hide call", occurrences(src, "bubble.hide()") == 1);
    check("no ImeFieldPolicy", !src.contains("ImeFieldPolicy"));
    check("no ImeBubblePolicy", !src.contains("ImeBubblePolicy"));
    check("no InputMethodService", !src.contains("InputMethodService"));
  }

  private static void testCaptureService(String src) {
    check("DictationService.java present", !src.isEmpty());
    check("delivery reads the a11y bridge INSTANCE",
        src.contains("DictationAccessibilityService.INSTANCE"));
    check("delivery calls svc.insertText(clean)", src.contains("svc.insertText(clean)"));
    check("capture-state push helper pushCaptureVisual", src.contains("pushCaptureVisual("));
    check("in-flight mirror static captureInFlight", src.contains("captureInFlight"));
    check("lazy lifecycle stopSelf()", src.contains("stopSelf()"));
    check("no DictationImeService reference", !src.contains("DictationImeService"));
    check("no tryCommitText", !src.contains("tryCommitText"));
    check("no ACTION_START_DICTATION_BUBBLE", !src.contains("ACTION_START_DICTATION_BUBBLE"));
    check("no dictation_notif_idle", !src.contains("dictation_notif_idle"));
    check("no notifyIdle", !src.contains("notifyIdle"));
    check("no idleRestore", !src.contains("idleRestore"));
    // The overlay is owned by the a11y service — pin the view's API surface
    // out of the engine (the word "bubble" itself stays in javadoc).
    check("no DictationBubbleView type", !src.contains("DictationBubbleView"));
    check("no bubble construction", !src.contains("new DictationBubbleView"));
    check("no bubble.show()", !src.contains("bubble.show()"));
    check("no bubble.hide()", !src.contains("bubble.hide()"));
  }

  private static void testMainActivity(String src) {
    check("MainActivity.java present", !src.isEmpty());
    check("a11y-enabled check isDictationA11yEnabled", src.contains("isDictationA11yEnabled"));
    check("reads getEnabledAccessibilityServiceList (never Settings.Secure)",
        src.contains("getEnabledAccessibilityServiceList"));
    check("a11y leg deep-links ACTION_ACCESSIBILITY_SETTINGS",
        src.contains("ACTION_ACCESSIBILITY_SETTINGS"));
    check("no isDictationImeEnabled", !src.contains("isDictationImeEnabled"));
    // Scoped literal: the banned shape is a Settings.Secure enabled-list read
    // (the restricted-read crash class). §5.9's bare ENABLED_INPUT_METHODS
    // check is unsatisfiable alongside §5.5.1's mandated javadoc, which names
    // the Android-15 incident by the key's bare name — the pin guards the
    // code shape that can actually crash.
    check("no Settings.Secure.ENABLED_INPUT_METHODS read",
        !src.contains("Secure.ENABLED_INPUT_METHODS"));
    // C9 bans ANY Settings.Secure enabled-list read (restricted-read crash
    // class) — the mandated javadoc names the key in prose but never a call
    // shape, so call-shape needles discriminate a re-added read (verifier
    // 2026-11-18: the named-key pin alone left this hole).
    check("no Settings.Secure.getString read (C9 restricted-read ban)",
        !src.contains("Secure.getString"));
    check("no Settings.Secure.getInt read (C9 restricted-read ban)",
        !src.contains("Secure.getInt"));
    check("no ACTION_INPUT_METHOD_SETTINGS", !src.contains("ACTION_INPUT_METHOD_SETTINGS"));
    check("no dictation_setup_ime strings", !src.contains("dictation_setup_ime"));
  }

  private static void testNativeBridge(String src) {
    check("NativeBridge.java present", !src.isEmpty());
    check("no START_DICTATION_BUBBLE call", !src.contains("START_DICTATION_BUBBLE"));
    check("stop path still drives ACTION_STOP_DICTATION", src.contains("ACTION_STOP_DICTATION"));
    check("toggle pref dictation_bubble_enabled persisted",
        src.contains("dictation_bubble_enabled"));
  }

  private static void testBubbleView(String src) {
    check("DictationBubbleView.java present", !src.isEmpty());
    // The red tint must be masked by processing inside applyVisualState —
    // not merely skipped by the caller — or a stale recording flag leaves the
    // core red under the amber arc (device 2026-11-19).
    check("processing masks the recording tint in the view",
        src.contains("recording && !processing"));
    // Operator feedback 2026-11-20: (1) idle and processing read too similar
    // (shared dark core — only a thin arc differed), so the processing state
    // needs its own CORE fill (amber gradient), not just the arc; (2) the
    // near-black idle disc disappears on dark-theme backgrounds — the idle
    // palette must follow the SYSTEM night-mode flag (lighter slate in night
    // mode, dark in day mode). These pins bind both seams.
    check("processing has its own core fill (amber gradient constants)",
        src.contains("COLOR_PROC_TOP") && src.contains("COLOR_PROC_BOTTOM"));
    check("processing picks the amber core in applyVisualState",
        src.contains("processing ? COLOR_PROC_TOP"));
    check("idle palette follows system night mode (UI_MODE_NIGHT_MASK)",
        src.contains("UI_MODE_NIGHT_MASK"));
    check("night-mode idle palette constants exist",
        src.contains("COLOR_IDLE_NIGHT_TOP") && src.contains("COLOR_IDLE_NIGHT_BOTTOM"));
    // Operator feedback 2026-12-01: the opaque grey idle discs were retired —
    // idle is now a faint glass tint with a green mic (COLOR_MIC_IDLE), picked
    // in applyVisualState only when neither recording nor processing shows.
    check("idle mic is green (COLOR_MIC_IDLE)",
        src.contains("COLOR_MIC_IDLE"));
    check("idle picks the green mic in applyVisualState",
        src.contains("showRecording ? COLOR_MIC : COLOR_MIC_IDLE"));
  }

  /** The sweep suite covers both of these; kept as one-liners for report
   *  readability (a reader sees the IME retirement at a glance). */
  private static void testManifestAndXml() throws Exception {
    check("res/xml/method.xml absent",
        !Files.exists(MAIN.resolve(Paths.get("res", "xml", "method.xml"))));
    String m = readRelaxed(MAIN.resolve("AndroidManifest.xml"));
    check("manifest IME-free (no DictationImeService/BIND_INPUT_METHOD)",
        !m.contains("DictationImeService") && !m.contains("BIND_INPUT_METHOD"));
  }

  private static String readSource(String fileName) throws Exception {
    return readRelaxed(PKG.resolve(fileName));
  }

  private static String readRelaxed(Path p) throws Exception {
    if (!Files.isRegularFile(p)) return "";
    return new String(Files.readAllBytes(p), StandardCharsets.UTF_8);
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
