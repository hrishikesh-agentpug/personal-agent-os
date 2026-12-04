package com.personalagentos.voiceinbox;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

/**
 * The page-side hooks the wrapper adds to the unchanged PWA. Currently one
 * job: saving an answer attachment. The app downloads attachments by fetching
 * them with its bearer header and clicking a blob: anchor — a WebView cannot
 * download blob: URLs, so MainActivity's injected shim reads the blob and
 * passes the bytes here, and this writes them to the device's Downloads.
 *
 * Every method is called from a JS-bridge thread and must never throw back
 * into the page.
 */
public class NativeBridge {

  private static final String TAG = "VoiceInbox";
  private static final long MAX_BYTES = 25L * 1024 * 1024;

  private final Activity activity;

  NativeBridge(Activity activity) {
    this.activity = activity;
  }

  /** base64 is the blob's bytes without the data-URL prefix. */
  @JavascriptInterface
  public void saveBlob(String name, String base64) {
    String safe = sanitizeName(name);
    try {
      byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
      if (bytes.length > MAX_BYTES) {
        toast("That file is too large to save here.");
        return;
      }
      if (Build.VERSION.SDK_INT >= 29) {
        saveViaMediaStore(safe, bytes);
      } else {
        saveToAppDownloads(safe, bytes);
      }
      toast("Saved to Downloads: " + safe);
    } catch (Exception e) {
      Log.w(TAG, "saveBlob failed", e);
      toast("Could not save the file.");
    }
  }

  @JavascriptInterface
  public void saveFailed(String message) {
    toast(message == null || message.isEmpty() ? "Could not save the file." : message);
  }

  /** Whether Android's own Microphone permission is currently granted to
   *  this app. micFailureMessage() in app.js uses it to tell "the app's
   *  permission is off" apart from "Android's system-wide microphone
   *  switch is off" — the permission state is invisible to the page.
   *  checkSelfPermission needs API 23; the wrapper's minSdk is 26. */
  @JavascriptInterface
  public boolean micPermissionGranted() {
    try {
      return activity.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
          == android.content.pm.PackageManager.PERMISSION_GRANTED;
    } catch (Exception e) {
      return false;
    }
  }

  /** The page's getUserMedia failed to START the mic (NotReadableError /
   *  TrackStartError). The page shows its own triage card; this surfaces the
   *  raw OS-level cause we otherwise never see (the exact audio-HAL message),
   *  plus engine versions, so a persistent "would not start" is diagnosable
   *  from one screenshot. Must never throw back into the page. */
  @JavascriptInterface
  public void micFailed(String name, String message) {
    StringBuilder sb = new StringBuilder("Mic could not start");
    if (message != null && !message.isEmpty()) {
      String m = message;
      if (m.length() > 120) m = m.substring(0, 120) + "…";
      sb.append(": ").append(m);
    }
    sb.append(" (Android ").append(Build.VERSION.RELEASE);
    try {
      android.content.pm.PackageInfo p = android.webkit.WebView.getCurrentWebViewPackage();
      if (p != null) sb.append(", WebView ").append(p.versionName);
    } catch (Exception e) { /* some devices throw or return null */ }
    sb.append(")");
    Log.w(TAG, "micFailed: " + name + ": " + message);
    toast(sb.toString());
  }

  private void saveViaMediaStore(String safe, byte[] bytes) throws Exception {
    ContentValues values = new ContentValues();
    values.put(MediaStore.Downloads.DISPLAY_NAME, safe);
    values.put(MediaStore.Downloads.MIME_TYPE, mimeOf(safe));
    Uri item = activity.getContentResolver()
        .insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
    if (item == null) throw new IllegalStateException("MediaStore refused the item");
    try (OutputStream os = activity.getContentResolver().openOutputStream(item)) {
      if (os == null) throw new IllegalStateException("no output stream");
      os.write(bytes);
    }
  }

  /** API 26-28 fallback: the app's own external Downloads folder — no
   *  storage permission needed, and the toast names the path. */
  private void saveToAppDownloads(String safe, byte[] bytes) throws Exception {
    File dir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
    if (dir == null) throw new IllegalStateException("no external files dir");
    File out = new File(dir, safe);
    try (FileOutputStream os = new FileOutputStream(out)) {
      os.write(bytes);
    }
  }

  /** No path separators, no control characters, no absurd length. */
  private static String sanitizeName(String name) {
    String s = name == null ? "" : name;
    s = s.replace('\\', '_').replace('/', '_');
    s = s.replaceAll("[\\x00-\\x1f]", "");
    s = s.trim();
    if (s.isEmpty()) s = "attachment";
    if (s.length() > 120) {
      String ext = "";
      int dot = s.lastIndexOf('.');
      if (dot > 0 && s.length() - dot <= 12) ext = s.substring(dot);
      s = s.substring(0, Math.min(100, 120 - ext.length())) + ext;
    }
    return s;
  }

  private static String mimeOf(String name) {
    String n = name.toLowerCase();
    if (n.endsWith(".pdf")) return "application/pdf";
    if (n.endsWith(".png")) return "image/png";
    if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
    if (n.endsWith(".webp")) return "image/webp";
    if (n.endsWith(".txt")) return "text/plain";
    if (n.endsWith(".csv")) return "text/csv";
    if (n.endsWith(".json")) return "application/json";
    if (n.endsWith(".md")) return "text/markdown";
    if (n.endsWith(".zip")) return "application/zip";
    return "application/octet-stream";
  }

  private void toast(final String message) {
    activity.runOnUiThread(new Runnable() {
      @Override
      public void run() {
        Toast.makeText(activity, message, Toast.LENGTH_LONG).show();
      }
    });
  }

  // --- Dictation bubble (PWA settings toggle; FEATURE-NOTES 2026-11-02) ------

