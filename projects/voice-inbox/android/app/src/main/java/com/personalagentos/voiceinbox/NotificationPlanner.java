package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The notification decision layer — pure Java, no Android APIs, so the JVM
 * test (android/test/) exercises every transition without a device.
 *
 * Mirrors public/app.js's maybeNotify() (the PWA's own poll-path
 * notifications) so the wrapper and the browser app never disagree about what
 * counts as an event:
 *   needs-you   : state -> awaiting_input, or pending_input_count increases
 *   answer ready: state -> done
 *   failed      : state -> failed
 *
 * A conversation seen for the first time only seeds the map — a fresh start
 * never replays history as a notification storm. While the app UI is visible
 * the map keeps updating but nothing is emitted: the visible app already
 * shows the change in place. Copy follows the same helpers the PWA uses
 * (firstSentence / plainAnswerSnippet, preview cap NOTIF_BODY_MAX) so a
 * notification reads the same as the row it came from.
 */
public final class NotificationPlanner {

  /** Loud channel — a question is waiting for the operator. */
  public static final String CHANNEL_NEEDS_YOU = "needs_you";
  /** Quiet channel — an answer landed. */
  public static final String CHANNEL_ANSWER_READY = "answer_ready";

  /** Notification body preview cap (mirrors src/contracts.ts NOTIF_BODY_MAX,
   *  public/app.js and public/sw.js). */
  public static final int NOTIF_BODY_MAX = 140;
  /** Conversation title cap for a notification title (stored titles are
   *  capped at 60 server-side; the request-text fallback is not). */
  private static final int NOTIF_TITLE_MAX = 64;

  // --- per-profile notification ids (cloud-gateway WP-14, contract 13.8) ------
  //
  // One watcher per profile, so every notification id and group key is
  // namespaced by the profile key (instanceId, or "legacy" for an adopted
  // profile): two profiles watching the same conversation id must never share
  // a child card. Bands: 1 = the shared foreground notice, 10..73 = per-profile
  // group summaries, 80..95 = per-profile sign-in notices, 100+ = children.

  /** Stable child-notification id for a conversation under a profile. */
  public static int childId(String profileKey, String conversationId) {
    return 100 + ((profileKey + "/" + conversationId).hashCode() & 0x3fffffff);
  }

  /** The group-summary slot for a profile (10..73). */
  public static int updatesId(String profileKey) {
    return 10 + (profileKey.hashCode() & 0x3f);
  }

  /** The "sign in again" slot for a profile (80..95). */
  public static int signinId(String profileKey) {
    return 80 + (profileKey.hashCode() & 0x0f);
  }

  /** The WhatsApp-style group key for a profile. */
  public static String group(String profileKey) {
    return "voice-inbox:" + profileKey;
  }

  /** One conversation row, as read from GET /api/v1/conversations?view=recent. */
  public static final class Conv {
    public final String id;
    public final String state;
    public final int pending;
    public final String title;
    public final String requestText;
    public final String resultSummary;
    public final String nextAction;
    /** ISO instant string from the server, or "" when absent. */
    public final String viewedAt;
    /** ISO instant string from the server, or "" when absent. */
    public final String answerLandedAt;

    public Conv(String id, String state, int pending, String title,
                String requestText, String resultSummary, String nextAction,
                String viewedAt, String answerLandedAt) {
      this.id = id;
      this.state = state;
      this.pending = pending;
      this.title = title;
      this.requestText = requestText;
      this.resultSummary = resultSummary;
      this.nextAction = nextAction;
      this.viewedAt = viewedAt;
      this.answerLandedAt = answerLandedAt;
    }
  }

  /** The slice of a conversation the diff needs. */
  public static final class Seen {
    public final String state;
    public final int pending;

    public Seen(String state, int pending) {
      this.state = state;
      this.pending = pending;
    }
  }

  public static final class Notice {
    public final String channel;
    public final String conversationId;
    public final String title;
    public final String body;

