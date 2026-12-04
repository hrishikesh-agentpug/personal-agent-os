package com.personalagentos.voiceinbox;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import android.util.Log;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * The wrapper's notification engine: a foreground service that polls the
 * inbox's own conversations API, diffs state transitions, and posts native
 * Android notifications on two channels — both LOUD (sound, vibration,
 * heads-up), by explicit operator request: a quiet "answer ready" channel
 * repeats the exact problem this wrapper exists to fix — missing the signal
 * entirely — so neither channel is allowed to be quiet —
 *
 *   needs_you    — a question is waiting
 *   answer_ready — an answer landed
 *
 * This is the whole point of the wrapper: these are app notifications, so
 * Android's website-notification screening (the "possible spam" card) never
 * sees them. The nudge channel is the inbox's own WebSocket
 * (GET /api/v1/ws, the same path on the home server and the Cloudflare
 * relay): a {"event":"changed"|"reload"} frame reschedules the same poll for
 * an immediate refetch — nudge-only, the socket carries no payload, so a
 * reconnect refetches. Polling remains as the degraded net: a 30 s cadence
 * while the socket is down, plus a 10 min probe while the socket is open but
 * silent (the pong proves the relay edge, not the home chain). Still no
 * Firebase, no server-side push sender — the app stays self-contained.
 *
 * Since the cloud gateway (WP-14, contract 13.8) the service runs ONE
 * watcher per profile with a session (the watchers map, keyed by the
 * profile's key). Each watcher owns its own seen-map, aggregate, socket and
 * backoff, polls its own profile's chosen origin (direct, else relay —
 * HealthProbe + PathChooser), and namespaces every notification id and group
 * key by the profile key, so two profiles watching the same conversation
 * never share a card. Titles carry the profile label when more than one
 * profile exists (ProfileLabel). The HandlerThread, the OkHttp client and
 * the single foreground "connection" notice are shared by all watchers;
 * the foreground notice stays ONE (id SERVICE_NOTIFICATION_ID).
 *
 * The service owns its notification state: a conversation seen for the first
 * time only seeds the map (no backlog storm), and nothing is posted while the
 * app UI is visible (the app already shows the change in place).
 *
 * Notices are grouped WhatsApp-style (vi-0d9eb15ddf3c, 2026-10-16, refining
 * vi-4612a44ad338): one silent summary row when collapsed, one tappable child
 * card per conversation when expanded. A dismissed child leaves the aggregate.
 */
public class NotificationService extends Service {

  private static final String TAG = "VoiceInbox";

  static final String CHANNEL_CONNECTION = "connection";

  /** Degraded poll cadence while the WebSocket is down — the same 30 s
   *  disconnected cadence the PWA uses. There is no always-on interval. */
  private static final long POLL_MS_DISCONNECTED = 30_000;
  /** Connected-mode probe: one poll per 10 min while the socket is open but
   *  silent — the pong only proves the relay edge, not the home chain. */
  private static final long WS_IDLE_POLL_MS = 600_000;
  /** App-level keepalive text frame cadence (the DO's auto-response pair and
   *  the home server both answer the text 'ping'). */
  private static final long WS_KEEPALIVE_MS = 25_000;
  /** No frame at all (pong or nudge) for this long → the socket is dead. */
  private static final long WS_FRAME_DEAD_MS = 35_000;
  /** Reconnect backoff ladder (§0 liveness model): step index into this. */
  private static final long[] WS_RECONNECT_MS = {1_000, 2_000, 5_000, 10_000, 30_000};
  private static final long BACKOFF_MAX_MS = 120_000;
  /** No token yet (not paired): check back rarely; pairing nudges us. */
  private static final long NO_TOKEN_MS = 30_000;
  /** Signed out: probe slowly for a fresh token the app may have synced. */
  private static final long SIGNED_OUT_MS = 60_000;
  /** The ONE foreground "connection" notice, shared by every watcher. */
  private static final int SERVICE_NOTIFICATION_ID = 1;

  private static volatile NotificationService instance;
  private static volatile boolean uiVisible = false;

  private HandlerThread thread;
  private volatile Handler handler;
  private volatile boolean stopped = false;
  private ConnectivityManager.NetworkCallback wifiRearm;

