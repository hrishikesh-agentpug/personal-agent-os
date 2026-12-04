package com.personalagentos.voiceinbox;

import android.accessibilityservice.AccessibilityService;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import android.widget.Toast;

import java.util.List;

/**
 * Accessibility service for dictation — the ONLY user-visible owner.
 * Minimal-declared (res/xml/dictation_accessibility.xml is the SOLE
 * declaration: windows-changed and view-focus events, canRetrieveWindowContent,
 * feedbackGeneric — the Wispr Flow shape; no setServiceInfo in code, the old
 * service's code-side re-assert was the bug class this wave removes).
 *
 * Owns the floating bubble (field-gated via A11yBubblePolicy over
 * FieldFocusPolicy node facts + BubbleDenylist), stamps the capture's target
 * app from the tapped field's package, and delivers finished text into the
 * focused editable (ACTION_SET_TEXT append semantics → ACTION_PASTE →
 * clipboard + toast — self-fallback-complete, same shape as the deleted
 * insert-only service at efcdee2~1).
 *
 * Insert-only, never key observation; queries nodes on demand at event time
 * and recycles every obtained node — no node state held across events.
 *
 * Re-check signals (2.0.6, operator sign-off 2026-11-30): the bubble is
 * re-evaluated on every windows-changed event AND every view-focus event.
 * With windows-changed alone (2.0.5) X's inline reply box held input focus
 * with no bubble — the last window event had landed while the box was still
 * being built, and nothing made the service look again. An event-driven eval
 * that leaves the bubble hidden also arms two delayed re-checks, because a
 * window event can arrive a moment before the field is ready. Input focus
 * can also sit on a plain container while the keyboard serves the box beside
 * it (X's post-page reply bar): the bubble then takes the box the insertion
 * search would use — never when nothing holds focus, and only while a keyboard is on screen
 * (regression report 2026-11-30: ungated, the search floated the bubble over
 * every screen that merely CONTAINS an unused text box - the home screen, a
 * feed, a web page - because input focus there sits on a plain container).
 *
 * The bubble itself stays on only while a keyboard is on screen or a capture
 * is in flight (operator report 2026-12-01: a box that kept input focus after
 * the keyboard closed kept the bubble on until the user left the app).
 */
public class DictationAccessibilityService extends AccessibilityService {

  private static final String TAG = "VoiceInbox";

  /** Delayed looks after an event-driven eval that left the bubble hidden. */
  static final long[] RECHECK_DELAYS_MS = {300, 1000};

  /** Static instance reference set in onServiceConnected for DictationService to call. */
  public static volatile DictationAccessibilityService INSTANCE;

  private DictationBubbleView bubble;
  private boolean bubbleShown = false;
  /** Mirror of DictationService.captureInFlight, updated by the C7 push. */
  private boolean captureInFlight = false;
  private SharedPreferences prefs;
  /** Re-check timer — every callback runs on the main thread, like the events. */
  private final Handler main = new Handler(Looper.getMainLooper());
  /** Bumped to retire every pending re-check; a runnable runs only on its own token. */
  private int recheckToken = 0;
  private final SharedPreferences.OnSharedPreferenceChangeListener prefListener =
      new SharedPreferences.OnSharedPreferenceChangeListener() {
        @Override
        public void onSharedPreferenceChanged(SharedPreferences p, String key) {
          if ("dictation_bubble_enabled".equals(key)) evalBubble("pref", false);
        }
      };