    public Notice(String channel, String conversationId, String title, String body) {
      this.channel = channel;
      this.conversationId = conversationId;
      this.title = title;
      this.body = body;
    }
  }

  public static final class Plan {
    public final List<Notice> notices;
    public final Map<String, Seen> seen;

    Plan(List<Notice> notices, Map<String, Seen> seen) {
      this.notices = notices;
      this.seen = seen;
    }
  }

  /**
   * The single-notification aggregate (vi-4612a44ad338, 2026-10-06): every
   * notice lands in ONE notification slot instead of one line item per
   * conversation. Newest first, bounded to MAX_LINES (InboxStyle renders at
   * most five lines). One event keeps its own titled card; several read as
   * "Personal Assistant — N updates" with one line per event — the same copy
   * the PWA's own coalesced burst uses (app.js maybeNotify).
   */
  public static final class Aggregate {
    /** Lines the collapsed group summary shows (InboxStyle renders five). */
    public static final int MAX_LINES = 5;
    /** Child notifications kept in the shade (WhatsApp-style group). */
    public static final int MAX_ITEMS = 20;
    private final List<Notice> recent = new ArrayList<>();

    /**
     * Add a notice, newest first. One conversation holds ONE entry — a newer
     * event for the same conversation replaces its older one (as WhatsApp
     * folds a chat's messages into its row). Returns the notice pushed out
     * past MAX_ITEMS, or null, so the caller can cancel its child card.
     */
    public Notice add(Notice notice) {
      if (notice == null) return null;
      for (int i = 0; i < recent.size(); i++) {
        if (recent.get(i).conversationId.equals(notice.conversationId)) {
          recent.remove(i);
          break;
        }
      }
      recent.add(0, notice);
      return recent.size() > MAX_ITEMS ? recent.remove(recent.size() - 1) : null;
    }

    /** Drop entries whose child card is no longer in the shade (dismissed). */
    public void retainOnly(java.util.Set<String> conversationIds) {
      for (int i = recent.size() - 1; i >= 0; i--) {
        if (!conversationIds.contains(recent.get(i).conversationId)) recent.remove(i);
      }
    }

    /** Every held notice, newest first. */
    public List<Notice> items() {
      return new ArrayList<>(recent);
    }

    /** Stable child-notification id for a conversation; never 1-3 (the
     *  service, sign-in and group-summary slots). */
    public static int childId(String conversationId) {
      return 100 + (conversationId.hashCode() & 0x3fffffff);
    }

    public void clear() {
      recent.clear();
    }

    public boolean isEmpty() {
      return recent.isEmpty();
    }

    public int size() {
      return recent.size();
    }

    /** The newest notice — what a tap opens and the alert rides on. */
    public Notice newest() {
      return recent.isEmpty() ? null : recent.get(0);
    }

    /** One event: its own title. Several: the coalesced count card. */
    public String title() {
      if (recent.isEmpty()) return "";
      if (recent.size() == 1) return recent.get(0).title;
      return "Personal Assistant — " + recent.size() + " updates";
    }

    /** Collapsed-view line: the single event's body, or the newest headline. */
    public String text() {
      if (recent.isEmpty()) return "";
      if (recent.size() == 1) return recent.get(0).body;
      return recent.get(0).title;
    }

    /** Expanded-view lines, newest first (used when several stand). */
    public List<String> lines() {
      List<String> out = new ArrayList<>();
      for (Notice n : recent) {
        if (out.size() >= MAX_LINES) break;
        out.add(n.title);
      }
      return out;
    }
  }

  private NotificationPlanner() {}

