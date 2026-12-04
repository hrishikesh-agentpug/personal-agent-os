package com.personalagentos.voiceinbox;

import android.content.Context;
import android.content.SharedPreferences;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The ONE transcription client for the dictation bubble: multipart POST
 * /api/v1/dictations, poll GET /api/v1/dictations/<id>. Since the cloud
 * gateway (WP-14, contract 13.9) both the Bearer token and the base origin
 * come from the DICTATION PROFILE (the ProfileStore key dictation.profile,
 * default the first profile) — its current origin (direct, else relay) and
 * its own session. Extracted out of DictationService (WP-13, 2026-11-14) so
 * every capture surface rides the same pipeline — today the a11y bubble.
 */
public final class DictationApiClient {

  private static final int HTTP_TIMEOUT_MS = 30000;
  private static final Pattern ID_PATTERN =
      Pattern.compile("\"id\"\\s*:\\s*\"([^\"]+)\"");
  private static final Pattern STATE_PATTERN =
      Pattern.compile("\"state\"\\s*:\\s*\"([^\"]+)\"");
  private static final Pattern TEXT_PATTERN =
      Pattern.compile("\"text\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");

  private final Context context;

  public DictationApiClient(Context context) {
    this.context = context.getApplicationContext();
  }

  /** The profile dictations target (contract 13.9): the stored
   *  dictation.profile key when it names a profile, else the first profile;
   *  null when no profile exists (today's not-signed-in behaviour). */
  private Profile dictationProfile() {
    SharedPreferences prefs =
        context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE);
    Map<String, ?> all = prefs.getAll();
    List<Profile> profiles = ProfileStore.decode(all);
    return ProfileStore.find(profiles, ProfileStore.dictationKey(all, profiles));
  }

  /**
   * Resolved once per request: the dictation profile's token and base origin,
   * both derived from ONE prefs snapshot. Two separate reads could straddle a
   * profile-store write and pair one profile's token with another's origin
   * (contract 13.9 pairing; fix round 1). Null token = not signed in.
   */
  private static final class DictationTarget {
    final String token;
    final String base;

    DictationTarget(Profile p) {
      this.token = p.sessionToken;
      String origin = p.originFor(p.lastPath);
      this.base = origin == null || origin.isEmpty() ? null
          : (origin.endsWith("/") ? origin : origin + "/");
    }

    boolean signedIn() {
      return token != null && !token.isEmpty();
    }
  }

  private DictationTarget dictationTarget() {
    Profile p = dictationProfile();
    return p == null ? null : new DictationTarget(p);
  }

  /**
   * Multipart POST of one field named "audio" with the Bearer session token.
   * Returns the dictation id, or null when the operator has not signed in
   * (the caller decides how to surface that).
   */
  public String upload(File audioFile, long durationMs, String targetApp) throws Exception {
    DictationTarget t = dictationTarget();
    if (t == null || !t.signedIn()) return null;
    if (t.base == null) throw new IllegalStateException("dictation profile has no origin");
    String token = t.token;
    String base = t.base;

    StringBuilder url = new StringBuilder(base).append("api/v1/dictations");
    if (durationMs > 0) {
      url.append("?duration_ms=").append(durationMs);
    } else {
      url.append("?");
    }
    if (targetApp != null && !targetApp.isEmpty()) {
      try {
        String encoded = java.net.URLEncoder.encode(targetApp, StandardCharsets.UTF_8.name());
        url.append("&target_app=").append(encoded);
      } catch (Exception e) {
        // Never fail upload for encoding issues
      }
    }

    String boundary = "----VoiceInboxDictation" + System.currentTimeMillis();

    HttpURLConnection conn = null;
    try {
      conn = (HttpURLConnection) new URL(url.toString()).openConnection();
      conn.setRequestMethod("POST");
      conn.setConnectTimeout(HTTP_TIMEOUT_MS);
      conn.setReadTimeout(HTTP_TIMEOUT_MS);
      conn.setDoOutput(true);
      conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
      conn.setRequestProperty("Authorization", "Bearer " + token);
      conn.setFixedLengthStreamingMode((long) multipartLength(audioFile, boundary));

      OutputStream out = conn.getOutputStream();
      writeMultipart(out, audioFile, boundary);
      out.flush();
      out.close();

      int code = conn.getResponseCode();
      String body = readAll(code >= 400 ? conn.getErrorStream() : conn.getInputStream());
      if (code < 200 || code >= 300) {
        throw new IllegalStateException("upload HTTP " + code + ": " + body);
      }
      Matcher m = ID_PATTERN.matcher(body);
      return m.find() ? m.group(1) : null;
    } finally {
      if (conn != null) conn.disconnect();
    }
  }

  /** GET /api/v1/dictations/<id>; null on a non-2xx response. */
  public String getRecord(String id) throws Exception {
    DictationTarget t = dictationTarget();
    if (t == null || !t.signedIn()) return null;
    if (t.base == null) return null;
    String token = t.token;
    String base = t.base;

    HttpURLConnection conn = null;
    try {
      conn = (HttpURLConnection) new URL(base + "api/v1/dictations/" + id).openConnection();
      conn.setRequestMethod("GET");
      conn.setConnectTimeout(HTTP_TIMEOUT_MS);
      conn.setReadTimeout(HTTP_TIMEOUT_MS);
      conn.setRequestProperty("Authorization", "Bearer " + token);
      int code = conn.getResponseCode();
      if (code < 200 || code >= 300) return null;
      return readAll(conn.getInputStream());
    } finally {
      if (conn != null) conn.disconnect();
    }
  }

  /** The record's "state" field, or "" when absent/unparsable. */
  public static String recordState(String record) {
    if (record == null) return "";
    Matcher sm = STATE_PATTERN.matcher(record);
    return sm.find() ? sm.group(1) : "";
  }

  /** Pull "text" out of a done record (null when not done or empty). */
  public static String extractText(String record) {
    if (!"done".equals(recordState(record))) return null;
    Matcher tm = TEXT_PATTERN.matcher(record);
    if (!tm.find()) return null;
    String raw = tm.group(1);
    // Unescape the JSON string's own escapes (quote, backslash, newline, tab, unicode).
    StringBuilder sb = new StringBuilder(raw.length());
    for (int i = 0; i < raw.length(); i++) {
      char c = raw.charAt(i);
      if (c == '\\' && i + 1 < raw.length()) {
        char next = raw.charAt(++i);
        switch (next) {
          case 'n': sb.append('\n'); break;
          case 't': sb.append('\t'); break;
          case 'r': sb.append('\r'); break;
          case 'b': sb.append('\b'); break;
          case 'f': sb.append('\f'); break;
          case 'u':
            if (i + 4 < raw.length()) {
              try {
                sb.append((char) Integer.parseInt(raw.substring(i + 1, i + 5), 16));
                i += 4;
              } catch (NumberFormatException nfe) {
                sb.append('u');
              }
            } else {
              sb.append('u');
            }
            break;
          default: sb.append(next); break; // \" \\ \/
        }
      } else {
        sb.append(c);
      }
    }
    String text = sb.toString().trim();
    return text.isEmpty() ? null : text;
  }

  private long multipartLength(File audioFile, String boundary) throws Exception {
    long size = 0;
    size += ("--" + boundary + "\r\n"
        + "Content-Disposition: form-data; name=\"audio\"; filename=\""
        + audioFile.getName() + "\"\r\n"
        + "Content-Type: audio/mp4\r\n"
        + "\r\n").getBytes(StandardCharsets.UTF_8).length;
    size += audioFile.length();
    size += ("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8).length;
    return size;
  }

  private void writeMultipart(OutputStream out, File audioFile, String boundary)
      throws Exception {
    out.write(("--" + boundary + "\r\n"
        + "Content-Disposition: form-data; name=\"audio\"; filename=\""
        + audioFile.getName() + "\"\r\n"
        + "Content-Type: audio/mp4\r\n"
        + "\r\n").getBytes(StandardCharsets.UTF_8));
    InputStream in = new FileInputStream(audioFile);
    try {
      byte[] buf = new byte[64 * 1024];
      int n;
      while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
    } finally {
      in.close();
    }
    out.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));
  }

  private static String readAll(InputStream in) throws Exception {
    if (in == null) return "";
    ByteArrayOutputStream bos = new ByteArrayOutputStream();
    byte[] buf = new byte[8 * 1024];
    int n;
    try {
      while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
    } finally {
      in.close();
    }
    return new String(bos.toByteArray(), StandardCharsets.UTF_8);
  }
}
