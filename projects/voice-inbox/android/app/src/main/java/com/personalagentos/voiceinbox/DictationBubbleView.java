package com.personalagentos.voiceinbox;

import android.animation.ValueAnimator;
import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.RectF;
import android.graphics.drawable.GradientDrawable;
import android.provider.Settings;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.LinearInterpolator;
import android.view.animation.OvershootInterpolator;
import android.widget.FrameLayout;
import android.widget.ImageView;

/**
 * The floating dictation bubble: a circular, circle-clipped mic button added
 * to the WindowManager as a TYPE_APPLICATION_OVERLAY. Draggable; snaps to the
 * nearer horizontal edge on release (BubblePositionMath); a tap (within the
 * touch slop and ~200 ms) toggles recording via the caller's callback.
 *
 * Visual model (2026-11-18 polish): the WINDOW is larger than the core button
 * (DP_WINDOW 68 over DP_CORE 50) so state effects can draw OUTSIDE the core
 * without clipping — a breathing pulse ring while recording and a rotating
 * amber arc while processing. The core is a vertical-gradient disc with a
 * hairline border and a real drop shadow (elevation on the clipped core).
 * Show animates a fade+scale-in; tap gives a press-scale cue.
 *
 * State palette (operator feedback 2026-11-20; idle rework 2026-12-01): idle
 * and processing must not share a look — processing fills the core with an
 * amber gradient (dark mic), not just the thin arc. The idle core is a faint
 * glass tint — dark glass in day mode, light glass in night mode (the system
 * UI_MODE_NIGHT_MASK flag) — with a green mic glyph; the operator found the
 * old opaque slate discs ugly and asked for transparent or green. Recording
 * stays red in both modes.
 *
 * Owned by DictationAccessibilityService (field-gated: shown only while a
 * dictatable field is focused or a capture is in flight; before that the
 * 1.4.5 IME service, and before that DictationService hosted it always-on).
 * The caller checks Settings.canDrawOverlays
 * BEFORE calling show(). Every window call is guarded so a BadTokenException
 * or any other window-manager failure can never crash the service.
 */
final class DictationBubbleView {

  /** Tap → the service toggles record start/stop. Called on the main thread. */
  interface OnTapListener {
    void onBubbleTap();
  }

  private static final int DP_WINDOW = 68;
  private static final int DP_CORE = 50;
  private static final int TOUCH_SLOP_PX = 8;
  private static final long TAP_MAX_MS = 450;
  private static final long SNAP_MS = 250;
  private static final long SHOW_MS = 220;
  private static final long PRESS_MS = 90;
  private static final long PULSE_MS = 1100;
  private static final float PRESS_SCALE = 0.86f;

  private static final int COLOR_CORE_TOP = Color.argb(64, 30, 34, 42);
  private static final int COLOR_CORE_BOTTOM = Color.argb(64, 16, 19, 24);
  private static final int COLOR_CORE_STROKE = Color.argb(130, 255, 255, 255);
  private static final int COLOR_IDLE_NIGHT_TOP = Color.argb(76, 205, 214, 235);
  private static final int COLOR_IDLE_NIGHT_BOTTOM = Color.argb(76, 150, 165, 200);
  private static final int COLOR_IDLE_NIGHT_STROKE = Color.argb(140, 230, 238, 252);
  private static final int COLOR_REC_TOP = Color.argb(235, 214, 60, 60);
  private static final int COLOR_REC_BOTTOM = Color.argb(235, 158, 24, 24);
  private static final int COLOR_PROCESSING = Color.argb(255, 255, 176, 32);
  private static final int COLOR_PROC_TOP = Color.argb(245, 255, 188, 54);
  private static final int COLOR_PROC_BOTTOM = Color.argb(245, 212, 128, 8);
  private static final int COLOR_PROC_STROKE = Color.argb(190, 255, 226, 160);
  private static final int COLOR_MIC = Color.WHITE;
  private static final int COLOR_MIC_DARK = Color.argb(230, 46, 32, 8);
  private static final int COLOR_MIC_IDLE = Color.argb(255, 67, 160, 71);

  private final Context context;
  private final WindowManager windowManager;
  private final OnTapListener onTap;

  private FrameLayout container;
  private ImageView core;
  private PulseRingView pulseRing;
  private ProcessingArcView processingArc;
  private WindowManager.LayoutParams params;
  private int windowSizePx;
  private int coreSizePx;
  private int screenWidth;
  private int screenHeight;

  private boolean shown = false;
  private boolean recording = false;
  private boolean processing = false;
  private boolean dragging = false;
  private float downRawX;
  private float downRawY;
  private float grabOffsetX;
  private float grabOffsetY;
  private long downAt;
  private ValueAnimator snapAnimator;

  DictationBubbleView(Context context, OnTapListener onTap) {
    this.context = context;
    this.windowManager = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
    this.onTap = onTap;
  }

