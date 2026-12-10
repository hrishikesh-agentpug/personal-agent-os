package com.personalagentos.voiceinbox;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ShortcutInfo;
import android.content.pm.ShortcutManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebBackForwardList;
import android.webkit.WebHistoryItem;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.RenderProcessGoneDetail;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The wrapper's UI: the voice-inbox PWA in a WebView, unchanged — the same
 * screens the browser app serves, with the app's own history-based back
 * button, mic recording, file pickers and attachment downloads wired to the
 * Android side.
 *
 * The wrapper's one behavioural difference is the notification path: this app
 * posts its own notifications (see NotificationService) instead of going
 * through the browser channel, so Android's website-notification screening
 * (the "possible spam" card) never applies. The WebView itself never posts
 * notifications: the Notification API is absent in a WebView, and the page's
 * own notification code is inert here.
 *
 * Since the cloud gateway (WP-15, contract 13) the app is a multi-profile
 * shell: profiles come from the gateway directory (adopted once from the
 * legacy single-origin install), sign-in is a browser hand-off through the
 * gateway (PKCE-bound code returned over an app link), sessions are owned
 * natively — one per profile — and handed to the page only through the
 * origin-bound nativeSession() bridge. Each profile loads its own origin,
 * direct or relay (HealthProbe + PathChooser). The WebView never loads
 * Google or the gateway.
 */
public class MainActivity extends Activity {

  private static final String TAG = "VoiceInbox";

  /** SharedPreferences file (private to the app; also read by NativeBridge,
   *  WebPermissionPolicy and NotificationService). The legacy session_token
   *  key is ProfileStore.LEGACY_TOKEN_KEY, read once for adoption (contract
   *  13.3) — no longer written by anyone. */
  static final String PREFS = "voice-inbox-native";

  /** A hand-off verifier older than this is refused — a stale browser round
   *  trip never redeems. */
  private static final long HANDOFF_MAX_AGE_MS = 15 * 60 * 1000L;
  /** Cold-start directory refresh cadence (contract 13: older than 24 h). */
  private static final long DIR_REFRESH_MIN_MS = 24 * 60 * 60 * 1000L;
  /** The backup-connection strip colour (amber, contract 13.5). */
  private static final String BACKUP_STRIP_COLOR = "#FFC107";

  /** Intent extra carrying the conversation a notification tap should open
   *  (set by NotificationService's per-conversation tap intents). */
  public static final String EXTRA_CONVERSATION_ID = "conversation_id";

  private static final int REQ_FILE = 1;
  private static final int REQ_AUDIO = 2;
  private static final int REQ_NOTIF = 3;
  private static final long TOKEN_SYNC_MIN_MS = 1500;
  private static final long NOTIF_NAG_MIN_MS = 24 * 60 * 60 * 1000L;

  /** Build inputs (contract 13.1, injected by build.ps1's required
   *  -GatewayUrl and optional -LegacyInboxUrl; no deployment value in code):
   *  the gateway origin sign-in hands off through, and the legacy
   *  single-origin home an upgrade adopts from (empty on fresh installs). */
  private String gatewayUrl = "";
  private String gatewayHost = "";
  private String legacyInboxUrl = "";

  /** Last published shortcut set (keys + labels); an unchanged set is not republished. */
  private String lastShortcutSignature = null;

  /** The profile store, refreshed by every persistProfiles call. */
  private List<Profile> profiles = new ArrayList<Profile>();
  private String currentKey = "";
  private volatile long lastProfileSwitchMs;
  /** The current profile's chosen path: PathChooser DIRECT/RELAY, or ""
   *  while unknown (resume re-probes it, correction C-5). */
  private String currentPath = "";
  /** The path applyPath last showed, so the backup toast fires only when
   *  ENTERING relay. */
  private String lastShownPath = "";

  /** Auto-return to the direct path (operator decision 2026-12-01; amends
   *  contract 13.5 correction C-5 — see ReturnPolicy). UI thread only. */
  private final ReturnPolicy returnPolicy = new ReturnPolicy();
  private final Handler returnHandler = new Handler(Looper.getMainLooper());
  /** True between onResume and onStop: a return reloads the page, so it is
   *  never attempted while the screen is away. */
  private boolean resumed = false;
  /** Set by askSwitchSafety, read by applyPath: the "back on Tailscale" toast
   *  fires only for a return, never for a cold-start choice. */
  private boolean returnToastPending = false;
  /** Blocking gateway/machine calls (redeem, probes, directory): one
   *  background thread; results come back on the UI thread. */
  private final ExecutorService io = Executors.newSingleThreadExecutor();

  /** The origin of the WebView's last committed page, with any fragment or
   *  query stripped (recheck F4: the PWA deep-links by #c= fragments and
   *  normalizeOrigin refuses one — the binding must see scheme://host[:port]
   *  only). Set from the real URL in onPageStarted, refreshed in
   *  onPageFinished; read from the JS-bridge thread (contract 13.6). */
  private volatile String loadedOrigin = "";

  private FrameLayout container;
  private WebView web;
  private View backupStrip;
  private View unreachableView;
  /** Conversation to hand the NEXT page load (notification tap or profile
   *  switch): openCurrent appends it as the #c= fragment. */
  private String pendingConversationId = null;

  private ValueCallback<Uri[]> fileCallback;
  private PermissionRequest audioRequest;
  /** The WebPermissionPolicy key of the request currently held for the
   *  RECORD_AUDIO dialog; persisted on the grant/deny result (1.4.5). */
  private String pendingWebPermKey = null;
  private long lastTokenSync = 0;
  private boolean batteryAskPending = false;
  /** Set while the channel-settings screen is open, so returning to the app
   *  can confirm the always-on notice is really off. */
  private boolean hideNoticePending = false;

  /** One-time dictation bubble setup card — shown once per cold start, and again
   *  after each settings-screen return while prerequisites are still missing. */
  private boolean setupCardShown = false;

  /** Set true when a jump button opens a settings screen; cleared in onResume
   *  so the card MAY re-show with the remaining item(s) after the operator returns. */
  private boolean setupCardReturnPending = false;

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    gatewayUrl = getString(R.string.gateway_url);
    legacyInboxUrl = getString(R.string.legacy_inbox_url);
    gatewayHost = GatewayHandoff.gatewayHost(gatewayUrl);
    pendingConversationId =
        getIntent() == null ? null : getIntent().getStringExtra(EXTRA_CONVERSATION_ID);

    container = new FrameLayout(this);
    web = buildWebView();
    container.addView(web, new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    // The backup-connection marker (contract 13.5): a 4 dp amber strip over
    // the top edge, visible only while the current path is the relay.
    backupStrip = new View(this);
    backupStrip.setBackgroundColor(Color.parseColor(BACKUP_STRIP_COLOR));
    backupStrip.setVisibility(View.GONE);
    container.addView(backupStrip, new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, dp(4), Gravity.TOP));
    setContentView(container);

    // Adopt (or read) the profile store and persist it (contracts 13.3/13.4).
    adoptProfiles();

    // A launcher profile shortcut (cold start): make that profile current
    // BEFORE the first page load so the wrong profile's page never loads.
    // A profile without a session loads normally, then starts its sign-in.
    Profile shortcutSignIn = null;
    // Skipped on a Recents relaunch: a task relaunched from history replays
    // its base intent, which would override a profile the user switched to
    // since.
    if (savedInstanceState == null && getIntent() != null
        && (getIntent().getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0
        && ProfileStore.ACTION_OPEN_PROFILE.equals(getIntent().getAction())) {
      Profile sp = shortcutProfileOrToast(getIntent());
      if (sp != null && sp.hasSession()) {
        persistProfiles(new ProfileOp() {
          @Override
          public List<Profile> apply(List<Profile> fresh) {
            return fresh;
          }
        }, sp.key());
      } else if (sp != null) {
        shortcutSignIn = sp;
      }
    }

    // A hand-off return lands here straight from the browser (contract 7).
    Uri data = getIntent() == null ? null : getIntent().getData();
    String code = data == null ? null : GatewayHandoff.handoffCode(data.toString(), gatewayHost);
    if (code != null) {
      completeHandoff(code);
    } else if (profiles.isEmpty()) {
      // Nothing stored at all: start the sign-in hand-off in the browser.
      startGatewaySignIn(null, null);
    } else {
      openCurrent();
      if (shortcutSignIn != null) chooseProfile(shortcutSignIn);
    }

    NotificationService.start(this);
    maybeAskForPermissions();
    maybeRefreshDirectory();
  }

