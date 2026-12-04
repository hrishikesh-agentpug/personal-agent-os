package com.personalagentos.voiceinbox;

/**
 * One gateway directory destination (WP-13, cloud gateway; SPEC contract 4):
 * an entry of the /api/directory JSON. Pure JVM class — no Android types.
 * Every constructor argument is null-safe (null reads as "").
 */
public final class DirectoryEntry {

  public final String instanceId;
  public final String label;
  public final String directOrigin;
  /** "" = no relay origin for this destination. */
  public final String relayOrigin;
  public final String role;
  public final String signInEmail;

  public DirectoryEntry(String instanceId, String label, String directOrigin,
                        String relayOrigin, String role, String signInEmail) {
    this.instanceId = nz(instanceId);
    this.label = nz(label);
    this.directOrigin = nz(directOrigin);
    this.relayOrigin = nz(relayOrigin);
    this.role = nz(role);
    this.signInEmail = nz(signInEmail);
  }

  private static String nz(String s) {
    return s == null ? "" : s;
  }
}