  // --- Shared engine, per-profile watchers ------------------------------------
  // One OkHttpClient and one HandlerThread serve every profile. Each watcher's
  // own state is touched ONLY on the handler thread except its `ws` — volatile
  // because onDestroy (main thread) closes it. OkHttp listener callbacks arrive
  // on OkHttp's dispatcher threads and are re-posted onto `handler` before
  // touching state. The map is concurrent because the static entry points
  // (setUiVisible → scheduleNow) iterate it from the main thread.
  private final OkHttpClient wsClient = new OkHttpClient.Builder()
      .connectTimeout(10, java.util.concurrent.TimeUnit.SECONDS)
      .readTimeout(0, java.util.concurrent.TimeUnit.MILLISECONDS)
      .build();
  private final Map<String, Watcher> watchers = new ConcurrentHashMap<>();
  private final Runnable reconcileRunnable = new Runnable() {
    @Override public void run() { reconcileWatchers(); }
  };

  // --- Static entry points (used by MainActivity / BootReceiver) --------------

  /** Start (or re-assert) the service. Safe to call from the foreground; a
   *  background start that the OS refuses is logged, never fatal. */
  static void start(Context context) {
    try {
      Intent intent = new Intent(context, NotificationService.class);
      context.startForegroundService(intent);
    } catch (Exception e) {
      Log.w(TAG, "notification service start refused", e);
    }
  }

  /** The app UI became visible/hidden. While visible nothing is posted; the
   *  seen-maps keep updating. On hide, poll immediately so a transition that
   *  landed while the app was open is still noticed. */
  static void setUiVisible(boolean visible) {
    uiVisible = visible;
    if (!visible) scheduleNow();
  }

  /** The profile store changed — a fresh sign-in, a session handed over by
   *  the page, a session cleared by a 401. Reconcile: start watchers for
   *  profiles that gained a session, restart those whose token changed, stop
   *  the ones that lost it. */
  static void tokenChanged(Context context) {
    start(context);
    NotificationService s = instance;
    if (s != null && s.handler != null) s.handler.post(s.reconcileRunnable);
  }

  private static void scheduleNow() {
    NotificationService s = instance;
    if (s != null && s.handler != null) {
      // Remove first: posting the runnable without clearing the pending copy
      // would start a SECOND self-rescheduling chain, and every later nudge
      // (UI hidden) would add another — the poll rate would multiply instead
      // of staying at one cycle per cadence.
      for (Watcher w : s.watchers.values()) {
        s.handler.removeCallbacks(w.pollRunnable);
        s.handler.postDelayed(w.pollRunnable, 1000);
      }
    }
  }

  /** Re-post a runnable onto the service HandlerThread (any caller thread). */
  private void postOnHandler(Runnable r) {
    Handler h = handler;
    if (h != null) h.post(r);
  }

  // --- Watcher reconciliation ---------------------------------------------------

  /** Sync the watchers with the profile store. HandlerThread only: it reads
   *  prefs and starts watchers, whose start probes the network. A watcher is
   *  restarted when its profile's session token changed (the old socket
   *  authenticated with the old token), stopped when the profile is gone or
   *  lost its session. */
  void reconcileWatchers() {
    if (stopped) return;
    SharedPreferences prefs = getSharedPreferences(ProfileStore.PREFS, MODE_PRIVATE);
    List<Profile> profiles = ProfileStore.decode(prefs.getAll());
    List<Watcher> toStop = new ArrayList<>();
    for (Watcher w : watchers.values()) {
      Profile p = ProfileStore.find(profiles, w.key);
      if (p == null || !p.hasSession() || !p.sessionToken.equals(w.profile.sessionToken)) {
        toStop.add(w);
      }
    }
    for (Watcher w : toStop) {
      w.stop();
      watchers.remove(w.key);
    }
    for (Profile p : profiles) {
      if (p.hasSession() && !watchers.containsKey(p.key())) startWatcher(p);
    }
  }

  private void startWatcher(Profile profile) {
    Watcher w = new Watcher(profile);
    watchers.put(profile.key(), w);
    w.start();
  }

  // --- Service lifecycle ------------------------------------------------------

