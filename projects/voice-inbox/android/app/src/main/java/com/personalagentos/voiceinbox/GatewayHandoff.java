package com.personalagentos.voiceinbox;

import java.io.UnsupportedEncodingException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.Locale;

/**
 * The gateway hand-off (WP-13, cloud gateway; SPEC contract 7): the /start
 * URL the app opens in the system browser, the PKCE pair it holds, and the
 * strict acceptance rule for the https://<host>/app/return?code=<...> return.
 * Pure JVM class — no Android types. The path constants mirror
 * relay/gateway-protocol.js (pinned by GatewayContractPinTest; the JS is the
 * single source of truth, contract 15).
 */
public final class GatewayHandoff {

  public static final String START_PATH = "/start";
  public static final String APP_RETURN_PATH = "/app/return";
  public static final String APP_REDEEM_PATH = "/api/app/redeem";
  public static final String DIRECTORY_PATH = "/api/directory";
  public static final String PASS_PATH = "/api/v1/auth/pass";
  public static final String HEALTH_PATH = "/api/v1/health";

  private static final SecureRandom FALLBACK_RANDOM = new SecureRandom();

  private GatewayHandoff() {
  }

  /** base64url (no padding) of 32 random bytes — a 43-char PKCE verifier. */
  public static String newVerifier(SecureRandom random) {
    byte[] bytes = new byte[32];
    (random == null ? FALLBACK_RANDOM : random).nextBytes(bytes);
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }

  /** base64url (no padding) of SHA-256 over the ASCII verifier — the S256 challenge. */
  public static String challengeOf(String verifier) {
    try {
      MessageDigest md = MessageDigest.getInstance("SHA-256");
      byte[] digest = md.digest((verifier == null ? "" : verifier).getBytes(StandardCharsets.US_ASCII));
      return Base64.getUrlEncoder().withoutPadding().encodeToString(digest);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("no SHA-256 in this JVM", e);
    }
  }

  /**
   * <gatewayUrl without trailing "/">/start?return=app&app_challenge=<challenge>
   * [&dest=<urlencoded>][&hint=<urlencoded>].
   */
  public static String startUrl(String gatewayUrl, String destOrNull, String challenge, String hintOrNull) {
    String base = gatewayUrl == null ? "" : gatewayUrl;
    while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
    StringBuilder sb = new StringBuilder(base);
    sb.append(START_PATH).append("?return=app&app_challenge=").append(challenge == null ? "" : challenge);
    if (destOrNull != null && !destOrNull.isEmpty()) sb.append("&dest=").append(enc(destOrNull));
    if (hintOrNull != null && !hintOrNull.isEmpty()) sb.append("&hint=").append(enc(hintOrNull));
    return sb.toString();
  }

  /** The gateway url's lowercase host, or "". */
  public static String gatewayHost(String gatewayUrl) {
    if (gatewayUrl == null || gatewayUrl.isEmpty()) return "";
    try {
      URI u = new URI(gatewayUrl);
      String host = u.getHost();
      if (host == null) return "";
      // JS url.host parity: non-default ports ride along, the scheme's default
      // port is elided (WHATWG URL behavior).
      String out = host.toLowerCase(Locale.ROOT);
      String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
      int port = u.getPort();
      if (port != -1 && (("https".equals(scheme) && port == 443) || ("http".equals(scheme) && port == 80))) port = -1;
      return port != -1 ? out + ":" + port : out;
    } catch (URISyntaxException e) {
      return "";
    }
  }

  /**
   * The code iff url is exactly
   * https://&lt;gatewayHost&gt;/app/return?code=&lt;[A-Za-z0-9_-]{20,8192}&gt;
   * (one param, no others, no fragment), else null.
   */
  public static String handoffCode(String url, String gatewayHost) {
    String host = gatewayHost == null ? "" : gatewayHost.toLowerCase(Locale.ROOT);
    if (host.isEmpty()) return null;
    URI u;
    try {
      u = new URI(url == null ? "" : url);
    } catch (URISyntaxException e) {
      return null;
    }
    if (!"https".equals(u.getScheme())) return null;
    if (u.getHost() == null || !u.getHost().toLowerCase(Locale.ROOT).equals(host)) return null;
    if (!APP_RETURN_PATH.equals(u.getPath())) return null;
    if (u.getRawUserInfo() != null || u.getRawFragment() != null) return null;
    String query = u.getRawQuery();
    if (query == null) return null;
    String[] parts = query.split("&");
    if (parts.length != 1 || !parts[0].startsWith("code=")) return null;
    String code = parts[0].substring("code=".length());
    return code.matches("[A-Za-z0-9_-]{20,8192}") ? code : null;
  }

  /**
   * java.net.URLEncoder with the encodeURIComponent fix-ups: space becomes
   * %20 (not +), and the URLEncoder-safe characters !'()*~ are still percent-
   * encoded, so the gateway reads exactly what was sent.
   */
  private static String enc(String s) {
    try {
      String out = URLEncoder.encode(s, "UTF-8");
      return out.replace("+", "%20")
          .replace("!", "%21")
          .replace("'", "%27")
          .replace("(", "%28").replace(")", "%29")
          .replace("*", "%2A")
          .replace("~", "%7E");
    } catch (UnsupportedEncodingException e) {
      return s;
    }
  }
}
