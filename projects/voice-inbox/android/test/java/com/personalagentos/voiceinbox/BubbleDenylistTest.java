package com.personalagentos.voiceinbox;

/**
 * Test for BubbleDenylist — the package set the bubble must never float over
 * and insertText must never type into (banks + credentials + system + self;
 * operator-narrowed 2026-11-18, D4). Plain JVM, no Android types. The literals
 * below are an independent copy of the expected set — a dropped entry in the
 * class reddens its named check AND the size check.
 */
public final class BubbleDenylistTest {

  private static int failures = 0;
  private static int checks = 0;

  /** The expected 24-entry set (independent literals — never read the class). */
  private static final String[] EXPECTED_DENIED = {
      "net.one97.paytm", // pii-scan:ignore-line (public app package id)
      "com.phonepe.app", // pii-scan:ignore-line (public app package id)
      "com.google.android.apps.nbu.paisa.user", // pii-scan:ignore-line (public app package id)
      "in.org.npci.upiapp", // pii-scan:ignore-line (public app package id)
      "com.sbi.lotusintouch", // pii-scan:ignore-line (public app package id)
      "com.csam.icici.bank.imobile", // pii-scan:ignore-line (public app package id)
      "com.axis.mobile", // pii-scan:ignore-line (public app package id)
      "com.msf.kbank.mobile", // pii-scan:ignore-line (public app package id)
      "com.snapwork.hdfc", // pii-scan:ignore-line (public app package id)
      "com.hdfcbank.payzapp", // pii-scan:ignore-line (public app package id)
      "com.hdfcbank.android.now", // pii-scan:ignore-line (public app package id)
      "com.x8bit.bitwarden",
      "com.agilebits.onepassword",
      "com.onepassword.android",
      "com.enpass.io.android",
      "com.dashlane",
      "com.dashlane.dashlaneandroid",
      "com.lastpass.lpandroid",
      "com.google.android.apps.authenticator2",
      "com.authy.authy",
      "com.azure.authenticator",
      "com.proton.pass",
      "com.personalagentos.voiceinbox",
      "com.android.systemui",
  };

  public static void main(String[] args) {
    for (String p : EXPECTED_DENIED) {
      check("denied: " + p, BubbleDenylist.isDenied(p));
    }
    check("whatsapp not denied", !BubbleDenylist.isDenied("com.whatsapp"));
    check("gmail not denied", !BubbleDenylist.isDenied("com.google.android.gm"));
    check("trading app deliberately excluded (kite)", !BubbleDenylist.isDenied("com.zerodha.kite3")); // pii-scan:ignore-line (public app package id)
    check("empty string not denied", !BubbleDenylist.isDenied(""));
    check("null not denied", !BubbleDenylist.isDenied(null));
    check("size == 24", BubbleDenylist.size() == 24);

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
