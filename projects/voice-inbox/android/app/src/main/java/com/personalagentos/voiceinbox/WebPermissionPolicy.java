package com.personalagentos.voiceinbox;

/**
 * Pure web-permission persistence policy — no Android types, JVM-tested
 * (FieldFocusPolicy pattern). MainActivity's WebChromeClient stores each
 * answered WebView PermissionRequest under an origin|resource key in
 * SharedPreferences (MainActivity.PREFS) so a cold start never re-prompts
 * for a permission the operator already granted or denied.
 */
public final class WebPermissionPolicy {

  private WebPermissionPolicy() {}

  /** Stored decision values (the SharedPreferences values). */
  public static final String GRANTED = "granted";
  public static final String DENIED = "denied";

  /** Decisions returned by decide(String). */
  public static final int PROMPT = 0;
  public static final int ALLOW = 1;
  public static final int REFUSE = 2;

  /** SharedPreferences key prefix inside MainActivity.PREFS. */
  public static final String KEY_PREFIX = "webperm.";

  /** The persisted key for one web permission request: origin + '|' + resource. */
  public static String prefKey(String origin, String resource) {
    return KEY_PREFIX + origin + "|" + resource;
  }

  /** The value to persist once a request is answered. */
  public static String record(boolean granted) {
    return granted ? GRANTED : DENIED;
  }

  /** What to do with a new request whose key was stored before. Anything
   *  other than the two written values (absent, null, corrupt) prompts. */
  public static int decide(String stored) {
    if (GRANTED.equals(stored)) return ALLOW;
    if (DENIED.equals(stored)) return REFUSE;
    return PROMPT;
  }
}
