package com.personalagentos.voiceinbox;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;
import android.widget.Toast;

import java.io.File;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Foreground service driving dictation capture: record via MediaRecorder,
 * upload + poll through the shared DictationApiClient (ONE pipeline for every
 * capture surface), then hand the text to the accessibility bridge -
 * DictationAccessibilityService.INSTANCE.insertText over the in-process
 * bridge - with the existing clipboard + toast fallback. Since the a11y
 * return (2026-11-18) this service is the capture-only recording engine the
 * bubble taps start and stop; the bubble itself is owned by the
 * accessibility service. Lazy lifecycle (C5): created on first tap,
 * stopSelf() ~4 s after reaching a terminal state — no idle notification.
 *
 * State transitions are owned by the JVM-tested DictationStateMachine. All
 * network and file work runs on a single background executor; every UI touch
 * (toast, notification) is marshalled to the main thread.
 */
public class DictationService extends Service {

  private static final String TAG = "VoiceInbox";
  static final String ACTION_START_RECORDING = "com.personalagentos.voiceinbox.action.START_RECORDING";
  static final String ACTION_STOP_RECORDING = "com.personalagentos.voiceinbox.action.STOP_RECORDING";
  /** Graceful service shutdown (the settings toggle off path). */
  static final String ACTION_STOP_DICTATION = "com.personalagentos.voiceinbox.action.STOP_DICTATION";

  private static final String CHANNEL_ID = "dictation";
  private static final int NOTIFICATION_ID = 2001;
  private static final long POLL_INTERVAL_MS = 2000;
  private static final long POLL_TIMEOUT_MS = 5 * 60 * 1000;

  /**
   * Static capture state for the a11y bubble's tap toggle (C4): set while a
   * recording is actually running, cleared on every exit path. The tap
   * handler reads it to choose START_RECORDING vs STOP_RECORDING.
   */
  public static volatile boolean captureActive = false;

  /**
   * Any non-IDLE state (RECORDING/UPLOADING/WAITING/INSERTING) — the a11y
   * bubble's keep-visible signal (C2/C7); mirrored into the service via
   * `updateCaptureVisual`.
   */
  public static volatile boolean captureInFlight = false;

  /**
   * Target app the next capture attributes itself to. The a11y bubble tap
   * stamps the focused field's package before starting
   * (resolveForegroundPackage still filters our own package). Consumed (and
   * cleared) at recording start.
   */
  public static volatile String requestedTargetApp = null;

  /** Created in onCreate() - the Service constructor runs before Android
   *  attaches the base Context, so a field initializer here NPEs on
   *  getApplicationContext() (2026-11-16 device crash, WP-13 build). */
  private DictationApiClient client;
  private final DictationStateMachine state = DictationStateMachine.create();
  private final Handler main = new Handler(Looper.getMainLooper());
  private final ExecutorService executor = Executors.newSingleThreadExecutor();

  private MediaRecorder mediaRecorder;
  private File currentAudioFile;
  private long recordingStartedAtMs;
  private volatile boolean destroyed = false;
  /** Captured target app package for this dictation session (set at recording start). */
  private String capturedTargetApp;
  private final Runnable stopAfterGrace = new Runnable() {
    @Override
    public void run() {
      stopSelf();
    }
  };

  @Override
  public void onCreate() {
    super.onCreate();
    client = new DictationApiClient(this);
    ensureChannels(this);
    startForegroundWithNotification(buildNotification(getString(R.string.dictation_notif_starting)));
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    String action = intent != null ? intent.getAction() : null;
    if (ACTION_STOP_DICTATION.equals(action)) {
      stopSelf();
      return START_NOT_STICKY;
    }
    if (ACTION_START_RECORDING.equals(action)) {
      startRecordingAudio();
    } else if (ACTION_STOP_RECORDING.equals(action)) {
      stopRecordingAudio();
    }
    return START_NOT_STICKY;
  }

  static void ensureChannels(Context context) {
    NotificationChannel channel = new NotificationChannel(
        CHANNEL_ID,
        context.getString(R.string.dictation_channel_name),
        NotificationManager.IMPORTANCE_LOW);
    channel.setSound(null, null);
    channel.enableVibration(false);
    NotificationManager nm =
        (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
    if (nm != null) nm.createNotificationChannel(channel);
  }

  // --- Recording ------------------------------------------------------------

  private void startRecordingAudio() {
    if (state.getState() != DictationStateMachine.State.IDLE) return;
    // A new capture cancels a pending grace-stop: stopAfterGrace fires
    // stopSelf() now (its pre-a11y-return predecessor only restored a
    // notification, so the same slot was harmless then — a stale timer would
    // kill this recording mid-capture; verifier fix 2026-11-18).
    main.removeCallbacks(stopAfterGrace);
    if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
        != PackageManager.PERMISSION_GRANTED) {
      toast(getString(R.string.dictation_need_mic_permission));
      scheduleStopSelf(1000);
      return;
    }

    // Target app context: the a11y bubble tap stamps the field's package;
    // the old accessibility foreground tracking and the IME stamping are
    // both gone.
    this.capturedTargetApp = requestedTargetApp;
    requestedTargetApp = null;

    String timestamp =
        new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.getDefault()).format(new Date());
    currentAudioFile = new File(getCacheDir(), "dictation-" + timestamp + ".m4a");

