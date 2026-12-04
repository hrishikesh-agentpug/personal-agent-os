package com.personalagentos.voiceinbox;

/**
 * Packages the dictation bubble must never float over and insertText must never
 * type into. A DATA array in a pure class (JVM-testable — res/values arrays are
 * unreachable from the plain-JDK harness). Operator-narrowed 2026-11-18 (D4):
 * banks + credentials + system surfaces ONLY — trading/crypto/microfinance/gov
 * apps deliberately excluded ("I don't want to be hamstrung"). Missed apps
 * degrade to FieldFocusPolicy's isPassword refuse anyway.
 */
public final class BubbleDenylist {

  private BubbleDenylist() {}

  private static final String[] PACKAGES = {
      // Banks + payment apps (common Indian examples; not exhaustive)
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
      // Credentials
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
      // System + self
      "com.personalagentos.voiceinbox",
      "com.android.systemui",
  };

  public static boolean isDenied(String packageName) {
    if (packageName == null) return false;
    for (String p : PACKAGES) {
      if (p.equals(packageName)) return true;
    }
    return false;
  }

  /** Test seam: the denylist's declared size (24 entries today). */
  public static int size() { return PACKAGES.length; }
}
