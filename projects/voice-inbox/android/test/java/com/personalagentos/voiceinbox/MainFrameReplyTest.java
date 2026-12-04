package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * U-AND-NATIVE pin (SPEC §11.5 / PLAN §6 items 1–3): no session value ever
 * crosses the {@code @JavascriptInterface} boundary. Every bridge method
 * returns only a request ticket/nonce; native answers via
 * {@code evaluateJavascript} (main frame only) as the resolution of the
 * document's own pending request; the receiving document verifies
 * {@code window.self === window.top} + origin before accepting. Reads the
 * sources via the voiceinbox.pkg system property (set by android/test.ps1).
 * A missing property or file is a FAILURE, never a skip. Can-fail: this pin
 * FAILS on the abandoned WP-A1 shape (nativeSession() returning the session
 * JSON across the bridge).
 */
public final class MainFrameReplyTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) throws Exception {
    String pkg = System.getProperty("voiceinbox.pkg");
    boolean haveProp = pkg != null && !pkg.trim().isEmpty();
    check("the voiceinbox.pkg property is set", haveProp);
    Path bridge = haveProp ? Paths.get(pkg.trim(), "android", "app", "src", "main", "java",
        "com", "personalagentos", "voiceinbox", "NativeBridge.java") : null;
    Path activity = haveProp ? Paths.get(pkg.trim(), "android", "app", "src", "main", "java",
        "com", "personalagentos", "voiceinbox", "MainActivity.java") : null;
    boolean haveFiles = bridge != null && Files.isRegularFile(bridge)
        && activity != null && Files.isRegularFile(activity);
    check("NativeBridge.java and MainActivity.java exist under <voiceinbox.pkg>", haveFiles);
    if (!haveFiles) {
      done();
      return;
    }
    String nb = new String(Files.readAllBytes(bridge), StandardCharsets.UTF_8);
    String ma = new String(Files.readAllBytes(activity), StandardCharsets.UTF_8);

    // 1. THE pin: no @JavascriptInterface method body touches a session-shaped
    //    value (the token, the JSON builder, or a "token" JSON member).
    for (String[] m : bridgeMethods(nb)) {
      String name = m[0];
      String body = m[1];
      checks++;
      List<String> hits = sessionShapes(body);
      if (!hits.isEmpty()) {
        failures++;
        System.out.println("FAIL: @JavascriptInterface method " + name
            + " returns/crosses a session-shaped value (" + list(hits)
            + ") — no secret may cross the JS bridge boundary");
      }
    }

    // 2. A ticket-returning bridge method exists: nativeSession() is a String
    //    @JavascriptInterface method whose body opens a request with
    //    openSessionRequest(...) — the ticket issuer — and nothing else.
    String[] ns = bridgeMethod(nb, "nativeSession");
    checks++;
    if (ns == null) {
      failures++;
      System.out.println("FAIL: NativeBridge.java has no @JavascriptInterface public String "
          + "nativeSession() — the document's session request door is gone");
    } else {
      checks++;
      if (!ns[1].contains("openSessionRequest")) {
        failures++;
        System.out.println("FAIL: nativeSession() does not open a ticket request "
            + "(openSessionRequest) — it must return only a ticket/nonce");
      }
    }

    // 3. MainActivity owns the ticket issuer: openSessionRequest() generates a
    //    per-request SecureRandom ticket and its body never touches the token.
    String[] osr = maMethod(ma, "String openSessionRequest()");
    checks++;
    if (osr == null) {
      failures++;
      System.out.println("FAIL: MainActivity declares no String openSessionRequest() — "
          + "the ticket issuer seam is missing");
    } else {
      checks++;
      if (!osr[1].contains("TICKET_RANDOM")
          || !ma.contains("SecureRandom TICKET_RANDOM")) {
        failures++;
        System.out.println("FAIL: openSessionRequest() issues no SecureRandom-backed "
            + "(TICKET_RANDOM) ticket — an unpredictable ticket is the boundary's only payload");
      }
      checks++;
      if (!sessionShapes(osr[1]).isEmpty()) {
        failures++;
        System.out.println("FAIL: openSessionRequest() body touches a session-shaped value");
      }
    }

