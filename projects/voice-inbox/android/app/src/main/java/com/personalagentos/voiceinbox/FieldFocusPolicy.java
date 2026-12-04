package com.personalagentos.voiceinbox;

/**
 * Pure field-eligibility policy for the dictation bubble — no Android types,
 * JVM-tested. Renamed successor of the deleted IME-era field policy
 * (2026-11-18): ONE policy for "is this field dictatable", fed a11y node facts
 * instead of EditorInfo. The inputType constants are the SAME javap-verified
 * mirror the IME-era policy carried — verify against ground truth, never memory:
 *   javap -constants -classpath <sdk>\platforms\android-36\android.jar android.text.InputType
 * (2026-11-14 verify defect: four memory-mirrored values were wrong).
 */
public final class FieldFocusPolicy {

  private FieldFocusPolicy() {}

  // EditorInfo / InputType constants (stable public API, mirrored for the
  // plain-JVM harness). Verify against ground truth, never memory: run
  // `javap -constants -classpath <android.jar> android.text.InputType` against
  // the SAME platforms jar the build compiles with (2026-11-14 verify defect:
  // four values mirrored from memory were wrong - MASK_VARIATION 0xFFF0 vs the
  // true 0xFF0, WEB_PASSWORD 0xE2 vs 0xE0, WEB_EDIT_TEXT 0xE0 vs 0xA0,
  // WEB_EMAIL_ADDRESS 0xE1 vs 0xD0 - so real web-password fields offered the
  // mic key and the constant-composed test case was vacuous).
  public static final int TYPE_MASK_CLASS = 0x0000000f;
  public static final int TYPE_MASK_VARIATION = 0x00000ff0;
  public static final int TYPE_NULL = 0x00000000;
  public static final int TYPE_CLASS_TEXT = 0x00000001;
  public static final int TYPE_CLASS_NUMBER = 0x00000002;
  public static final int TYPE_CLASS_PHONE = 0x00000003;
  public static final int TYPE_CLASS_DATETIME = 0x00000004;
  public static final int TYPE_TEXT_VARIATION_NORMAL = 0x00000000;
  public static final int TYPE_TEXT_VARIATION_URI = 0x00000010;
  public static final int TYPE_TEXT_VARIATION_EMAIL_ADDRESS = 0x00000020;
  public static final int TYPE_TEXT_VARIATION_EMAIL_SUBJECT = 0x00000030;
  public static final int TYPE_TEXT_VARIATION_SHORT_MESSAGE = 0x00000040;
  public static final int TYPE_TEXT_VARIATION_LONG_MESSAGE = 0x00000050;
  public static final int TYPE_TEXT_VARIATION_PERSON_NAME = 0x00000060;
  public static final int TYPE_TEXT_VARIATION_POSTAL_ADDRESS = 0x00000070;
  public static final int TYPE_TEXT_VARIATION_PASSWORD = 0x00000080;
  public static final int TYPE_TEXT_VARIATION_VISIBLE_PASSWORD = 0x00000090;
  public static final int TYPE_TEXT_VARIATION_WEB_EDIT_TEXT = 0x000000a0;
  public static final int TYPE_TEXT_VARIATION_FILTER = 0x000000b0;
  public static final int TYPE_TEXT_VARIATION_PHONETIC = 0x000000c0;
  public static final int TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS = 0x000000d0;
  public static final int TYPE_TEXT_VARIATION_WEB_PASSWORD = 0x000000e0;
  public static final int TYPE_NUMBER_VARIATION_PASSWORD = 0x00000010;
  public static final int TYPE_TEXT_FLAG_AUTO_CORRECT = 0x00008000;
  public static final int TYPE_TEXT_FLAG_MULTI_LINE = 0x00020000;

  /** IME-era answer kept verbatim: text fields only, password variations refuse. */
  public static boolean shouldOfferDictation(int inputType) {
    int cls = inputType & TYPE_MASK_CLASS;
    if (cls != TYPE_CLASS_TEXT) return false;
    int variation = inputType & TYPE_MASK_VARIATION;
    return variation != TYPE_TEXT_VARIATION_PASSWORD
        && variation != TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
        && variation != TYPE_TEXT_VARIATION_WEB_PASSWORD;
  }

  /**
   * A11y node facts -> dictatable? The node's inputType (API 24+; minSdk 26)
   * gives the same field typing the IME read from EditorInfo; inputType == 0
   * ADMITS because many editable fields expose no type to accessibility —
   * isEditable + isPassword still refuse.
   */
  public static boolean dictatable(boolean editable, boolean password, int inputType) {
    if (!editable) return false;
    if (password) return false;
    return inputType == 0 || shouldOfferDictation(inputType);
  }
}
