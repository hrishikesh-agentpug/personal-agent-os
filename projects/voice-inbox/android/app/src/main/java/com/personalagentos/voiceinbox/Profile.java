package com.personalagentos.voiceinbox;

/**
 * One instance profile on this phone (WP-13, cloud gateway; SPEC contract 13):
 * a destination the phone knows, its chosen path and its own session. Pure JVM
 * class — no Android types. Immutable: the with* methods return new profiles.
 * Every constructor argument is null-safe (null reads as "").
 */
public final class Profile {

  /** "" = adopted from the legacy single-origin app, not yet in a directory. */
  public final String instanceId;
  public final String label;
  public final String directOrigin;
  public final String relayOrigin;
  public final String role;
  public final String signInEmail;
  public final String sessionToken;
  public final String tenantId;
  /** "direct" | "relay" | "" — the path this profile last used. */
  public final String lastPath;

  public Profile(String instanceId, String label, String directOrigin, String relayOrigin,
                 String role, String signInEmail, String sessionToken, String tenantId,
                 String lastPath) {
    this.instanceId = nz(instanceId);
    this.label = nz(label);
    this.directOrigin = nz(directOrigin);
    this.relayOrigin = nz(relayOrigin);
    this.role = nz(role);
    this.signInEmail = nz(signInEmail);
    this.sessionToken = nz(sessionToken);
    this.tenantId = nz(tenantId);
    this.lastPath = nz(lastPath);
  }

  /** The store/notification key: "legacy" for the adopted pre-directory profile. */
  public String key() {
    return instanceId.isEmpty() ? "legacy" : instanceId;
  }

  public boolean hasSession() {
    return !sessionToken.isEmpty();
  }

  public boolean hasRelay() {
    return !relayOrigin.isEmpty();
  }

  /**
   * The origin this profile talks to for the given path choice ("direct" |
   * "relay" | ""). With "relay" chosen but no relay origin, falls back to the
   * direct origin.
   */
  public String originFor(String path) {
    return "relay".equals(nz(path)) ? (hasRelay() ? relayOrigin : directOrigin) : directOrigin;
  }

  public Profile withSession(String token, String tenantId) {
    return new Profile(instanceId, label, directOrigin, relayOrigin, role, signInEmail,
        nz(token), nz(tenantId), lastPath);
  }

  public Profile withLastPath(String path) {
    return new Profile(instanceId, label, directOrigin, relayOrigin, role, signInEmail,
        sessionToken, tenantId, nz(path));
  }

  /**
   * Takes id/label/origins/role/sign-in from the directory entry, keeps this
   * profile's session, tenant and last path (contract 13.4: the operator's
   * phone never signs in again).
   */
  public Profile withDirectory(DirectoryEntry e) {
    if (e == null) return this;
    return new Profile(nz(e.instanceId), nz(e.label), nz(e.directOrigin), nz(e.relayOrigin),
        nz(e.role), nz(e.signInEmail), sessionToken, tenantId, lastPath);
  }

  private static String nz(String s) {
    return s == null ? "" : s;
  }
}