    // 4. Native answers via evaluateJavascript (main frame only by WebView
    //    construction): the reply path calls __viSessionReply through
    //    evaluateJavascript, and the origin probe is a live main-frame read.
    String[] reply = maMethod(ma, "void replySession(");
    checks++;
    if (reply == null) {
      failures++;
      System.out.println("FAIL: MainActivity declares no void replySession(String, String) — "
          + "the main-frame reply path is missing");
    } else {
      checks++;
      if (!reply[1].contains("evaluateJavascript")) {
        failures++;
        System.out.println("FAIL: replySession() does not deliver via evaluateJavascript "
            + "(main frame only)");
      }
      checks++;
      if (!reply[1].contains("__viSessionReply")) {
        failures++;
        System.out.println("FAIL: replySession() does not resolve the document's "
            + "__viSessionReply resolver");
      }
    }
    String[] probe = maMethod(ma, "void deliverSessionReply(");
    checks++;
    if (probe == null) {
      failures++;
      System.out.println("FAIL: MainActivity declares no void deliverSessionReply(String) — "
          + "the request path never reads the frame's live origin");
    } else {
      checks++;
      if (!probe[1].contains("evaluateJavascript")) {
        failures++;
        System.out.println("FAIL: deliverSessionReply() probes the origin without "
            + "evaluateJavascript — a stored/loaded-origin record must never be trusted");
      }
      // 4b. The gate TESTS the probed origin: the body must contain
      //     ProfileStore.originMatches, and the session JSON must only be
      //     built AFTER that check passes (originMatches index < sessionJsonFor
      //     index). Without this, deleting the origin check leaves the JSON
      //     handed to whatever origin answered the probe (verifier gap,
      //     2026-11-27: removing the check kept the suite green).
      checks++;
      int om = probe[1].indexOf("ProfileStore.originMatches");
      if (om < 0) {
        failures++;
        System.out.println("FAIL: deliverSessionReply() never tests the probed origin "
            + "(no ProfileStore.originMatches) — the session JSON would be handed to "
            + "ANY origin that answers the probe");
      } else {
        checks++;
        int sj = probe[1].indexOf("sessionJsonFor");
        if (sj < 0 || sj < om) {
          failures++;
          System.out.println("FAIL: deliverSessionReply() builds the session JSON before "
              + "(or without) the originMatches check — the JSON must only be built "
              + "after the probed origin matches");
        }
      }
    }

    // 5. The document verifies before accepting: the injected shim's resolver
    //    checks window.self === window.top AND location.origin, and the
    //    resolver is registered into the pending map (reply-on-demand).
    Pattern resolver = Pattern.compile(
        "__viSessionReply\\s*=\\s*function[\\s\\S]{0,500}?window\\.self===window\\.top"
            + "&&location\\.origin===");
    checks++;
    if (!resolver.matcher(ma).find()) {
      failures++;
      System.out.println("FAIL: the session shim's resolver does not verify "
          + "window.self===window.top && location.origin before accepting the reply");
    }
    checks++;
    if (!ma.contains("pending[ticket]=")) {
      failures++;
      System.out.println("FAIL: the session shim registers no pending resolver — the reply "
          + "must resolve a request the document itself initiated");
    }

    // 6. The direct-return seam is gone from both files.
    checks++;
    if (nb.contains("nativeSessionJson") || ma.contains("nativeSessionJson")) {
      failures++;
      System.out.println("FAIL: nativeSessionJson (the session-across-the-bridge seam) "
          + "still exists");
    }

    // 7. Reply-on-demand, no load-event ordering: onPageFinished only injects
    //    the shim — it never pushes a session reply.
    String[] opf = maMethod(ma, "public void onPageFinished(WebView view, String url)");
    checks++;
    if (opf == null) {
      failures++;
      System.out.println("FAIL: MainActivity.onPageFinished not found");
    } else {
      checks++;
      if (!opf[1].contains("injectSessionShim")) {
        failures++;
        System.out.println("FAIL: onPageFinished does not inject the session shim");
      }
      checks++;
      if (opf[1].contains("deliverSession") || opf[1].contains("replySession")
          || opf[1].contains("__viSessionReply")) {
        failures++;
        System.out.println("FAIL: onPageFinished pushes a session reply — delivery must be "
            + "reply-on-demand only (the abandoned bridge-v2 load-ordering race)");
      }
    }