  private WebView buildWebView() {
    WebView v = new WebView(this);
    WebSettings s = v.getSettings();
    s.setJavaScriptEnabled(true);
    s.setDomStorageEnabled(true);
    s.setDatabaseEnabled(true);
    // window.open / target=_blank must reach onCreateWindow so it can be
    // handed to the system browser; without this the call is silently dropped.
    s.setSupportMultipleWindows(true);
    // Chrome parity: honour the page's viewport meta and ignore the system
    // font scale (the app's layout is designed at 1.0 text zoom, exactly as
    // it renders in Chrome today).
    s.setUseWideViewPort(true);
    s.setLoadWithOverviewMode(false);
    s.setTextZoom(100);
    s.setSupportZoom(false);
    s.setBuiltInZoomControls(false);
    s.setDisplayZoomControls(false);
    s.setAllowFileAccess(false);
    s.setAllowContentAccess(true);
    s.setGeolocationEnabled(false);
    s.setMediaPlaybackRequiresUserGesture(true);
    s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
    // A marker the home server's request log can see; harmless to the app.
    s.setUserAgentString(s.getUserAgentString() + " VoiceInboxApp/" + BuildConfig.VERSION_NAME);
    CookieManager.getInstance().setAcceptCookie(true);
    CookieManager.getInstance().setAcceptThirdPartyCookies(v, false);
    v.addJavascriptInterface(new NativeBridge(this), "VoiceInboxNative");
    v.setWebViewClient(new AppWebViewClient());
    v.setWebChromeClient(new AppChromeClient());
    v.setDownloadListener(new android.webkit.DownloadListener() {
      @Override
      public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                  String mimeType, long contentLength) {
        // The app downloads answer attachments as blob: URLs; its own click
        // shim (injected below) handles those and prevents this listener from
        // ever seeing them. Anything that reaches here is a real http(s)
        // download — hand it to the system browser, which owns the download UI.
        if (url != null && url.startsWith("blob:")) return;
        openExternal(Uri.parse(url));
      }
    });
    // The first load happens in openCurrent(), once the current profile's
    // path is chosen — never here.
    return v;
  }

  /**
   * The url a page load should open: the origin with a #c=<id> fragment when
   * a conversation is named. A fragment (not a query) keeps the navigation
   * request byte-equal to the cached shell's url, so the service worker still
   * serves it offline; the page's boot code reads the fragment and opens that
   * conversation. A null/empty id returns the origin unchanged.
   */
  private static String deepLinkUrl(String conversationId, String homeUrl) {
    if (conversationId == null || conversationId.isEmpty()) return homeUrl;
    String base = homeUrl.endsWith("/") ? homeUrl : homeUrl + "/";
    return base + "#c=" + Uri.encode(conversationId);
  }

  /**
   * The URL's origin with any fragment or query stripped (recheck F4: deep
   * links are #c= fragments and normalizeOrigin refuses a fragment/query —
   * origin binding must see scheme://host[:port] only).
   */
  private static String originOf(String url) {
    if (url == null) return "";
    int cut = url.indexOf('#');
    int q = url.indexOf('?');
    if (q >= 0 && (cut < 0 || q < cut)) cut = q;
    return cut >= 0 ? url.substring(0, cut) : url;
  }

  // --- Profile store ----------------------------------------------------------

  private SharedPreferences prefs() {
    return getSharedPreferences(PREFS, MODE_PRIVATE);
  }

  private Profile currentProfile() {
    return ProfileStore.find(profiles, currentKey);
  }

  /** The store operation persistProfiles applies to the FRESHLY read list. */
  private interface ProfileOp {
    List<Profile> apply(List<Profile> fresh);
  }

  /**
   * Contract 13.6a — ONE writer at a time: inside ProfileStore.LOCK, re-read
   * prefs, decode, apply ONLY this operation's change(s) to the fresh list,
   * then remove every profile key and write encode(result) — plus KEY_CURRENT
   * when newCurrentKey is non-null — in ONE SharedPreferences.Editor apply().
   * The in-memory list refreshes from the result; a cached list is never
   * persisted as is (the notification service writes the same keys). When
   * newCurrentKey is null the current and dictation pointers are carried
   * across a legacy-to-directory key change (ProfileStore.carryKey).
   */
  private List<Profile> persistProfiles(final ProfileOp op, final String newCurrentKey) {
    final List<Profile> result;
    synchronized (ProfileStore.LOCK) {
      SharedPreferences p = prefs();
      Map<String, ?> all = p.getAll();
      List<Profile> before = ProfileStore.decode(all);
      result = op.apply(ProfileStore.decode(all));
      SharedPreferences.Editor e = p.edit();
      for (String k : ProfileStore.profileKeysToClear(all)) e.remove(k);
      for (Map.Entry<String, String> en : ProfileStore.encode(result).entrySet()) {
        e.putString(en.getKey(), en.getValue());
      }
      String carried = null;
      if (newCurrentKey != null) {
        e.putString(ProfileStore.KEY_CURRENT, newCurrentKey);
      } else {
        carried = ProfileStore.carryKey(currentKey, before, result);
        if (carried != null && !carried.equals(currentKey)) {
          e.putString(ProfileStore.KEY_CURRENT, carried);
        } else {
          carried = null;
        }
        Object dictRaw = all.get(ProfileStore.KEY_DICTATION);
        if (dictRaw instanceof String) {
          String dict = (String) dictRaw;
          String carriedDict = ProfileStore.carryKey(dict, before, result);
          if (carriedDict != null && !carriedDict.equals(dict)) {
            e.putString(ProfileStore.KEY_DICTATION, carriedDict);
          }
        }
      }
      e.apply();
      profiles = result;
      if (newCurrentKey != null) currentKey = newCurrentKey;
      else if (carried != null) currentKey = carried;
    }
    // Outside the store lock: ShortcutManager is thread-safe and the publish
    // must not extend the lock hold.
    publishShortcuts();
    return result;
  }

  /** One launcher shortcut per stored profile (none for a single profile).
   *  ShortcutManager is thread-safe; failures never break a profile write. */
  private void publishShortcuts() {
    try {
      ShortcutManager sm = getSystemService(ShortcutManager.class);
      if (sm == null) return;
      List<String[]> e = ProfileStore.shortcutEntries(
          new ArrayList<Profile>(profiles), Math.min(4, sm.getMaxShortcutCountPerActivity()));
      StringBuilder sig = new StringBuilder();
      for (String[] en : e) sig.append(en[0]).append((char) 1).append(en[1]).append((char) 2);
      String signature = sig.toString();
      if (signature.equals(lastShortcutSignature)) return;
      if (e.isEmpty()) {
        sm.removeAllDynamicShortcuts();
        lastShortcutSignature = signature;
        return;
      }
      List<ShortcutInfo> list = new ArrayList<ShortcutInfo>();
      for (String[] en : e) {
        Intent open = new Intent(this, MainActivity.class)
            .setAction(ProfileStore.ACTION_OPEN_PROFILE)
            .putExtra(ProfileStore.EXTRA_PROFILE_ID, en[0])
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        list.add(new ShortcutInfo.Builder(this, "profile:" + en[0])
            .setShortLabel(en[1])
            .setLongLabel(en[1])
            .setIcon(Icon.createWithResource(this, R.mipmap.ic_launcher))
            .setIntent(open)
            .build());
      }
      sm.setDynamicShortcuts(list);
      lastShortcutSignature = signature;
    } catch (Exception ex) {
      Log.w(TAG, "publishShortcuts failed", ex);
    }
  }

  /** A launcher profile shortcut tapped while the app is running (or via
   *  onNewIntent). True when the intent was one and has been handled. */
  private boolean handleOpenProfileIntent(Intent intent) {
    if (intent == null || !ProfileStore.ACTION_OPEN_PROFILE.equals(intent.getAction())) {
      return false;
    }
    Profile p = shortcutProfileOrToast(intent);
    if (p == null) return true;
    if (p.key().equals(currentKey)) return true;
    chooseProfile(p);
    return true;
  }

  /** The profile a shortcut intent names, or null after toasting that the
   *  profile is gone (shared by the cold-start and running-app paths). */
  private Profile shortcutProfileOrToast(Intent intent) {
    Profile p = ProfileStore.find(profiles, intent.getStringExtra(ProfileStore.EXTRA_PROFILE_ID));
    if (p == null) {
      Toast.makeText(this, getString(R.string.profile_shortcut_missing), Toast.LENGTH_LONG).show();
    }
    return p;
  }

  /** Read the store, adopting the legacy token once when no profiles exist
   *  (contract 13.4), and persist the result. */
  private void adoptProfiles() {
    persistProfiles(new ProfileOp() {
      @Override
      public List<Profile> apply(List<Profile> fresh) {
        if (!fresh.isEmpty()) return fresh;
        return ProfileStore.adoptLegacy(prefs().getAll(), legacyInboxUrl);
      }
    }, null);
    currentKey = ProfileStore.currentKey(prefs().getAll(), profiles);
  }

  // --- Path choice + page loading ---------------------------------------------

  /**
   * Cold-start path choice for the current profile (contract 13.5): direct
   * when healthy, else relay, else the unreachable screen. Probes run on the
   * io thread; the result is applied on the UI thread.
   */
  private void openCurrent() {
    final Profile p = currentProfile();
    if (p == null) return;
    setUnreachable(false);
    final String convId = pendingConversationId;
    pendingConversationId = null;
    io.execute(new Runnable() {
      @Override
      public void run() {
        final String path = choosePathBlocking(p);
        runOnUiThread(new Runnable() {
          @Override
          public void run() {
            applyPath(p, path, convId);
          }
        });
      }
    });
  }

  /** Contract 13.5 cold-start choice, blocking (io thread only): direct wins
   *  when healthy, relay is the fallback, none when both are down. */
  private static String choosePathBlocking(Profile p) {
    boolean directOk = !p.directOrigin.isEmpty()
        && HealthProbe.probe(p.directOrigin, PathChooser.DIRECT_TIMEOUT_MS);
    boolean relayOk = p.hasRelay() && !directOk
        && HealthProbe.probe(p.relayOrigin, PathChooser.RELAY_TIMEOUT_MS);
    return PathChooser.choose(directOk, relayOk);
  }

  /** UI thread: store the chosen path as the profile's lastPath, load the
   *  page, drive the backup strip, toast once on ENTERING relay. */
  private void applyPath(final Profile p, final String path, final String convId) {
    if (PathChooser.NONE.equals(path)) {
      showUnreachable();
      return;
    }
    currentPath = path;
    persistProfiles(new ProfileOp() {
      @Override
      public List<Profile> apply(List<Profile> fresh) {
        Profile fp = ProfileStore.find(fresh, currentKey);
        if (fp == null) return fresh;
        return ProfileStore.replace(fresh, fp.withLastPath(path));
      }
    }, null);
    web.loadUrl(deepLinkUrl(convId, p.originFor(path)));
    boolean relay = PathChooser.RELAY.equals(path);
    backupStrip.setVisibility(relay ? View.VISIBLE : View.GONE);
    if (relay && !PathChooser.RELAY.equals(lastShownPath)) {
      Toast.makeText(this, getString(R.string.backup_toast), Toast.LENGTH_SHORT).show();
    }
    // Auto-return (contract 13.5, 2026-12-01): landing on the relay arms the
    // return ticker (the direct probe that just failed counts as the first
    // failure); the direct path — chosen or returned to — disarms it, and a
    // return says so.
    long now = SystemClock.elapsedRealtime();
    returnHandler.removeCallbacks(returnTick);
    if (relay) {
      returnToastPending = false;
      returnPolicy.recordFallback(now);
      armReturn(now);
    } else {
      if (returnToastPending) {
        returnToastPending = false;
        Toast.makeText(this, getString(R.string.direct_back_toast), Toast.LENGTH_SHORT).show();
      }
    }
    lastShownPath = path;
    setUnreachable(false);
  }

  /** The native "unreachable" screen (contract 13.5): title, body and Retry
   *  from the string resources, shown instead of the WebView while no path
   *  answers. */
  private void showUnreachable() {
    currentPath = "";
    if (backupStrip != null) backupStrip.setVisibility(View.GONE);
    if (unreachableView == null) {
      Profile p = currentProfile();
      String host = p == null || p.directOrigin.isEmpty() ? gatewayHost : hostOf(p.directOrigin);
      int pad = dp(24);
      LinearLayout box = new LinearLayout(this);
      box.setOrientation(LinearLayout.VERTICAL);
      box.setGravity(Gravity.CENTER);
      box.setPadding(pad, pad, pad, pad);
      TextView title = new TextView(this);
      title.setText(getString(R.string.unreachable_title, host));
      title.setTextSize(18);
      title.setGravity(Gravity.CENTER);
      TextView body = new TextView(this);
      body.setText(R.string.unreachable_body);
      body.setTextSize(15);
      body.setGravity(Gravity.CENTER);
      Button retry = new Button(this);
      retry.setText(R.string.unreachable_retry);
      retry.setOnClickListener(new View.OnClickListener() {
        @Override
        public void onClick(View v) {
          openCurrent();
        }
      });
      box.addView(title, new LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
      box.addView(body, new LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
      LinearLayout.LayoutParams retryLp = new LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
      retryLp.gravity = Gravity.CENTER_HORIZONTAL;
      box.addView(retry, retryLp);
      unreachableView = box;
      container.addView(unreachableView, new FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    } else {
      unreachableView.setVisibility(View.VISIBLE);
    }
  }

  /** Hide the unreachable screen (a path answered, or a new choice started). */
  private void setUnreachable(boolean show) {
    if (show) {
      showUnreachable();
    } else if (unreachableView != null) {
      unreachableView.setVisibility(View.GONE);
    }
  }

  private int dp(int v) {
    return Math.round(v * getResources().getDisplayMetrics().density);
  }

  private static String hostOf(String origin) {
    if (origin == null || origin.isEmpty()) return "";
    try {
      String h = Uri.parse(origin).getHost();
      return h == null ? "" : h.toLowerCase(Locale.ROOT);
    } catch (Exception e) {
      return "";
    }
  }

  // --- WebView client ---------------------------------------------------------

  private final class AppWebViewClient extends WebViewClient {
    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
      Uri u = request == null ? null : request.getUrl();
      if (u == null) return false;
      String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase();
      if (("https".equals(scheme) || "http".equals(scheme)) && isCurrentProfileHost(u.getHost())) {
        return false; // the CURRENT profile's own origin — keep it in the WebView
      }
      openExternal(u); // everything else belongs to the system (browser, dialer, mail)
      return true;
    }

    @Override
    public void onPageStarted(WebView view, String url, Bitmap favicon) {
      // Origin binding (contract 13.6): track the page actually loading —
      // fragment/query stripped (F4) so a hash deep link still binds.
      loadedOrigin = originOf(url);
      // A navigation orphans the old document's resolvers: drop its pending
      // tickets so a stale reply is never delivered into the new page.
      pendingSessionTickets.clear();
      super.onPageStarted(view, url, favicon);
    }

    @Override
    public void onPageFinished(WebView view, String url) {
      loadedOrigin = originOf(url);
      injectDownloadShim(view);
      injectMicShim(view);
      injectSessionShim(view);
      injectReturnShim(view);
      syncSessionToken();
    }

    @Override
    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
      // The renderer died (out of memory, crash). This WebView instance is
      // unusable; rebuild it so the app recovers instead of showing a blank
      // page until the next launch.
      Log.w(TAG, "WebView renderer gone — rebuilding");
      if (view != null) {
        ViewGroup parent = (ViewGroup) view.getParent();
        if (parent != null) parent.removeView(view);
        view.destroy();
      }
      if (container != null) {
        web = buildWebView();
        container.addView(web, 0, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
      }
      return true; // handled — never let the default (crash the app) run
    }
  }

  /** Whether <host> is the CURRENT profile's direct or relay host — the only
   *  origins kept inside the WebView; everything else goes to the system. */
  private boolean isCurrentProfileHost(String host) {
    Profile p = currentProfile();
    if (p == null || host == null) return false;
    String h = host.toLowerCase(Locale.ROOT);
    return h.equals(hostOf(p.directOrigin)) || h.equals(hostOf(p.relayOrigin));
  }

  private final class AppChromeClient extends WebChromeClient {
    @Override
    public void onPermissionRequest(final PermissionRequest request) {
      boolean wantsAudio = false;
      for (String resource : request.getResources()) {
        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) wantsAudio = true;
      }
      if (!wantsAudio) { request.deny(); return; }
      // Persistence (1.4.5): an origin|resource the operator already answered
      // is granted or denied again silently — cold starts never re-prompt.
      String key = webPermKey(request);
      int stored = WebPermissionPolicy.decide(readWebPerm(key));
      if (stored == WebPermissionPolicy.ALLOW
          && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
        request.grant(request.getResources());
        return;
      }
      if (stored == WebPermissionPolicy.REFUSE) {
        request.deny();
        return;
      }
      if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
        storeWebPerm(key, true);
        request.grant(request.getResources());
        return;
      }
      // Hold the page's request while the system permission dialog resolves;
      // granting in onRequestPermissionsResult keeps the recording tap alive.
      pendingWebPermKey = key;
      audioRequest = request;
      requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, REQ_AUDIO);
    }

    @Override
    public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                     FileChooserParams params) {
      if (fileCallback != null) fileCallback.onReceiveValue(null);
      fileCallback = callback;
      Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
      intent.addCategory(Intent.CATEGORY_OPENABLE);
      // The page's accept list may hold MIME types (image/*) or bare
      // extensions (.pdf) — the app validates the chosen file itself, so the
      // picker only needs a sensible filter, never a strict one.
      String[] accept = params.getAcceptTypes();
      String type = "*/*";
      java.util.ArrayList<String> mimes = new java.util.ArrayList<>();
      if (accept != null) {
        for (String a : accept) {
          if (a == null) continue;
          for (String part : a.split(",")) {
            String p = part.trim();
            if (p.contains("/")) mimes.add(p);
          }
        }
      }
      if (!mimes.isEmpty()) {
        type = mimes.size() == 1 ? mimes.get(0) : "*/*";
        if (mimes.size() > 1) intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
      }
      intent.setType(type);
      intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE,
          params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
      try {
        startActivityForResult(Intent.createChooser(intent, "Choose file"), REQ_FILE);
      } catch (ActivityNotFoundException e) {
        fileCallback = null;
        return false;
      }
      return true;
    }

    @Override
    public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture,
                                  Message resultMsg) {
      // The page asked for a new window (target=_blank / window.open). Pull
      // the URL out with a throwaway WebView and hand it to the system
      // browser: external links belong outside (the WebView never loads
      // Google or the gateway).
      WebView probe = new WebView(MainActivity.this);
      probe.setWebViewClient(new WebViewClient() {
        @Override
        public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
          Uri u = request == null ? null : request.getUrl();
          if (u != null) openExternal(u);
          v.destroy();
          return true;
        }
      });
      WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
      transport.setWebView(probe);
      resultMsg.sendToTarget();
      return true;
    }

    @Override
    public boolean onConsoleMessage(ConsoleMessage message) {
      Log.d(TAG, "console: " + message.message() + " @" + message.lineNumber());
      return true;
    }
  }

  // --- External links ---------------------------------------------------------

  private void openExternal(Uri uri) {
    if (uri == null) return;
    try {
      startActivity(new Intent(Intent.ACTION_VIEW, uri));
    } catch (ActivityNotFoundException e) {
      Toast.makeText(this, "No app can open that link.", Toast.LENGTH_SHORT).show();
    }
  }

  // --- Gateway sign-in hand-off (contract 7) ----------------------------------

  /**
   * Start the sign-in hand-off: open the SYSTEM browser (ACTION_VIEW, no
   * Custom Tabs — C-7) on the gateway's /start URL with our PKCE challenge.
   * The return comes back as an app link carrying the code (completeHandoff).
   */
  private void startGatewaySignIn(String destOrNull, String hintOrNull) {
    try {
      String verifier = GatewayHandoff.newVerifier(new SecureRandom());
      prefs().edit()
          .putString(ProfileStore.KEY_HANDOFF_VERIFIER, verifier)
          .putLong(ProfileStore.KEY_HANDOFF_CREATED_MS, System.currentTimeMillis())
          .apply();
      openExternal(Uri.parse(GatewayHandoff.startUrl(
          gatewayUrl, destOrNull, GatewayHandoff.challengeOf(verifier), hintOrNull)));
    } catch (Exception e) {
      Log.w(TAG, "gateway sign-in start failed", e);
      Toast.makeText(this, getString(R.string.signin_failed), Toast.LENGTH_LONG).show();
    }
  }

  /**
   * The browser came back with the code (from onCreate or onNewIntent):
   * redeem it with the held verifier, merge the directory, and — when the
   * hand-off names one destination — redeem its pass natively. All network
   * work on the io thread; every UI action back on the main thread. A refusal
   * at any step is Toast signin_failed and leaves the store as it was, apart
   * from the kept directory merge (SPEC contract 16 "Pass refused" row).
   */
  private void completeHandoff(final String code) {
    final SharedPreferences p = prefs();
    final String verifier = p.getString(ProfileStore.KEY_HANDOFF_VERIFIER, null);
    final long created = p.getLong(ProfileStore.KEY_HANDOFF_CREATED_MS, 0);
    if (verifier == null || verifier.isEmpty()
        || System.currentTimeMillis() - created > HANDOFF_MAX_AGE_MS) {
      Toast.makeText(this, getString(R.string.signin_failed), Toast.LENGTH_LONG).show();
      return;
    }
    io.execute(new Runnable() {
      @Override
      public void run() {
        GatewayClient.Handoff h;
        try {
          h = GatewayClient.redeemHandoff(gatewayUrl, code, verifier);
        } catch (Exception e) {
          Log.w(TAG, "handoff redeem failed", e);
          h = null;
        }
        if (h == null) {
          runOnUiThread(new Runnable() {
            @Override
            public void run() {
              Toast.makeText(MainActivity.this, getString(R.string.signin_failed),
                  Toast.LENGTH_LONG).show();
            }
          });
          return;
        }
        // Merge the directory over the FRESH store (contract 13.6a), keep the
        // dir token, and clear the spent verifier — one prefs edit for the
        // hand-off keys (profile keys went through persistProfiles above).
        final List<DirectoryEntry> directory = h.directory;
        persistProfiles(new ProfileOp() {
          @Override
          public List<Profile> apply(List<Profile> fresh) {
            return ProfileStore.mergeDirectory(fresh, directory);
          }
        }, null);
        p.edit()
            .putString(ProfileStore.KEY_DIR_TOKEN, h.dirToken == null ? "" : h.dirToken)
            .putLong(ProfileStore.KEY_DIR_REFRESHED_MS, System.currentTimeMillis())
            .remove(ProfileStore.KEY_HANDOFF_VERIFIER)
            .remove(ProfileStore.KEY_HANDOFF_CREATED_MS)
            .apply();

        if (h.pass == null) {
          // Several destinations: the switcher picks one (its choice starts a
          // fresh hand-off — the pass only rides a dest-named round trip).
          runOnUiThread(new Runnable() {
            @Override
            public void run() {
              NotificationService.tokenChanged(MainActivity.this);
              openProfileSwitcher();
            }
          });
          return;
        }

        // One destination: choose its path and redeem the pass at that
        // origin. A refusal keeps the merged directory and leaves the profile
        // without a session (contract 16 "Pass refused").
        Profile dest = ProfileStore.find(profiles, h.dest);
        if (dest == null) {
          Log.w(TAG, "handoff pass arrived without its destination profile");
          runOnUiThread(new Runnable() {
            @Override
            public void run() {
              NotificationService.tokenChanged(MainActivity.this);
              Toast.makeText(MainActivity.this, getString(R.string.signin_failed),
                  Toast.LENGTH_LONG).show();
              openCurrent();
            }
          });
          return;
        }
        String path = choosePathBlocking(dest);
        String[] session = null;
        try {
          session = GatewayClient.redeemPass(dest.originFor(path), h.pass);
        } catch (Exception e) {
          Log.w(TAG, "pass redeem failed", e);
        }
        final String token = session == null ? null : session[0];
        final String tenant = session == null ? "" : session[1];
        final String destKey = dest.key();
        persistProfiles(new ProfileOp() {
          @Override
          public List<Profile> apply(List<Profile> fresh) {
            if (token == null) return fresh;
            Profile fp = ProfileStore.find(fresh, destKey);
            if (fp == null) return fresh;
            return ProfileStore.replace(fresh, fp.withSession(token, tenant));
          }
        }, token == null ? null : destKey);
        runOnUiThread(new Runnable() {
          @Override
          public void run() {
            NotificationService.tokenChanged(MainActivity.this);
            if (token == null) {
              Toast.makeText(MainActivity.this, getString(R.string.signin_failed),
                  Toast.LENGTH_LONG).show();
            }
            openCurrent();
          }
        });
      }
    });
  }

  /**
   * Cold-start directory refresh (contract 13): a stored dir token older than
   * 24 h is fetched once on the io thread; a merge result is persisted, a
   * refusal (401) keeps the cache — sign-in refreshes on the next hand-off.
   */
  private void maybeRefreshDirectory() {
    final SharedPreferences p = prefs();
    final String dirToken = p.getString(ProfileStore.KEY_DIR_TOKEN, "");
    if (dirToken.isEmpty()) return;
    if (System.currentTimeMillis() - p.getLong(ProfileStore.KEY_DIR_REFRESHED_MS, 0)
        <= DIR_REFRESH_MIN_MS) return;
    io.execute(new Runnable() {
      @Override
      public void run() {
        List<DirectoryEntry> dir;
        try {
          dir = GatewayClient.fetchDirectory(gatewayUrl, dirToken);
        } catch (Exception e) {
          Log.w(TAG, "directory refresh failed", e);
          dir = null;
        }
        if (dir == null) return; // keep the cache
        final List<DirectoryEntry> directory = dir;
        persistProfiles(new ProfileOp() {
          @Override
          public List<Profile> apply(List<Profile> fresh) {
            return ProfileStore.mergeDirectory(fresh, directory);
          }
        }, null);
        p.edit().putLong(ProfileStore.KEY_DIR_REFRESHED_MS, System.currentTimeMillis()).apply();
      }
    });
  }

  // --- Profile switcher -------------------------------------------------------

  /**
   * The native profile switcher (contract 13.7): the profile list (the
   * current one checked; an adopted profile without a label shows its origin
   * host), then — only when more than one profile exists — the dictation
   * target row, and the add-account row. UI thread only.
   */
  void openProfileSwitcher() {
    final List<Profile> snapshot = new ArrayList<Profile>(profiles);
    if (snapshot.isEmpty()) return;
    CharSequence[] labels = new CharSequence[snapshot.size()];
    int checked = -1;
    for (int i = 0; i < snapshot.size(); i++) {
      Profile pr = snapshot.get(i);
      labels[i] = pr.label.isEmpty() ? hostOf(pr.directOrigin) : pr.label;
      if (pr.key().equals(currentKey)) checked = i;
    }
    AlertDialog.Builder b = new AlertDialog.Builder(this)
        .setTitle(getString(R.string.profiles_title))
        .setSingleChoiceItems(labels, checked, new DialogInterface.OnClickListener() {
          @Override
          public void onClick(DialogInterface dialog, int which) {
            dialog.dismiss();
            chooseProfile(snapshot.get(which));
          }
        });
    if (snapshot.size() > 1) {
      String dictationLabel = ProfileStore.dictationKey(prefs().getAll(), snapshot);
      String dictationHost = "";
      for (Profile pr : snapshot) {
        if (pr.key().equals(dictationLabel)) {
          dictationHost = pr.label.isEmpty() ? hostOf(pr.directOrigin) : pr.label;
          break;
        }
      }
      b.setNeutralButton(getString(R.string.profiles_dictation, dictationHost),
          new DialogInterface.OnClickListener() {
            @Override
            public void onClick(DialogInterface dialog, int which) {
              chooseDictationTarget(snapshot);
            }
          });
    }
    b.setPositiveButton(getString(R.string.profiles_add),
        new DialogInterface.OnClickListener() {
          @Override
          public void onClick(DialogInterface dialog, int which) {
            startGatewaySignIn(null, null);
          }
        });
    b.show();
  }

  /** A switcher pick: with a session it becomes current and loads; without
   *  one a fresh hand-off starts for it (contract 13.7). */
  private void chooseProfile(Profile p) {
    if (p == null) return;
    if (p.hasSession()) {
      persistProfiles(new ProfileOp() {
        @Override
        public List<Profile> apply(List<Profile> fresh) {
          return fresh;
        }
      }, p.key());
      openCurrent();
    } else {
      startGatewaySignIn(p.instanceId, p.signInEmail);
    }
  }

  /** The dictation target single-choice list (contract 13.9); writes
   *  KEY_DICTATION. UI thread only. */
  private void chooseDictationTarget(final List<Profile> snapshot) {
    if (snapshot.isEmpty()) return;
    CharSequence[] labels = new CharSequence[snapshot.size()];
    String stored = ProfileStore.dictationKey(prefs().getAll(), snapshot);
    int checked = 0;
    for (int i = 0; i < snapshot.size(); i++) {
      Profile pr = snapshot.get(i);
      labels[i] = pr.label.isEmpty() ? hostOf(pr.directOrigin) : pr.label;
      if (pr.key().equals(stored)) checked = i;
    }
    new AlertDialog.Builder(this)
        .setTitle(getString(R.string.profiles_title))
        .setSingleChoiceItems(labels, checked, new DialogInterface.OnClickListener() {
          @Override
          public void onClick(DialogInterface dialog, int which) {
            dialog.dismiss();
            Profile chosen = snapshot.get(which);
            prefs().edit().putString(ProfileStore.KEY_DICTATION, chosen.key()).apply();
            Toast.makeText(MainActivity.this,
                getString(R.string.profiles_dictation,
                    chosen.label.isEmpty() ? hostOf(chosen.directOrigin) : chosen.label),
                Toast.LENGTH_SHORT).show();
          }
        })
        .show();
  }

  // --- Native bridge seams (contract 13.6/13.7) -------------------------------

  // --- Native bridge seams (contract 13.6/13.7) -------------------------------

  /** Tickets the page has asked for and native has not answered yet. Keyed by
   *  the ticket itself; a reply removes its entry, a new page load clears the
   *  rest (the old document's resolvers are gone). Read/removed from the UI
   *  thread, written from the JS-bridge thread — synchronized. */
  private final Map<String, Boolean> pendingSessionTickets =
      java.util.Collections.synchronizedMap(new java.util.HashMap<String, Boolean>());

  /** One-shot request tickets: unpredictable, so a page cannot guess another
   *  request's ticket and hijack its reply. */
  private static final SecureRandom TICKET_RANDOM = new SecureRandom();

  /**
   * The document (via the session shim) asked for its session. Issues an
   * opaque one-shot ticket — the ONLY value that crosses the
   * {@code @JavascriptInterface} boundary (contract 13.6, U-AND-NATIVE) —
   * records the pending request, and queues the answer on the UI thread.
   * Called from the JS-bridge thread. Never throws.
   */
  String openSessionRequest() {
    String ticket = Long.toHexString(TICKET_RANDOM.nextLong())
        + Long.toHexString(SystemClock.elapsedRealtime());
    pendingSessionTickets.put(ticket, Boolean.TRUE);
    runOnUiThread(new Runnable() {
      @Override public void run() {
        // One ticket, one answer — even when the page has navigated away in
        // the meantime (the shim's resolver is gone; the reply is a no-op).
        if (!pendingSessionTickets.containsKey(ticket)) return;
        deliverSessionReply(ticket);
      }
    });
    return ticket;
  }

  /**
   * Answers a pending ticket. Reads the MAIN FRAME's live location.origin via
   * evaluateJavascript — never a stored/loaded-origin record — and hands the
   * session JSON to replySession only when it matches the current profile's
   * own origin (direct or relay). Called on the UI thread.
   */
  private void deliverSessionReply(final String ticket) {
    if (web == null) {
      replySession(ticket, "");
      return;
    }
    web.evaluateJavascript(
        "(function(){try{return location.origin}catch(e){return ''}})()",
        new ValueCallback<String>() {
          @Override public void onReceiveValue(String value) {
            Profile p = currentProfile();
            String origin = unquoteJsString(value);
            String json = (p != null && p.hasSession()
                && ProfileStore.originMatches(p, origin)) ? sessionJsonFor(p) : "";
            replySession(ticket, json);
          }
        });
  }

  /**
   * Delivers the answer to the ticket's resolver inside the page, through
   * evaluateJavascript — which by WebView construction targets ONLY the main
   * frame, so no iframe ever sees the session. The shim resolves the document's
   * own pending request; a stale ticket (page navigated) resolves nothing.
   * Called on the UI thread.
   */
  private void replySession(String ticket, String json) {
    pendingSessionTickets.remove(ticket);
    if (web == null) return;
    String js = "(function(){try{if(window.__viSessionReply)"
        + "window.__viSessionReply(" + JSONObject.quote(ticket) + ","
        + JSONObject.quote(json) + ")}catch(e){}})()";
    web.evaluateJavascript(js, null);
  }

  /** The current profile's session as JSON {"token":…,"tenant_id":…} — built
   *  ONLY for the main-frame reply path (never returned across the JS bridge). */
  private static String sessionJsonFor(Profile p) {
    try {
      return new JSONObject()
          .put("token", p.sessionToken)
          .put("tenant_id", p.tenantId)
          .toString();
    } catch (Exception e) {
      return "";
    }
  }

  /** The stored profile count (contract 13.7). */
  int profileCount() {
    return profiles.size();
  }

  /** The current profile's directory label, "" when unknown (contract 13.7
   *  extension). Runs from the JS-bridge thread, same read pattern as profileCount. */
  String currentProfileLabel() {
    return ProfileStore.labelOf(profiles, currentKey);
  }

  /**
   * One-tap switch for exactly two profiles (contract 13.7 extension): picks
   * the non-current profile and routes it through chooseProfile, the switcher
   * dialog's own path (origin-bound session rules, 13.6, live there). Runs from
   * the JS-bridge thread (same read pattern as profileCount); the UI-thread
   * re-check makes a stale decision a no-op. True = a switch (or sign-in) was
   * queued or a repeat tap was ignored; false = not exactly two profiles /
   * current unknown, nothing done.
   */
  boolean switchToNextProfile() {
    long now = android.os.SystemClock.elapsedRealtime();
    if (now - lastProfileSwitchMs < 1500) return true;
    final String next = ProfileStore.otherProfileKey(new ArrayList<Profile>(profiles), currentKey);
    if (next == null) return false;
    // Guards a second queued sign-in hand-off when the target has no session
    // (the dialog path cannot double-fire; this one can).
    lastProfileSwitchMs = now;
    runOnUiThread(new Runnable() {
      @Override public void run() {
        try {
          String again = ProfileStore.otherProfileKey(profiles, currentKey);
          Profile p = ProfileStore.find(profiles, again);
          if (again != null && again.equals(next) && p != null) chooseProfile(p);
        } catch (Exception e) {
          Log.w(TAG, "switchToNextProfile failed", e);
        }
      }
    });
    return true;
  }

  /** The page asked for a sign-in (its 401 path, contract 13.6): a fresh
   *  hand-off for this profile when it is a directory destination, else the
   *  un-targeted flow. */
  void signInFromPage() {
    Profile p = currentProfile();
    if (p != null && !p.instanceId.isEmpty()) {
      startGatewaySignIn(p.instanceId, p.signInEmail);
    } else {
      startGatewaySignIn(null, null);
    }
  }

  // --- Session token handoff --------------------------------------------------

  /** Reads the page's token, tenant and location in one go. */
  private static final String SESSION_SYNC_JS =
      "(function(){try{return JSON.stringify({t:localStorage.getItem('vi.session_token')||'',"
          + "e:localStorage.getItem('vi.tenant_id')||'',h:location.href})}catch(e){return '{}'}})()";

  /**
   * Read the PWA's session out of the page's localStorage and, when it is
   * NON-EMPTY and differs from the current profile's token AND the page is on
   * that profile's own origin (contract 13.6 — the read href is fragment/
   * query-stripped first, F4), copy it into the profile. Called on every load
   * and resume — a pairing inside the app updates the store on the next
   * resume. An empty value is never copied; the legacy single-origin session
   * key is no longer written by anyone.
   */
  private void syncSessionToken() {
    if (web == null) return;
    long now = SystemClock.elapsedRealtime();
    if (now - lastTokenSync < TOKEN_SYNC_MIN_MS) return;
    lastTokenSync = now;
    web.evaluateJavascript(SESSION_SYNC_JS, new ValueCallback<String>() {
      @Override
      public void onReceiveValue(String value) {
        String token = "";
        String tenant = "";
        String href = "";
        try {
          JSONObject o = new JSONObject(unquoteJsString(value));
          token = o.optString("t", "");
          tenant = o.optString("e", "");
          href = o.optString("h", "");
        } catch (Exception e) {
          return;
        }
        if (token.isEmpty()) return; // never copy an empty value
        final String fToken = token;
        final String fTenant = tenant;
        final String fHref = href;
        final boolean[] changed = {false};
        persistProfiles(new ProfileOp() {
          @Override
          public List<Profile> apply(List<Profile> fresh) {
            Profile fp = ProfileStore.find(fresh, currentKey);
            if (fp == null) return fresh;
            if (!ProfileStore.originMatches(fp, originOf(fHref))) return fresh;
            if (fp.sessionToken.equals(fToken)) return fresh;
            changed[0] = true;
            return ProfileStore.replace(fresh, fp.withSession(fToken, fTenant));
          }
        }, null);
        if (changed[0]) NotificationService.tokenChanged(MainActivity.this);
      }
    });
  }

  /** evaluateJavascript returns a JSON-encoded string ("abc", "", or null).
   *  Tokens are base64url + dots, so a minimal unquote is exact. */
  private static String unquoteJsString(String value) {
    if (value == null) return "";
    String v = value.trim();
    if ("null".equals(v)) return "";
    if (v.length() >= 2 && v.startsWith("\"") && v.endsWith("\"")) {
      v = v.substring(1, v.length() - 1);
      v = v.replace("\\\"", "\"").replace("\\\\", "\\");
    }
    return v;
  }

  // --- Attachment downloads ---------------------------------------------------

  /**
   * The app fetches an answer attachment with its bearer header and clicks a
   * blob: download anchor. A WebView cannot download blob: URLs itself, so
   * this shim intercepts the click, reads the blob and hands the bytes to the
   * native bridge, which writes them to the device's Downloads folder.
   * Injected after each page load; idempotent.
   */
  private static final String DOWNLOAD_SHIM =
      "(function(){if(window.__viDownloadShim)return;window.__viDownloadShim=true;"
      + "document.addEventListener('click',function(ev){"
      + "var el=ev.target;var a=el&&el.closest?el.closest('a[download]'):null;"
      + "if(!a)return;var href=a.getAttribute('href')||'';"
      + "if(href.indexOf('blob:')!==0)return;"
      + "ev.preventDefault();"
      + "var name=a.getAttribute('download')||'attachment';"
      + "fetch(href).then(function(r){return r.blob()}).then(function(b){"
      + "if(b.size>25*1024*1024){VoiceInboxNative.saveFailed('That file is too large to save here.');return}"
      + "var fr=new FileReader();"
      + "fr.onload=function(){var s=String(fr.result);var i=s.indexOf(',');"
      + "VoiceInboxNative.saveBlob(name,i>=0?s.slice(i+1):s)};"
      + "fr.onerror=function(){VoiceInboxNative.saveFailed('Could not read the file.')};"
      + "fr.readAsDataURL(b)}).catch(function(){"
      + "VoiceInboxNative.saveFailed('Could not save the file.')})"
      + "},true)})()";

  /**
   * Mic diagnostic shim: wraps navigator.mediaDevices.getUserMedia so a
   * NotReadableError (the mic hardware refusing to start — the page's own
   * message for it is deliberately generic) also reaches the native side,
   * which shows a Toast carrying the raw OS error text and engine versions.
   * Never swallows the error — the page's own triage still runs. Injected
   * after each page load; idempotent. Rate-limited to one toast a minute —
   * the page's own diagnostic retries pass through this wrapper too.
   */
  private static final String MIC_SHIM =
      "(function(){if(window.__viMicShim)return;window.__viMicShim=true;"
      + "var md=navigator.mediaDevices;if(!md||!md.getUserMedia)return;"
      + "var orig=md.getUserMedia.bind(md);var last=0;"
      + "md.getUserMedia=function(c){return orig(c).catch(function(e){"
      + "try{var n=(e&&e.name)||'';"
      + "if((n==='NotReadableError'||n==='TrackStartError')&&Date.now()-last>60000){"
      + "last=Date.now();VoiceInboxNative.micFailed(n,(e&&e.message)||'')}}catch(_){}"
      + "throw e})}})()";

  private void injectDownloadShim(WebView view) {
    try {
      view.evaluateJavascript(DOWNLOAD_SHIM, null);
    } catch (Exception e) {
      Log.w(TAG, "download shim injection failed", e);
    }
  }

  private void injectMicShim(WebView view) {
    try {
      view.evaluateJavascript(MIC_SHIM, null);
    } catch (Exception e) {
      Log.w(TAG, "mic shim injection failed", e);
    }
  }

  /**
   * Session shim (contract 13.6, U-AND-NATIVE): turns the page's session
   * request into reply-on-demand over the main frame. The document asks the
   * bridge for a TICKET (VoiceInboxNative.nativeSession() — no secret ever
   * crosses that boundary), registers a resolver for it, and native resolves
   * that resolver via evaluateJavascript (__viSessionReply), which targets
   * ONLY the main frame by WebView construction — no iframe, and no
   * load-event ordering (the abandoned bridge-v2 race is impossible: the
   * reply exists only because the document asked). The resolver accepts only
   * on window.self === window.top at the SAME origin that asked — Java never
   * decides from a stored/loaded-origin record alone, and the document never
   * accepts a reply addressed to a different frame. Also replaces app.js's
   * synchronous adoptNativeSession global with this flow (same adoption
   * semantics: a non-empty token that differs is adopted) and re-runs it once
   * to cover the startup call that already raced the shim. Injected after
   * each page load; idempotent.
   */
  private static final String SESSION_SHIM =
      "(function(){if(window.__viSessionShim)return;window.__viSessionShim=true;"
      + "var native=window.VoiceInboxNative;"
      + "if(!native||typeof native.nativeSession!=='function')return;"
      + "var pending={};"
      + "window.__viSessionReply=function(ticket,json){"
      + "try{var r=pending[ticket];if(!r)return;delete pending[ticket];"
      + "if(window.self===window.top&&location.origin===r.origin)r(json||'');"
      + "else r('')}catch(e){}};"
      // Already signed in at shim start: the reload (if any) worked - re-arm the guard.
      + "try{if(typeof getToken==='function'&&getToken())sessionStorage.removeItem('__viNativeSessionReload')}catch(e){}"
      + "window.adoptNativeSession=function(){"
      + "try{if(!native||typeof native.nativeSession!=='function')return;"
      + "if(window.self!==window.top)return;"
      + "var origin=location.origin;"
      + "var ticket=native.nativeSession();"
      + "if(!ticket)return;"
      + "pending[ticket]=function(json){"
      + "try{if(!json)return;"
      + "var parsed=JSON.parse(json);"
      + "if(!parsed||typeof parsed!=='object')return;"
      + "var token=typeof parsed.token==='string'?parsed.token:'';"
      + "if(token&&token!==getToken()){saveSession(token,parsed.tenant_id||'');"
      // app.js booted (and drew the login sheet) before this adoption; reload
      // ONCE so it boots with the stored session. sessionStorage guard = no loop.
      + "try{if(!sessionStorage.getItem('__viNativeSessionReload')){"
      + "sessionStorage.setItem('__viNativeSessionReload','1');location.reload()}}catch(e){}}"
      + "}catch(e){}};"
      // __viSessionReply compares location.origin with r.origin: record the asking origin
      // on the resolver, or every reply is rejected (r.origin undefined) and nothing adopts.
      + "pending[ticket].origin=origin;"
      + "}catch(e){}};"
      + "window.adoptNativeSession()})()";

  private void injectSessionShim(WebView view) {
    try {
      view.evaluateJavascript(SESSION_SHIM, null);
    } catch (Exception e) {
      Log.w(TAG, "session shim injection failed", e);
    }
  }

  // --- Permissions + lifecycle ------------------------------------------------

  /** The WebPermissionPolicy persistence key for a WebView permission request
   *  (origin + '|' + resource; nulls degrade to empty strings). The spec's
   *  singular getResource() does not exist on PermissionRequest (only
   *  getResources()) — the first array element is the resource here (this
   *  client grants only RESOURCE_AUDIO_CAPTURE, so it is deterministic). */
  private String webPermKey(PermissionRequest request) {
    String origin = request.getOrigin() == null ? "" : request.getOrigin().toString();
    String[] resources = request.getResources();
    String resource = (resources == null || resources.length == 0) ? "" : resources[0];
    return WebPermissionPolicy.prefKey(origin, resource);
  }

  /** The stored decision for a web permission key, or null when never answered. */
  private String readWebPerm(String key) {
    try {
      return getSharedPreferences(PREFS, MODE_PRIVATE).getString(key, null);
    } catch (Exception e) {
      Log.w(TAG, "web permission read failed", e);
      return null;
    }
  }

  private void storeWebPerm(String key, boolean granted) {
    try {
      getSharedPreferences(PREFS, MODE_PRIVATE).edit()
          .putString(key, WebPermissionPolicy.record(granted)).apply();
    } catch (Exception e) {
      Log.w(TAG, "web permission persist failed", e);
    }
  }

  private void maybeAskForPermissions() {
    SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
    if (Build.VERSION.SDK_INT >= 33
        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        && !p.getBoolean("asked_notifications", false)) {
      p.edit().putBoolean("asked_notifications", true).apply();
      batteryAskPending = true;
      requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, REQ_NOTIF);
      return;
    }
    // Once any stored profile holds a session, ask to be exempt from battery
    // optimization — a foreground service still gets its network suspended in
    // Doze without this, and a delayed "needs you" defeats the point.
    if (!p.getBoolean("asked_battery", false) && anyProfileHasSession(p)) {
      p.edit().putBoolean("asked_battery", true).apply();
      PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
      if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
        try {
          Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
          i.setData(Uri.parse("package:" + getPackageName()));
          startActivity(i);
        } catch (ActivityNotFoundException e) {
          Log.w(TAG, "battery optimization dialog unavailable", e);
        }
      }
    }
    // A denied notification permission silently swallows every alert — say so,
    // at most once a day.
    if (Build.VERSION.SDK_INT >= 33
        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        && p.getBoolean("asked_notifications", false)
        && System.currentTimeMillis() - p.getLong("notif_nag_at", 0) > NOTIF_NAG_MIN_MS) {
      p.edit().putLong("notif_nag_at", System.currentTimeMillis()).apply();
      Toast.makeText(this, "Notifications are turned off — allow them in Android settings.", Toast.LENGTH_LONG).show();
    }
  }

  /** Whether SOME stored profile holds a session (contract 13.6-era battery
   *  gate — the legacy single-token read is gone). */
  private static boolean anyProfileHasSession(SharedPreferences p) {
    for (Profile pr : ProfileStore.decode(p.getAll())) {
      if (pr.hasSession()) return true;
    }
    return false;
  }

  /**
   * One-time offer (vi-4612a44ad338, 2026-10-06): the always-on "Watching for
   * questions and answers" line can only be switched off by the operator —
   * Android requires a foreground service to show a notification, and only a
   * user-set channel toggle may hide it (an app-created IMPORTANCE_NONE
   * channel is bumped back up by the system). The button deep-links to that
   * channel's own settings row, so it is one toggle, not a hunt.
   */
  private void maybeOfferHideConnectionNotice() {
    SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
    if (p.getBoolean("offered_hide_connection", false)) return;
    if (Build.VERSION.SDK_INT >= 33
        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      return; // nothing shows yet — the permission dialog comes first
    }
    NotificationManager nm = getSystemService(NotificationManager.class);
    if (nm == null || !nm.areNotificationsEnabled()) return;
    NotificationService.ensureChannels(this);
    NotificationChannel channel = nm.getNotificationChannel(NotificationService.CHANNEL_CONNECTION);
    if (channel == null) return;
    p.edit().putBoolean("offered_hide_connection", true).apply();
    if (channel.getImportance() == NotificationManager.IMPORTANCE_NONE) return; // already off
    new AlertDialog.Builder(this)
        .setTitle(getString(R.string.hide_notice_title))
        .setMessage(getString(R.string.hide_notice_text))
        .setPositiveButton(getString(R.string.hide_notice_action), new DialogInterface.OnClickListener() {
          @Override
          public void onClick(DialogInterface dialog, int which) {
            openConnectionChannelSettings();
          }
        })
        .setNegativeButton(getString(R.string.hide_notice_later), null)
        .show();
  }

  private void openConnectionChannelSettings() {
    try {
      startActivity(new Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
          .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())
          .putExtra(Settings.EXTRA_CHANNEL_ID, NotificationService.CHANNEL_CONNECTION));
      hideNoticePending = true;
    } catch (ActivityNotFoundException e) {
      Log.w(TAG, "channel settings screen unavailable", e);
    }
  }

  /** Whether the dictation accessibility service is enabled in
   *  Settings -> Accessibility. Enable is user-driven — no programmatic
   *  enable exists. Reads AccessibilityManager's enabled-service list, NEVER
   *  Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES (restricted read — the
   *  same SecurityException class as the Android-15 ENABLED_INPUT_METHODS
   *  crash the IME-era check hit). An OS-paused service still reads enabled
   *  (the enabled list doesn't expose pause) — recovery is the OS "Tap to
   *  re-enable" notification by design (D1). */
  private static boolean isDictationA11yEnabled(Context ctx) {
    try {
      android.view.accessibility.AccessibilityManager am =
          (android.view.accessibility.AccessibilityManager)
              ctx.getSystemService(Context.ACCESSIBILITY_SERVICE);
      if (am == null) return false;
      String self = ctx.getPackageName() + ".DictationAccessibilityService";
      java.util.List<android.accessibilityservice.AccessibilityServiceInfo> enabled =
          am.getEnabledAccessibilityServiceList(
              android.accessibilityservice.AccessibilityServiceInfo.FEEDBACK_ALL_MASK);
      for (android.accessibilityservice.AccessibilityServiceInfo info : enabled) {
        android.content.pm.ResolveInfo ri = info.getResolveInfo();
        if (ri != null && ri.serviceInfo != null
            && ri.serviceInfo.packageName != null
            && ri.serviceInfo.packageName.equals(ctx.getPackageName())
            && self.equals(ri.serviceInfo.name)) {
          return true;
        }
      }
      return false;
    } catch (Exception e) {
      return false; // unreadable == not-enabled; the offer simply shows again
    }
  }

  /** One-time offer to grant the two things dictation needs (overlay +
   *  the accessibility service enabled). Mirrors the
   *  maybeOfferHideConnectionNotice pattern and the hideNoticePending
   *  resume-recheck. */
  private static final long A11Y_BIND_RECHECK_1_MS = 2000L;
  private static final long A11Y_BIND_RECHECK_2_MS = 6000L;
  private final Handler a11yRecheckHandler = new Handler(Looper.getMainLooper());

  private void maybeOfferDictationSetup() {
    a11yRecheckHandler.removeCallbacksAndMessages(null);
    maybeOfferDictationSetup(0);
  }

  /** Stage 0 = first evaluation; stages 1 and 2 are the deferred re-checks
   *  (A11Y_BIND_RECHECK_1_MS / _2_MS after the first). The accessibility
   *  manager lists only BOUND services, so right after a cold start or app
   *  update an enabled service reads false until Android re-binds it. */
  private void maybeOfferDictationSetup(final int stage) {
    SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
    boolean toggleKnown = p.contains("dictation_bubble_enabled");
    boolean toggleOn = p.getBoolean("dictation_bubble_enabled", false);
    boolean overlay = Settings.canDrawOverlays(this);
    boolean a11y = isDictationA11yEnabled(this);

    if (!SetupPrompt.shouldShow(toggleKnown, toggleOn, overlay, a11y)) return;
    if (setupCardShown && !setupCardReturnPending) return;
    if (stage < 2 && SetupPrompt.shouldDeferForA11yBind(overlay, a11y)) {
      long delay = stage == 0 ? A11Y_BIND_RECHECK_1_MS
          : A11Y_BIND_RECHECK_2_MS - A11Y_BIND_RECHECK_1_MS;
      a11yRecheckHandler.postDelayed(new Runnable() {
        @Override
        public void run() {
          maybeOfferDictationSetup(stage + 1);
        }
      }, delay);
      return;
    }
    setupCardReturnPending = false;

    setupCardShown = true;

    StringBuilder msg = new StringBuilder();
    boolean needOverlay = !overlay;
    boolean needA11y = !a11y;

    if (needOverlay) {
      msg.append(getString(R.string.dictation_setup_overlay_missing));
    }
    if (needA11y) {
      if (msg.length() > 0) msg.append("\n\n");
      msg.append(getString(R.string.dictation_setup_a11y_missing));
      if (Build.VERSION.SDK_INT >= 33) {
        msg.append("\n\n").append(getString(R.string.dictation_setup_a11y_restricted));
      }
    }

    AlertDialog.Builder builder = new AlertDialog.Builder(this)
        .setTitle(getString(R.string.dictation_setup_title))
        .setMessage(msg.toString())
        .setNegativeButton(getString(R.string.dictation_setup_btn_later), null);

    if (needOverlay) {
      builder.setPositiveButton(getString(R.string.dictation_setup_btn_overlay),
          new DialogInterface.OnClickListener() {
            @Override
            public void onClick(DialogInterface dialog, int which) {
              setupCardReturnPending = true;
              try {
                startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + getPackageName())));
              } catch (ActivityNotFoundException e) {
                Log.w(TAG, "overlay settings screen unavailable", e);
              }
            }
          });
    }

    if (needA11y) {
      builder.setNeutralButton(getString(R.string.dictation_setup_btn_a11y),
          new DialogInterface.OnClickListener() {
            @Override
            public void onClick(DialogInterface dialog, int which) {
              setupCardReturnPending = true;
              Toast.makeText(MainActivity.this,
                  getString(R.string.dictation_setup_a11y_toast), Toast.LENGTH_LONG).show();
              try {
                startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
              } catch (ActivityNotFoundException e) {
                Log.w(TAG, "accessibility settings screen unavailable", e);
              }
            }
          });
    }

    builder.show();
  }

  @Override
  public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
    if (requestCode == REQ_AUDIO && audioRequest != null) {
      if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
        if (pendingWebPermKey != null) storeWebPerm(pendingWebPermKey, true);
        audioRequest.grant(audioRequest.getResources());
      } else {
        if (pendingWebPermKey != null) storeWebPerm(pendingWebPermKey, false);
        audioRequest.deny();
        // A recording tap just died. Rationale == false here means the
        // "don't ask again" choice — Android will never re-show the dialog,
        // so deep-link to this app's own settings screen where Microphone
        // can be flipped on. A plain deny keeps the dialog available for
        // the next tap; no jump in that case.
        if (!shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)) {
          Toast.makeText(this,
              "Microphone is off for Voice Inbox — allow it on the next screen, then come back and record.",
              Toast.LENGTH_LONG).show();
          try {
            startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:" + getPackageName())));
          } catch (ActivityNotFoundException e) {
            Log.w(TAG, "app settings screen unavailable", e);
          }
        }
      }
      audioRequest = null;
      pendingWebPermKey = null;
    }
    if (requestCode == REQ_NOTIF && batteryAskPending) {
      batteryAskPending = false;
      maybeAskForPermissions();
    }
  }

  @Override
  protected void onActivityResult(int requestCode, int resultCode, Intent data) {
    if (requestCode != REQ_FILE) {
      super.onActivityResult(requestCode, resultCode, data);
      return;
    }
    Uri[] result = null;
    if (resultCode == RESULT_OK && data != null) {
      if (data.getClipData() != null) {
        int n = data.getClipData().getItemCount();
        result = new Uri[n];
        for (int i = 0; i < n; i++) result[i] = data.getClipData().getItemAt(i).getUri();
      } else if (data.getData() != null) {
        result = new Uri[] { data.getData() };
      }
    }
    if (fileCallback != null) {
      fileCallback.onReceiveValue(result);
      fileCallback = null;
    }
  }

  @Override
  protected void onStart() {
    super.onStart();
    NotificationService.setUiVisible(true);
    NotificationService.start(this);
    syncSessionToken();
    maybeAskForPermissions();
  }

  @Override
  protected void onStop() {
    NotificationService.setUiVisible(false);
    resumed = false;
    returnHandler.removeCallbacks(returnTick);
    super.onStop();
  }

  @Override
  protected void onResume() {
    super.onResume();
    if (hideNoticePending) {
      hideNoticePending = false;
      NotificationManager nm = getSystemService(NotificationManager.class);
      NotificationChannel channel = nm == null ? null
          : nm.getNotificationChannel(NotificationService.CHANNEL_CONNECTION);
      if (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE) {
        Toast.makeText(this, getString(R.string.hide_notice_done), Toast.LENGTH_LONG).show();
      }
    }
    resumed = true;
    // Correction C-5: re-choose only when the CURRENT path stopped answering
    // — a working path is never switched while the app is alive; the one
    // exception is the auto-return below (contract 13.5, 2026-12-01).
    if (!currentPath.isEmpty()) {
      maybeRechooseOnResume();
    }
    // Auto-return: coming back to the app is the natural moment to try the
    // direct path again; the policy's cadence still holds.
    if (PathChooser.RELAY.equals(currentPath)) {
      returnHandler.removeCallbacks(returnTick);
      returnHandler.postDelayed(returnTick, 250);
    }
    maybeOfferHideConnectionNotice();
    maybeOfferDictationSetup();
  }

  /** Resume probe (contract 13.5 / C-5): when the current path's origin no
   *  longer answers, openCurrent re-chooses from scratch. */
  private void maybeRechooseOnResume() {
    final Profile p = currentProfile();
    if (p == null) return;
    final String path = currentPath;
    final int timeout = PathChooser.RELAY.equals(path)
        ? PathChooser.RELAY_TIMEOUT_MS : PathChooser.DIRECT_TIMEOUT_MS;
    io.execute(new Runnable() {
      @Override
      public void run() {
        boolean healthy = HealthProbe.probe(p.originFor(path), timeout);
        if (!PathChooser.shouldRechooseOnResume(healthy)) return;
        runOnUiThread(new Runnable() {
          @Override
          public void run() {
            openCurrent();
          }
        });
      }
    });
  }

  // --- Auto-return to the direct path (contract 13.5, 2026-12-01) ------------

  /**
   * One return attempt per tick (see probeReturn); re-arms itself while the
   * current path is the relay. While a dictation capture is in flight the
   * tick only re-arms — a return reloads the page; with the screen away
   * nothing is armed at all (onResume arms the ticker itself).
   */
  private final Runnable returnTick = new Runnable() {
    @Override
    public void run() {
      long now = SystemClock.elapsedRealtime();
      if (!PathChooser.RELAY.equals(currentPath)) return;
      if (resumed && !DictationService.captureInFlight) {
        probeReturn();
      } else {
        armReturn(now);
      }
    }
  };

  private void injectReturnShim(WebView view) {
    try {
      view.evaluateJavascript(SwitchSafetyShim.SHIM_JS, null);
    } catch (Exception e) {
      Log.w(TAG, "return shim injection failed", e);
    }
  }

  /** (Re-)arm the return ticker; a no-op unless the current path is the relay
   *  AND the screen is resumed: a probe answer landing after onStop must not
   *  bring the ticker back, and onResume arms the ticker itself when the path
   *  is the relay, so arming while the screen is away is never needed. */
  private void armReturn(long now) {
    returnHandler.removeCallbacks(returnTick);
    if (PathChooser.RELAY.equals(currentPath) && resumed) {
      returnHandler.postDelayed(returnTick, returnPolicy.nextDelay(now));
    }
  }

  /**
   * One probe of the direct origin while on the relay (io thread), gated by
   * ReturnPolicy's cadence. The answer is counted on the UI thread; once the
   * policy has confirmed it, and the screen is up with no dictation capture
   * in flight, the page is asked whether a reload loses nothing
   * (askSwitchSafety). Anything else re-arms the ticker.
   */
  private void probeReturn() {
    final Profile p = currentProfile();
    final long at = SystemClock.elapsedRealtime();
    if (p == null || p.directOrigin.isEmpty() || !PathChooser.RELAY.equals(currentPath)
        || !returnPolicy.due(at)) {
      armReturn(at);
      return;
    }
    returnPolicy.markProbed(at);
    io.execute(new Runnable() {
      @Override
      public void run() {
        final boolean healthy = HealthProbe.probe(p.directOrigin, PathChooser.DIRECT_TIMEOUT_MS);
        runOnUiThread(new Runnable() {
          @Override
          public void run() {
            long now = SystemClock.elapsedRealtime();
            // The profile or the path changed while the probe ran: the answer
            // is about a route that is no longer shown.
            if (!PathChooser.RELAY.equals(currentPath) || !p.key().equals(currentKey)) return;
            if (healthy) returnPolicy.recordPass(now); else returnPolicy.recordFail(now);
            if (healthy && returnPolicy.confirmed(now) && resumed && !DictationService.captureInFlight) {
              askSwitchSafety(p);
              return;
            }
            armReturn(now);
          }
        });
      }
    });
  }

  /**
   * The direct origin answered twice in a row: ask the page whether a reload
   * is safe (SwitchSafetyShim). The answer can land long after the checks
   * that led here (a busy renderer, the user leaving the app, a dictation
   * capture starting), so EVERYTHING is re-checked when it lands: the path
   * and the profile first (a changed one is dropped, as today), then the
   * screen still resumed, no dictation capture in flight, and the policy's
   * confirmation still standing — a re-choose in between resets it. A failed
   * re-check, like a "not safe" answer, is only a blocked look: the policy
   * re-checks later — no return, no toast, no reload. An unreadable answer is
   * never safe. With no WebView the look is skipped and the ticker re-armed.
   */
  private void askSwitchSafety(final Profile p) {
    if (web == null) {
      armReturn(SystemClock.elapsedRealtime());
      return;
    }
    web.evaluateJavascript(SwitchSafetyShim.PROBE_JS, new ValueCallback<String>() {
      @Override
      public void onReceiveValue(String value) {
        long now = SystemClock.elapsedRealtime();
        // The page's answer can be stale: re-check everything when it lands.
        if (!PathChooser.RELAY.equals(currentPath) || !p.key().equals(currentKey)) return;
        if (!resumed || DictationService.captureInFlight || !returnPolicy.confirmed(now)) {
          returnPolicy.recordBlocked(now);
          armReturn(now);
          return;
        }
        SwitchSafetyShim.SwitchSafety s = SwitchSafetyShim.parse(value);
        if (s != null && returnPolicy.safeToSwitch(s.busy, s.idleMs, s.view)) {
          returnPolicy.recordReturn(now);
          returnToastPending = true;
          applyPath(p, PathChooser.DIRECT, s.conversationId);
        } else {
          returnPolicy.recordBlocked(now);
          armReturn(now);
        }
      }
    });
  }

  @Override
  protected void onDestroy() {
    // Stop the background executor: no new probe/redeem task outlives the
    // activity. A task already running finishes; its UI callback is a no-op
    // post on a destroyed activity.
    io.shutdown();
    returnHandler.removeCallbacksAndMessages(null);
    a11yRecheckHandler.removeCallbacksAndMessages(null);
    super.onDestroy();
  }

  @Override
  protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    setIntent(intent);
    if (intent == null || web == null) return;
    if (handleOpenProfileIntent(intent)) return;
    // A hand-off return (contract 7): redeem it.
    Uri data = intent.getData();
    if (data != null) {
      String code = GatewayHandoff.handoffCode(data.toString(), gatewayHost);
      if (code != null) {
        completeHandoff(code);
        return;
      }
    }
    String id = intent.getStringExtra(EXTRA_CONVERSATION_ID);
    if (id == null || id.isEmpty()) return;
    // A different profile's notification tap (contract 13.8): switch to it,
    // then open the conversation via the fragment path (the page reloads on
    // that profile's origin).
    String profileKey = intent.getStringExtra(ProfileStore.EXTRA_PROFILE_ID);
    if (profileKey != null && !profileKey.isEmpty()
        && !profileKey.equals(currentKey)
        && ProfileStore.find(profiles, profileKey) != null) {
      persistProfiles(new ProfileOp() {
        @Override
        public List<Profile> apply(List<Profile> fresh) {
          return fresh;
        }
      }, profileKey);
      pendingConversationId = id;
      openCurrent();
      return;
    }
    openConversationLive(id);
  }

  /**
   * A tap while the app is already alive: the page is loaded, so a fragment
   * alone would not re-run its boot code. Hand the conversation to the page
   * through its openConversation seam; on an older cached page without the
   * seam, fall back to setting the fragment and reloading — boot consumes it
   * exactly as on a cold start.
   */
  private void openConversationLive(String conversationId) {
    String idJson = JSONObject.quote(conversationId);
    String js = "(function(){try{if(window.VIPage&&typeof window.VIPage.openConversation==='function')"
        + "{window.VIPage.openConversation(" + idJson + ");return}}catch(e){}"
        + "location.hash='#c='+encodeURIComponent(" + idJson + ");location.reload()})()";
    web.evaluateJavascript(js, null);
  }

  @Override
  public void onBackPressed() {
    // The app pushes a history entry per view; pop a view before leaving, but
    // never back into another profile's pages (the one WebView serves them all).
    if (web != null) {
      WebBackForwardList hist = web.copyBackForwardList();
      int idx = hist.getCurrentIndex();
      String prevHost = null;
      if (idx > 0) {
        WebHistoryItem prev = hist.getItemAtIndex(idx - 1);
        prevHost = prev == null ? null : ProfileHistoryPolicy.hostOf(prev.getUrl());
      }
      if (ProfileHistoryPolicy.backStaysInProfile(web.canGoBack(), idx, prevHost,
          new ProfileHistoryPolicy.HostCheck() {
            @Override public boolean isCurrentProfileHost(String host) {
              return MainActivity.this.isCurrentProfileHost(host);
            }
          })) {
        web.goBack();
        return;
      }
    }
    super.onBackPressed();
  }
}
