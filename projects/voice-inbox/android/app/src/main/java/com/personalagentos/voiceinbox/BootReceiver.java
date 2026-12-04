package com.personalagentos.voiceinbox;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * Re-arms the notification service after a reboot, so notifications resume
 * without the operator having to open the app. A refused start (background
 * restrictions on some OEM builds) is logged, never fatal — the service is
 * also re-asserted on every app launch. Also re-arms USB + wireless debugging
 * via {@link DevAccess#ensureDebugging} (a no-op without WRITE_SECURE_SETTINGS).
 */
public class BootReceiver extends BroadcastReceiver {
  @Override
  public void onReceive(Context context, Intent intent) {
    if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
    try {
      NotificationService.start(context);
    } catch (Exception e) {
      Log.w("VoiceInbox", "boot start refused", e);
    }
    // Re-assert USB + wireless debugging (silent no-op without the pm grant).
    DevAccess.ensureDebugging(context);
  }
}
