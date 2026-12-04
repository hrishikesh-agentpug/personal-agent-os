package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * WP-15 contract pin (SPEC contracts 13.7 + 15): the native bridge seams are
 * owned by <vi package>/public/app.js (WP-08) and implemented by
 * NativeBridge.java with the exact contract names and return types, and the
 * pass redemption goes to the shared /api/v1/auth/pass door through
 * GatewayHandoff.PASS_PATH (never a literal). Reads the files via the
 * voiceinbox.pkg system property (the vi package root, set by
 * android/test.ps1). A missing property or file is a FAILURE, never a skip.
 */
public final class NativeBridgeContractPinTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) throws Exception {
    String pkg = System.getProperty("voiceinbox.pkg");
    boolean haveProp = pkg != null && !pkg.trim().isEmpty();
    check("the voiceinbox.pkg property is set", haveProp);
    Path appJs = haveProp ? Paths.get(pkg.trim(), "public", "app.js") : null;
    Path bridge = haveProp ? Paths.get(pkg.trim(), "android", "app", "src", "main", "java",
        "com", "personalagentos", "voiceinbox", "NativeBridge.java") : null;  // android namespace com/personalagentos/voiceinbox
    Path client = haveProp ? Paths.get(pkg.trim(), "android", "app", "src", "main", "java",
        "com", "personalagentos", "voiceinbox", "GatewayClient.java") : null;  // android namespace com/personalagentos/voiceinbox
    Path handoff = haveProp ? Paths.get(pkg.trim(), "android", "app", "src", "main", "java",
        "com", "personalagentos", "voiceinbox", "GatewayHandoff.java") : null;  // android namespace com/personalagentos/voiceinbox
    Path activity = haveProp ? Paths.get(pkg.trim(), "android", "app", "src", "main", "java",
        "com", "personalagentos", "voiceinbox", "MainActivity.java") : null;  // android namespace com/personalagentos/voiceinbox
    boolean haveFiles = appJs != null && Files.isRegularFile(appJs)
        && bridge != null && Files.isRegularFile(bridge)
        && client != null && Files.isRegularFile(client)
        && handoff != null && Files.isRegularFile(handoff)
        && activity != null && Files.isRegularFile(activity);
    check("public/app.js, NativeBridge.java, GatewayClient.java, GatewayHandoff.java and "
        + "MainActivity.java exist under <voiceinbox.pkg>", haveFiles);
    if (!haveFiles) {
      done();
      return;
    }
    String js = new String(Files.readAllBytes(appJs), StandardCharsets.UTF_8);
    String nb = new String(Files.readAllBytes(bridge), StandardCharsets.UTF_8);
    String gc = new String(Files.readAllBytes(client), StandardCharsets.UTF_8);
    String gh = new String(Files.readAllBytes(handoff), StandardCharsets.UTF_8);
    String ma = new String(Files.readAllBytes(activity), StandardCharsets.UTF_8);

    // 1. app.js references the four bridge names (contract 13.7, owner WP-08).
    pinJsReference(js, "nativeSession");
    pinJsReference(js, "signIn");
    pinJsReference(js, "openProfileSwitcher");
    pinJsReference(js, "profileCount");

    // 2. NativeBridge declares each as a @JavascriptInterface public method
    //    with the contract 13.7 return types (String / void / void / int).
    pinBridgeMethod(nb, "nativeSession", "String");
    pinBridgeMethod(nb, "signIn", "void");
    pinBridgeMethod(nb, "openProfileSwitcher", "void");
    pinBridgeMethod(nb, "profileCount", "int");
    // one-tap profile switch (2026-11-23) — app.js references for these two are pinned by the web side's own suite (profile-chip-ui.test.ts)
    pinBridgeMethod(nb, "switchToNextProfile", "boolean");
    pinBridgeMethod(nb, "currentProfileLabel", "String");

    // 3. app.js still posts to /api/v1/auth/pass (the pass door): the API
    //    prefix constant plus a raw fetch of '/auth/pass' with method POST.
    checks++;
    if (!Pattern.compile("API\\s*=\\s*'/api/v1'").matcher(js).find()) {
      failures++;
      System.out.println("FAIL: app.js no longer defines API = '/api/v1'");
    }
    checks++;
    if (!Pattern.compile("fetch\\(API\\s*\\+\\s*'/auth/pass'[\\s\\S]{0,200}?method:\\s*'POST'")
        .matcher(js).find()) {
      failures++;
      System.out.println("FAIL: app.js no longer POSTs to /api/v1/auth/pass");
    }

    // 4. NativeBridge/GatewayClient use GatewayHandoff.PASS_PATH (never a
    //    literal), and its value is the shared door /api/v1/auth/pass.
    checks++;
    if (!nb.contains("GatewayHandoff.PASS_PATH") && !gc.contains("GatewayHandoff.PASS_PATH")) {
      failures++;
      System.out.println("FAIL: neither NativeBridge.java nor GatewayClient.java uses "
          + "GatewayHandoff.PASS_PATH");
    }
    Matcher m = Pattern.compile("PASS_PATH\\s*=\\s*\"([^\"]*)\"").matcher(gh);
    checks++;
    if (!m.find()) {
      failures++;
      System.out.println("FAIL: GatewayHandoff.java does not define PASS_PATH as a literal");
    } else if (!"/api/v1/auth/pass".equals(m.group(1))) {
      failures++;
      System.out.println("FAIL: GatewayHandoff.PASS_PATH='" + m.group(1)
          + "' != '/api/v1/auth/pass'");
    }

    // 5. RECHECK-3 pass-2 fix (1.4.5 report finding 2): the stored-ALLOW web
    //    permission grant re-checks the OS microphone permission first — an
    //    operator who later revoked RECORD_AUDIO falls through to the prompt
    //    path, never a dead grant.
    pinAllowGrantRecheck(ma);

    done();
  }

  private static void pinJsReference(String js, String name) {
    checks++;
    if (!js.contains(name)) {
      failures++;
      System.out.println("FAIL: app.js does not reference " + name);
    }
  }

  /** Asserts NativeBridge.java declares `@JavascriptInterface public <type> <name>()`. */
  private static void pinBridgeMethod(String nb, String name, String type) {
    Pattern p = Pattern.compile("@JavascriptInterface\\s+public " + type + " " + name + "\\(\\)");
    checks++;
    if (!p.matcher(nb).find()) {
      failures++;
      System.out.println("FAIL: NativeBridge.java does not declare the @JavascriptInterface "
          + "method 'public " + type + " " + name + "()' with contract 13.7's signature");
    }
  }

  /** Asserts MainActivity.java's stored-ALLOW branch re-checks the OS mic
   *  permission immediately before granting (RECHECK-3 pass 2, source pin). */
  private static void pinAllowGrantRecheck(String ma) {
    Pattern p = Pattern.compile(
        "if \\(stored == WebPermissionPolicy\\.ALLOW\\s*"
        + "&&\\s*checkSelfPermission\\(Manifest\\.permission\\.RECORD_AUDIO\\)\\s*"
        + "==\\s*PackageManager\\.PERMISSION_GRANTED\\)\\s*\\{\\s*request\\.grant");
    checks++;
    if (!p.matcher(ma).find()) {
      failures++;
      System.out.println("FAIL: MainActivity's stored-ALLOW grant no longer re-checks "
          + "the OS RECORD_AUDIO permission first");
    }
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }

  private static void done() {
    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, "
        + failures + " failed");
    if (failures > 0) System.exit(1);
  }
}
