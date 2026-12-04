package com.personalagentos.voiceinbox;

/**
 * The "<label> · <title>" notification title helper (WP-13, cloud gateway;
 * contract 13.8): the label prefixes the base title only when more than one
 * profile exists. Pure JVM class — no Android types.
 */
public final class ProfileLabel {

  public static final String SEPARATOR = " · ";

  private ProfileLabel() {
  }

  /** label + SEPARATOR + base when profileCount > 1 and the label is non-empty, else base. */
  public static String title(String base, String label, int profileCount) {
    String b = base == null ? "" : base;
    String l = label == null ? "" : label;
    return (profileCount > 1 && !l.isEmpty()) ? l + SEPARATOR + b : b;
  }
}
