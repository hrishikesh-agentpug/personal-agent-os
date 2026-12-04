package com.personalagentos.voiceinbox;

/**
 * Pure text cleaner for dictation delivery — no Android types, JVM-tested.
 * Strips the "message" prefix added by pre-1.3.2 phone builds.
 */
public final class DictationTextCleaner {

  private static final String MESSAGE = "message";

  private DictationTextCleaner() {}

  /**
   * Strip a leading literal "message" prefix (the pre-1.3.2 build glues it onto
   * every delivered dictation — operator report 2026-11-04 08:32Z).
   * Case-insensitive; "message" must NOT be followed by another lowercase ASCII
   * letter, so real words that merely START with "message" ("messages") stay,
   * while the reported shapes strip:
   *   "messageTesting if it works" -> "Testing if it works"  (no space — reported shape)
   *   "MESSAGE hello world"        -> "hello world"          (case-insensitive + trim)
   *   "message, please call back"  -> "please call back"
   * If stripping would leave nothing, the trimmed original is returned.
   */
  public static String stripMessagePrefix(String text) {
    if (text == null) return null;
    String trimmed = text.trim();
    // Match "message" at start case-insensitively, then check next char is not lowercase letter
    if (trimmed.length() >= 7) {
      String prefix = trimmed.substring(0, 7);
      if (prefix.equalsIgnoreCase(MESSAGE)) {
        // Check if next char (if any) is a lowercase ASCII letter
        if (trimmed.length() == 7 || !isLowercaseAsciiLetter(trimmed.charAt(7))) {
          // Strip the 7-char prefix
          String stripped = trimmed.substring(7);
          // Strip leading whitespace/`,:;.-` separators
          String result = stripped.replaceFirst("^[\\s,:;.\\-]+", "").trim();
          // Empty-guard: if stripping leaves nothing, return trimmed input
          return result.length() > 0 ? result : trimmed;
        }
      }
    }
    return trimmed;
  }

  /**
   * Decide the text to SET into a focused field (2026-11-06).
   * Append semantics, EXCEPT the placeholder trap: some chat inputs expose their
   * placeholder label as the accessibility text when the field is empty (WhatsApp's
   * message input reports "Message" — operator sample 2026-11-06 "MessageJust …").
   * Treat the field as EMPTY when:
   *   (a) existing is null/blank, or
   *   (b) existing equals the field's own hint text (case-insensitive, trimmed), or
   *   (c) existing is exactly the word "message" case-insensitively (the known
   *       placeholder of chat inputs that expose no hint to accessibility).
   * Otherwise return existing + newText (real content — append).
   */
  public static String combinedInsertText(String existing, String hint, String newText) {
    if (newText == null) return existing;
    String ex = existing == null ? "" : existing.trim();
    if (ex.isEmpty()) return newText;
    if (hint != null && !hint.trim().isEmpty() && ex.equalsIgnoreCase(hint.trim())) return newText;
    if (ex.equalsIgnoreCase("message")) return newText;
    return existing + newText;
  }

  private static boolean isLowercaseAsciiLetter(char c) {
    return c >= 'a' && c <= 'z';
  }

  /**
   * Resolve the app the dictation will land in (2026-11-06 app-aware formatting).
   * The accessibility stream knows the foreground app; our OWN package never
   * counts (our overlay windows and services would otherwise shadow the real
   * target when the bubble itself is tapped). Returns null when nothing usable
   * was seen — the server then applies its standard-text profile.
   */
  public static String resolveForegroundPackage(String eventPackage, String rootPackage) {
    final String SELF = "com.personalagentos.voiceinbox";
    for (String cand : new String[]{eventPackage, rootPackage}) {
      if (cand != null && !cand.trim().isEmpty() && !cand.equals(SELF)) return cand;
    }
    return null;
  }
}