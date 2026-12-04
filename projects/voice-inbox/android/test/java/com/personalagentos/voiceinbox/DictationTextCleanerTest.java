package com.personalagentos.voiceinbox;

/**
 * Test for DictationTextCleaner pure logic.
 * NotificationPlannerTest style — plain JVM, no JUnit.
 */
public class DictationTextCleanerTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    stripMessagePrefixStripsPhoneBuildPrefix();
    combinedInsertTextDecidesSetText();
    stripMessagePrefixKeepsWordMidText();
    resolveForegroundPackageTests();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  /**
   * The placeholder trap (reported 2026-11-06 13:17Z): WhatsApp's empty message
   * input reports its placeholder label as the accessibility text, so append
   * semantics glued "Message" onto the dictation.
   */
  private static void combinedInsertTextDecidesSetText() {
    // 1. Empty field, no hint -> the dictation alone.
    eqCheck("null existing -> new text",
             "Just trying.", DictationTextCleaner.combinedInsertText(null, null, "Just trying."));

    // 2. THE reported bug: exposed text equals the field's hint -> dictation alone.
    eqCheck("exposed text == hint -> new text",
             "Just trying.", DictationTextCleaner.combinedInsertText("Message", "Message", "Just trying."));

    // 3. No hint exposed at all -> word-only guard still recognises the placeholder.
    eqCheck("exposed placeholder word, no hint -> new text",
             "Just trying.", DictationTextCleaner.combinedInsertText("Message", null, "Just trying."));

    // 4. Case-insensitive placeholder match.
    eqCheck("lowercase placeholder, no hint -> new text",
             "Just trying.", DictationTextCleaner.combinedInsertText("message", null, "Just trying."));

    // 5. Real content still appends (unchanged pre-existing behavior).
    eqCheck("real content appends",
             "Hey thereJust trying.", DictationTextCleaner.combinedInsertText("Hey there", null, "Just trying."));

    // 6. A hint only replaces when the existing text EQUALS it, never on a substring.
    eqCheck("hint present but existing is real content -> appends",
             "Hey thereJust trying.", DictationTextCleaner.combinedInsertText("Hey there", "Message", "Just trying."));

    // 7. Blank existing counts as empty.
    eqCheck("blank existing -> new text",
             "Just trying.", DictationTextCleaner.combinedInsertText("  ", null, "Just trying."));
  }

  /**
   * Regression guard: the new placeholder guard lives at INSERT time, so the
   * post-hoc strip must not start eating the word "message" out of real content.
   */
private static void stripMessagePrefixKeepsWordMidText() {
    eqCheck("mid-text 'message' untouched",
              "I sent a message already",
              DictationTextCleaner.stripMessagePrefix("I sent a message already"));
  }

  /**
   * Tests for resolveForegroundPackage (2026-11-06 app-aware formatting).
   * 1. resolveForegroundPackage("com.whatsapp", null) → "com.whatsapp"
   * 2. resolveForegroundPackage("com.personalagentos.voiceinbox", "com.whatsapp") → "com.whatsapp" (self event ignored, root wins)
   * 3. resolveForegroundPackage("com.personalagentos.voiceinbox", null) → null
   * 4. resolveForegroundPackage(null, null) → null
   * 5. resolveForegroundPackage("  ", "com.whatsapp") → "com.whatsapp" (blank treated as nothing)
   */
  private static void resolveForegroundPackageTests() {
    // 1. Event package is a valid target
    eqCheck("event package -> com.whatsapp",
             "com.whatsapp", DictationTextCleaner.resolveForegroundPackage("com.whatsapp", null));

    // 2. Self event ignored, root package wins
    eqCheck("self event ignored, root wins -> com.whatsapp",
             "com.whatsapp", DictationTextCleaner.resolveForegroundPackage("com.personalagentos.voiceinbox", "com.whatsapp"));

    // 3. Self event only -> null
    eqCheck("self event only -> null",
             null, DictationTextCleaner.resolveForegroundPackage("com.personalagentos.voiceinbox", null));

    // 4. Both null -> null
    eqCheck("both null -> null",
             null, DictationTextCleaner.resolveForegroundPackage(null, null));

    // 5. Blank event package treated as nothing, root wins
    eqCheck("blank event, root wins -> com.whatsapp",
             "com.whatsapp", DictationTextCleaner.resolveForegroundPackage("  ", "com.whatsapp"));
  }

  private static void eqCheck(String label, String expected, String actual) {
    boolean ok = expected == null ? actual == null : expected.equals(actual);
    if (!ok) {
      check(label + " (expected [" + expected + "] got [" + actual + "])", false);
      return;
    }
    check(label, true);
  }

  private static void stripMessagePrefixStripsPhoneBuildPrefix() {
    // "messageTesting if it works" -> "Testing if it works"  (no space — reported shape)
    check("messageTesting if it works -> Testing if it works",
          "Testing if it works".equals(DictationTextCleaner.stripMessagePrefix("messageTesting if it works")));

    // "MESSAGE hello world"        -> "hello world"          (case-insensitive + trim)
    check("MESSAGE hello world -> hello world",
          "hello world".equals(DictationTextCleaner.stripMessagePrefix("MESSAGE hello world")));

    // "  message hello world"      -> "hello world"          (leading whitespace handled)
    check("  message hello world -> hello world",
          "hello world".equals(DictationTextCleaner.stripMessagePrefix("  message hello world")));

    // "message, please call back"  -> "please call back"     (separator after the word)
    check("message, please call back -> please call back",
          "please call back".equals(DictationTextCleaner.stripMessagePrefix("message, please call back")));

    // "messages from today" unchanged (different word — kept)
    check("messages from today unchanged",
          "messages from today".equals(DictationTextCleaner.stripMessagePrefix("messages from today")));

    // "messagehello" unchanged (followed by lowercase letter)
    check("messagehello unchanged",
          "messagehello".equals(DictationTextCleaner.stripMessagePrefix("messagehello")));

    // "message" unchanged (empty-guard - stripping would leave nothing)
    check("message unchanged (empty-guard)",
          "message".equals(DictationTextCleaner.stripMessagePrefix("message")));

    // "plain text" unchanged
    check("plain text unchanged",
          "plain text".equals(DictationTextCleaner.stripMessagePrefix("plain text")));

    // null-safety (guard null -> return input)
    check("null returns null",
          null == DictationTextCleaner.stripMessagePrefix(null));
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}