  @Override
  protected void onServiceConnected() {
    super.onServiceConnected();
    INSTANCE = this;
    prefs = getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE);
    prefs.registerOnSharedPreferenceChangeListener(prefListener);
    // Catch the state the service binds into (a field may already be focused,
    // and its hierarchy may still be settling).
    evalBubble("connected", true);
  }

  @Override
  public void onAccessibilityEvent(AccessibilityEvent event) {
    if (event == null) return;
    int type = event.getEventType();
    // The two signals that can change the answer: a window came or went, or
    // input focus moved. Operator sign-off 2026-11-30: with windows-changed
    // alone, X's inline reply box held focus with no bubble — the last window
    // event had landed while the box was still being built and nothing made
    // the service look again.
    if (type == AccessibilityEvent.TYPE_WINDOWS_CHANGED) {
      evalBubble("windows", true);
    } else if (type == AccessibilityEvent.TYPE_VIEW_FOCUSED) {
      evalBubble("focus", true);
    }
  }

  @Override
  public void onInterrupt() {
    cancelRechecks();
    hideBubble();
    INSTANCE = null;
  }

  @Override
  public void onDestroy() {
    cancelRechecks();
    hideBubble(); // never leak the overlay window (the IME's own rule)
    if (prefs != null) {
      try { prefs.unregisterOnSharedPreferenceChangeListener(prefListener); }
      catch (Exception e) { /* listener already gone */ }
      prefs = null;
    }
    INSTANCE = null;
    super.onDestroy();
  }

  // --- Bubble (C2/C3/C4) ----------------------------------------------------

  /**
   * Recompute bubble visibility: every windows-changed event, every view-focus
   * event, every pref change, every capture-state push, and the delayed
   * re-checks an event-driven eval arms. Facts are gathered per eval and
   * nothing is held across events (queries on demand). One log line per eval
   * carries the facts that decided it — never a field's text.
   *
   * @param trigger what caused this eval (log only)
   * @param armRechecks true for event-driven evals: a hidden result arms the
   *        delayed re-checks. A re-check passes false, so an idle screen is
   *        never polled.
   */
  private void evalBubble(String trigger, boolean armRechecks) {
    boolean fieldEligible = false;
    boolean keyboardUp = isKeyboardUp();
    String fieldPackage = null;
    String facts = "window=none";
    AccessibilityNodeInfo root = getRootInActiveWindow();
    if (root != null) {
      AccessibilityNodeInfo focus = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
      boolean focusPresent = focus != null;
      boolean focusEditable = focusPresent && focus.isEditable();
      String focusName = focusPresent ? String.valueOf(focus.getClassName()) : "none";
      // The focused box when it is editable; otherwise the box the insertion
      // search would hand text to — input focus can sit on a plain container
      // while the keyboard serves the box beside it (X's post-page reply bar).
      AccessibilityNodeInfo field = focusEditable ? focus : null;
      boolean searchFound = false;
      if (A11yBubblePolicy.searchAllowed(focusPresent, focusEditable, keyboardUp)) {
        field = findEditableDfs(root);
        searchFound = field != null;
      }
      if (!A11yBubblePolicy.fieldCounts(focusPresent, focusEditable, searchFound)) {
        field = null;
      }
      if (field == null) {
        facts = "window=" + root.getPackageName() + " focus=" + focusName + " field=none";
      } else {
        CharSequence pkgSeq = field.getPackageName();
        fieldPackage = pkgSeq == null ? null : pkgSeq.toString();
        fieldEligible = FieldFocusPolicy.dictatable(
            field.isEditable(), field.isPassword(), field.getInputType());
        facts = "window=" + root.getPackageName() + " focus=" + focusName
            + " field=" + field.getClassName() + " id=" + field.getViewIdResourceName()
            + " pkg=" + fieldPackage + " editable=" + field.isEditable()
            + " password=" + field.isPassword() + " inputType=" + field.getInputType()
            + (focusEditable ? "" : " via=search");
      }
      if (field != null && field != focus) recycleNode(field);
      if (focus != null) recycleNode(focus);
      recycleNode(root);
    }
    boolean deniedOrSelf = fieldPackage != null
        && (getPackageName().equals(fieldPackage)
            || BubbleDenylist.isDenied(fieldPackage));
    boolean toggleOn = prefs != null
        && prefs.getBoolean("dictation_bubble_enabled", false);
    // On screen only while the user is typing: a dictatable box with the
    // keyboard up, or a capture in flight. The keyboard going down arrives as
    // a windows-changed event, so closing it takes the bubble at once (operator
    // report 2026-12-01: with the keyboard closed a focused box kept the bubble
    // on until the user left the app).
    boolean show = A11yBubblePolicy.decide(
        toggleOn, captureInFlight, fieldEligible, deniedOrSelf, keyboardUp);
    Log.d(TAG, "bubbleEval trigger=" + trigger + " " + facts + " keyboard=" + keyboardUp
        + " toggle=" + toggleOn
        + " eligible=" + fieldEligible + " denied=" + deniedOrSelf + " show=" + show);
    if (show && !bubbleShown) {
      showBubble();
    } else if (!show && bubbleShown) {
      hideBubble();
    }
    if (show) {
      cancelRechecks();
    } else if (armRechecks) {
      scheduleRechecks();
    }
  }

  /**
   * Whether a keyboard window is on screen. Read once per eval, for the search
   * gate and the eval log. The window list is only reported to a service that
   * asks for it (flagRetrieveInteractiveWindows, the SOLE flag in the
   * declaration), and the input-method window is in it only while a keyboard
   * is up.
   */
  private boolean isKeyboardUp() {
    boolean keyboardUp = false;
    List<AccessibilityWindowInfo> windows = getWindows();
    if (windows != null) {
      for (AccessibilityWindowInfo window : windows) {
        if (window.getType() == AccessibilityWindowInfo.TYPE_INPUT_METHOD) keyboardUp = true;
        window.recycle();
      }
    }
    return keyboardUp;
  }

  /**
   * Delayed looks after an event-driven eval that left the bubble hidden: a
   * window event can arrive while a field is still being built, and the
   * hierarchy settles a moment later. Two looks, then quiet — a re-check
   * never arms another, so an idle screen is never polled.
   */
  private void scheduleRechecks() {
    final int token = ++recheckToken;
    for (long delay : RECHECK_DELAYS_MS) {
      main.postDelayed(new Runnable() {
        @Override
        public void run() {
          if (token == recheckToken) evalBubble("recheck", false);
        }
      }, delay);
    }
  }

  /** Retires every pending re-check: the bubble is up, or the service stopped. */
  private void cancelRechecks() {
    recheckToken++;
    main.removeCallbacksAndMessages(null);
  }

  private void showBubble() {
    if (bubble == null) {
      bubble = new DictationBubbleView(this, new DictationBubbleView.OnTapListener() {
        @Override
        public void onBubbleTap() {
          // Qualify to the OUTER method — an unqualified call resolves to this
          // listener's own onBubbleTap() and recurses to StackOverflowError
          // (device crash 2026-11-19, RUNBOOK R6).
          DictationAccessibilityService.this.onBubbleTap();
        }
      });
    }
    bubble.show();
    bubbleShown = true;
    // Reflect a capture already in flight so a re-shown bubble never looks idle.
    bubble.setProcessing(
        DictationService.captureInFlight && !DictationService.captureActive);
    bubble.setRecording(DictationService.captureActive);
  }

  private void hideBubble() {
    if (bubble != null) bubble.hide();
    bubbleShown = false;
  }

  /**
   * The bubble tap (C4): stamp the capture's target app from the focused
   * field's package (the attribution the deleted foreground-tracking used to
   * provide; resolveForegroundPackage still filters our own package), then
   * drive the same START/STOP_RECORDING intents the IME's toggleCapture drove.
   * A tap during the PROCESSING window (captureInFlight && !captureActive) is
   * ignored — the amber arc owns that window and a second tap must never open
   * a parallel capture on top of the in-flight upload (device 2026-11-19:
   * a tap mid-transcription started a second recording, failed empty, and
   * left the bubble red).
   */
  private void onBubbleTap() {
    if (DictationService.captureInFlight && !DictationService.captureActive) {
      return; // processing — arc visible, tap is a no-op
    }
    stampRequestedTargetApp();
    boolean wasActive = DictationService.captureActive;
    Intent intent = new Intent(this, DictationService.class);
    intent.setAction(wasActive
        ? DictationService.ACTION_STOP_RECORDING
        : DictationService.ACTION_START_RECORDING);
    try {
      if (wasActive) {
        startService(intent);
      } else {
        // FGS-from-tap rides the SYSTEM_ALERT_WINDOW exemption (verified
        // granted on the operator device, intent §2; device-proven in RUNBOOK).
        startForegroundService(intent);
      }
    } catch (Exception e) {
      Log.w(TAG, "dictation capture toggle failed", e);
    }
    if (bubble != null) bubble.setRecording(!wasActive);
  }

  private void stampRequestedTargetApp() {
    String pkg = null;
    AccessibilityNodeInfo root = getRootInActiveWindow();
    if (root != null) {
      AccessibilityNodeInfo focus = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
      if (focus != null) {
        CharSequence s = focus.getPackageName();
        if (s != null) pkg = s.toString();
        recycleNode(focus);
      }
      recycleNode(root);
    }
    DictationService.requestedTargetApp =
        DictationTextCleaner.resolveForegroundPackage(pkg, null);
  }

  /**
   * Capture-state push from DictationService (C7). Mirror the flight flag,
   * retint, re-evaluate visibility. Tint order is not load-bearing — the view
   * masks recording under processing, so a stale flag can never leave the
   * core red under the amber arc.
   */
  public void updateCaptureVisual(boolean recording, boolean processing) {
    captureInFlight = recording || processing;
    if (bubble != null) {
      bubble.setProcessing(processing);
      if (!processing) {
        bubble.setRecording(recording);
      }
    }
    evalBubble("capture", false);
  }

  // --- Text insertion (C6; the efcdee2~1 chain, verbatim unless noted) -------

  /**
   * Insert the given text into the currently focused editable field.
   * Called by DictationService when transcription completes.
   * Self-fallback-complete: denylist/self refusal, SET_TEXT, PASTE, and the
   * no-route case all end at clipboard + toast. Each attempt logs its route
   * and outcome — facts only, never the dictated text.
   */
  public void insertText(String text) {
    if (text == null || text.isEmpty()) return;
    AccessibilityNodeInfo root = getRootInActiveWindow();
    if (root == null) {
      Log.i(TAG, "dictation insert method=clipboard reason=no-window");
      fallbackToClipboard(text);
      return;
    }
    AccessibilityNodeInfo target = findFocusedEditable(root);
    if (target == null) {
      recycleNode(root); // deviation from efcdee2~1 (which leaked root here)
      Log.i(TAG, "dictation insert method=clipboard reason=no-field");
      fallbackToClipboard(text);
      return;
    }
    // Denylist/self refuse: never type into a denied surface even if a capture
    // is in flight — the text goes to clipboard instead (C6, plan §6).
    CharSequence pkgSeq = target.getPackageName();
    String pkg = pkgSeq == null ? null : pkgSeq.toString();
    boolean denied = pkg != null
        && (getPackageName().equals(pkg) || BubbleDenylist.isDenied(pkg));
    boolean canSetText = !denied && hasAction(target, AccessibilityNodeInfo.ACTION_SET_TEXT);
    boolean canPaste = !denied && hasAction(target, AccessibilityNodeInfo.ACTION_PASTE);
    InsertPlan.Method method = InsertPlan.decide(canSetText, canPaste);
    if (method == InsertPlan.Method.SET_TEXT) {
      boolean ok = trySetText(target, text);
      Log.i(TAG, "dictation insert method=set_text ok=" + ok + " pkg=" + pkg);
      if (!ok) fallbackToClipboard(text);
    } else if (method == InsertPlan.Method.PASTE) {
      boolean ok = tryPaste(target, text);
      Log.i(TAG, "dictation insert method=paste ok=" + ok + " pkg=" + pkg);
      if (!ok) fallbackToClipboard(text);
    } else {
      Log.i(TAG, "dictation insert method=clipboard reason="
          + (denied ? "denied" : "no-action") + " pkg=" + pkg);
      fallbackToClipboard(text);
    }
    recycleNode(target);
    recycleNode(root);
  }

  /** Find the focused editable node, falling back to depth-first search. */
  private AccessibilityNodeInfo findFocusedEditable(AccessibilityNodeInfo root) {
    AccessibilityNodeInfo focus = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
    if (focus != null && focus.isEditable()) return focus;
    if (focus != null) recycleNode(focus);
    return findEditableDfs(root);
  }

  /** Depth-first search for an editable node. */
  private AccessibilityNodeInfo findEditableDfs(AccessibilityNodeInfo node) {
    if (node == null) return null;
    if (node.isEditable()) return node;
    for (int i = 0; i < node.getChildCount(); i++) {
      AccessibilityNodeInfo child = node.getChild(i);
      AccessibilityNodeInfo found = findEditableDfs(child);
      if (found != null) {
        if (child != found) recycleNode(child);
        return found;
      }
      if (child != null) recycleNode(child);
    }
    return null;
  }

  /** Whether the node advertises the given accessibility action. */
  private static boolean hasAction(AccessibilityNodeInfo node, int actionId) {
    List<AccessibilityNodeInfo.AccessibilityAction> actions = node.getActionList();
    for (AccessibilityNodeInfo.AccessibilityAction a : actions) {
      if (a.getId() == actionId) return true;
    }
    return false;
  }

  /**
   * Try inserting via ACTION_SET_TEXT with append semantics (read existing TEXT,
   * set TEXT + new). Returns true on success. — verbatim efcdee2~1.
   */
  private boolean trySetText(AccessibilityNodeInfo node, String text) {
    if (!node.isEnabled() || !node.isEditable()) return false;
    if (!hasAction(node, AccessibilityNodeInfo.ACTION_SET_TEXT)) return false;
    CharSequence existing = node.getText();
    CharSequence hint = node.getHintText(); // API 26+; app minSdk is 26
    CharSequence combined = DictationTextCleaner.combinedInsertText(
        existing == null ? null : existing.toString(),
        hint == null ? null : hint.toString(),
        text);
    // Append semantics: the argument bundle carries the combined text. An
    // empty-args SET_TEXT CLEARS the field, so that attempt is never made
    // (ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE requires API 26; app min is 26).
    android.os.Bundle args = new android.os.Bundle();
    args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, combined);
    return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
  }

  /** Try inserting via clipboard + ACTION_PASTE. Returns true on success. — verbatim efcdee2~1. */
  private boolean tryPaste(AccessibilityNodeInfo node, String text) {
    if (!node.isEnabled()) return false;
    if (!hasAction(node, AccessibilityNodeInfo.ACTION_PASTE)) return false;
    ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
    if (cm == null) return false;
    ClipData clip = ClipData.newPlainText("dictation", text);
    cm.setPrimaryClip(clip);
    return node.performAction(AccessibilityNodeInfo.ACTION_PASTE, android.os.Bundle.EMPTY);
  }

  /** Last resort: leave text on clipboard and show toast. — verbatim efcdee2~1. */
  private void fallbackToClipboard(String text) {
    ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
    if (cm != null) {
      ClipData clip = ClipData.newPlainText("dictation", text);
      cm.setPrimaryClip(clip);
    }
    Toast.makeText(this, "Copied — paste where you were typing", Toast.LENGTH_LONG).show();
  }

  private void recycleNode(AccessibilityNodeInfo node) {
    if (node != null) node.recycle();
  }
}
