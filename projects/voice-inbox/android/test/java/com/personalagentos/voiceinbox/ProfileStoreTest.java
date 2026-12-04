package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * JVM tests for the profile store + directory merge (WP-13, cloud gateway).
 * No Android, no device: run with android/test.ps1. Pins the SharedPreferences
 * codec, legacy adoption (contract 13.4), the directory merge rules, origin
 * normalization (the JS normalizeOrigin rule from relay/gateway-protocol.js)
 * and the per-profile origin binding (contract 13.6).
 */
public final class ProfileStoreTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    roundTrip();
    decodeMissingCount();
    decodeMalformedCount();
    adoptLegacyWithToken();
    adoptLegacyGuards();
    adoptLegacyKeepsExisting();
    mergeDirectoryD3();
    mergeDropsIdWithoutSession();
    mergeKeepsIdWithSession();
    mergeKeepsUnmatchedAdoptedLast();
    currentAndDictationKeys();
    normalizeOriginCases();
    keysToClear();
    replaceCases();
    originMatchesCases();
    otherProfileKeyAndLabelCases();
    shortcutEntryCases();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  // --- encode / decode ---------------------------------------------------------

  private static void roundTrip() {
    List<Profile> ps = Arrays.asList(
        profile("personal-pc", "Personal", "https://pc.tail.ts.net", "https://pc-relay.workers.dev",
                "operator", "owner@example.com", "tok-1", "tenant-a", "direct"),
        profile("work-mac", "Work", "https://work.tail.ts.net", "", "member",
                "member@example.com", "", "", "relay"));
    Map<String, String> enc = ProfileStore.encode(ps);
    check("encode writes the count", "2".equals(enc.get(ProfileStore.KEY_COUNT)));
    check("encode writes a per-profile session field", "tok-1".equals(enc.get("profile.0.session")));
    check("encode writes a per-profile last-path field", "relay".equals(enc.get("profile.1.last_path")));
    List<Profile> back = ProfileStore.decode(enc);
    check("round trip keeps both profiles", back.size() == 2);
    check("round trip profile 0 identical", sameProfile(ps.get(0), back.get(0)));
    check("round trip profile 1 identical", sameProfile(ps.get(1), back.get(1)));
  }

  private static void decodeMissingCount() {
    Map<String, Object> prefs = new HashMap<>();
    prefs.put("profile.0.instance_id", "orphan");
    prefs.put("profile.0.session", "tok");
    check("a count-less store decodes to no profiles", ProfileStore.decode(prefs).isEmpty());
    check("an empty store decodes to no profiles", ProfileStore.decode(new HashMap<String, Object>()).isEmpty());
  }

  private static void decodeMalformedCount() {
    Map<String, Object> prefs = new HashMap<>();
    prefs.put(ProfileStore.KEY_COUNT, "two");
    check("a non-numeric count decodes to no profiles", ProfileStore.decode(prefs).isEmpty());
    prefs.put(ProfileStore.KEY_COUNT, "1.5");
    check("a fractional count decodes to no profiles", ProfileStore.decode(prefs).isEmpty());
    prefs.put(ProfileStore.KEY_COUNT, "-3");
    check("a negative count decodes to no profiles", ProfileStore.decode(prefs).isEmpty());
  }

  // --- legacy adoption (contract 13.4) ----------------------------------------

  private static void adoptLegacyWithToken() {
    Map<String, Object> prefs = new HashMap<>();
    prefs.put(ProfileStore.LEGACY_TOKEN_KEY, "legacy-tok");
    List<Profile> adopted = ProfileStore.adoptLegacy(prefs, "https://desktop-x.tail.ts.net/");
    check("token + valid legacy url adopt exactly one profile", adopted.size() == 1);
    Profile p = adopted.get(0);
    check("the adopted profile keys as legacy", "legacy".equals(p.key()));
    check("the adopted profile has no instance id", p.instanceId.isEmpty());
    check("the adopted origin is normalized (trailing slash stripped)",
        "https://desktop-x.tail.ts.net".equals(p.directOrigin));
    check("the adopted profile carries the legacy token", "legacy-tok".equals(p.sessionToken));
    check("the adopted profile has no relay, role, sign-in, tenant or last path",
        p.relayOrigin.isEmpty() && p.role.isEmpty() && p.signInEmail.isEmpty()
            && p.tenantId.isEmpty() && p.lastPath.isEmpty());
    check("the adopted profile counts as holding a session", p.hasSession());
  }

  private static void adoptLegacyGuards() {
    Map<String, Object> noToken = new HashMap<>();
    check("no legacy token adopts nothing", ProfileStore.adoptLegacy(noToken, "https://desktop-x.tail.ts.net/").isEmpty());
    Map<String, Object> withToken = new HashMap<>();
    withToken.put(ProfileStore.LEGACY_TOKEN_KEY, "legacy-tok");
    check("an invalid legacy origin adopts nothing",
        ProfileStore.adoptLegacy(withToken, "http://desktop-x.tail.ts.net/").isEmpty());
    check("an empty legacy origin adopts nothing", ProfileStore.adoptLegacy(withToken, "").isEmpty());
    check("a null legacy origin adopts nothing", ProfileStore.adoptLegacy(withToken, null).isEmpty());
  }

  private static void adoptLegacyKeepsExisting() {
    Map<String, String> prefs = ProfileStore.encode(Arrays.asList(
        profile("personal-pc", "Personal", "https://pc.tail.ts.net", "", "operator",
                "owner@example.com", "tok-1", "tenant-a", "")));
    List<Profile> adopted = ProfileStore.adoptLegacy(prefs, "https://desktop-x.tail.ts.net/");
    check("existing profiles are returned unchanged by adoption", adopted.size() == 1
        && "personal-pc".equals(adopted.get(0).instanceId)
        && "tok-1".equals(adopted.get(0).sessionToken));
  }

  // --- directory merge (contract 13.4, D3) ------------------------------------

  private static DirectoryEntry personalEntry() {
    return new DirectoryEntry("personal-pc", "Personal", "https://personal.tailnet.ts.net",
        "https://personal-relay.workers.dev", "operator", "owner@example.com");
  }

  private static DirectoryEntry workEntry() {
    return new DirectoryEntry("work-mac", "Work", "https://work.tailnet.ts.net",
        "", "operator", "worker@example.com");
  }

  private static void mergeDirectoryD3() {
    // The operator's phone upgraded from the single-origin app: one adopted
    // profile holding the legacy session on the Personal direct origin.
    List<Profile> current = Arrays.asList(
        profile("", "", "https://personal.tailnet.ts.net", "", "", "", "sess-p", "", ""));
    List<Profile> merged = ProfileStore.mergeDirectory(current,
        Arrays.asList(personalEntry(), workEntry()));
    check("the D3 merge yields two profiles", merged.size() == 2);
    Profile personal = merged.get(0);
    check("Personal is matched and gains the directory identity",
        "personal-pc".equals(personal.instanceId) && "Personal".equals(personal.label));
    check("Personal gains the relay origin",
        "https://personal-relay.workers.dev".equals(personal.relayOrigin));
    check("Personal keeps the adopted session", "sess-p".equals(personal.sessionToken));
    Profile work = merged.get(1);
    check("Work is added after Personal in directory order",
        "work-mac".equals(work.instanceId) && "Work".equals(work.label));
    check("Work starts without a session", work.sessionToken.isEmpty());
  }

  private static void mergeDropsIdWithoutSession() {
    List<Profile> current = Arrays.asList(
        profile("gone-id", "Old", "https://old.example", "", "member", "x@y.example", "", "", ""),
        profile("stay-id", "Stay", "https://stay.example", "", "operator", "s@y.example", "", "", ""));
    List<Profile> merged = ProfileStore.mergeDirectory(current,
        Arrays.asList(new DirectoryEntry("stay-id", "Stay", "https://stay.example",
            "", "operator", "s@y.example")));
    check("a session-less profile the directory dropped is gone", merged.size() == 1);
    check("the surviving profile is the listed one", "stay-id".equals(merged.get(0).instanceId));
  }

  private static void mergeKeepsIdWithSession() {
    List<Profile> current = Arrays.asList(
        profile("gone-id", "Old", "https://old.example", "", "member", "x@y.example", "sess-g", "t", "relay"),
        profile("stay-id", "Stay", "https://stay.example", "", "operator", "s@y.example", "", "", ""));
    List<Profile> merged = ProfileStore.mergeDirectory(current,
        Arrays.asList(new DirectoryEntry("stay-id", "Stay", "https://stay.example",
            "", "operator", "s@y.example")));
    check("a session-holding dropped profile is kept", merged.size() == 2);
    check("it is kept after the directory entries",
        "stay-id".equals(merged.get(0).instanceId) && "gone-id".equals(merged.get(1).instanceId));
    Profile kept = merged.get(1);
    check("the kept profile is unchanged (session, tenant, last path)",
        "sess-g".equals(kept.sessionToken) && "t".equals(kept.tenantId) && "relay".equals(kept.lastPath)
            && "Old".equals(kept.label) && "https://old.example".equals(kept.directOrigin));
  }

  private static void mergeKeepsUnmatchedAdoptedLast() {
    List<Profile> current = Arrays.asList(
        profile("", "", "https://other.example", "", "", "", "sess-o", "", ""),
        profile("", "", "https://third.example", "", "", "", "", "", ""));
    List<Profile> merged = ProfileStore.mergeDirectory(current,
        Arrays.asList(new DirectoryEntry("new-id", "New", "https://new.example",
            "", "operator", "n@y.example")));
    check("the new directory entry comes first",
        merged.size() == 3 && "new-id".equals(merged.get(0).instanceId));
    check("an unmatched adopted profile with a session is kept (session intact)",
        "sess-o".equals(merged.get(1).sessionToken) && merged.get(1).instanceId.isEmpty());
    check("an unmatched adopted profile without a session is kept last",
        merged.get(2).instanceId.isEmpty() && merged.get(2).sessionToken.isEmpty()
            && "https://third.example".equals(merged.get(2).directOrigin));
  }

  // --- current / dictation keys -------------------------------------------------

  private static void currentAndDictationKeys() {
    List<Profile> ps = Arrays.asList(
        profile("a-id", "A", "https://a.example", "", "", "", "", "", ""),
        profile("b-id", "B", "https://b.example", "", "", "", "", "", ""));
    Map<String, Object> prefs = new HashMap<>();
    check("currentKey defaults to the first profile", "a-id".equals(ProfileStore.currentKey(prefs, ps)));
    check("dictationKey defaults to the first profile", "a-id".equals(ProfileStore.dictationKey(prefs, ps)));
    prefs.put(ProfileStore.KEY_CURRENT, "b-id");
    check("a stored current key wins", "b-id".equals(ProfileStore.currentKey(prefs, ps)));
    check("dictation stays on the default while only current is stored",
        "a-id".equals(ProfileStore.dictationKey(prefs, ps)));
    prefs.put(ProfileStore.KEY_DICTATION, "b-id");
    check("a stored dictation key wins", "b-id".equals(ProfileStore.dictationKey(prefs, ps)));
    prefs.put(ProfileStore.KEY_CURRENT, "not-stored");
    check("a stored key naming no profile falls back to the first",
        "a-id".equals(ProfileStore.currentKey(prefs, ps)));
    check("no profiles at all gives an empty key",
        ProfileStore.currentKey(new HashMap<String, Object>(), new ArrayList<Profile>()).isEmpty());
  }

  // --- normalizeOrigin (mirrors relay/test/gateway-protocol.test.mjs) ----------

  private static void normalizeOriginCases() {
    check("upper-case https origin normalizes and lowercases",
        "https://a.example".equals(ProfileStore.normalizeOrigin("https://A.Example/")));
    check("loopback http keeps a non-default port",
        "http://127.0.0.1:8787".equals(ProfileStore.normalizeOrigin("http://127.0.0.1:8787")));
    check("the scheme's default port is elided (JS url.host parity)",
        "https://pc.tailnet.ts.net".equals(ProfileStore.normalizeOrigin("https://pc.tailnet.ts.net:443/")));
    check("the loopback default port is elided too",
        "http://127.0.0.1".equals(ProfileStore.normalizeOrigin("http://127.0.0.1:80")));
    check("a plain https origin passes through",
        "https://pc.tailnet.ts.net".equals(ProfileStore.normalizeOrigin("https://pc.tailnet.ts.net")));
    check("non-loopback http is refused", ProfileStore.normalizeOrigin("http://example.com").isEmpty());
    check("a path is refused", ProfileStore.normalizeOrigin("https://x/y").isEmpty());
    check("userinfo is refused", ProfileStore.normalizeOrigin("https://u:p@x").isEmpty());
    check("a query is refused", ProfileStore.normalizeOrigin("https://x?q=1").isEmpty());
    check("a fragment is refused", ProfileStore.normalizeOrigin("https://x#f").isEmpty());
    check("a non-string-like empty url is refused", ProfileStore.normalizeOrigin("").isEmpty());
    check("a null url is refused", ProfileStore.normalizeOrigin(null).isEmpty());
    check("a garbage url is refused", ProfileStore.normalizeOrigin("not a url").isEmpty());
  }

  // --- profileKeysToClear -------------------------------------------------------

  private static void keysToClear() {
    Map<String, Object> prefs = new HashMap<>();
    prefs.put("profile.0.session", "t");
    prefs.put("profile.1.label", "W");
    prefs.put(ProfileStore.KEY_COUNT, "2");
    prefs.put(ProfileStore.KEY_DIR_TOKEN, "dt");
    List<String> keys = ProfileStore.profileKeysToClear(prefs);
    check("only profile.* keys are listed for clearing", keys.size() == 2
        && keys.contains("profile.0.session") && keys.contains("profile.1.label"));
    check("the count key is never cleared", !keys.contains(ProfileStore.KEY_COUNT));
    check("gateway keys are never cleared", !keys.contains(ProfileStore.KEY_DIR_TOKEN));
    check("an empty store clears nothing", ProfileStore.profileKeysToClear(new HashMap<String, Object>()).isEmpty());
  }

  // --- replace ------------------------------------------------------------------

  private static void replaceCases() {
    Profile a = profile("a-id", "A", "https://a.example", "", "", "", "", "", "");
    Profile b = profile("b-id", "B", "https://b.example", "", "", "", "", "", "");
    List<Profile> ps = Arrays.asList(a, b);
    Profile b2 = profile("b-id", "B2", "https://b2.example", "", "", "", "tok", "", "");
    List<Profile> out = ProfileStore.replace(ps, b2);
    check("replace swaps the profile with the same key", out.size() == 2 && sameProfile(out.get(1), b2));
    check("replace keeps the untouched profile", out.get(0) == a);
    check("replace does not mutate its input",
        ps.size() == 2 && sameProfile(ps.get(1), b));
    Profile c = profile("c-id", "C", "https://c.example", "", "", "", "", "", "");
    List<Profile> out2 = ProfileStore.replace(ps, c);
    check("a new key is appended", out2.size() == 3 && sameProfile(out2.get(2), c));
    check("the legacy key replaces the adopted profile",
        ProfileStore.replace(Arrays.asList(profile("", "", "https://x", "", "", "", "s", "", "")),
            profile("", "", "https://y", "", "", "", "s2", "", "")).size() == 1);
  }

  // --- originMatches (contract 13.6 origin binding) -----------------------------

  private static void originMatchesCases() {
    Profile p = profile("id", "L", "https://pc.tail.ts.net", "https://pc-relay.workers.dev",
        "", "", "", "", "");
    check("the direct origin matches", ProfileStore.originMatches(p, "https://pc.tail.ts.net"));
    check("a trailing slash on the page url still matches",
        ProfileStore.originMatches(p, "https://pc.tail.ts.net/"));
    check("case variants of the page url still match",
        ProfileStore.originMatches(p, "https://PC.Tail.TS.net/"));
    check("the relay origin matches", ProfileStore.originMatches(p, "https://pc-relay.workers.dev"));
    check("another host never matches", !ProfileStore.originMatches(p, "https://other.example"));
    check("a host suffix look-alike never matches",
        !ProfileStore.originMatches(p, "https://pc.tail.ts.net.evil.example"));
    Profile noRelay = profile("q", "", "https://pc.tail.ts.net", "", "", "", "", "", "");
    check("an empty page url never matches", !ProfileStore.originMatches(noRelay, ""));
    check("an http page url never matches an https origin",
        !ProfileStore.originMatches(noRelay, "http://pc.tail.ts.net"));
    check("a deep page path is not an origin (normalizeOrigin refuses paths)",
        !ProfileStore.originMatches(p, "https://pc.tail.ts.net/app/x"));
    check("a fragment-carrying page url never matches (pinned today: WP-15 normalizes before binding)",
        !ProfileStore.originMatches(p, "https://pc.tail.ts.net/#pass=token"));
  }

  // --- launcher shortcuts (2026-11-23) ---------------------------------------------

  private static void shortcutEntryCases() {
    Profile a = profile("inst-a", "Personal", "https://a.ts.net", "", "operator", "", "tok", "", "");
    Profile b = profile("inst-b", "Work", "https://b.ts.net", "", "member", "", "tok", "", "");
    Profile c = profile("inst-c", "Third", "https://c.ts.net", "", "member", "", "tok", "", "");
    Profile adopted = profile("", "", "https://old.ts.net:8443", "", "", "", "tok", "", "");
    List<String[]> two = ProfileStore.shortcutEntries(Arrays.asList(a, b), 4);
    check("two profiles -> 2 entries", two.size() == 2);
    check("entry 0 is key + label", two.size() == 2 && "inst-a".equals(two.get(0)[0]) && "Personal".equals(two.get(0)[1]));
    check("entry 1 is key + label", two.size() == 2 && "inst-b".equals(two.get(1)[0]) && "Work".equals(two.get(1)[1]));
    List<String[]> ad = ProfileStore.shortcutEntries(Arrays.asList(adopted, a), 4);
    check("adopted empty label -> origin host", ad.size() == 2 && "old.ts.net".equals(ad.get(0)[1]));
    check("adopted entry key is its key()", ad.size() == 2 && adopted.key().equals(ad.get(0)[0]));
    check("one profile -> empty", ProfileStore.shortcutEntries(Arrays.asList(a), 4).isEmpty());
    check("no profiles -> empty", ProfileStore.shortcutEntries(new ArrayList<Profile>(), 4).isEmpty());
    check("max caps the count", ProfileStore.shortcutEntries(Arrays.asList(a, b, c), 2).size() == 2);
    check("max below the count keeps list order",
        "inst-b".equals(ProfileStore.shortcutEntries(Arrays.asList(a, b, c), 2).get(1)[0]));
    check("duplicate keys collapse to one -> too few -> empty",
        ProfileStore.shortcutEntries(Arrays.asList(a, a), 4).isEmpty());
    check("duplicate keys emitted once", ProfileStore.shortcutEntries(Arrays.asList(a, a, b), 4).size() == 2);
    check("null list -> empty", ProfileStore.shortcutEntries(null, 4).isEmpty());
    check("null element is skipped", ProfileStore.shortcutEntries(Arrays.asList(a, null, b), 4).size() == 2);
    check("action constant is exact",
        "com.personalagentos.voiceinbox.action.OPEN_PROFILE".equals(ProfileStore.ACTION_OPEN_PROFILE));
  }

  // --- helpers ------------------------------------------------------------------

  // --- one-tap switch helpers (contract 13.7 extension, 2026-11-23) --------------

  private static void otherProfileKeyAndLabelCases() {
    Profile a = profile("inst-a", "Personal", "https://a.ts.net", "", "operator", "", "tok", "", "");
    Profile b = profile("inst-b", "Work", "https://b.ts.net", "", "member", "", "tok", "", "");
    Profile c = profile("inst-c", "Third", "https://c.ts.net", "", "member", "", "tok", "", "");
    Profile legacy = profile("", "", "https://old.ts.net", "", "", "", "tok", "", "");
    check("two profiles, current A -> B's key", "inst-b".equals(ProfileStore.otherProfileKey(Arrays.asList(a, b), "inst-a")));
    check("two profiles, current B -> A's key", "inst-a".equals(ProfileStore.otherProfileKey(Arrays.asList(a, b), "inst-b")));
    check("one profile -> null", ProfileStore.otherProfileKey(Arrays.asList(a), "inst-a") == null);
    check("three profiles -> null", ProfileStore.otherProfileKey(Arrays.asList(a, b, c), "inst-a") == null);
    check("two profiles + unknown current -> null", ProfileStore.otherProfileKey(Arrays.asList(a, b), "nope") == null);
    check("null list -> null", ProfileStore.otherProfileKey(null, "inst-a") == null);
    check("adopted legacy + A, current legacy -> A", "inst-a".equals(ProfileStore.otherProfileKey(Arrays.asList(legacy, a), "legacy")));

    check("labelOf finds the label", "Work".equals(ProfileStore.labelOf(Arrays.asList(a, b), "inst-b")));
    check("labelOf an adopted profile is empty", "".equals(ProfileStore.labelOf(Arrays.asList(legacy, a), "legacy")));
    check("labelOf an unknown key is empty", "".equals(ProfileStore.labelOf(Arrays.asList(a, b), "nope")));
    check("labelOf a null list is empty", "".equals(ProfileStore.labelOf(null, "inst-a")));
    check("two profiles with the SAME key -> null", ProfileStore.otherProfileKey(Arrays.asList(a, a), "inst-a") == null);
    check("two profiles with the SAME key, other current -> null", ProfileStore.otherProfileKey(Arrays.asList(a, a), "inst-b") == null);

    carryKeyCases();
  }

  private static void carryKeyCases() {
    Profile legacy = profile("", "", "https://a.ts.net", "", "", "", "tok", "", "");
    Profile merged = profile("inst-a", "Personal", "https://a.ts.net", "", "operator", "", "tok", "", "");
    Profile other = profile("inst-b", "Work", "https://b.ts.net", "", "member", "", "tok", "", "");
    Profile noOriginLegacy = profile("", "", "", "https://r.workers.dev", "", "", "tok", "", "");
    List<Profile> before = Arrays.asList(legacy, other);
    List<Profile> after = Arrays.asList(merged, other);
    check("carryKey unchanged when the key is still present",
        "inst-b".equals(ProfileStore.carryKey("inst-b", before, after)));
    check("carryKey legacy -> converted instance id on matching directOrigin",
        "inst-a".equals(ProfileStore.carryKey("legacy", before, after)));
    check("carryKey unmatched origin -> old key",
        "legacy".equals(ProfileStore.carryKey("legacy", before, Arrays.asList(other))));
    check("carryKey empty origin -> old key",
        "legacy".equals(ProfileStore.carryKey("legacy", Arrays.asList(noOriginLegacy, other), Arrays.asList(merged, other))));
    check("carryKey null oldKey returned as-is", ProfileStore.carryKey(null, before, after) == null);
    check("carryKey empty oldKey returned as-is", "".equals(ProfileStore.carryKey("", before, after)));
    check("carryKey null lists -> old key", "legacy".equals(ProfileStore.carryKey("legacy", null, null)));
    check("carryKey old key absent from before -> old key",
        "ghost".equals(ProfileStore.carryKey("ghost", before, after)));
  }

  private static Profile profile(String id, String label, String direct, String relay,
                                 String role, String signIn, String token, String tenant, String lastPath) {
    return new Profile(id, label, direct, relay, role, signIn, token, tenant, lastPath);
  }

  private static boolean sameProfile(Profile a, Profile b) {
    return a.instanceId.equals(b.instanceId) && a.label.equals(b.label)
        && a.directOrigin.equals(b.directOrigin) && a.relayOrigin.equals(b.relayOrigin)
        && a.role.equals(b.role) && a.signInEmail.equals(b.signInEmail)
        && a.sessionToken.equals(b.sessionToken) && a.tenantId.equals(b.tenantId)
        && a.lastPath.equals(b.lastPath);
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
