package com.personalagentos.voiceinbox;

/**
 * Whether back may pop the WebView history. The one WebView serves every
 * profile, so back must stop when the previous entry belongs to another
 * profile (or there is none): the activity then falls through to its default
 * back (leave the app), exactly as at the root.
 */
public final class ProfileHistoryPolicy {
  private ProfileHistoryPolicy() {}

  /** "Is this host the current profile's direct or relay host". */
  public interface HostCheck {
    boolean isCurrentProfileHost(String host);
  }

  public static boolean backStaysInProfile(boolean canGoBack, int currentIndex,
      String prevHost, HostCheck check) {
    if (!canGoBack || currentIndex <= 0 || prevHost == null || check == null) return false;
    return check.isCurrentProfileHost(prevHost);
  }

  /**
   * Lowercased host of a URL, or null when there is none (null, no "://",
   * empty host). Lenient on purpose: never throws, so characters strict
   * URI parsing rejects ('|', '{', '_' hosts) still yield a host.
   */
  public static String hostOf(String url) {
    if (url == null) return null;
    int s = url.indexOf("://");
    if (s < 0) return null;
    String rest = url.substring(s + 3);
    int end = rest.length();
    for (int i = 0; i < rest.length(); i++) {
      char c = rest.charAt(i);
      if (c == '/' || c == '?' || c == '#') { end = i; break; }
    }
    String auth = rest.substring(0, end);
    int at = auth.lastIndexOf('@');
    if (at >= 0) auth = auth.substring(at + 1);
    if (auth.startsWith("[")) {
      int close = auth.indexOf(']');
      auth = close < 0 ? auth : auth.substring(0, close + 1);
    } else {
      int colon = auth.indexOf(':');
      if (colon >= 0) auth = auth.substring(0, colon);
    }
    for (int i = 0; i < auth.length(); i++) {
      if (Character.isWhitespace(auth.charAt(i))) return null;  // a host never has spaces
    }
    auth = auth.toLowerCase(java.util.Locale.ROOT);
    return auth.isEmpty() ? null : auth;
  }
}
