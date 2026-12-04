package com.personalagentos.voiceinbox;

/**
 * JVM tests for the profile label suffix (WP-13, cloud gateway; contract 13.8):
 * with more than one profile, notification titles read "<label> · <title>".
 */
public final class ProfileLabelTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    check("one profile shows the base title only",
        "Answer ready".equals(ProfileLabel.title("Answer ready", "Work", 1)));
    check("two profiles prefix the label",
        "Work · Answer ready".equals(ProfileLabel.title("Answer ready", "Work", 2)));
    check("three profiles prefix the label too",
        "Work · Answer ready".equals(ProfileLabel.title("Answer ready", "Work", 3)));
    check("an empty label shows the base title even with several profiles",
        "Answer ready".equals(ProfileLabel.title("Answer ready", "", 2)));
    check("a null label shows the base title",
        "Answer ready".equals(ProfileLabel.title("Answer ready", null, 2)));
    check("a null base is tolerated (the pinned formula applies with base \"\")",
        "Work · ".equals(ProfileLabel.title(null, "Work", 2)));
    check("a null base with one profile gives the empty base",
        "".equals(ProfileLabel.title(null, "Work", 1)));
    check("the separator is the middle-dot spaced form",
        " · ".equals(ProfileLabel.SEPARATOR));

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
