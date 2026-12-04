package com.personalagentos.voiceinbox;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.List;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import java.util.regex.Pattern;

/**
 * Source pins for the debug re-arm (DevAccess). DevAccess uses Android types,
 * so the JVM harness cannot run it — this test reads the sources as text:
 *
 *  - DevAccess writes adb_enabled + adb_wifi_enabled via Settings.Global.putInt
 *    and re-arms on Wi-Fi join through a NetworkCallback;
 *  - no main source may READ Settings.Global / Settings.Secure (restricted-read
 *    crash class on Android 12+);
 *  - BootReceiver and NotificationService call into DevAccess at the right
 *    lifecycle points; the manifest declares ACCESS_NETWORK_STATE.
 *
 * A missing file reads as empty so every check names its own FAIL line.
 */
public final class DevAccessWiringTest {

  private static final char APOS = (char) 39;
  private static final char NL = (char) 10;
  private static final char BSLASH = (char) 92;

  private static int failures = 0;
  private static int checks = 0;

  private static final Path MAIN = Paths.get("app", "src", "main");
  private static final Path PKG = MAIN.resolve(
      Paths.get("java", "com", "personalagentos", "voiceinbox"));  // android namespace com/personalagentos/voiceinbox

  public static void main(String[] args) throws Exception {
    String dev = stripComments(readSource("DevAccess.java"));
    check("DevAccess.java present", !dev.isEmpty());
    check("DevAccess names adb_enabled", dev.contains("\"adb_enabled\""));
    check("DevAccess names adb_wifi_enabled", dev.contains("\"adb_wifi_enabled\""));
    check("DevAccess writes via Settings.Global.putInt", dev.contains("Settings.Global.putInt"));
    check("DevAccess uses TRANSPORT_WIFI", dev.contains("TRANSPORT_WIFI"));
    // Call form (".register..("): "unregisterNetworkCallback" also contains the bare token.
    check("DevAccess registerNetworkCallback call",
        find("\\.\\s*registerNetworkCallback\\s*\\(", dev));
    check("DevAccess onAvailable", dev.contains("onAvailable"));
    check("DevAccess unregisterNetworkCallback", dev.contains("unregisterNetworkCallback"));
    check("DevAccess swallows SecurityException", dev.contains("catch (SecurityException"));
    check("DevAccess putInt adb_enabled 1",
        find("putInt\\s*\\([^;]*\"adb_enabled\"\\s*,\\s*1\\s*\\)", dev));
    check("DevAccess putInt adb_wifi_enabled 1",
        find("putInt\\s*\\([^;]*\"adb_wifi_enabled\"\\s*,\\s*1\\s*\\)", dev));

    // Restricted-read ban across every main source file.
    List<File> all;
    try (Stream<Path> s = Files.walk(PKG)) {
      all = s.filter(p -> p.toString().endsWith(".java")).map(Path::toFile)
          .collect(Collectors.toList());
    } catch (java.io.IOException e) {
      all = java.util.Collections.emptyList();
    }
    check("main sources found for read-ban scan", !all.isEmpty());
    for (File f : all) {
      String src = stripComments(readRelaxed(f.toPath())).replaceAll("\\s+", " ");
      check("no Settings.(Global|Secure|System).get in " + f.getName(),
          !find("Settings\\s*\\.\\s*(Global|Secure|System)\\s*\\.\\s*get", src));
      boolean nestedImport = find(
          "\\bimport\\s+(static\\s+)?android\\.provider\\.Settings\\s*\\.\\s*(Global|Secure|System)\\b", src);
      check("no Settings.(Global|Secure|System) import in " + f.getName(), !nestedImport);
      check("no aliased Global/Secure/System.get* read in " + f.getName(),
          !(nestedImport
              && find("\\b(Global|Secure|System)\\s*\\.\\s*get(Int|String|Long|Float|UriFor)\\s*\\(", src)));
    }

    String boot = stripComments(readSource("BootReceiver.java"));
    check("BootReceiver calls DevAccess.ensureDebugging(context)",
        boot.contains("DevAccess.ensureDebugging(context)"));
    check("BootReceiver no longer has rearmWirelessAdb", !boot.contains("rearmWirelessAdb"));

    String svc = stripComments(readSource("NotificationService.java"));
    String create = methodBody(svc, "public void onCreate()");
    String destroy = methodBody(svc, "public void onDestroy()");
    check("onCreate body found", !create.isEmpty());
    check("onDestroy body found", !destroy.isEmpty());
    check("onCreate calls DevAccess.ensureDebugging(this)",
        create.contains("DevAccess.ensureDebugging(this)"));
    check("onCreate calls DevAccess.registerWifiRearm(this)",
        create.contains("DevAccess.registerWifiRearm(this)"));
    int fg = create.indexOf("startForeground(");
    int reg = create.indexOf("DevAccess.registerWifiRearm(this)");
    check("registerWifiRearm comes after startForeground (in onCreate)", fg >= 0 && reg > fg);
    check("onDestroy calls DevAccess.unregisterWifiRearm(",
        destroy.contains("DevAccess.unregisterWifiRearm("));

    String manifest = stripXmlComments(readRelaxed(MAIN.resolve("AndroidManifest.xml")));
    check("manifest declares ACCESS_NETWORK_STATE",
        manifest.contains("android.permission.ACCESS_NETWORK_STATE"));
    check("manifest declares WRITE_SECURE_SETTINGS",
        manifest.contains("android.permission.WRITE_SECURE_SETTINGS"));

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static boolean find(String regex, String text) {
    return Pattern.compile(regex).matcher(text).find();
  }

  private static String stripXmlComments(String x) {
    return x.replaceAll("(?s)<!--.*?-->", "");
  }

  /** Removes // and block comments, leaving string/char literals intact. */
  static String stripComments(String s) {
    StringBuilder o = new StringBuilder(s.length());
    int n = s.length();
    for (int i = 0; i < n; ) {
      char c = s.charAt(i);
      if (c == '"' || c == APOS) {
        int e = literalEnd(s, i);
        o.append(s, i, e);
        i = e;
      } else if (c == '/' && i + 1 < n && s.charAt(i + 1) == '/') {
        while (i < n && s.charAt(i) != NL) i++;
      } else if (c == '/' && i + 1 < n && s.charAt(i + 1) == '*') {
        int e = s.indexOf("*/", i + 2);
        i = e < 0 ? n : e + 2;
        o.append(' ');
      } else {
        o.append(c);
        i++;
      }
    }
    return o.toString();
  }

  /** Index just past the string/char literal starting at i. */
  private static int literalEnd(String s, int i) {
    char q = s.charAt(i);
    int n = s.length();
    int k = i + 1;
    while (k < n && s.charAt(k) != q) {
      if (s.charAt(k) == BSLASH) k++;
      k++;
    }
    return Math.min(k + 1, n);
  }

  /** Body between the method's opening brace and its matching close, or "". */
  static String methodBody(String src, String signature) {
    int at = src.indexOf(signature);
    if (at < 0) return "";
    int open = src.indexOf('{', at);
    if (open < 0) return "";
    int depth = 0;
    int n = src.length();
    for (int i = open; i < n; ) {
      char c = src.charAt(i);
      if (c == '"' || c == APOS) { i = literalEnd(src, i); continue; }
      if (c == '{') depth++;
      else if (c == '}') {
        depth--;
        if (depth == 0) return src.substring(open + 1, i);
      }
      i++;
    }
    return "";
  }

  private static String readSource(String fileName) throws Exception {
    return readRelaxed(PKG.resolve(fileName));
  }

  private static String readRelaxed(Path p) throws Exception {
    if (!Files.isRegularFile(p)) return "";
    return new String(Files.readAllBytes(p), StandardCharsets.UTF_8);
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