  /** Vertical-gradient disc for the core in a given state. */
  private GradientDrawable coreDrawable(int top, int bottom, int strokeColor, float density) {
    GradientDrawable bg = new GradientDrawable(
        GradientDrawable.Orientation.TOP_BOTTOM, new int[] {top, bottom});
    bg.setShape(GradientDrawable.OVAL);
    bg.setStroke(Math.max(1, Math.round(0.75f * density)), strokeColor);
    return bg;
  }

  /** Add the bubble window. No-op if already shown or overlay permission is missing. */
  void show() {
    if (shown) return;
    try {
      if (!Settings.canDrawOverlays(context)) return;

      float density = context.getResources().getDisplayMetrics().density;
      windowSizePx = Math.round(DP_WINDOW * density);
      coreSizePx = Math.round(DP_CORE * density);
      screenWidth = context.getResources().getDisplayMetrics().widthPixels;
      screenHeight = context.getResources().getDisplayMetrics().heightPixels;

      container = new FrameLayout(context);

      pulseRing = new PulseRingView(context, density);
      FrameLayout.LayoutParams ringLp =
          new FrameLayout.LayoutParams(coreSizePx, coreSizePx, Gravity.CENTER);
      container.addView(pulseRing, ringLp);

      processingArc = new ProcessingArcView(context, density);
      FrameLayout.LayoutParams arcLp =
          new FrameLayout.LayoutParams(coreSizePx, coreSizePx, Gravity.CENTER);
      container.addView(processingArc, arcLp);

      core = new ImageView(context);
      core.setImageDrawable(context.getDrawable(R.drawable.dictation_mic));
      core.setClipToOutline(true);
      core.setOutlineProvider(new android.view.ViewOutlineProvider() {
        @Override
        public void getOutline(android.view.View v, android.graphics.Outline outline) {
          outline.setOval(0, 0, v.getWidth(), v.getHeight());
        }
      });
      core.setElevation(8 * density); // real drop shadow below the disc
      core.setPadding(Math.round(12 * density), Math.round(12 * density),
          Math.round(12 * density), Math.round(12 * density));
      core.setContentDescription(context.getString(R.string.dictation_bubble_content_desc));
      FrameLayout.LayoutParams coreLp =
          new FrameLayout.LayoutParams(coreSizePx, coreSizePx, Gravity.CENTER);
      container.addView(core, coreLp);

      int startCenterX = BubblePositionMath.snapTargetX(screenWidth / 2, screenWidth, windowSizePx);
      int startCenterY = BubblePositionMath.clampX(screenHeight * 2 / 5, screenHeight, windowSizePx);

      params = new WindowManager.LayoutParams(
          windowSizePx, windowSizePx,
          WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
          WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
          PixelFormat.TRANSLUCENT);
      // No FLAG_LAYOUT_NO_LIMITS: the bubble must stay inside real screen bounds.
      params.gravity = Gravity.TOP | Gravity.START;
      params.x = startCenterX - windowSizePx / 2;
      params.y = startCenterY - windowSizePx / 2;

      container.setOnTouchListener(new View.OnTouchListener() {
        @Override
        public boolean onTouch(View v, MotionEvent event) {
          return handleTouch(event);
        }
      });

      windowManager.addView(container, params);
      shown = true;
      // The initial tint is the SAME seam the state setters use — palette +
      // mic tint resolved once here, so a reshow inherits the live state.
      applyVisualState();
      animateShow();
    } catch (Exception e) {
      // BadTokenException / permission race — never crash the service.
      cleanup();
    }
  }

  /** Fade + slight scale-in on show (Flow feel — appears, doesn't pop). */
  private void animateShow() {
    if (container == null) return;
    container.setAlpha(0f);
    core.setScaleX(0.6f);
    core.setScaleY(0.6f);
    container.animate().alpha(1f).setDuration(SHOW_MS)
        .setInterpolator(new DecelerateInterpolator()).start();
    core.animate().scaleX(1f).scaleY(1f).setDuration(SHOW_MS)
        .setInterpolator(new OvershootInterpolator(1.6f)).start();
  }

  /** Remove the bubble window. Safe to call repeatedly. */
  void hide() {
    if (snapAnimator != null) {
      snapAnimator.cancel();
      snapAnimator = null;
    }
    if (!shown || container == null) return;
    try {
      windowManager.removeView(container);
    } catch (Exception e) {
      // view not attached / BadTokenException — ignore.
    }
    cleanup();
  }

