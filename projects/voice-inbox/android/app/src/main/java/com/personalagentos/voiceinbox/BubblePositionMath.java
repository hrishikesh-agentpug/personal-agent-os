package com.personalagentos.voiceinbox;

/**
 * Pure bubble position math — no Android types, JVM-tested.
 * Ported from open-source bubble mechanics (increase21/rn-floating-bubble, MIT;
 * EasyFloat/princekin-f, Apache-2.0; chat-head demos) — mechanics only:
 * overlay window params, drag via updateViewLayout, edge snap via
 * ValueAnimator + OvershootInterpolator, circle-clipped icon.
 */
public final class BubblePositionMath {

  private BubblePositionMath() {}

  /**
   * Clamp the bubble's center so the entire bubble stays on screen.
   *
   * @param rawX        proposed center X (dp or px, same unit as screenWidth/bubbleSize)
   * @param screenWidth full screen width in same unit
   * @param bubbleSize  bubble diameter in same unit
   * @return clamped center X
   */
  public static int clampX(int rawX, int screenWidth, int bubbleSize) {
    int half = bubbleSize / 2;
    int min = half;
    int max = screenWidth - half;
    if (rawX < min) return min;
    if (rawX > max) return max;
    return rawX;
  }

  /**
   * Compute the edge-snap target X (center) for the nearer horizontal edge.
   *
   * @param currentX    current bubble center X
   * @param screenWidth full screen width
   * @param bubbleSize  bubble diameter
   * @return target center X (left edge half or right edge half)
   */
  public static int snapTargetX(int currentX, int screenWidth, int bubbleSize) {
    int half = bubbleSize / 2;
    int leftTarget = half;
    int rightTarget = screenWidth - half;
    int distLeft = Math.abs(currentX - leftTarget);
    int distRight = Math.abs(currentX - rightTarget);
    return distLeft <= distRight ? leftTarget : rightTarget;
  }
}