  /**
   * Diff the fresh scan against the previous one. `emit` is false on the
   * first scan and while the app UI is visible — the map still updates so the
   * next emit sees only genuinely new transitions.
   */
  public static Plan plan(Map<String, Seen> previous, List<Conv> conversations, boolean emit) {
    Map<String, Seen> next = new HashMap<>();
    List<Notice> notices = new ArrayList<>();
    if (conversations != null) {
      for (Conv c : conversations) {
        if (c == null || c.id == null || c.id.isEmpty()) continue;
        next.put(c.id, new Seen(c.state == null ? "" : c.state, c.pending));
        if (!emit) continue;
        Seen prev = previous == null ? null : previous.get(c.id);
        if (prev == null) {
          // A first appearance seeds only — except a conversation that arrives
          // already failed (2026-12-10): an alarm card (release-flow pages)
          // has no earlier state to change from, and must still ring.
          if (!"failed".equals(c.state)) continue;
          prev = new Seen("", c.pending);
        }
        if (needsYou(c, prev)) {
          notices.add(new Notice(
              CHANNEL_NEEDS_YOU,
              c.id,
              "Needs You — " + displayTitle(c),
              clip(bodyNeedsYou(c), NOTIF_BODY_MAX)));
        } else if ("done".equals(c.state) && !"done".equals(prev.state)) {
          notices.add(new Notice(
              CHANNEL_ANSWER_READY,
              c.id,
              "Answer ready — " + displayTitle(c),
              clip(bodyDone(c), NOTIF_BODY_MAX)));
        } else if ("failed".equals(c.state) && !"failed".equals(prev.state)) {
          // A failure needs the operator (retry / look at it) — it rides the
          // needs_you channel, not answer_ready, exactly as the PWA's own
          // "Didn't work" toast is a distinct attention event from a plain
          // done answer (both channels are loud; this is about which one).
          notices.add(new Notice(
              CHANNEL_NEEDS_YOU,
              c.id,
              "Didn’t work — " + displayTitle(c),
              clip(bodyFailed(c), NOTIF_BODY_MAX)));
        }
      }
    }
    return new Plan(notices, next);
  }

  /** The PWA's own needs-you predicate: became awaiting_input, or the open
   *  question count grew. */
  static boolean needsYou(Conv c, Seen prev) {
    return ("awaiting_input".equals(c.state) && !"awaiting_input".equals(prev.state))
        || (c.pending > prev.pending);
  }

  /**
   * The conversation's display title, mirroring app.js conversationLines:
   * the stored title, else the answer's first sentence, else the request
   * text. Never empty (a nameless row still reads as something).
   */
  static String displayTitle(Conv c) {
    String setTitle = trimToEmpty(c.title);
    String lead = trimToEmpty(c.resultSummary).isEmpty() ? "" : firstSentence(c.resultSummary);
    String title = !setTitle.isEmpty() ? setTitle : (!lead.isEmpty() ? lead : trimToEmpty(c.requestText));
    if (title.isEmpty()) return "Your inbox";
    return clip(title, NOTIF_TITLE_MAX);
  }

  static String bodyNeedsYou(Conv c) {
    String next = trimToEmpty(c.nextAction);
    // Stored next_action arrives already gated server-side
    // (isNextActionSuppressed): a none-leading or agent-ask value never gets
    // here. The pending-derived "Needs your answer" filler the row uses adds
    // nothing to a notification titled "Needs You —", so the fallback line
    // stands alone.
    return !next.isEmpty() ? next : "Open the inbox to answer.";
  }

  static String bodyDone(Conv c) {
    // The row's own clamped snippet, not the one-sentence lead: a lead can be
    // as thin as "Done." when the answer opens with a heading, and a
    // notification whose body says nothing is worse than none.
    String s = plainSnippet(c.resultSummary);
    return s.isEmpty() ? "Ready." : s;
  }

  static String bodyFailed(Conv c) {
    String s = plainSnippet(c.resultSummary);
    return s.isEmpty() ? "Open the inbox for details." : s;
  }

  // --- copy helpers (mirroring public/app.js) --------------------------------

