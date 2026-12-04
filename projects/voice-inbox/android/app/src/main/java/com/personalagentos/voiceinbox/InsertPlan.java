package com.personalagentos.voiceinbox;

/**
 * Pure insertion plan — no Android types, JVM-tested.
 * Decides how to insert text given the target node's capabilities.
 */
public final class InsertPlan {

  private InsertPlan() {}

  public enum Method {
    SET_TEXT,
    PASTE,
    CLIPBOARD_NOTICE
  }

  /**
   * Choose the insertion method.
   *
   * @param canSetText whether ACTION_SET_TEXT is supported on the focused node
   * @param canPaste   whether ACTION_PASTE is supported
   * @return the chosen method
   */
  public static Method decide(boolean canSetText, boolean canPaste) {
    if (canSetText) return Method.SET_TEXT;
    if (canPaste) return Method.PASTE;
    return Method.CLIPBOARD_NOTICE;
  }
}