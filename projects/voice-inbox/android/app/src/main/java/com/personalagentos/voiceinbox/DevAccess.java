package com.personalagentos.voiceinbox;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.util.Log;

/**
 * Re-asserts developer debugging so the operator's adb sessions survive
 * reboots and Wi-Fi changes.
 *
 * <p>Two Settings.Global keys are written: {@code adb_enabled} (USB debugging)
 * and {@code adb_wifi_enabled} (wireless debugging). Android itself reverts
 * {@code adb_wifi_enabled} to 0 whenever the phone is not a Wi-Fi client, so a
 * one-shot write at startup is not enough: {@link #registerWifiRearm} re-runs
 * {@link #ensureDebugging} every time a Wi-Fi network becomes available, which
 * is what makes wireless debugging stick.
 *
 * <p>The fixed wireless-adb tcp port (5555) cannot be set by an app — that
 * needs shell/root ({@code adb tcpip 5555}); it is pinned from the PC side.
 *
 * <p>Requires WRITE_SECURE_SETTINGS (pm-granted once). Without the grant the
 * writes throw SecurityException, which is a silent no-op here.
 *
 * <p>NEVER READ any Settings.Secure / Settings.Global key: Android 12+ throws
 * on restricted reads and a past release crashed exactly that way. Writes only.
 */
final class DevAccess {

  private static final String TAG = "VoiceInbox";

  private DevAccess() {}

  /** Writes adb_enabled=1 then adb_wifi_enabled=1; each independently fail-safe. */
  static void ensureDebugging(Context context) {
    try {
      android.provider.Settings.Global.putInt(
          context.getContentResolver(), "adb_enabled", 1);
    } catch (SecurityException e) {
      // WRITE_SECURE_SETTINGS grant absent -> stays manual.
    } catch (Exception e) {
      Log.w(TAG, "adb_enabled re-arm failed", e);
    }
    try {
      android.provider.Settings.Global.putInt(
          context.getContentResolver(), "adb_wifi_enabled", 1);
    } catch (SecurityException e) {
      // WRITE_SECURE_SETTINGS grant absent -> stays manual.
    } catch (Exception e) {
      Log.w(TAG, "adb_wifi_enabled re-arm failed", e);
    }
  }

  /** Re-arms on every Wi-Fi join. Returns the callback to unregister, or null on failure. */
  static ConnectivityManager.NetworkCallback registerWifiRearm(Context context) {
    try {
      final Context appContext = context.getApplicationContext();
      ConnectivityManager cm = context.getSystemService(ConnectivityManager.class);
      NetworkRequest request = new NetworkRequest.Builder()
          .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
          .build();
      ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
        @Override
        public void onAvailable(Network network) {
          ensureDebugging(appContext);
        }
      };
      cm.registerNetworkCallback(request, callback);
      return callback;
    } catch (Exception e) {
      Log.w(TAG, "wifi re-arm registration failed", e);
      return null;
    }
  }

  /** Null-safe counterpart of {@link #registerWifiRearm}. */
  static void unregisterWifiRearm(Context context, ConnectivityManager.NetworkCallback callback) {
    if (callback == null) return;
    try {
      ConnectivityManager cm = context.getSystemService(ConnectivityManager.class);
      cm.unregisterNetworkCallback(callback);
    } catch (Exception e) {
      Log.w(TAG, "wifi re-arm unregister failed", e);
    }
  }
}