    done();
  }

  /** The session-shaped markers a bridge-crossing value would leave in source.
   *  Escape-stripped first, so a string literal like {\"token\":…} is caught too. */
  private static List<String> sessionShapes(String body) {
    String flat = body.replace("\\", "");
    List<String> hits = new ArrayList<String>();
    if (flat.contains("sessionToken")) hits.add("sessionToken");
    if (flat.contains("nativeSessionJson")) hits.add("nativeSessionJson");
    // sessionJsonFor is the session JSON builder itself: a bridge method
    // reaching it crosses the boundary just as surely as an inline literal
    // does (verifier gap found 2026-11-27 - the pin passed a probe method
    // that returned sessionJsonFor(currentProfile())).
    if (flat.contains("sessionJsonFor")) hits.add("sessionJsonFor");
    if (flat.contains("\"token\"")) hits.add("\"token\"");
    return hits;
  }

  /** Every {@code @JavascriptInterface public} method as {name, body}. */
  private static List<String[]> bridgeMethods(String src) {
    List<String[]> out = new ArrayList<String[]>();
    Matcher m = Pattern.compile(
        "@JavascriptInterface\\s+public\\s+[\\w\\[\\]<>]+\\s+(\\w+)\\s*\\([^)]*\\)\\s*\\{")
        .matcher(src);
    while (m.find()) {
      String body = balancedBody(src, src.charAt(m.end() - 1) == '{' ? m.end() - 1 : -1);
      if (body != null) out.add(new String[] { m.group(1), body });
    }
    return out;
  }

  /** The one @JavascriptInterface method named <name>, or null. */
  private static String[] bridgeMethod(String src, String name) {
    for (String[] m : bridgeMethods(src)) {
      if (m[0].equals(name)) return m;
    }
    return null;
  }

  /** {body} of the first method carrying <signature>, found string-aware. */
  private static String[] maMethod(String src, String signature) {
    int i = src.indexOf(signature);
    if (i < 0) return null;
    int open = src.indexOf('{', i + signature.length());
    String body = balancedBody(src, open);
    return body == null ? null : new String[] { signature, body };
  }

  /** Text from <open> to its balancing '}', skipping char/string literals
   *  and comments so the JS-shim strings inside MainActivity never miscount. */
  private static String balancedBody(String src, int open) {
    if (open < 0 || src.charAt(open) != '{') return null;
    boolean inStr = false, inChr = false, inLine = false, inBlock = false;
    int depth = 0;
    for (int j = open; j < src.length(); j++) {
      char c = src.charAt(j);
      if (inLine) {
        if (c == '\n') inLine = false;
        continue;
      }
      if (inBlock) {
        if (c == '/' && j > 0 && src.charAt(j - 1) == '*') inBlock = false;
        continue;
      }
      if (inStr) {
        if (c == '\\') j++;
        else if (c == '"') inStr = false;
        continue;
      }
      if (inChr) {
        if (c == '\\') j++;
        else if (c == '\'') inChr = false;
        continue;
      }
      if (c == '/' && j + 1 < src.length() && src.charAt(j + 1) == '/') { inLine = true; j++; continue; }
      if (c == '/' && j + 1 < src.length() && src.charAt(j + 1) == '*') { inBlock = true; j++; continue; }
      if (c == '"') { inStr = true; continue; }
      if (c == '\'') { inChr = true; continue; }
      if (c == '{') depth++;
      else if (c == '}') {
        depth--;
        if (depth == 0) return src.substring(open, j + 1);
      }
    }
    return null;
  }

  private static String list(List<String> items) {
    StringBuilder sb = new StringBuilder();
    for (String s : items) {
      if (sb.length() > 0) sb.append(", ");
      sb.append(s);
    }
    return sb.toString();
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
