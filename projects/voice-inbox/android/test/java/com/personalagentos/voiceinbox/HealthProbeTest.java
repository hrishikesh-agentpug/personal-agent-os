package com.personalagentos.voiceinbox;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.InetSocketAddress;

/**
 * JVM tests for HealthProbe (WP-13, cloud gateway; contract 13.5): a path is
 * healthy iff the origin answers 200 on /api/v1/health with a body naming the
 * voice-inbox service. Drives a real JDK HttpServer on 127.0.0.1:0.
 */
public final class HealthProbeTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) throws Exception {
    healthy();
    serverError();
    wrongBody();
    wrongPath();
    slowServer();
    closedPort();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void healthy() throws Exception {
    HttpServer server = start(new Responder(200, "{\"ok\":true,\"service\":\"voice-inbox\"}"));
    try {
      // Warm-up (2026-12-01): a fresh JVM's first socket and HTTP stack start
      // can outrun the 2.5 s budget on a loaded machine (seen: one run where
      // the whole suite took 169 s) — a load artefact, not the probe. The
      // timed check below is unchanged and still can fail.
      HealthProbe.probe(origin(server), 30_000);
      check("a 200 voice-inbox body is healthy",
          HealthProbe.probe(origin(server), 2500));
    } finally {
      server.stop(0);
    }
  }

  private static void serverError() throws Exception {
    HttpServer server = start(new Responder(503, "nope"));
    try {
      check("a 503 is unhealthy", !HealthProbe.probe(origin(server), 2500));
    } finally {
      server.stop(0);
    }
  }

  private static void wrongBody() throws Exception {
    HttpServer server = start(new Responder(200, "{\"ok\":true,\"service\":\"something-else\"}"));
    try {
      check("a 200 with a foreign body is unhealthy", !HealthProbe.probe(origin(server), 2500));
    } finally {
      server.stop(0);
    }
  }

  /** The probe must target exactly /api/v1/health: the good body on another path satisfies nothing. */
  private static void wrongPath() throws Exception {
    HttpServer server = HttpServer.create(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0);
    server.createContext("/api/v1/other", new Responder(200, "{\"ok\":true,\"service\":\"voice-inbox\"}"));
    server.start();
    try {
      check("a good body on a different path is unhealthy (the probe hits /api/v1/health)",
          !HealthProbe.probe(origin(server), 2500));
    } finally {
      server.stop(0);
    }
  }

  private static void slowServer() throws Exception {
    final long sleepMs = 2500;
    HttpServer server = start(new Responder(200, "{\"ok\":true,\"service\":\"voice-inbox\"}", sleepMs));
    try {
      int timeoutMs = 700;
      long startedAt = System.currentTimeMillis();
      boolean ok = HealthProbe.probe(origin(server), timeoutMs);
      long elapsed = System.currentTimeMillis() - startedAt;
      check("a server sleeping past the timeout reads as unhealthy", !ok);
      check("the probe gives up within timeout + 1 s (" + elapsed + " ms)",
          elapsed <= timeoutMs + 1000);
    } finally {
      server.stop(0);
    }
  }

  private static void closedPort() throws Exception {
    ServerSocket ss = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
    int port = ss.getLocalPort();
    ss.close();
    check("a closed port is unhealthy", !HealthProbe.probe("http://127.0.0.1:" + port, 1000));
    check("a garbage origin is unhealthy", !HealthProbe.probe("not a url", 1000));
    check("an empty origin is unhealthy", !HealthProbe.probe("", 1000));
  }

  // --- tiny HTTP server helpers -------------------------------------------------

  private static String origin(HttpServer server) {
    return "http://127.0.0.1:" + server.getAddress().getPort();
  }

  private static final class Responder implements com.sun.net.httpserver.HttpHandler {
    private final int status;
    private final String body;
    private final long sleepMs;

    Responder(int status, String body) {
      this(status, body, 0);
    }

    Responder(int status, String body, long sleepMs) {
      this.status = status;
      this.body = body;
      this.sleepMs = sleepMs;
    }

    public void handle(HttpExchange ex) throws java.io.IOException {
      if (sleepMs > 0) {
        try {
          Thread.sleep(sleepMs);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
        }
      }
      byte[] bytes = body.getBytes(java.nio.charset.StandardCharsets.UTF_8);
      ex.getResponseHeaders().set("Content-Type", "application/json");
      ex.sendResponseHeaders(status, bytes.length);
      java.io.OutputStream os = ex.getResponseBody();
      os.write(bytes);
      os.close();
    }
  }

  private static HttpServer start(com.sun.net.httpserver.HttpHandler handler) throws java.io.IOException {
    HttpServer server = HttpServer.create(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0);
    server.createContext("/api/v1/health", handler);
    server.start();
    return server;
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