  /** System night mode — the idle core lightens on dark-theme backgrounds. */
  private boolean isNight() {
    return (context.getResources().getConfiguration().uiMode
        & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
  }

  /** Re-tint + restart effects for the current (recording, processing) pair. */
  private void applyVisualState() {
    if (core == null) return;
    float density = context.getResources().getDisplayMetrics().density;
    try {
      // Processing masks recording: the amber arc owns the in-flight window —
      // a stale recording flag can never leave the core red under it (device
      // 2026-11-19: a capture finishing while the flag was set stayed red).
      // Operator feedback 2026-11-20: processing also fills the core amber
      // (dark mic) so idle and processing can never read alike; the idle core
      // follows system night mode for contrast on dark-theme backgrounds.
      boolean showRecording = recording && !processing;
      int top = showRecording ? COLOR_REC_TOP
          : processing ? COLOR_PROC_TOP
          : (isNight() ? COLOR_IDLE_NIGHT_TOP : COLOR_CORE_TOP);
      int bottom = showRecording ? COLOR_REC_BOTTOM
          : processing ? COLOR_PROC_BOTTOM
          : (isNight() ? COLOR_IDLE_NIGHT_BOTTOM : COLOR_CORE_BOTTOM);
      int stroke = showRecording ? Color.argb(200, 255, 190, 190)
          : processing ? COLOR_PROC_STROKE
          : (isNight() ? COLOR_IDLE_NIGHT_STROKE : COLOR_CORE_STROKE);
      core.setBackground(coreDrawable(top, bottom, stroke, density));
      core.setColorFilter(processing ? COLOR_MIC_DARK : showRecording ? COLOR_MIC : COLOR_MIC_IDLE);
      if (pulseRing != null) pulseRing.setActive(showRecording);
      if (processingArc != null) processingArc.setActive(processing);
    } catch (Exception e) {
      // purely cosmetic — ignore.
    }
  }

  /** Recording indication: red disc + breathing pulse ring. */
  void setRecording(boolean rec) {
    recording = rec;
    applyVisualState();
  }

  /** Processing indication: rotating amber arc around the disc. */
  void setProcessing(boolean proc) {
    processing = proc;
    applyVisualState();
  }

  private boolean handleTouch(MotionEvent event) {
    switch (event.getActionMasked()) {
      case MotionEvent.ACTION_DOWN:
        downRawX = event.getRawX();
        downRawY = event.getRawY();
        downAt = android.os.SystemClock.uptimeMillis();
        grabOffsetX = downRawX - params.x;
        grabOffsetY = downRawY - params.y;
        dragging = false;
        cancelSnap();
        if (core != null) {
          core.animate().scaleX(PRESS_SCALE).scaleY(PRESS_SCALE)
              .setDuration(PRESS_MS).start();
        }
        return true;

      case MotionEvent.ACTION_MOVE: {
        float rawX = event.getRawX();
        float rawY = event.getRawY();
        if (!dragging && (Math.abs(rawX - downRawX) > TOUCH_SLOP_PX
            || Math.abs(rawY - downRawY) > TOUCH_SLOP_PX)) {
          dragging = true;
          if (core != null) {
            core.animate().scaleX(1f).scaleY(1f).setDuration(PRESS_MS).start();
          }
        }
        if (dragging) {
          int centerX = BubblePositionMath.clampX(
              Math.round(rawX - grabOffsetX + windowSizePx / 2.0f), screenWidth, windowSizePx);
          int centerY = BubblePositionMath.clampX(
              Math.round(rawY - grabOffsetY + windowSizePx / 2.0f), screenHeight, windowSizePx);
          params.x = centerX - windowSizePx / 2;
          params.y = centerY - windowSizePx / 2;
          try {
            windowManager.updateViewLayout(container, params);
          } catch (Exception e) {
            return true;
          }
        }
        return true;
      }

      case MotionEvent.ACTION_UP:
      case MotionEvent.ACTION_CANCEL: {
        boolean wasDrag = dragging;
        long elapsed = android.os.SystemClock.uptimeMillis() - downAt;
        dragging = false;
        if (core != null) {
          core.animate().scaleX(1f).scaleY(1f).setDuration(PRESS_MS).start();
        }
        if (wasDrag) {
          if (event.getActionMasked() == MotionEvent.ACTION_UP) snapToNearestEdge();
          return true;
        }
        if (event.getActionMasked() == MotionEvent.ACTION_UP
            && elapsed <= TAP_MAX_MS && onTap != null) {
          onTap.onBubbleTap();
        }
        return true;
      }

      default:
        return false;
    }
  }

  /** Animate the bubble's center X to the nearer edge (BubblePositionMath), ~250 ms overshoot. */
  private void snapToNearestEdge() {
    cancelSnap();
    final int startCenterX = params.x + windowSizePx / 2;
    final int targetCenterX =
        BubblePositionMath.snapTargetX(startCenterX, screenWidth, windowSizePx);
    snapAnimator = ValueAnimator.ofInt(startCenterX, targetCenterX);
    snapAnimator.setDuration(SNAP_MS);
    snapAnimator.setInterpolator(new OvershootInterpolator());
    snapAnimator.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
      @Override
      public void onAnimationUpdate(ValueAnimator animation) {
        if (container == null || !shown) return;
        int centerX = (Integer) animation.getAnimatedValue();
        params.x = centerX - windowSizePx / 2;
        try {
          windowManager.updateViewLayout(container, params);
        } catch (Exception e) {
          cancelSnap();
        }
      }
    });
    snapAnimator.start();
  }

  private void cancelSnap() {
    if (snapAnimator != null) {
      snapAnimator.cancel();
      snapAnimator = null;
    }
  }

  private void cleanup() {
    container = null;
    core = null;
    pulseRing = null;
    processingArc = null;
    params = null;
    shown = false;
  }

  /** Breathing red ring drawn just outside the core disc while recording. */
  private static final class PulseRingView extends View {
    private final Paint paint;
    private final float strokePx;
    private boolean active = false;
    private ValueAnimator anim;
    private float fraction = 0f; // 0 = tight, 1 = widest+faded

    PulseRingView(Context ctx, float density) {
      super(ctx);
      strokePx = Math.max(1.5f, 2f * density);
      paint = new Paint(Paint.ANTI_ALIAS_FLAG);
      paint.setStyle(Paint.Style.STROKE);
      paint.setStrokeWidth(strokePx);
      paint.setColor(COLOR_REC_TOP);
      setVisibility(GONE);
    }

    void setActive(boolean on) {
      if (on == active) return;
      active = on;
      if (anim != null) { anim.cancel(); anim = null; }
      if (on) {
        setVisibility(VISIBLE);
        anim = ValueAnimator.ofFloat(0f, 1f);
        anim.setDuration(PULSE_MS);
        anim.setRepeatCount(ValueAnimator.INFINITE);
        anim.setRepeatMode(ValueAnimator.RESTART);
        anim.setInterpolator(new LinearInterpolator());
        anim.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
          @Override public void onAnimationUpdate(ValueAnimator a) {
            fraction = (Float) a.getAnimatedValue();
            invalidate();
          }
        });
        anim.start();
      } else {
        setVisibility(GONE);
        fraction = 0f;
      }
    }

    @Override
    protected void onDraw(Canvas canvas) {
      super.onDraw(canvas);
      if (!active) return;
      float grow = fraction * (getWidth() * 0.28f);
      paint.setAlpha((int) (170 * (1f - fraction)));
      paint.setStrokeWidth(strokePx * (1f - fraction * 0.5f));
      float cx = getWidth() / 2f, cy = getHeight() / 2f;
      float r = Math.min(getWidth(), getHeight()) / 2f - strokePx + grow;
      canvas.drawCircle(cx, cy, r, paint);
    }

    @Override
    protected void onDetachedFromWindow() {
      if (anim != null) { anim.cancel(); anim = null; }
      super.onDetachedFromWindow();
    }
  }

  /** Rotating amber arc around the core disc while transcription is in flight. */
  private static final class ProcessingArcView extends View {
    private final Paint paint;
    private final float strokePx;
    private final RectF oval = new RectF();
    private boolean active = false;
    private ValueAnimator anim;
    private float startAngle = 0f;

    ProcessingArcView(Context ctx, float density) {
      super(ctx);
      strokePx = Math.max(1.5f, 2f * density);
      paint = new Paint(Paint.ANTI_ALIAS_FLAG);
      paint.setStyle(Paint.Style.STROKE);
      paint.setStrokeWidth(strokePx);
      paint.setStrokeCap(Paint.Cap.ROUND);
      paint.setColor(COLOR_PROCESSING);
      setVisibility(GONE);
    }

    void setActive(boolean on) {
      if (on == active) return;
      active = on;
      if (anim != null) { anim.cancel(); anim = null; }
      if (on) {
        setVisibility(VISIBLE);
        anim = ValueAnimator.ofFloat(0f, 360f);
        anim.setDuration(900);
        anim.setRepeatCount(ValueAnimator.INFINITE);
        anim.setInterpolator(new LinearInterpolator());
        anim.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
          @Override public void onAnimationUpdate(ValueAnimator a) {
            startAngle = (Float) a.getAnimatedValue();
            invalidate();
          }
        });
        anim.start();
      } else {
        setVisibility(GONE);
        startAngle = 0f;
      }
    }

    @Override
    protected void onDraw(Canvas canvas) {
      super.onDraw(canvas);
      if (!active) return;
      float pad = strokePx;
      oval.set(pad, pad, getWidth() - pad, getHeight() - pad);
      canvas.drawArc(oval, startAngle, 260f, false, paint);
    }

    @Override
    protected void onDetachedFromWindow() {
      if (anim != null) { anim.cancel(); anim = null; }
      super.onDetachedFromWindow();
    }
  }
}