    MediaRecorder recorder = new MediaRecorder();
    recorder.setAudioSource(MediaRecorder.AudioSource.MIC);
    recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
    recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
    recorder.setOutputFile(currentAudioFile.getAbsolutePath());
    recorder.setAudioEncodingBitRate(128000);
    recorder.setAudioSamplingRate(44100);

    try {
      recorder.prepare();
      recorder.start();
    } catch (Exception e) {
      Log.w(TAG, "dictation record start failed", e);
      recorder.release();
      currentAudioFile.delete();
      currentAudioFile = null;
      toast(getString(R.string.dictation_record_failed));
      scheduleStopSelf(1000);
      return;
    }

    mediaRecorder = recorder;
    recordingStartedAtMs = System.currentTimeMillis();
    state.startRecording();
    captureActive = true;
    pushCaptureVisual();
    notify(buildNotification(getString(R.string.dictation_recording)));
  }

  private void stopRecordingAudio() {
    if (state.getState() != DictationStateMachine.State.RECORDING) return;
    final MediaRecorder recorder = mediaRecorder;
    mediaRecorder = null;
    final File file = currentAudioFile;
    currentAudioFile = null;
    final long durationMs = System.currentTimeMillis() - recordingStartedAtMs;

    boolean valid = false;
    if (recorder != null) {
      try {
        recorder.stop(); // throws when no valid audio data was captured
        valid = file != null && file.length() > 0;
      } catch (Exception e) {
        Log.w(TAG, "dictation recorder.stop failed — discarding", e);
        valid = false;
      }
      try {
        recorder.release();
      } catch (Exception e) { /* already released */ }
    }

    if (!valid || file == null) {
      if (file != null) file.delete();
      toast(getString(R.string.dictation_record_failed));
      failAndReset();
      return;
    }

    state.stopRecording();
    captureActive = false;
    pushCaptureVisual();
    notify(buildNotification(getString(R.string.dictation_notif_processing)));
    final File toUpload = file;
    executor.execute(new Runnable() {
      @Override
      public void run() {
        uploadAndAwait(toUpload, durationMs);
      }
    });
  }

  // --- Upload + poll (background executor thread) ---------------------------

  private void uploadAndAwait(File audio, long durationMs) {
    String id;
    try {
      id = client.upload(audio, durationMs, capturedTargetApp);
    } catch (Exception e) {
      Log.w(TAG, "dictation upload failed", e);
      onUploadFailed();
      return;
    }
    if (id == null) {
      // No session token (the client's only null-without-throw case).
      main.post(new Runnable() {
        @Override
        public void run() {
          toast(getString(R.string.dictation_need_signin));
        }
      });
      onUploadFailed();
      return;
    }
    if (destroyed) return;
    if (!state.uploadComplete()) {
      onUploadFailed();
      return;
    }
    waitForTranscription(id);
  }

  /** Poll GET /api/v1/dictations/<id> every 2 s for up to 5 min. */
  private void waitForTranscription(String id) {
    long deadline = System.currentTimeMillis() + POLL_TIMEOUT_MS;
    while (!destroyed && System.currentTimeMillis() < deadline) {
      try {
        Thread.sleep(POLL_INTERVAL_MS);
      } catch (InterruptedException e) {
        return;
      }
      String record;
      try {
        record = client.getRecord(id);
      } catch (Exception e) {
        Log.w(TAG, "dictation poll failed once: " + e.getMessage());
        continue; // transient network error — keep polling
      }
      if (record == null) continue;
      String text;
      try {
        text = DictationApiClient.extractText(record);
      } catch (Exception e) {
        Log.w(TAG, "dictation record parse failed", e);
        text = null;
      }
      if (text != null) {
        deliverText(text);
        return;
      }
      if ("failed".equals(DictationApiClient.recordState(record))) {
        onDictationFailed();
        return;
      }
      // pending | transcribing — keep polling
    }
    // Timed out: the drain may still finish. Tell the operator to retry.
    main.post(new Runnable() {
      @Override
      public void run() {
        toast(getString(R.string.dictation_still_transcribing));
        failAndReset();
      }
    });
  }

  // --- Completion paths -----------------------------------------------------

  /**
   * Transcription done: hand the text to the accessibility bridge (main
   * thread). `insertText` inserts into the focused editable and
   * self-falls-back to clipboard; a null bridge or a thrown failure lands on
   * the existing clipboard + toast path.
   */
  private void deliverText(final String text) {
    final String clean = DictationTextCleaner.stripMessagePrefix(text);
    if (!clean.equals(text)) {
      Log.d(TAG, "dictation prefix stripped");
    }
    main.post(new Runnable() {
      @Override
      public void run() {
        if (destroyed) return;
        if (!state.transcriptionDone()) return;
        boolean delivered = false;
        DictationAccessibilityService svc = DictationAccessibilityService.INSTANCE;
        if (svc != null) {
          try {
            svc.insertText(clean);
            delivered = true; // insertText self-falls-back to clipboard inside
          } catch (Exception e) {
            Log.w(TAG, "insertText failed — copying to clipboard", e);
            delivered = false;
          }
        }
        if (!delivered) copyToClipboard(clean);
        state.insertionComplete();
        pushCaptureVisual();
        notifyTransient(getString(R.string.dictation_complete));
      }
    });
  }

  private void copyToClipboard(String text) {
    try {
      ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
      if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("dictation", text));
      toast(getString(R.string.dictation_copied));
    } catch (Exception e) {
      Log.w(TAG, "clipboard copy failed", e);
    }
  }

  private void onUploadFailed() {
    main.post(new Runnable() {
      @Override
      public void run() {
        toast(getString(R.string.dictation_failed));
        failAndReset();
      }
    });
  }

  private void onDictationFailed() {
    main.post(new Runnable() {
      @Override
      public void run() {
        toast(getString(R.string.dictation_failed));
        failAndReset();
      }
    });
  }

  /** Any failure: FAILED side-exit then back to idle. */
  private void failAndReset() {
    if (state.getState() == DictationStateMachine.State.RECORDING) {
      // Recording itself failed mid-flight; release anything held.
      releaseRecorderQuietly();
    }
    captureActive = false;
    state.fail();
    state.reset();
    pushCaptureVisual();
    notifyTransient(getString(R.string.dictation_failed));
  }

  // --- Notifications ----------------------------------------------------------

  private Notification buildNotification(String text) {
    Intent open = new Intent(this, MainActivity.class);
    PendingIntent pi = PendingIntent.getActivity(this, 0, open,
        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    return new Notification.Builder(this, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_notify)
        .setContentTitle(getString(R.string.app_name))
        .setContentText(text)
        .setContentIntent(pi)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .build();
  }

  /** Transient done/failed line — shown ~4 s, then the capture-only service
   *  stops itself (lazy lifecycle, C5; no idle notification to restore). */
  private void notifyTransient(String text) {
    main.removeCallbacks(stopAfterGrace);
    notify(buildNotification(text));
    main.postDelayed(stopAfterGrace, 4000);
  }

  /** C7 push: mirror capture state into the a11y bridge (null-safe). */
  private void pushCaptureVisual() {
    captureInFlight = state.isActive();
    DictationAccessibilityService svc = DictationAccessibilityService.INSTANCE;
    if (svc != null) {
      try {
        svc.updateCaptureVisual(captureActive, captureInFlight && !captureActive);
      } catch (Exception e) {
        Log.w(TAG, "capture visual push failed", e);
      }
    }
  }

  /** Lazy lifecycle (C5): stop after a short grace — no idle notification. */
  private void scheduleStopSelf(long delayMs) {
    main.removeCallbacks(stopAfterGrace);
    main.postDelayed(stopAfterGrace, delayMs);
  }

  private void startForegroundWithNotification(Notification notification) {
    try {
      if (Build.VERSION.SDK_INT >= 29) {
        startForeground(NOTIFICATION_ID, notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
      } else {
        startForeground(NOTIFICATION_ID, notification);
      }
    } catch (Exception e) {
      Log.w(TAG, "startForeground failed", e);
    }
  }

  private void notify(final Notification notification) {
    main.post(new Runnable() {
      @Override
      public void run() {
        NotificationManager nm =
            (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIFICATION_ID, notification);
      }
    });
  }

  private void toast(final String message) {
    main.post(new Runnable() {
      @Override
      public void run() {
        if (destroyed) return;
        Toast.makeText(DictationService.this, message, Toast.LENGTH_SHORT).show();
      }
    });
  }

  // --- Lifecycle --------------------------------------------------------------

  private void releaseRecorderQuietly() {
    MediaRecorder recorder = mediaRecorder;
    mediaRecorder = null;
    if (recorder != null) {
      try {
        recorder.stop();
      } catch (Exception e) { /* no valid data */ }
      try {
        recorder.release();
      } catch (Exception e) { /* already released */ }
    }
    if (currentAudioFile != null) {
      currentAudioFile.delete();
      currentAudioFile = null;
    }
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }

  @Override
  public void onDestroy() {
    destroyed = true;
    captureActive = false;
    captureInFlight = false;
    requestedTargetApp = null;
    pushCaptureVisual();
    main.removeCallbacksAndMessages(null);
    releaseRecorderQuietly();
    executor.shutdownNow();
    super.onDestroy();
  }
}
