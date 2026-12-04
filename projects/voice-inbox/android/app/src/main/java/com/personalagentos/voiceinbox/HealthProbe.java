package com.personalagentos.voiceinbox;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * The path health probe (WP-13, cloud gateway; contract 13.5): an origin is
 * healthy iff GET <origin>/api/v1/health answers 200 with a body naming the
 * voice-inbox service. JDK HttpURLConnection only — no Android types. Any
 * exception (refused, timeout, malformed url) reads as unhealthy.
 */
public final class HealthProbe {

  private static final int BODY_LIMIT = 65536;

  private HealthProbe() {
  }

  public static boolean probe(String origin, int timeoutMs) {
    HttpURLConnection c = null;
    try {
      URL url = new URL((origin == null ? "" : origin) + "/api/v1/health");
      c = (HttpURLConnection) url.openConnection();
      c.setConnectTimeout(timeoutMs);
      c.setReadTimeout(timeoutMs);
      c.setRequestMethod("GET");
      if (c.getResponseCode() != 200) return false;
      return readBody(c.getInputStream()).contains("\"service\":\"voice-inbox\"");
    } catch (Exception e) {
      return false;
    } finally {
      if (c != null) c.disconnect();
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
