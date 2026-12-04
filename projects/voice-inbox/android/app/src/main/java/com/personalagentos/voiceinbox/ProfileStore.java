package com.personalagentos.voiceinbox;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * The SharedPreferences codec + directory merge for the phone's profiles
 * (WP-13, cloud gateway; SPEC contracts 13.2-13.6). Pure JVM class — no
 * Android types: callers hand in the prefs map and apply the returned values,
 * under {@link #LOCK} for every read-modify-write (contract 13.6a).
 */
public final class ProfileStore {

  /** The SharedPreferences file name (unchanged from the legacy app). */
  public static final String PREFS = "voice-inbox-native";
  /** The legacy single-origin session key, read once for adoption. */
  public static final String LEGACY_TOKEN_KEY = "session_token";
  /** Extra name on notification tap intents (contract 13.8). */
  public static final String EXTRA_PROFILE_ID = "profile_id";
  /** Launcher shortcut action: open the app straight into one profile. */
  public static final String ACTION_OPEN_PROFILE = "com.personalagentos.voiceinbox.action.OPEN_PROFILE";

  public static final String KEY_COUNT = "profiles.count";
  public static final String KEY_CURRENT = "profiles.current";
  public static final String KEY_DICTATION = "dictation.profile";
  public static final String KEY_DIR_TOKEN = "gateway.dir_token";
  public static final String KEY_DIR_REFRESHED_MS = "gateway.dir_refreshed_ms";
  public static final String KEY_HANDOFF_VERIFIER = "gateway.handoff_verifier";
  public static final String KEY_HANDOFF_CREATED_MS = "gateway.handoff_created_ms";

  /**
   * Contract 13.6a: every read-modify-write of the profile keys, app-wide,
   * holds this lock. A writer re-reads prefs INSIDE the lock, changes only the
   * profiles it means to change ({@link #replace}), and writes back.
   */
  public static final Object LOCK = new Object();

  private static final String[] FIELD_SUFFIXES = {
      "instance_id", "label", "direct", "relay", "role", "sign_in",
      "session", "tenant", "last_path"};

  private ProfileStore() {
  }

  // --- codec ------------------------------------------------------------------

  /**
   * Reads profiles 0..count-1 out of the prefs map. A missing or malformed
   * count decodes to no profiles; a malformed or missing per-profile field
   * reads as "".
   */
  public static List<Profile> decode(Map<String, ?> prefs) {
    List<Profile> out = new ArrayList<Profile>();
    if (prefs == null) return out;
    int count = intOf(prefs.get(KEY_COUNT), -1);
    if (count < 0) return out;
    for (int i = 0; i < count; i++) {
      String prefix = "profile." + i + ".";
      out.add(new Profile(
          str(prefs.get(prefix + FIELD_SUFFIXES[0])),
          str(prefs.get(prefix + FIELD_SUFFIXES[1])),
          str(prefs.get(prefix + FIELD_SUFFIXES[2])),
          str(prefs.get(prefix + FIELD_SUFFIXES[3])),
          str(prefs.get(prefix + FIELD_SUFFIXES[4])),
          str(prefs.get(prefix + FIELD_SUFFIXES[5])),
          str(prefs.get(prefix + FIELD_SUFFIXES[6])),
          str(prefs.get(prefix + FIELD_SUFFIXES[7])),
          str(prefs.get(prefix + FIELD_SUFFIXES[8]))));
    }
    return out;
  }

  /** The count plus every field of every profile. */
  public static Map<String, String> encode(List<Profile> profiles) {
    Map<String, String> out = new LinkedHashMap<String, String>();
    int n = profiles == null ? 0 : profiles.size();
    out.put(KEY_COUNT, String.valueOf(n));
    for (int i = 0; i < n; i++) {
      Profile p = profiles.get(i);
      if (p == null) p = new Profile("", "", "", "", "", "", "", "", "");
      String prefix = "profile." + i + ".";
      out.put(prefix + FIELD_SUFFIXES[0], p.instanceId);
      out.put(prefix + FIELD_SUFFIXES[1], p.label);
      out.put(prefix + FIELD_SUFFIXES[2], p.directOrigin);
      out.put(prefix + FIELD_SUFFIXES[3], p.relayOrigin);
      out.put(prefix + FIELD_SUFFIXES[4], p.role);
      out.put(prefix + FIELD_SUFFIXES[5], p.signInEmail);
      out.put(prefix + FIELD_SUFFIXES[6], p.sessionToken);
      out.put(prefix + FIELD_SUFFIXES[7], p.tenantId);
      out.put(prefix + FIELD_SUFFIXES[8], p.lastPath);
    }
    return out;
  }

  /**
   * Every "profile.*" key currently present. The caller removes these before
   * applying an {@link #encode} result (the count may have shrunk).
   */
  public static List<String> profileKeysToClear(Map<String, ?> prefs) {
    List<String> out = new ArrayList<String>();
    if (prefs == null) return out;
    for (String k : prefs.keySet()) {
      if (k != null && k.startsWith("profile.")) out.add(k);
    }
    return out;
  }

  /**
   * Upgrade adoption (contract 13.4): the stored profiles when any exist; else
   * one adopted profile carrying the legacy token on the normalized legacy
   * origin when the legacy token AND a valid legacy origin exist; else none.
   */
  public static List<Profile> adoptLegacy(Map<String, ?> prefs, String legacyInboxUrl) {
    List<Profile> existing = decode(prefs);
    if (!existing.isEmpty()) return existing;
    String token = str(prefs == null ? null : prefs.get(LEGACY_TOKEN_KEY));
    String origin = normalizeOrigin(legacyInboxUrl);
    List<Profile> out = new ArrayList<Profile>();
    if (!token.isEmpty() && !origin.isEmpty()) {
      out.add(new Profile("", "", origin, "", "", "", token, "", ""));
    }
    return out;
  }

  // --- directory merge (contract 13.4) -----------------------------------------

  /**
   * Merges the current profiles with the directory. Result order: directory
   * order, then session-holding profiles the directory no longer lists (kept
   * unchanged — a transient gateway miss must not wipe a working session; its
   * own 401 clears it, and the next merge then drops it), then unmatched
   * adopted profiles. Per entry: an existing profile matches by instanceId and
   * is updated with its session kept; else an adopted profile on the same
   * direct origin is converted with its session kept; else the entry becomes a
   * new profile without a session.
   */
  public static List<Profile> mergeDirectory(List<Profile> current, List<DirectoryEntry> dir) {
    List<Profile> cur = current == null ? new ArrayList<Profile>() : current;
    List<DirectoryEntry> entries = dir == null ? new ArrayList<DirectoryEntry>() : dir;
    List<Profile> out = new ArrayList<Profile>();
    boolean[] used = new boolean[cur.size()];
    for (DirectoryEntry e : entries) {
      if (e == null) continue;
      String id = nz(e.instanceId);
      Profile matched = null;
      if (!id.isEmpty()) {
        for (int i = 0; i < cur.size(); i++) {
          Profile p = cur.get(i);
          if (!used[i] && p.instanceId.equals(id)) {
            matched = p;
            used[i] = true;
            break;
          }
        }
      }
      if (matched == null) {
        // An adopted profile on the same direct origin converts, session kept.
        for (int i = 0; i < cur.size(); i++) {
          Profile p = cur.get(i);
          if (!used[i] && p.instanceId.isEmpty() && p.directOrigin.equals(nz(e.directOrigin))) {
            matched = p;
            used[i] = true;
            break;
          }
        }
      }
      if (matched != null) {
        out.add(matched.withDirectory(e));
      } else {
        out.add(new Profile(id, nz(e.label), nz(e.directOrigin), nz(e.relayOrigin),
            nz(e.role), nz(e.signInEmail), "", "", ""));
      }
    }
    for (int i = 0; i < cur.size(); i++) {
      Profile p = cur.get(i);
      if (!used[i] && !p.instanceId.isEmpty() && p.hasSession()) out.add(p);
    }
    for (int i = 0; i < cur.size(); i++) {
      Profile p = cur.get(i);
      if (!used[i] && p.instanceId.isEmpty()) out.add(p);
    }
    return out;
  }

  // --- origins ------------------------------------------------------------------

  /**
   * The same rule as relay/gateway-protocol.js normalizeOrigin: https, or http
   * only for 127.0.0.1/localhost; no path beyond "/", no query, no fragment,
   * no userinfo; lowercased; anything else "".
   */
  public static String normalizeOrigin(String url) {
    if (url == null || url.isEmpty()) return "";
    URI u;
    try {
      u = new URI(url);
    } catch (URISyntaxException e) {
      return "";
    }
    String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
    boolean https = "https".equals(scheme);
    boolean loopbackHttp = false;
    if ("http".equals(scheme) && u.getHost() != null) {
      String host = u.getHost().toLowerCase(Locale.ROOT);
      loopbackHttp = "127.0.0.1".equals(host) || "localhost".equals(host);
    }
    if (!https && !loopbackHttp) return "";
    if (u.getRawUserInfo() != null || u.getRawQuery() != null || u.getRawFragment() != null) return "";
    String path = u.getRawPath();
    if (path != null && !path.isEmpty() && !path.equals("/")) return "";
    String host = u.getHost();
    if (host == null || host.isEmpty()) return "";
    int port = u.getPort();
    // WHATWG URL parity (gateway-protocol.js url.host): the scheme's default port is elided.
    if (port != -1 && port == (https ? 443 : 80)) port = -1;
    return scheme + "://" + host.toLowerCase(Locale.ROOT) + (port != -1 ? ":" + port : "");
  }

  /** True when the page url's normalized origin is this profile's direct or non-empty relay origin. */
  public static boolean originMatches(Profile p, String pageUrl) {
    if (p == null) return false;
    String page = normalizeOrigin(pageUrl);
    if (page.isEmpty()) return false;
    return page.equals(nz(p.directOrigin)) || (p.hasRelay() && page.equals(p.relayOrigin));
  }

  // --- lookups ------------------------------------------------------------------

  /** The profile with this key(), or null when absent. */
  public static Profile find(List<Profile> profiles, String key) {
    if (profiles == null || key == null) return null;
    for (Profile p : profiles) {
      if (p != null && p.key().equals(key)) return p;
    }
    return null;
  }

  /**
   * Launcher shortcut entries: up to max {key, label} pairs in list order, one
   * per distinct non-empty key. The label is the profile label, else the host
   * of its directOrigin, else the key. Fewer than two distinct profiles (or a
   * null list) yields an empty list: a single profile needs no switch shortcut.
   */
  public static List<String[]> shortcutEntries(List<Profile> profiles, int max) {
    List<String[]> out = new ArrayList<String[]>();
    if (profiles == null) return out;
    List<String[]> all = new ArrayList<String[]>();
    for (Profile p : profiles) {
      if (p == null) continue;
      String key = p.key();
      if (key == null || key.isEmpty()) continue;
      boolean dup = false;
      for (String[] e : all) {
        if (e[0].equals(key)) {
          dup = true;
          break;
        }
      }
      if (dup) continue;
      String label = nz(p.label);
      if (label.isEmpty()) label = hostOf(p.directOrigin);
      if (label.isEmpty()) label = key;
      all.add(new String[] {key, label});
    }
    if (all.size() < 2) return out;
    for (String[] e : all) {
      if (out.size() >= max) break;
      out.add(e);
    }
    return out;
  }

  private static String hostOf(String origin) {
    try {
      String h = new URI(nz(origin)).getHost();
      return h == null ? "" : h;
    } catch (URISyntaxException e) {
      return "";
    }
  }

  /**
   * One-tap switch (contract 13.7 extension, 2026-11-23): the key() of the
   * profile that is NOT current, but only when exactly two profiles are stored
   * and currentKey matches exactly one of them; otherwise null.
   */
  public static String otherProfileKey(List<Profile> profiles, String currentKey) {
    if (profiles == null || profiles.size() != 2 || currentKey == null) return null;
    Profile p0 = profiles.get(0);
    Profile p1 = profiles.get(1);
    if (p0 == null || p1 == null) return null;
    boolean is0 = p0.key().equals(currentKey);
    boolean is1 = p1.key().equals(currentKey);
    if (is0 == is1) return null;
    return is0 ? p1.key() : p0.key();
  }

  /**
   * Keeps the current/dictation pointer on the same profile across a
   * legacy-to-directory key change (2026-11-23): oldKey when it still names a
   * profile in after; else, when oldKey named a profile in before with a
   * directOrigin, the key() of the first profile in after on that origin;
   * else oldKey unchanged. Null/empty oldKey is returned as-is; null lists
   * count as empty.
   */
  public static String carryKey(String oldKey, List<Profile> before, List<Profile> after) {
    if (oldKey == null || oldKey.isEmpty()) return oldKey;
    if (find(after, oldKey) != null) return oldKey;
    Profile old = find(before, oldKey);
    if (old == null || nz(old.directOrigin).isEmpty() || after == null) return oldKey;
    for (Profile p : after) {
      if (p != null && old.directOrigin.equals(p.directOrigin)) return p.key();
    }
    return oldKey;
  }

  /**
   * The current profile's directory label (contract 13.7 extension,
   * 2026-11-23); "" when the key is unknown or the label is empty (an adopted
   * legacy profile). Never null.
   */
  public static String labelOf(List<Profile> profiles, String currentKey) {
    Profile p = find(profiles, currentKey);
    return p == null || p.label == null ? "" : p.label;
  }

  /** The stored KEY_CURRENT when it names a profile, else the first profile's key, else "". */
  public static String currentKey(Map<String, ?> prefs, List<Profile> profiles) {
    return storedKey(prefs, profiles, KEY_CURRENT);
  }

  /** The stored KEY_DICTATION when it names a profile, else the first profile's key, else "". */
  public static String dictationKey(Map<String, ?> prefs, List<Profile> profiles) {
    return storedKey(prefs, profiles, KEY_DICTATION);
  }

  private static String storedKey(Map<String, ?> prefs, List<Profile> profiles, String key) {
    if (profiles == null || profiles.isEmpty()) return "";
    if (prefs != null) {
      String stored = str(prefs.get(key));
      if (!stored.isEmpty() && find(profiles, stored) != null) return stored;
    }
    return profiles.get(0).key();
  }

  /** A new list with the profile of the same key() replaced (appended when absent); the input is untouched. */
  public static List<Profile> replace(List<Profile> profiles, Profile updated) {
    List<Profile> out = new ArrayList<Profile>();
    if (profiles != null) out.addAll(profiles);
    if (updated == null) return out;
    for (int i = 0; i < out.size(); i++) {
      Profile p = out.get(i);
      if (p != null && p.key().equals(updated.key())) {
        out.set(i, updated);
        return out;
      }
    }
    out.add(updated);
    return out;
  }

  // --- helpers ------------------------------------------------------------------

  private static String str(Object o) {
    return o == null ? "" : String.valueOf(o);
  }

  private static String nz(String s) {
    return s == null ? "" : s;
  }

  private static int intOf(Object o, int fallback) {
    if (o instanceof Number) return ((Number) o).intValue();
    if (o instanceof String) {
      try {
        return Integer.parseInt(((String) o).trim());
      } catch (NumberFormatException e) {
        return fallback;
      }
    }
    return fallback;
  }
}