  private static final Pattern BOLD = Pattern.compile("\\*\\*([^*]+?)\\*\\*");
  private static final Pattern EM = Pattern.compile(
      "(^|[\\s(])([*_])(?!\\2)(\\S(?:.*?\\S)?)\\2(?=[\\s).,;:!?]|$)");
  private static final Pattern HEADING = Pattern.compile("^#{1,6}\\s+", Pattern.MULTILINE);
  private static final Pattern SENTENCE = Pattern.compile("^(.{1,180}?[.!?:])(\\s|$)");
  private static final Pattern WHITESPACE = Pattern.compile("\\s+");

  /** app.js stripInlineMarkers: bold/em markers and a leading heading gone. */
  static String stripInlineMarkers(String text) {
    String s = text == null ? "" : text;
    s = BOLD.matcher(s).replaceAll("$1");
    s = s.replace("**", "");
    s = EM.matcher(s).replaceAll("$1$3");
    s = HEADING.matcher(s).replaceFirst("");
    return s;
  }

  /** app.js firstSentence: marker-free, whitespace-collapsed, first sentence
   *  (':' terminates but is dropped), capped at 180 with a word-boundary cut. */
  static String firstSentence(String text) {
    String s = collapse(stripInlineMarkers(text));
    if (s.isEmpty()) return "";
    Matcher m = SENTENCE.matcher(s);
    String head = m.find() ? m.group(1) : s;
    if (head.endsWith(":")) head = head.substring(0, head.length() - 1);
    return head.length() > 180 ? cutWord(head, 177) + "…" : head;
  }

  /** app.js plainAnswerSnippet, flattened for a notification: markers gone,
   *  every run of whitespace one space. (The full renderer's list-to-"; "
   *  folding is presentation; a 140-char preview does not need it.) */
  static String plainSnippet(String text) {
    return collapse(stripInlineMarkers(text));
  }

  /** clipNotifBody: collapse, then a word-boundary cut plus an ellipsis. */
  static String clip(String text, int max) {
    String t = collapse(text);
    if (t.length() <= max) return t;
    String head = t.substring(0, max - 1);
    int i = head.lastIndexOf(' ');
    if (i > 0) head = head.substring(0, i);
    return head + "…";
  }

  private static String collapse(String text) {
    return WHITESPACE.matcher(text == null ? "" : text).replaceAll(" ").trim();
  }

  /** Keep the first `keep` chars, then drop a trailing partial word. */
  private static String cutWord(String s, int keep) {
    String head = s.substring(0, Math.min(keep, s.length()));
    int i = head.lastIndexOf(' ');
    return i > 0 ? head.substring(0, i) : head;
  }

  private static String trimToEmpty(String s) {
    return s == null ? "" : s.trim();
  }

  static Map<String, Seen> emptySeen() {
    return Collections.emptyMap();
  }

  /**
   * The aggregate entries that survive a dismiss pass: every held id the pass
   * did NOT dismiss. The dismissed card leaves the shade and its entry leaves
   * the aggregate with it; every OTHER live entry stays tracked. Keeping the
   * DISMISSED ids instead — the pre-RECHECK-3 inversion — would orphan every
   * other standing child card (dropped from the aggregate while its card
   * stays posted, never cancelled again).
   */
  public static java.util.Set<String> idsAfterDismiss(java.util.Set<String> heldIds,
                                                      java.util.Set<String> dismissedIds) {
    java.util.Set<String> out = new java.util.HashSet<>();
    if (heldIds != null) {
      for (String id : heldIds) {
        if (id != null && (dismissedIds == null || !dismissedIds.contains(id))) out.add(id);
      }
    }
    return out;
  }

  /**
   * Returns true if the conversation has been viewed at or after the answer
   * landed time. Empty timestamps ⇒ false (notification stays).
   */
  public static boolean isViewedCurrent(Conv c) {
    if (c.viewedAt.isEmpty() || c.answerLandedAt.isEmpty()) return false;
    try {
      return java.time.Instant.parse(c.viewedAt).toEpochMilli()
          >= java.time.Instant.parse(c.answerLandedAt).toEpochMilli();
    } catch (Exception e) {
      return false;
    }
  }
}
