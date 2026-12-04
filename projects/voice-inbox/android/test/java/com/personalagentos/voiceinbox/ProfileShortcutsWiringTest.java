package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.regex.Pattern;

/**
 * Source pins for the launcher profile shortcuts. MainActivity uses Android
 * types, so the JVM harness reads its source as text and pins the wiring:
 * publishShortcuts publishes/removes dynamic shortcuts, persistProfiles calls
 * it, onNewIntent consumes an OPEN_PROFILE intent before the conversation
 * handling, and the cold start reads the action.
 */
public final class ProfileShortcutsWiringTest {

  private static final char APOS = (char) 39;
  private static final char NL = (char) 10;
  private static final char BSLASH = (char) 92;

  private static int failures = 0;
  private static int checks = 0;

  private static final Path PKG = Paths.get("app", "src", "main", "java", "com", "personalagentos", "voiceinbox");  // android namespace com/personalagentos/voiceinbox

  public static void main(String[] args) throws Exception {
    String main = stripComments(readSource("MainActivity.java"));
    check("MainActivity.java present", !main.isEmpty());

    String publish = methodBody(main, "private void publishShortcuts()");
    check("publishShortcuts body found", !publish.isEmpty());
    check("publishShortcuts calls setDynamicShortcuts", publish.contains("setDynamicShortcuts"));
    check("publishShortcuts calls removeAllDynamicShortcuts", publish.contains("removeAllDynamicShortcuts"));
    check("publishShortcuts uses ACTION_OPEN_PROFILE", publish.contains("ProfileStore.ACTION_OPEN_PROFILE"));
    check("publishShortcuts carries EXTRA_PROFILE_ID", publish.contains("ProfileStore.EXTRA_PROFILE_ID"));

    String persist = methodBody(main, "private List<Profile> persistProfiles(");
    check("persistProfiles body found", !persist.isEmpty());
    check("persistProfiles calls publishShortcuts()", persist.contains("publishShortcuts()"));

    String onNew = methodBody(main, "protected void onNewIntent(");
    check("onNewIntent body found", !onNew.isEmpty());
    int handle = onNew.indexOf("handleOpenProfileIntent(");
    int conv = onNew.indexOf("EXTRA_CONVERSATION_ID");
    check("onNewIntent calls handleOpenProfileIntent(", handle >= 0);
    check("onNewIntent handles the profile intent BEFORE the conversation read",
        handle >= 0 && conv > handle);

    String handler = methodBody(main, "private boolean handleOpenProfileIntent(");
    check("handleOpenProfileIntent body found", !handler.isEmpty());
    check("handleOpenProfileIntent calls chooseProfile(", handler.contains("chooseProfile("));
    check("handleOpenProfileIntent checks ProfileStore.ACTION_OPEN_PROFILE",
        handler.contains("ProfileStore.ACTION_OPEN_PROFILE"));

    String create = methodBody(main, "protected void onCreate(");
    check("onCreate body found", !create.isEmpty());
    check("onCreate references ProfileStore.ACTION_OPEN_PROFILE",
        create.contains("ProfileStore.ACTION_OPEN_PROFILE"));

    // (a) cold start only on a fresh create, never a Recents relaunch.
    int condAt = create.indexOf("ProfileStore.ACTION_OPEN_PROFILE");
    String cond = condAt < 0 ? "" : create.substring(Math.max(0, condAt - 300), condAt);
    check("onCreate cold-start condition has savedInstanceState == null",
        cond.contains("savedInstanceState == null"));
    check("onCreate cold-start condition has FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY",
        cond.contains("FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY"));

    // (b) the cold-start persist passes the shortcut profile's key, before openCurrent().
    java.util.regex.Matcher pm = Pattern.compile(
        "persistProfiles\\(.*?,\\s*\\w+\\.key\\(\\)\\s*\\)", Pattern.DOTALL).matcher(create);
    boolean pFound = pm.find();
    check("onCreate persistProfiles(..., x.key())", pFound);
    int firstOpen = create.indexOf("openCurrent()");
    check("onCreate persist-with-key precedes first openCurrent()",
        pFound && firstOpen >= 0 && pm.start() < firstOpen);

    // (c) stale shortcut id on cold start gets the same toast, via a shared helper.
    check("onCreate has no direct ProfileStore.find of the shortcut id",
        !create.contains("ProfileStore.find("));
    int helperCall = create.indexOf("shortcutProfileOrToast(");
    check("onCreate calls shortcutProfileOrToast(", helperCall >= 0);
    String helper = methodBody(main, "private Profile shortcutProfileOrToast(");
    check("shortcutProfileOrToast body found", !helper.isEmpty());
    check("shortcutProfileOrToast references R.string.profile_shortcut_missing",
        helper.contains("R.string.profile_shortcut_missing"));
    check("handleOpenProfileIntent uses shortcutProfileOrToast(",
        handler.contains("shortcutProfileOrToast("));
    check("onCreate does not publish separately (persistProfiles covers it)",
        !create.contains("publishShortcuts()"));

    // (d) publish de-dupes on a signature.
    check("publishShortcuts references lastShortcutSignature",
        publish.contains("lastShortcutSignature"));

    // (e) publish runs after the synchronized block releases.
    int syncAt = persist.indexOf("synchronized (ProfileStore.LOCK) {");
    int syncOpen = syncAt < 0 ? -1 : persist.indexOf('{', syncAt);
    int syncClose = -1;
    int depth = 0;
    for (int i = Math.max(syncOpen, 0); syncOpen >= 0 && i < persist.length(); ) {
      char c = persist.charAt(i);
      if (c == '"' || c == APOS) { i = literalEnd(persist, i); continue; }
      if (c == '{') depth++;
      else if (c == '}') { depth--; if (depth == 0) { syncClose = i; break; } }
      i++;
    }
    int pubAt = persist.indexOf("publishShortcuts()");
    check("persistProfiles synchronized block span found", syncOpen >= 0 && syncClose > syncOpen);
    check("persistProfiles publishShortcuts() is AFTER the synchronized block",
        pubAt >= 0 && syncClose > 0 && pubAt > syncClose);

    String store = stripComments(readSource("ProfileStore.java"));
    check("ProfileStore defines ACTION_OPEN_PROFILE with the exact string",
        store.contains("ACTION_OPEN_PROFILE = \"com.personalagentos.voiceinbox.action.OPEN_PROFILE\";"));

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  /** Removes // and block comments, leaving string/char literals intact. */
  static String stripComments(String s) {
    StringBuilder o = new StringBuilder(s.length());
    int n = s.length();
    for (int i = 0; i < n; ) {
      char c = s.charAt(i);
      if (c == '"' || c == APOS) {
        int e = literalEnd(s, i);
        o.append(s, i, e);
        i = e;
      } else if (c == '/' && i + 1 < n && s.charAt(i + 1) == '/') {
        while (i < n && s.charAt(i) != NL) i++;
      } else if (c == '/' && i + 1 < n && s.charAt(i + 1) == '*') {
        int e = s.indexOf("*/", i + 2);
        i = e < 0 ? n : e + 2;
        o.append(' ');
      } else {
        o.append(c);
        i++;
      }
    }
    return o.toString();
  }

  /** Index just past the string/char literal starting at i. */
  private static int literalEnd(String s, int i) {
    char q = s.charAt(i);
    int n = s.length();
    int k = i + 1;
    while (k < n && s.charAt(k) != q) {
      if (s.charAt(k) == BSLASH) k++;
      k++;
    }
    return Math.min(k + 1, n);
  }

  /** Body between the method's opening brace and its matching close, or "". */
  static String methodBody(String src, String signature) {
    int at = src.indexOf(signature);
    if (at < 0) return "";
    int open = src.indexOf('{', at);
    if (open < 0) return "";
    int depth = 0;
    int n = src.length();
    for (int i = open; i < n; ) {
      char c = src.charAt(i);
      if (c == '"' || c == APOS) { i = literalEnd(src, i); continue; }
      if (c == '{') depth++;
      else if (c == '}') {
        depth--;
        if (depth == 0) return src.substring(open + 1, i);
      }
      i++;
    }
    return "";
  }

  private static String readSource(String fileName) throws Exception {
    return readRelaxed(PKG.resolve(fileName));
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
