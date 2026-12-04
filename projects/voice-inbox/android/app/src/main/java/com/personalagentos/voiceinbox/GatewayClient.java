package com.personalagentos.voiceinbox;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * The gateway/machine HTTP client (WP-15, cloud gateway; SPEC contracts 5-7):
 * hand-off redemption, directory fetch and pass redemption over the JDK's
 * HttpURLConnection + org.json. Every call BLOCKS — callers run them on a
 * background executor (MainActivity's single-thread io pool). Timeouts are
 * 10 s connect/read, so a call is always bounded. The endpoint paths come
 * from {@link GatewayHandoff}'s constants, never literals (the contract-15
 * pin: GatewayContractPinTest keeps them equal to relay/gateway-protocol.js).
 */
final class GatewayClient {

  /** 10 s connect/read — every call is bounded. */
  private static final int TIMEOUT_MS = 10000;
  /** Reply body cap, so a hostile server cannot balloon memory. */
  private static final int BODY_LIMIT = 1 << 20;

  /**
   * One /api/app/redeem reply. {@code pass} and {@code dest} are null when
   * the hand-off named no single destination (several destinations — the
   * profile switcher opens next).
   */
  static final class Handoff {
    final String dirToken;
    final List<DirectoryEntry> directory;
    final String pass; /* null */
    final String dest; /* null */

    Handoff(String dirToken, List<DirectoryEntry> directory, String pass, String dest) {
      this.dirToken = dirToken;
      this.directory = directory;
      this.pass = pass;
      this.dest = dest;
    }
  }

  private GatewayClient() {
  }

  /**
   * POST {gatewayUrl}/api/app/redeem with JSON {"code", "verifier"}; the
   * gateway answers 200 {ok, dir_token, directory, pass, dest} or 401. Any
   * non-200 (or a network fault — callers see the throw) reads as refused.
   */
  static Handoff redeemHandoff(String gatewayUrl, String code, String verifier) throws Exception {
    JSONObject body = new JSONObject();
    body.put("code", code == null ? "" : code);
    body.put("verifier", verifier == null ? "" : verifier);
    JSONObject reply = postJson(base(gatewayUrl) + GatewayHandoff.APP_REDEEM_PATH, body.toString());
    if (reply == null) return null;
    String pass = reply.has("pass") && !reply.isNull("pass") ? reply.getString("pass") : null;
    String dest = reply.has("dest") && !reply.isNull("dest") ? reply.getString("dest") : null;
    return new Handoff(reply.optString("dir_token", ""),
        parseDirectory(reply.optJSONObject("directory")), pass, dest);
  }

  /**
   * GET {gatewayUrl}/api/directory with the Bearer dir token; 401 (expired or
   * unknown token) — and any other non-200 — reads as null, which the caller
   * treats as "keep the cached directory".
   */
  static List<DirectoryEntry> fetchDirectory(String gatewayUrl, String dirToken) throws Exception {
    HttpURLConnection c = open("GET", base(gatewayUrl) + GatewayHandoff.DIRECTORY_PATH);
    try {
      c.setRequestProperty("Authorization", "Bearer " + (dirToken == null ? "" : dirToken));
      if (c.getResponseCode() != 200) return null;
      return parseDirectory(new JSONObject(readBody(c.getInputStream())));
    } finally {
      c.disconnect();
    }
  }

  /**
   * POST {origin}/api/v1/auth/pass with JSON {"pass"}; 200
   * {ok, session_token, tenant_id} ⇒ the pair, anything else (the machine's
   * one uniform 401 "pass refused" included) ⇒ null.
   */
  static String[] redeemPass(String origin, String pass) throws Exception {
    JSONObject body = new JSONObject();
    body.put("pass", pass == null ? "" : pass);
    JSONObject reply = postJson(base(origin) + GatewayHandoff.PASS_PATH, body.toString());
    if (reply == null || !reply.optBoolean("ok", false)) return null;
    return new String[] { reply.optString("session_token", ""), reply.optString("tenant_id", "") };
  }

  /**
   * The contract-4 directory JSON's destinations, as entries. relay_origin
   * null (the JSON omits or nulls it) reads as "" — "no relay origin".
   */
  static List<DirectoryEntry> parseDirectory(JSONObject dir) {
    List<DirectoryEntry> out = new ArrayList<DirectoryEntry>();
    if (dir == null) return out;
    JSONArray arr = dir.optJSONArray("destinations");
    if (arr == null) return out;
    for (int i = 0; i < arr.length(); i++) {
      JSONObject e = arr.optJSONObject(i);
      if (e == null) continue;
      String relay = e.has("relay_origin") && !e.isNull("relay_origin")
          ? e.optString("relay_origin", "") : "";
      out.add(new DirectoryEntry(
          e.optString("instance_id", ""),
          e.optString("label", ""),
          e.optString("direct_origin", ""),
          relay,
          e.optString("role", ""),
          e.optString("sign_in_email", "")));
    }
    return out;
  }

  // --- plumbing ----------------------------------------------------------------

  /** The url with any trailing "/" stripped, so a path constant appends clean. */
  private static String base(String url) {
    String b = url == null ? "" : url;
    while (b.endsWith("/")) b = b.substring(0, b.length() - 1);
    return b;
  }

  private static HttpURLConnection open(String method, String url) throws IOException {
    HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
    c.setConnectTimeout(TIMEOUT_MS);
    c.setReadTimeout(TIMEOUT_MS);
    c.setRequestMethod(method);
    return c;
  }

  /** POST a JSON body, return the parsed 200 reply (any other code ⇒ null). */
  private static JSONObject postJson(String url, String body) throws Exception {
    HttpURLConnection c = open("POST", url);
    try {
      c.setRequestProperty("Content-Type", "application/json");
      c.setRequestProperty("Accept", "application/json");
      c.setDoOutput(true);
      OutputStream os = c.getOutputStream();
      try {
        os.write(body.getBytes(StandardCharsets.UTF_8));
      } finally {
        os.close();
      }
      if (c.getResponseCode() != 200) return null;
      return new JSONObject(readBody(c.getInputStream()));
    } finally {
      c.disconnect();
    }
  }

  private static String readBody(InputStream in) throws IOException {
    ByteArrayOutputStream bos = new ByteArrayOutputStream();
    byte[] buf = new byte[4096];
    try {
      int n;
      while ((n = in.read(buf)) != -1) {
        bos.write(buf, 0, n);
        if (bos.size() > BODY_LIMIT) break;
      }
    } finally {
      try {
        in.close();
      } catch (IOException ignored) {
      }
    }
    return new String(bos.toByteArray(), StandardCharsets.UTF_8);
  }
}