  /** The bubble works on every supported API level (minSdk 26). Never throws. */
  @JavascriptInterface
  public boolean dictationBubbleSupported() {
    try {
      return true;
    } catch (Exception e) {
      return false;
    }
  }

  /** Mirrors the settings toggle; same PREFS file as the session token. Never throws. */
  @JavascriptInterface
  public boolean dictationBubbleEnabled() {
    try {
      return activity.getSharedPreferences(MainActivity.PREFS, Activity.MODE_PRIVATE)
          .getBoolean("dictation_bubble_enabled", false);
    } catch (Exception e) {
      return false;
    }
  }

  /**
   * The settings row's toggle. on=true without the overlay permission opens
   * "Display over other apps" settings and returns false (nothing persisted —
   * the page shows its hint); on=true with permission persists and returns
   * true (the bubble is owned by the accessibility service and appears when
   * a dictatable field is focused — there is nothing to start); on=false
   * persists false, stops any mid-capture engine, and returns false. Never
   * throws back into the page.
   */
  @JavascriptInterface
  public boolean setDictationBubbleEnabled(boolean on) {
    try {
      if (on) {
        if (!android.provider.Settings.canDrawOverlays(activity)) {
          Intent overlaySettings = new Intent(
              android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
              Uri.parse("package:" + activity.getPackageName()));
          overlaySettings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
          try {
            activity.startActivity(overlaySettings);
          } catch (Exception e) {
            Log.w(TAG, "overlay settings launch failed", e);
          }
          return false; // not persisted — the page shows its own hint
        }
        activity.getSharedPreferences(MainActivity.PREFS, Activity.MODE_PRIVATE)
            .edit().putBoolean("dictation_bubble_enabled", true).apply();
        return true;
      }
      activity.getSharedPreferences(MainActivity.PREFS, Activity.MODE_PRIVATE)
          .edit().putBoolean("dictation_bubble_enabled", false).apply();
      Intent stop = new Intent(activity, DictationService.class);
      stop.setAction(DictationService.ACTION_STOP_DICTATION);
      try {
        activity.startService(stop);
      } catch (Exception e) {
        Log.w(TAG, "dictation service stop failed", e);
      }
      return false;
    } catch (Exception e) {
      Log.w(TAG, "setDictationBubbleEnabled failed", e);
      return false;
    }
  }

  /** The installed app's version name, for the Settings about-row. Never throws. */
  @JavascriptInterface
  public String appVersion() {
    try {
      return BuildConfig.VERSION_NAME;
    } catch (Exception e) {
      return "";
    }
  }

  // --- Cloud-gateway shell seams (WP-15, contract 13.7) ------------------------
  // Owned by public/app.js (WP-08): the About "Profiles" block and the login
  // sheet call these. nativeSession/profileCount only read state (no views),
  // so they answer on the JS-bridge thread; signIn/openProfileSwitcher open
  // dialogs and are bounced onto the UI thread first.

  /**
   * The page asks for its session. Returns ONLY an opaque one-shot request
   * ticket — no session value ever crosses the @JavascriptInterface boundary
   * (contract 13.6, U-AND-NATIVE). MainActivity answers the request on the
   * MAIN FRAME via evaluateJavascript, as the resolution of the document's
   * own pending request (the resolver the session shim registered for this
   * ticket); the shim only accepts the reply on window.self === window.top at
   * the same origin that asked. "" = no request could be opened. Never throws
   * back into the page.
   */
  @JavascriptInterface
  public String nativeSession() {
    try {
      MainActivity m = main();
      return m == null ? "" : m.openSessionRequest();
    } catch (Exception e) {
      return "";
    }
  }

  /** The page asked for a sign-in (its 401 path). Opens the system browser —
   *  UI work, so it runs on the UI thread. Never throws into the page. */
  @JavascriptInterface
  public void signIn() {
    final MainActivity m = main();
    if (m == null) return;
    activity.runOnUiThread(new Runnable() {
      @Override
      public void run() {
        try {
          m.signInFromPage();
        } catch (Exception e) {
          Log.w(TAG, "signIn failed", e);
        }
      }
    });
  }

  /** The About pane's "Switch profile" button. UI thread (opens a dialog). */
  @JavascriptInterface
  public void openProfileSwitcher() {
    final MainActivity m = main();
    if (m == null) return;
    activity.runOnUiThread(new Runnable() {
      @Override
      public void run() {
        try {
          m.openProfileSwitcher();
        } catch (Exception e) {
          Log.w(TAG, "openProfileSwitcher failed", e);
        }
      }
    });
  }

  /** The stored profile count — the About pane shows its switch row only
   *  when this is greater than one. Never throws. */
  @JavascriptInterface
  public int profileCount() {
    try {
      MainActivity m = main();
      return m == null ? 0 : m.profileCount();
    } catch (Exception e) {
      return 0;
    }
  }

  /** One-tap switch to the other profile when exactly two are stored, through
   *  the same path as the switcher dialog. True = a switch (or sign-in) was
   *  queued or a repeat tap was ignored; false = not exactly two profiles /
   *  current unknown, nothing done.
   *  Never throws. */
  @JavascriptInterface
  public boolean switchToNextProfile() {
    try {
      MainActivity m = main();
      return m != null && m.switchToNextProfile();
    } catch (Exception e) {
      return false;
    }
  }

  /** The current profile's directory label, "" when unknown. Never throws. */
  @JavascriptInterface
  public String currentProfileLabel() {
    try {
      MainActivity m = main();
      return m == null ? "" : m.currentProfileLabel();
    } catch (Exception e) {
      return "";
    }
  }

  private MainActivity main() {
    return activity instanceof MainActivity ? (MainActivity) activity : null;
  }
}
