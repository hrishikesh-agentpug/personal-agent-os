package com.personalagentos.voiceinbox;

/**
 * Test for FieldFocusPolicy — a11y node facts -> field eligibility.
 * Plain JVM (InsertPlan pattern): shouldOfferDictation takes the raw int
 * inputType, with the InputType class/variation constants mirrored as
 * compile-time ints so the test harness compiles without android.jar;
 * dictatable takes the node's editable/password/inputType facts
 * (AccessibilityNodeInfo, API 24+; app minSdk is 26). Values are stable
 * public API. Carries over the moved ImeFieldPolicy cases verbatim.
 */
public final class FieldFocusPolicyTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    testTextFieldsOffer();
    testPasswordVariationsRefuse();
    testNonTextClassesRefuse();
    testEdgeValues();
    testNodeFacts();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void testTextFieldsOffer() {
    check("plain text", FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_TEXT));
    check("text + auto-correct",
        FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_TEXT | FieldFocusPolicy.TYPE_TEXT_FLAG_AUTO_CORRECT));
    check("multi-line text",
        FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_TEXT | FieldFocusPolicy.TYPE_TEXT_FLAG_MULTI_LINE));
    check("email variation",
        FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_TEXT | FieldFocusPolicy.TYPE_TEXT_VARIATION_EMAIL_ADDRESS));
    check("uri variation",
        FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_TEXT | FieldFocusPolicy.TYPE_TEXT_VARIATION_URI));
    check("web edit text",
        FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_TEXT | FieldFocusPolicy.TYPE_TEXT_VARIATION_WEB_EDIT_TEXT));
    // REAL-encoded composites (literal hex, independent of the mirrored
    // constants so a drifted constant cannot make a case vacuous again —
    // 2026-11-14 verify defect). Values as devices encode them:
    check("real text+autocorrect field 0x8001",
        FieldFocusPolicy.shouldOfferDictation(0x00008001));
    check("real email field 0x21",
        FieldFocusPolicy.shouldOfferDictation(0x00000021));
    check("real uri field 0x11",
        FieldFocusPolicy.shouldOfferDictation(0x00000011));
    check("real web edit text field 0xA1",
        FieldFocusPolicy.shouldOfferDictation(0x000000a1));
    check("real web email field 0xD1",
        FieldFocusPolicy.shouldOfferDictation(0x000000d1));
    check("real multi-line text field 0x20001",
        FieldFocusPolicy.shouldOfferDictation(0x00020001));
  }

  private static void testPasswordVariationsRefuse() {
    check("password variation",
        !FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_TEXT | FieldFocusPolicy.TYPE_TEXT_VARIATION_PASSWORD));
    check("visible password variation",
        !FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_TEXT | FieldFocusPolicy.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD));
    check("web password variation",
        !FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_TEXT | FieldFocusPolicy.TYPE_TEXT_VARIATION_WEB_PASSWORD));
    // REAL-encoded password fields (literals): the 2026-11-14 verify defect
    // shipped a wrong WEB_PASSWORD constant (0xE2 vs the real 0xE0) and a
    // wrong variation mask (0xFFF0 vs 0xFF0), so a real 0xE1 web-password
    // field matched nothing in the refused set and OFFERED the mic key. The
    // constant-composed case above was vacuous (CLASS_TEXT|0xE2 reads as a
    // NUMBER-class field under the drift). These literals cannot drift:
    check("real password field 0x81",
        !FieldFocusPolicy.shouldOfferDictation(0x00000081));
    check("real visible-password field 0x91",
        !FieldFocusPolicy.shouldOfferDictation(0x00000091));
    check("real web-password field 0xE1",
        !FieldFocusPolicy.shouldOfferDictation(0x000000e1));
    check("real web-password + autocorrect 0x80E1",
        !FieldFocusPolicy.shouldOfferDictation(0x000080e1));
    check("real number-password field 0x12",
        !FieldFocusPolicy.shouldOfferDictation(0x00000012));
  }

  private static void testNonTextClassesRefuse() {
    check("number class",
        !FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_NUMBER | FieldFocusPolicy.TYPE_NUMBER_VARIATION_PASSWORD));
    check("plain number class",
        !FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_NUMBER));
    check("phone class",
        !FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_PHONE));
    check("datetime class",
        !FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_CLASS_DATETIME));
    check("real phone field 0x3",
        !FieldFocusPolicy.shouldOfferDictation(0x00000003));
    check("real datetime field 0x4",
        !FieldFocusPolicy.shouldOfferDictation(0x00000004));
  }

  private static void testEdgeValues() {
    check("0 inputType (no class)", !FieldFocusPolicy.shouldOfferDictation(0));
    check("flags without class",
        !FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_TEXT_FLAG_AUTO_CORRECT));
    check("variation bits without class",
        !FieldFocusPolicy.shouldOfferDictation(FieldFocusPolicy.TYPE_TEXT_VARIATION_PASSWORD));
    // Mask-discrimination literal: variation 0x70 (postal address) with the
    // multi-line flag 0x20000 set — the mask must read variation bits from
    // 0xFF0 only, so the flag bits above it must not corrupt the comparison.
    check("real postal+multiline field 0x20071",
        FieldFocusPolicy.shouldOfferDictation(0x00020071));
  }

  private static void testNodeFacts() {
    // dictatable(editable, password, inputType) — C3: editable && !password &&
    // (inputType == 0 || shouldOfferDictation(inputType)).
    check("typeless editable admits", FieldFocusPolicy.dictatable(true, false, 0));
    check("editable plain text", FieldFocusPolicy.dictatable(true, false, 0x00000001));
    check("editable multi-line text", FieldFocusPolicy.dictatable(true, false, 0x00020001));
    check("non-editable refuses even at type 0", !FieldFocusPolicy.dictatable(false, false, 0));
    check("isPassword refuses at inputType 0", !FieldFocusPolicy.dictatable(true, true, 0));
    check("password flag refuses typed field", !FieldFocusPolicy.dictatable(true, true, 0x00000081));
    check("real web-password inputType refuses", !FieldFocusPolicy.dictatable(true, false, 0x000000e1));
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