  @Override
  public void onCreate() {
    super.onCreate();
    ensureChannels(this);
    try {
      if (Build.VERSION.SDK_INT >= 34) {
        startForeground(SERVICE_NOTIFICATION_ID, buildServiceNotification(),
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
      } else {
        startForeground(SERVICE_NOTIFICATION_ID, buildServiceNotification());
      }
    } catch (Exception e) {
      // Without a foreground slot the process would be killed in minutes —
      // fail honestly instead of pretending to watch.
      Log.w(TAG, "startForeground failed", e);
      stopSelf();
      return;
    }
    thread = new HandlerThread("voice-inbox-poll");
    thread.start();
    handler = new Handler(thread.getLooper());
    instance = this;
    DevAccess.ensureDebugging(this);
    wifiRearm = DevAccess.registerWifiRearm(this);
    // Reconcile does prefs reads + network probes: never inline on the main
    // thread — post it onto the handler thread.
    handler.post(reconcileRunnable);
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    return START_STICKY;
  }

  @Override
  public void onDestroy() {
    stopped = true;
    instance = null;
    for (Watcher w : watchers.values()) {
      w.cancelled = true;
      w.dropSocket();
    }
    watchers.clear();
    if (handler != null) handler.removeCallbacksAndMessages(null);
    if (thread != null) thread.quitSafely();
    DevAccess.unregisterWifiRearm(this, wifiRearm);
    wifiRearm = null;
    super.onDestroy();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }

  // --- One watcher: one profile's poll loop + socket + notices ------------------

  private final class Watcher {
    /** The store key this watcher namespaces everything with. */
    final String key;
    /** The profile snapshot this watcher started for (its session token). */
    final Profile profile;
    /** The chosen path ("direct" | "relay" | "none") and the origin the
     *  poll/socket URLs are built from. HandlerThread-only fields. */
    private String path = "";
    private String origin = "";

    /** Auto-return to the direct path (contract 13.5, 2026-12-01): this
     *  watcher's own policy — see returnRunnable. HandlerThread only. */
    private final ReturnPolicy returnPolicy = new ReturnPolicy();

    // Per-profile watch state — touched ONLY on the handler thread except
    // `ws` itself — volatile because onDestroy (main thread) closes it.
    private Map<String, NotificationPlanner.Seen> seen = new HashMap<>();
    private final NotificationPlanner.Aggregate updates = new NotificationPlanner.Aggregate();
    private boolean firstScan = true;
    private long backoff = POLL_MS_DISCONNECTED;
    private volatile WebSocket ws;
    private boolean wsOpen = false;
    private long lastWsFrameAt = 0;
    private int wsReconnectStep = 0;
    /** Set on stop/onDestroy: every runnable and callback checks it. */
    volatile boolean cancelled = false;

    Watcher(Profile profile) {
      this.profile = profile;
      this.key = profile.key();
    }

    /** Begin watching: choose the path, then arm the poll loop and the
     *  socket. HandlerThread only (reconcile / path retry). */
    void start() {
      choosePath();
      if (PathChooser.NONE.equals(path)) {
        // Both paths unreachable: retry the choice on the backoff ladder.
        handler.postDelayed(pathRetryRunnable, bumpBackoff());
        return;
      }
      // The profile holds a session again — a stale "sign in again" notice
      // for this profile is obsolete.
      NotificationManager nm = getSystemService(NotificationManager.class);
      if (nm != null) nm.cancel(NotificationPlanner.signinId(key));
      handler.postDelayed(pollRunnable, 500);
      doConnectWs();
    }

    /** Stop watching: kill the chains, drop the socket, clear this profile's
     *  notices. HandlerThread preferred; safe from onDestroy (main thread). */
    void stop() {
      cancelled = true;
      handler.removeCallbacks(pollRunnable);
      handler.removeCallbacks(wsReconnectRunnable);
      handler.removeCallbacks(wsKeepaliveRunnable);
      handler.removeCallbacks(pathRetryRunnable);
      handler.removeCallbacks(returnRunnable);
      dropSocket();
      cancelNotices();
    }

    /** Cold start and post-failure re-choose (C-5): direct wins when healthy,
     *  relay is the fallback, none when both are down. The probes ARE network
     *  calls — handler thread only. */
    private void choosePath() {
      boolean directOk = !profile.directOrigin.isEmpty()
          && HealthProbe.probe(profile.directOrigin, PathChooser.DIRECT_TIMEOUT_MS);
      boolean relayOk = false;
      if (!directOk && profile.hasRelay()) {
        relayOk = HealthProbe.probe(profile.relayOrigin, PathChooser.RELAY_TIMEOUT_MS);
      }
      path = PathChooser.choose(directOk, relayOk);
      origin = profile.originFor(path);
      // Auto-return (contract 13.5, 2026-12-01): landing on the relay is a
      // fallback (the direct probe that just failed counts) and arms the
      // return ticker; any other path disarms it.
      if (PathChooser.RELAY.equals(path)) returnPolicy.recordFallback(SystemClock.elapsedRealtime());
      armReturn();
    }

    // --- Poll loop ----------------------------------------------------------

    final Runnable pollRunnable = new Runnable() {
      @Override
      public void run() {
        if (stopped || cancelled) return;
        long next;
        try {
          next = pollOnce();
        } catch (Exception e) {
          Log.w(TAG, "poll failed", e);
          next = bumpBackoff();
        }
        if (!stopped && !cancelled && handler != null) handler.postDelayed(this, next);
      }
    };

    final Runnable pathRetryRunnable = new Runnable() {
      @Override public void run() {
        if (stopped || cancelled) return;
        start();
      }
    };

    // --- Auto-return to the direct path (contract 13.5, 2026-12-01) ----------
    // On the relay this watcher probes the direct origin on ReturnPolicy's
    // cadence and moves its poll and socket back once it has answered twice
    // in a row. HandlerThread only (the probe is a network call).

    /** (Re-)arm the return ticker; a no-op unless this watcher is on the relay. */
    private void armReturn() {
      handler.removeCallbacks(returnRunnable);
      if (PathChooser.RELAY.equals(path)) {
        handler.postDelayed(returnRunnable, returnPolicy.nextDelay(SystemClock.elapsedRealtime()));
      }
    }

    final Runnable returnRunnable = new Runnable() {
      @Override public void run() {
        if (stopped || cancelled || !PathChooser.RELAY.equals(path)) return;
        long now = SystemClock.elapsedRealtime();
        if (!profile.directOrigin.isEmpty() && returnPolicy.due(now)) {
          returnPolicy.markProbed(now);
          if (HealthProbe.probe(profile.directOrigin, PathChooser.DIRECT_TIMEOUT_MS)) {
            returnPolicy.recordPass(now);
          } else {
            returnPolicy.recordFail(now);
          }
          if (returnPolicy.confirmed(now)) {
            returnPolicy.recordReturn(now);
            path = PathChooser.DIRECT;
            origin = profile.originFor(PathChooser.DIRECT);
            dropSocket();
            doConnectWs();
            handler.removeCallbacks(pollRunnable);
            handler.postDelayed(pollRunnable, 1000);
            return;
          }
        }
        armReturn();
      }
    };

    /** One cycle for THIS profile: fetch, diff, post. Returns the delay
     *  until the next cycle. */
    private long pollOnce() {
      if (path == null || PathChooser.NONE.equals(path)) {
        choosePath();
        if (PathChooser.NONE.equals(path)) return bumpBackoff();
      }
      String token = profile.sessionToken;
      if (token.isEmpty()) {
        firstScan = true; // a fresh sign-in must seed, not replay history
        return NO_TOKEN_MS;
      }
      String body;
      try {
        body = httpGet(origin + "/api/v1/conversations?view=recent", token);
      } catch (Unauthorized e) {
        handleUnauthorized(token);
        return SIGNED_OUT_MS;
      } catch (IOException e) {
        // The current path failed: re-choose before the retry (C-5 — a
        // working path is never probed again, a failed one always is).
        choosePath();
        return bumpBackoff();
      }
      if (body == null) return bumpBackoff();
      List<NotificationPlanner.Conv> conversations;
      try {
        conversations = parseConversations(body);
      } catch (Exception e) {
        Log.w(TAG, "conversations payload unreadable", e);
        return bumpBackoff();
      }
      boolean emit = !firstScan && !uiVisible;
      NotificationPlanner.Plan plan = NotificationPlanner.plan(seen, conversations, emit);
      seen = plan.seen;
      firstScan = false;
      // One notification slot, many events: a notification that is no longer in
      // the shade was dismissed — that resets the aggregate, so the next event
      // starts a fresh card instead of resurrecting what was already seen.
      if (!updates.isEmpty()) activeChildConversations();

      // Auto-dismiss: if the operator has seen the answer since it landed,
      // dismiss that conversation's child card — and its aggregate entry with
      // it, keeping every OTHER live entry tracked. (RECHECK-3: the old block
      // built the keep-set as the dismissed id alone, which dropped every
      // other standing entry from the aggregate while its child card stayed
      // posted — an orphaned card the watcher could never cancel again.)
      NotificationManager nm = getSystemService(NotificationManager.class);
      if (nm != null) {
        java.util.Set<String> dismissed = new java.util.HashSet<>();
        for (NotificationPlanner.Conv c : conversations) {
          if (!NotificationPlanner.isViewedCurrent(c)) continue;
          boolean hasChild = false;
          for (NotificationPlanner.Notice n : updates.items()) {
            if (n.conversationId.equals(c.id)) {
              hasChild = true;
              break;
            }
          }
          if (hasChild) {
            nm.cancel(NotificationPlanner.childId(key, c.id));
            dismissed.add(c.id);
          }
        }
        if (!dismissed.isEmpty()) {
          java.util.Set<String> held = new java.util.HashSet<>();
          for (NotificationPlanner.Notice n : updates.items()) held.add(n.conversationId);
          updates.retainOnly(NotificationPlanner.idsAfterDismiss(held, dismissed));
          if (updates.isEmpty()) nm.cancel(NotificationPlanner.updatesId(key));
          else postSummary();
        }
      }

      for (NotificationPlanner.Notice n : plan.notices) postChild(n);
      if (!plan.notices.isEmpty()) postSummary();
      backoff = POLL_MS_DISCONNECTED;
      return wsConnected() ? WS_IDLE_POLL_MS : POLL_MS_DISCONNECTED;
    }

    private long bumpBackoff() {
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      return backoff;
    }

    private boolean wsConnected() {
      return ws != null && wsOpen;
    }

    /** 401 on this watcher's poll: inside the ProfileStore lock, re-read prefs
     *  and clear the session ONLY if the stored profile still carries the same
     *  token that got the 401 (contract 13.6a — a fresh sign-in that landed
     *  meanwhile is never cleared). Then reconcile: the watcher is stopped
     *  (session gone) or restarted on the fresh token, and — when the session
     *  was cleared — the sign-in notice goes out for this profile. */
    private void handleUnauthorized(String failedToken) {
      boolean cleared = false;
      synchronized (ProfileStore.LOCK) {
        SharedPreferences p = getSharedPreferences(ProfileStore.PREFS, MODE_PRIVATE);
        Map<String, ?> all = p.getAll();
        List<Profile> ps = ProfileStore.decode(all);
        Profile stored = ProfileStore.find(ps, key);
        if (stored != null && stored.sessionToken.equals(failedToken)) {
          Map<String, String> encoded = ProfileStore.encode(
              ProfileStore.replace(ps, stored.withSession("", "")));
          SharedPreferences.Editor ed = p.edit();
          for (String k : ProfileStore.profileKeysToClear(all)) ed.remove(k);
          for (Map.Entry<String, String> e : encoded.entrySet()) {
            ed.putString(e.getKey(), e.getValue());
          }
          ed.apply();
          cleared = true;
        }
      }
      reconcileWatchers();
      if (cleared) postSignInNotice(key, profile.label);
    }

    // --- WebSocket nudge channel --------------------------------------------
    // One socket per watcher to <origin>/api/v1/ws — the same path on the home
    // server and the relay. Server frames: {"event":"changed"} /
    // {"event":"reload"} nudges and the 'pong' liveness reply; the client
    // sends only the text 'ping'.

    /** Create the socket and arm the keepalive. Runs on the HandlerThread. */
    private void doConnectWs() {
      if (stopped || cancelled || ws != null) return;
      String token = profile.sessionToken;
      if (token.isEmpty()) return; // pollOnce's NO_TOKEN_MS probes for pairing
      // OkHttp turns http(s):// into ws(s):// itself (wss for https, ws for
      // http cleartext test builds — -AllowCleartext already governs
      // usesCleartextTraffic, which covers ws). The token rides the query
      // param — the /api/v1/stream / /api/v1/ws ?token= precedent (sockets
      // can't set headers reliably) — plus a Bearer header as harmless parity:
      // the home server reads the query param, the relay ignores the bearer.
      Request request = new Request.Builder()
          .url(origin + "/api/v1/ws?token=" + token)
          .header("Authorization", "Bearer " + token)
          .build();
      ws = wsClient.newWebSocket(request, new WebSocketListener() {
        @Override public void onOpen(final WebSocket webSocket, Response response) {
          postOnHandler(new Runnable() {
            @Override public void run() {
              if (stopped || cancelled || webSocket != ws) return;
              wsOpen = true;
              wsReconnectStep = 0;
              lastWsFrameAt = SystemClock.elapsedRealtime();
              // Reconnect = refetch: cover whatever changed while the socket
              // was down, then the connected cadence takes over.
              handler.removeCallbacks(pollRunnable);
              handler.postDelayed(pollRunnable, 1000);
            }
          });
        }
        @Override public void onMessage(final WebSocket webSocket, final String text) {
          postOnHandler(new Runnable() {
            @Override public void run() {
              if (stopped || cancelled || webSocket != ws) return;
              lastWsFrameAt = SystemClock.elapsedRealtime(); // any frame incl. 'pong'
              String event = WsNudge.parse(text);
              if ("changed".equals(event) || "reload".equals(event)) {
                // Nudge: refetch on the same one-cycle shape as scheduleNow —
                // UI-visible suppression and the planner are untouched.
                handler.removeCallbacks(pollRunnable);
                handler.postDelayed(pollRunnable, 1000);
              }
            }
          });
        }
        @Override public void onClosed(final WebSocket webSocket, int code, String reason) {
          postOnHandler(new Runnable() {
            @Override public void run() {
              if (cancelled || webSocket != ws) return;
              dropSocket();
              enterDegraded();
            }
          });
        }
        @Override public void onFailure(final WebSocket webSocket, Throwable t, Response response) {
          postOnHandler(new Runnable() {
            @Override public void run() {
              if (cancelled || webSocket != ws) return;
              // A failed socket is a failed path: re-choose (C-5) before the
              // reconnect ladder re-arms.
              choosePath();
              dropSocket();
              enterDegraded();
            }
          });
        }
      });
      // Fresh silence baseline for THIS socket — a stale keepalive could
      // otherwise read the previous socket's lastWsFrameAt and judge the new
      // handshake dead. onOpen resets the same field on success.
      lastWsFrameAt = SystemClock.elapsedRealtime();
      handler.postDelayed(wsKeepaliveRunnable, WS_KEEPALIVE_MS);
    }

    /** Detach the socket: null the ref BEFORE closing so the close's own
     *  onClosed/onFailure callbacks are dropped by the webSocket != ws guard —
     *  an intentional close must not look like a drop. The pending keepalive is
     *  cancelled too: its runnable re-arms itself only while ws is non-null, and
     *  a copy surviving into the NEXT socket would fork a second chain — or run
     *  its stale-silence check against the new socket and kill it. HandlerThread
     *  only. */
    private void dropSocket() {
      WebSocket socket = ws;
      ws = null;
      wsOpen = false;
      handler.removeCallbacks(wsKeepaliveRunnable);
      if (socket != null) socket.close(1000, "reconnect");
    }

    /** Socket down: slow the poll to the disconnected cadence and arm a
     *  reconnect on the §0 backoff ladder (1/2/5/10 s, capped at 30 s). */
    private void enterDegraded() {
      if (stopped || cancelled) return;
      handler.removeCallbacks(pollRunnable);
      handler.postDelayed(pollRunnable, POLL_MS_DISCONNECTED);
      handler.removeCallbacks(wsReconnectRunnable);
      int step = wsReconnectStep;
      if (step >= WS_RECONNECT_MS.length) step = WS_RECONNECT_MS.length - 1;
      handler.postDelayed(wsReconnectRunnable, WS_RECONNECT_MS[step]);
      if (wsReconnectStep < WS_RECONNECT_MS.length - 1) wsReconnectStep++;
    }

    final Runnable wsReconnectRunnable = new Runnable() {
      @Override public void run() {
        if (stopped || cancelled || ws != null) return;
        doConnectWs();
      }
    };

    /** Every WS_KEEPALIVE_MS while a socket exists: stale-check, then ping.
     *  The runnable self-terminates when ws is null — no separate cancel path. */
    final Runnable wsKeepaliveRunnable = new Runnable() {
      @Override public void run() {
        if (stopped || cancelled) return;
        WebSocket socket = ws;
        if (socket == null) return;
        if (SystemClock.elapsedRealtime() - lastWsFrameAt > WS_FRAME_DEAD_MS) {
          // Silent for 35 s despite our pings: the socket is dead — close and
          // enter degraded (backoff re-arm lives there).
          dropSocket();
          enterDegraded();
          return;
        }
        if (wsOpen) socket.send("ping");
        handler.postDelayed(this, WS_KEEPALIVE_MS);
      }
    };

    // --- Notices ------------------------------------------------------------

    /** Clear everything this watcher posted: its child cards, its group
     *  summary, its sign-in notice. */
    private void cancelNotices() {
      NotificationManager nm = getSystemService(NotificationManager.class);
      if (nm == null) return;
      for (NotificationPlanner.Notice n : updates.items()) {
        nm.cancel(NotificationPlanner.childId(key, n.conversationId));
      }
      updates.clear();
      nm.cancel(NotificationPlanner.updatesId(key));
      nm.cancel(NotificationPlanner.signinId(key));
    }

    /**
     * WhatsApp-style grouping, per profile: each conversation gets its OWN
     * child card (id derived from the profile key and the conversation, so a
     * newer event replaces the older one and a tap or swipe acts on that one
     * conversation — and two profiles can never share a card), and one silent
     * group summary collapses them into a single row. Collapsed: the summary
     * row. Expanded: every child, individually tappable and dismissible.
     */
    private void postChild(NotificationPlanner.Notice n) {
      NotificationManager nm = getSystemService(NotificationManager.class);
      if (nm == null || !nm.areNotificationsEnabled()) return;
      NotificationPlanner.Notice evicted = updates.add(n);
      if (evicted != null) {
        nm.cancel(NotificationPlanner.childId(key, evicted.conversationId));
      }
      boolean loud = NotificationPlanner.CHANNEL_NEEDS_YOU.equals(n.channel);
      Notification.Builder b = new Notification.Builder(NotificationService.this, n.channel)
          .setSmallIcon(R.drawable.ic_notify)
          .setLargeIcon(Icon.createWithResource(NotificationService.this, R.mipmap.ic_launcher))
          .setContentTitle(ProfileLabel.title(n.title, profile.label, profileCount()))
          .setContentText(n.body)
          .setStyle(new Notification.BigTextStyle().bigText(n.body))
          .setContentIntent(openAppIntent(key, n.conversationId,
              NotificationPlanner.childId(key, n.conversationId)))
          .setAutoCancel(true)
          .setGroup(NotificationPlanner.group(key))
          .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
          .setCategory(loud ? Notification.CATEGORY_REMINDER : Notification.CATEGORY_STATUS);
      nm.notify(NotificationPlanner.childId(key, n.conversationId), b.build());
    }

    /** The silent group summary: the collapsed row. With nothing left it goes. */
    private void postSummary() {
      NotificationManager nm = getSystemService(NotificationManager.class);
      if (nm == null || !nm.areNotificationsEnabled()) return;
      NotificationPlanner.Notice newest = updates.newest();
      if (newest == null) {
        nm.cancel(NotificationPlanner.updatesId(key));
        return;
      }
      Notification.InboxStyle style = new Notification.InboxStyle();
      for (String line : updates.lines()) style.addLine(line);
      style.setSummaryText(updates.title());
      Notification.Builder b = new Notification.Builder(NotificationService.this, newest.channel)
          .setSmallIcon(R.drawable.ic_notify)
          .setContentTitle(ProfileLabel.title(updates.title(), profile.label, profileCount()))
          .setContentText(updates.text())
          .setStyle(style)
          .setContentIntent(openAppIntent(key, newest.conversationId,
              NotificationPlanner.updatesId(key)))
          .setAutoCancel(true)
          .setGroup(NotificationPlanner.group(key))
          .setGroupSummary(true)
          .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN);
      nm.notify(NotificationPlanner.updatesId(key), b.build());
    }

    /** Conversations whose child card is still in the shade — an absent one was
     *  dismissed, so it leaves the aggregate (and the summary shrinks). */
    private java.util.Set<String> activeChildConversations() {
      java.util.Set<String> out = new java.util.HashSet<>();
      NotificationManager nm = getSystemService(NotificationManager.class);
      if (nm == null) return out;
      java.util.Set<Integer> ids = new java.util.HashSet<>();
      for (StatusBarNotification sbn : nm.getActiveNotifications()) ids.add(sbn.getId());
      for (NotificationPlanner.Notice n : updates.items()) {
        if (ids.contains(NotificationPlanner.childId(key, n.conversationId))) {
          out.add(n.conversationId);
        }
      }
      if (out.size() != updates.size()) {
        // Something was dismissed: refresh (or retire) the summary to match.
        updates.retainOnly(out);
        if (updates.isEmpty()) nm.cancel(NotificationPlanner.updatesId(key));
        else postSummary();
      }
      return out;
    }
  }

