package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.Arrays;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * WP-13 contract pin (SPEC contract 15): the Java gateway path constants must
 * equal the single source of truth in <vi package>/relay/gateway-protocol.js
 * (WP-04). Reads the JS file via the voiceinbox.pkg system property (the vi
 * package root, set by android/test.ps1). A missing property or file is a
 * FAILURE, never a skip.
 */
public final class GatewayContractPinTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) throws Exception {
    String pkg = System.getProperty("voiceinbox.pkg");
    boolean haveProp = pkg != null && !pkg.trim().isEmpty();
    check("the voiceinbox.pkg property is set", haveProp);
    Path js = haveProp ? Paths.get(pkg.trim(), "relay", "gateway-protocol.js") : null;
    boolean haveFile = js != null && Files.isRegularFile(js);
    check("relay/gateway-protocol.js exists under <voiceinbox.pkg>", haveFile);
    if (!haveFile) {
      System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
      if (failures > 0) System.exit(1);
      return;
    }
    String src = new String(Files.readAllBytes(js), StandardCharsets.UTF_8);

    pinPathConstant("START_PATH", GatewayHandoff.START_PATH, src);
    pinPathConstant("APP_RETURN_PATH", GatewayHandoff.APP_RETURN_PATH, src);
    pinPathConstant("APP_REDEEM_PATH", GatewayHandoff.APP_REDEEM_PATH, src);
    pinPathConstant("DIRECTORY_PATH", GatewayHandoff.DIRECTORY_PATH, src);
    pinListConstant("START_PARAMS", Arrays.asList("return", "dest", "app_challenge", "hint"), src);
    pinListConstant("REDEEM_FIELDS", Arrays.asList("code", "verifier"), src);

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  /** Asserts the JS defines <name> as a single-quoted string equal to the Java constant. */
  private static void pinPathConstant(String name, String javaValue, String src) {
    Matcher m = Pattern.compile(name + "\\s*=\\s*'([^']*)'").matcher(src);
    checks++;
    if (!m.find()) {
      failures++;
      System.out.println("FAIL: the JS does not define " + name + " as a single-quoted literal");
      return;
    }
    String jsValue = m.group(1);
    if (!jsValue.equals(javaValue)) {
      failures++;
      System.out.println("FAIL: JS " + name + "='" + jsValue + "' != Java constant '" + javaValue + "'");
    }
  }

  /** Asserts the JS array literal contains exactly the expected items, in order (whitespace-tolerant). */
  private static void pinListConstant(String name, List<String> expected, String src) {
    StringBuilder re = new StringBuilder(name + "\\s*=\\s*(?:Object\\.freeze\\()?\\[");
    for (int i = 0; i < expected.size(); i++) {
      if (i > 0) re.append("\\s*,");
      re.append("\\s*'").append(Pattern.quote(expected.get(i))).append("'");
    }
    re.append("\\s*,?\\s*\\]");
    checks++;
    if (!Pattern.compile(re.toString()).matcher(src).find()) {
      failures++;
      System.out.println("FAIL: JS " + name + " is not exactly " + expected);
    }
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