  // --- Shared plumbing ----------------------------------------------------------

  /**
   * The activity-launch intent a notification tap fires. With a conversation
   * id the tap opens that conversation (the PWA's ?c= deep link, read by the
   * app's boot code); without one it opens the app wherever it was. The
   * intent carries the profile id beside the conversation id (contract 13.8),
   * and the request code IS the notification id: Intent.filterEquals ignores
   * extras, so one shared request code would let every conversation's — and
   * every profile's — PendingIntent collapse into whichever was posted last.
   */
  private PendingIntent openAppIntent(String profileKey, String conversationId, int requestCode) {
    Intent intent = new Intent(this, MainActivity.class);
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
    if (profileKey != null && !profileKey.isEmpty()) {
      intent.putExtra(ProfileStore.EXTRA_PROFILE_ID, profileKey);
    }
    if (conversationId != null && !conversationId.isEmpty()) {
      intent.putExtra(MainActivity.EXTRA_CONVERSATION_ID, conversationId);
    }
    return PendingIntent.getActivity(this, requestCode, intent,
        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
  }

  private Notification buildServiceNotification() {
    Notification.Builder b = new Notification.Builder(this, CHANNEL_CONNECTION)
        .setSmallIcon(R.drawable.ic_notify)
        .setContentTitle(getString(R.string.service_notification_title))
        .setContentText(getString(R.string.service_notification_text))
        .setContentIntent(openAppIntent(null, null, SERVICE_NOTIFICATION_ID))
        .setOngoing(true)
        .setShowWhen(false);
    if (Build.VERSION.SDK_INT >= 31) {
      // Show the foreground notification immediately instead of the default
      // 10 s deferral — this service IS the connection.
      b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
    }
    return b.build();
  }

  /** Number of stored profiles — ProfileLabel's prefix switch (contract 13.8:
   *  the label shows only when more than one profile exists). */
  private int profileCount() {
    return ProfileStore.decode(
        getSharedPreferences(ProfileStore.PREFS, MODE_PRIVATE).getAll()).size();
  }

  static List<NotificationPlanner.Conv> parseConversations(String json) throws Exception {
    JSONObject root = new JSONObject(json);
    JSONArray arr = root.optJSONArray("conversations");
    List<NotificationPlanner.Conv> out = new ArrayList<>();
    if (arr == null) return out;
    for (int i = 0; i < arr.length(); i++) {
      JSONObject o = arr.optJSONObject(i);
      if (o == null) continue;
      String id = str(o, "conversation_id");
      if (id.isEmpty()) continue;
      out.add(new NotificationPlanner.Conv(
          id,
          str(o, "state"),
          o.optInt("pending_input_count", 0),
          str(o, "title"),
          str(o, "request_text"),
          str(o, "result_summary"),
          str(o, "next_action"),
          str(o, "viewed_at"),
          str(o, "answer_landed_at")));
    }
    return out;
  }

  private static String str(JSONObject o, String key) {
    if (o.isNull(key)) return "";
    String v = o.optString(key, "");
    return v == null || "null".equals(v) ? "" : v;
  }

  private String httpGet(String url, String token) throws IOException, Unauthorized {
    HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
    try {
      conn.setConnectTimeout(10_000);
      conn.setReadTimeout(15_000);
      conn.setRequestProperty("Authorization", "Bearer " + token);
      conn.setRequestProperty("Accept", "application/json");
      conn.setRequestProperty("User-Agent", "VoiceInboxAndroid/1.1.0");
      int code = conn.getResponseCode();
      if (code == 401) throw new Unauthorized();
      if (code != 200) return null;
      try (InputStream in = conn.getInputStream()) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        return out.toString("UTF-8");
      }
    } finally {
      conn.disconnect();
    }
  }

  private static final class Unauthorized extends IOException {}

  // --- Notifications ----------------------------------------------------------

  /**
   * Create the three channels if missing. Static so MainActivity can read the
   * connection channel's state (its one-time "hide the always-on notice"
   * offer) without racing the service's own onCreate.
   */
  static void ensureChannels(Context context) {
    NotificationManager nm = context.getSystemService(NotificationManager.class);
    if (nm == null) return;

    NotificationChannel needsYou = new NotificationChannel(
        NotificationPlanner.CHANNEL_NEEDS_YOU, "Needs You", NotificationManager.IMPORTANCE_HIGH);
    needsYou.setDescription("A question is waiting for your answer");
    needsYou.enableVibration(true);
    needsYou.setShowBadge(true);

    NotificationChannel ready = new NotificationChannel(
        NotificationPlanner.CHANNEL_ANSWER_READY, "Answer ready", NotificationManager.IMPORTANCE_HIGH);
    ready.setDescription("An answer has arrived");
    ready.enableVibration(true);
    ready.setShowBadge(true);

    NotificationChannel connection = new NotificationChannel(
        CHANNEL_CONNECTION, "Background connection", NotificationManager.IMPORTANCE_MIN);
    connection.setDescription("Keeps notifications arriving promptly");
    connection.setShowBadge(false);
    connection.setSound(null, null);
    connection.enableVibration(false);

    nm.createNotificationChannel(needsYou);
    nm.createNotificationChannel(ready);
    nm.createNotificationChannel(connection);
  }

  /** One "sign in again" notice per signed-out episode, per profile — quiet
   *  would hide it, so it rides the loud channel but posts only once (the
   *  watcher that clears the session is stopped right before this fires). */
  private void postSignInNotice(String profileKey, String label) {
    NotificationManager nm = getSystemService(NotificationManager.class);
    if (nm == null || !nm.areNotificationsEnabled()) return;
    Notification n = new Notification.Builder(this, NotificationPlanner.CHANNEL_NEEDS_YOU)
        .setSmallIcon(R.drawable.ic_notify)
        .setContentTitle(ProfileLabel.title(getString(R.string.signin_notification_title),
            label, profileCount()))
        .setContentText(getString(R.string.signin_notification_text))
        .setStyle(new Notification.BigTextStyle().bigText(getString(R.string.signin_notification_text)))
        .setContentIntent(openAppIntent(profileKey, null, NotificationPlanner.signinId(profileKey)))
        .setAutoCancel(true)
        .setGroup(NotificationPlanner.group(profileKey))
        .build();
    nm.notify(NotificationPlanner.signinId(profileKey), n);
  }
}
