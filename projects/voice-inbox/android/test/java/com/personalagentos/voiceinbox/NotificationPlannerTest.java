package com.personalagentos.voiceinbox;

import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * JVM tests for NotificationPlanner — no Android, no device: run with
 * android/test.ps1. The planner is the one place notification behaviour is
 * decided, so every transition and every copy rule is pinned here.
 */
public final class NotificationPlannerTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    seedsOnFirstScan();
    needsYouOnAwaitingInput();
    needsYouOnPendingIncrease();
    answerReadyOnDone();
    loudOnFailure();
    nothingOnUnchanged();
    nothingWhileVisibleButMapUpdates();
    titleFallbacks();
    removedConversationDropsFromMap();
    copyHelpers();
    missingNextActionFallback();
    newConversationAppearingDoesNotNotify();
    newConversationArrivingFailedRings();
    aggregateSingleKeepsItsOwnCard();
    aggregateSeveralCoalesce();
    aggregateBoundedNewestFirst();
    aggregateOneEntryPerConversation();
    aggregateRetainOnlyDropsDismissed();
    aggregateClears();
    perProfileHelpers();
    idsAfterDismissSubtraction();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  // --- transition cases -------------------------------------------------------

  private static void seedsOnFirstScan() {
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "awaiting_input", 1, "Weekly report", "do the report", null,
             "Send the numbers",
             "", ""));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("first scan emits nothing", plan.notices.isEmpty());
    check("first scan seeds the map", plan.seen.containsKey("vi-1"));
  }

  private static void needsYouOnAwaitingInput() {
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("running", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "awaiting_input", 1, "Weekly report", "do the report", null,
             "Send the numbers",
             "", ""));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("awaiting_input fires one notice", plan.notices.size() == 1);
    NotificationPlanner.Notice n = plan.notices.get(0);
    check("needs-you rides the loud channel",
        NotificationPlanner.CHANNEL_NEEDS_YOU.equals(n.channel));
    check("needs-you title", "Needs You — Weekly report".equals(n.title));
    check("needs-you body is the stored next action", "Send the numbers".equals(n.body));
  }

  private static void needsYouOnPendingIncrease() {
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("awaiting_input", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "awaiting_input", 1, "Weekly report", "do the report", null,
             "",
             "", ""));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("a second open question fires again", plan.notices.size() == 1);
    check("needs-you without next action reads the fallback",
        "Open the inbox to answer.".equals(plan.notices.get(0).body));
  }

  private static void answerReadyOnDone() {
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("running", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "done", 0, "Weekly report", "do the report",
             "**Done.** The numbers are in the sheet. Extra detail follows.",
             "", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("done fires one notice", plan.notices.size() == 1);
    NotificationPlanner.Notice n = plan.notices.get(0);
    check("answer-ready rides the quiet channel",
        NotificationPlanner.CHANNEL_ANSWER_READY.equals(n.channel));
    check("answer-ready title", "Answer ready — Weekly report".equals(n.title));
    check("answer-ready body is the row's snippet, markers stripped",
        "Done. The numbers are in the sheet. Extra detail follows.".equals(n.body));
  }

  private static void loudOnFailure() {
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("running", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "failed", 0, "Weekly report", "do the report",
             "quota exceeded: 429", "", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("failed fires one notice", plan.notices.size() == 1);
    NotificationPlanner.Notice n = plan.notices.get(0);
    check("failure rides the loud channel", NotificationPlanner.CHANNEL_NEEDS_YOU.equals(n.channel));
    check("failure title", "Didn’t work — Weekly report".equals(n.title));
    check("failure body keeps the whole message", "quota exceeded: 429".equals(n.body));
  }

  private static void nothingOnUnchanged() {
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("running", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "running", 0, "Weekly report", "do the report", null,
             "",
             "", ""));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("no transition, no notice", plan.notices.isEmpty());
  }

  private static void nothingWhileVisibleButMapUpdates() {
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("running", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "done", 0, "Weekly report", "do the report", "Ready.",
             "",
             "", ""));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, false);
    check("visible app emits nothing", plan.notices.isEmpty());
    check("visible app still advances the map", "done".equals(plan.seen.get("vi-1").state));
  }

  private static void newConversationAppearingDoesNotNotify() {
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("running", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "running", 0, "Weekly report", "do the report", null,
             "",
             "", ""),
        conv("vi-2", "awaiting_input", 1, "New thing", "new", null, "Answer me",
             "", ""));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("a conversation first seen mid-flight only seeds", plan.notices.isEmpty());
    check("but it is in the map for next time", plan.seen.containsKey("vi-2"));
  }

  private static void newConversationArrivingFailedRings() {
    // 2026-12-10: an alarm card is born failed in a new conversation; it must
    // ring (needs_you channel), while a new done card still only seeds.
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("running", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "running", 0, "Weekly report", "do the report", null,
             "",
             "", ""),
        conv("vi-3", "failed", 0, "Release flow alarm: off-host not-started", "alarm", null, "",
             "", ""),
        conv("vi-4", "done", 0, "Nightly report", "report", null, "",
             "", ""));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("a new conversation arriving failed rings once", plan.notices.size() == 1);
    check("on the needs-you channel", plan.notices.size() == 1
        && NotificationPlanner.CHANNEL_NEEDS_YOU.equals(plan.notices.get(0).channel)
        && "vi-3".equals(plan.notices.get(0).conversationId));
    check("a new done conversation still only seeds", plan.seen.containsKey("vi-4"));
    NotificationPlanner.Plan first = NotificationPlanner.plan(new HashMap<>(), convs, false);
    check("the very first scan still emits nothing", first.notices.isEmpty());
  }

  // --- isViewedCurrent predicate tests (vi-d5d46b60498a, 2026-10-27) ---

  private static void isViewedCurrent_viewedAfterLanding_true() {
    // viewed_at >= answer_landed_at => true (notification should auto-dismiss)
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("done", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "done", 0, "Weekly report", "do the report", null,
             "",
             "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z")); // viewedAt >= answerLandedAt
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("viewed-at after answer-landed returns true (auto-dismiss)", 
          NotificationPlanner.isViewedCurrent(convs.get(0)));
  }

  private static void isViewedCurrent_viewedBeforeLanding_false() {
    // viewed_at < answer_landed_at => false (notification stays)
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("done", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "done", 0, "Weekly report", "do the report", null,
             "",
             "2026-01-02T00:00:00Z", // viewedAt
             "2026-01-01T00:00:00Z")); // answerLandedAt - earlier
    check("viewed-at before answer-landed returns false (stay",
          !NotificationPlanner.isViewedCurrent(convs.get(0)));
  }

  private static void isViewedCurrent_nullViewedAt_false() {
    // null/empty viewed_at => false
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("done", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "done", 0, "Weekly report", "do the report", null,
             "",
             "",   // viewedAt - empty
             "2026-01-01T00:00:00Z"));
    check("empty viewed_at returns false",
          !NotificationPlanner.isViewedCurrent(convs.get(0)));
  }

  private static void isViewedCurrent_emptyAnswerLandedAt_false() {
    // empty answer_landed_at => false
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("done", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "done", 0, "Weekly report", "do the report", null,
             "",
             "2026-01-02T00:00:00Z", // viewedAt
             "")); // answerLandedAt - empty
    check("empty answer_landed_at returns false",
          !NotificationPlanner.isViewedCurrent(convs.get(0)));
  }

  private static void isViewedCurrent_unparseable_false() {
    // unparseable stamp => false
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("done", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "done", 0, "Weekly report", "do the report", null,
             "",
             "not-a-timestamp", // viewedAt - unparseable
             "2026-01-01T00:00:00Z"));
    check("unparseable viewed_at returns false",
          !NotificationPlanner.isViewedCurrent(convs.get(0)));
  }

  private static void isViewedCurrent_equal_stamps_true() {
    // equal stamps => true
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("done", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "done", 0, "Weekly report", "do the report", null,
             "",
             "2026-01-01T00:00:00Z", // viewedAt
             "2026-01-01T00:00:00Z")); // answerLandedAt - equal
    check("equal stamps returns true",
          NotificationPlanner.isViewedCurrent(convs.get(0)));
  }

  private static void isViewedCurrent_newAnswerAfterView_false() {
    // new answer after view (landing > viewed) => false (fresh card survives)
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("done", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "done", 0, "Weekly report", "do the report", null, "",
             "2026-01-01T00:00:00Z", // viewedAt - old view
             "2026-02-01T00:00:00Z")); // answerLandedAt - new answer later
    check("new answer after view returns false (fresh card survives",
          !NotificationPlanner.isViewedCurrent(convs.get(0)));
  }

  private static void removedConversationDropsFromMap() {
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("done", 0));
    prev.put("vi-2", new NotificationPlanner.Seen("done", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-2", "done", 0, "Kept", "x", "Ready.", "", "", ""));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("a hidden conversation leaves the map", !plan.seen.containsKey("vi-1"));
    check("the kept one stays", plan.seen.containsKey("vi-2"));
  }

  private static void titleFallbacks() {
    // No stored title: the answer's first sentence names it.
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("running", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "done", 0, "", "do the report", "The report is ready. More text.",
             "",
             "", ""));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("title falls back to the answer lead",
        "Answer ready — The report is ready.".equals(plan.notices.get(0).title));

    // No title, no answer: the request text names it (clipped).
    prev.clear();
    prev.put("vi-2", new NotificationPlanner.Seen("running", 0));
    StringBuilder longReq = new StringBuilder();
    for (int i = 0; i < 40; i++) longReq.append("word").append(i).append(' ');
    convs = Arrays.asList(conv("vi-2", "awaiting_input", 1, "", longReq.toString(), null,
                                 "",
                                 "", ""));
    plan = NotificationPlanner.plan(prev, convs, true);
    String title = plan.notices.get(0).title;
    check("title falls back to request text and is clipped",
        title.startsWith("Needs You — word0") && title.endsWith("…") && title.length() <= 80);
  }

  private static void missingNextActionFallback() {
    Map<String, NotificationPlanner.Seen> prev = new HashMap<>();
    prev.put("vi-1", new NotificationPlanner.Seen("received", 0));
    List<NotificationPlanner.Conv> convs = Arrays.asList(
        conv("vi-1", "awaiting_input", 1, "T", "r", null, "   ", "", ""));
    NotificationPlanner.Plan plan = NotificationPlanner.plan(prev, convs, true);
    check("blank next action reads as the fallback line",
        "Open the inbox to answer.".equals(plan.notices.get(0).body));
  }

  // --- copy helpers -----------------------------------------------------------

  private static void copyHelpers() {
    check("firstSentence stops at the first sentence",
        "Hello there.".equals(NotificationPlanner.firstSentence("Hello there. Second one.")));
    check("firstSentence strips bold markers",
        "Domains.".equals(NotificationPlanner.firstSentence("**Domains.** More.")));
    check("firstSentence drops a trailing colon",
        "He said".equals(NotificationPlanner.firstSentence("He said: then more text")));
    check("firstSentence keeps a time colon inside a sentence",
        "At 9:00 we start.".equals(NotificationPlanner.firstSentence("At 9:00 we start. Then")));
    check("stripInlineMarkers removes an em pair",
        "very fast".equals(NotificationPlanner.stripInlineMarkers("*very* fast")));
    check("stripInlineMarkers removes a heading marker",
        "Title line".equals(NotificationPlanner.stripInlineMarkers("# Title line")));
    check("clip cuts at a word boundary with an ellipsis",
        "alpha beta gamma…".equals(NotificationPlanner.clip("alpha beta gamma delta epsilon", 19)));
    check("clip leaves short text alone",
        "alpha beta".equals(NotificationPlanner.clip("alpha  beta", 140)));
    check("plainSnippet collapses markdown whitespace",
        "one two three".equals(NotificationPlanner.plainSnippet("one\n\ntwo   three")));
  }

  // --- single-notification aggregate (vi-4612a44ad338) ------------------------

  private static void aggregateSingleKeepsItsOwnCard() {
    NotificationPlanner.Aggregate agg = new NotificationPlanner.Aggregate();
    check("empty aggregate has no title", "".equals(agg.title()));
    check("empty aggregate has no text", "".equals(agg.text()));
    check("empty aggregate has no newest", agg.newest() == null);
    agg.add(new NotificationPlanner.Notice(
        NotificationPlanner.CHANNEL_NEEDS_YOU, "vi-1", "Needs You — Weekly report", "Send the numbers"));
    check("one event keeps its own title", "Needs You — Weekly report".equals(agg.title()));
    check("one event keeps its own body", "Send the numbers".equals(agg.text()));
    check("one event's channel rides through",
        NotificationPlanner.CHANNEL_NEEDS_YOU.equals(agg.newest().channel));
  }

  private static void aggregateSeveralCoalesce() {
    NotificationPlanner.Aggregate agg = new NotificationPlanner.Aggregate();
    agg.add(new NotificationPlanner.Notice(
        NotificationPlanner.CHANNEL_NEEDS_YOU, "vi-1", "Needs You — Weekly report", "Send the numbers"));
    agg.add(new NotificationPlanner.Notice(
        NotificationPlanner.CHANNEL_ANSWER_READY, "vi-2", "Answer ready — Travel plan", "Ready."));
    check("several events coalesce into the count card",
        "Personal Assistant — 2 updates".equals(agg.title()));
    check("the collapsed line is the newest headline",
        "Answer ready — Travel plan".equals(agg.text()));
    check("lines run newest first",
        Arrays.asList("Answer ready — Travel plan", "Needs You — Weekly report").equals(agg.lines()));
    check("the card rides the newest event's channel",
        NotificationPlanner.CHANNEL_ANSWER_READY.equals(agg.newest().channel));
    check("the tap target is the newest conversation",
        "vi-2".equals(agg.newest().conversationId));
  }

  private static void aggregateBoundedNewestFirst() {
    NotificationPlanner.Aggregate agg = new NotificationPlanner.Aggregate();
    NotificationPlanner.Notice pushedOut = null;
    for (int i = 1; i <= NotificationPlanner.Aggregate.MAX_ITEMS + 2; i++) {
      NotificationPlanner.Notice out = agg.add(new NotificationPlanner.Notice(
          NotificationPlanner.CHANNEL_ANSWER_READY, "vi-" + i, "Event " + i, "body"));
      if (i == NotificationPlanner.Aggregate.MAX_ITEMS + 1) pushedOut = out;
    }
    check("the group is bounded to MAX_ITEMS", agg.size() == NotificationPlanner.Aggregate.MAX_ITEMS);
    check("the oldest fall off, newest kept", "Event 22".equals(agg.newest().title));
    check("add reports the pushed-out notice", pushedOut != null && "vi-1".equals(pushedOut.conversationId));
    check("the summary shows at most MAX_LINES lines",
        agg.lines().size() == NotificationPlanner.Aggregate.MAX_LINES);
  }

  private static void aggregateOneEntryPerConversation() {
    NotificationPlanner.Aggregate agg = new NotificationPlanner.Aggregate();
    agg.add(new NotificationPlanner.Notice(
        NotificationPlanner.CHANNEL_NEEDS_YOU, "vi-1", "Needs You — A", "q"));
    agg.add(new NotificationPlanner.Notice(
        NotificationPlanner.CHANNEL_ANSWER_READY, "vi-2", "Answer ready — B", "r"));
    agg.add(new NotificationPlanner.Notice(
        NotificationPlanner.CHANNEL_ANSWER_READY, "vi-1", "Answer ready — A", "r"));
    check("a repeat event for a conversation replaces its entry", agg.size() == 2);
    check("the replaced entry moves to the top and carries the new title",
        "Answer ready — A".equals(agg.newest().title) && "vi-1".equals(agg.newest().conversationId));
    check("child ids differ per conversation",
        NotificationPlanner.Aggregate.childId("vi-1") != NotificationPlanner.Aggregate.childId("vi-2"));
    check("a conversation keeps one stable child id",
        NotificationPlanner.Aggregate.childId("vi-1") == NotificationPlanner.Aggregate.childId("vi-1"));
    check("child ids never collide with the reserved 1-3 slots",
        NotificationPlanner.Aggregate.childId("vi-1") > 3 && NotificationPlanner.Aggregate.childId("") > 3);
  }

  private static void aggregateRetainOnlyDropsDismissed() {
    NotificationPlanner.Aggregate agg = new NotificationPlanner.Aggregate();
    agg.add(new NotificationPlanner.Notice(
        NotificationPlanner.CHANNEL_NEEDS_YOU, "vi-1", "A", "x"));
    agg.add(new NotificationPlanner.Notice(
        NotificationPlanner.CHANNEL_NEEDS_YOU, "vi-2", "B", "x"));
    agg.retainOnly(new java.util.HashSet<>(Arrays.asList("vi-2")));
    check("a dismissed child leaves the group", agg.size() == 1 && "vi-2".equals(agg.newest().conversationId));
    check("one survivor reads as its own card", "B".equals(agg.title()));
  }

  private static void aggregateClears() {
    NotificationPlanner.Aggregate agg = new NotificationPlanner.Aggregate();
    agg.add(new NotificationPlanner.Notice(
        NotificationPlanner.CHANNEL_NEEDS_YOU, "vi-1", "Needs You — Weekly report", "x"));
    agg.clear();
    check("a dismissed card resets the aggregate", agg.isEmpty() && agg.size() == 0);
    check("after a reset the next event starts a fresh card", "".equals(agg.title()));
  }

  // --- per-profile notification ids + group (cloud-gateway WP-14) -------------

  private static void perProfileHelpers() {
    // Ranges: child ids never touch the reserved slots (1 = service, 10..73 =
    // summaries, 80..95 = sign-in), summaries and sign-in sit in their bands.
    check("per-profile childId stays at or above 100",
        NotificationPlanner.childId("p1", "vi-1") >= 100
            && NotificationPlanner.childId("legacy", "vi-1") >= 100);
    check("updatesId lands in 10..73",
        NotificationPlanner.updatesId("p1") >= 10 && NotificationPlanner.updatesId("p1") <= 73);
    check("signinId lands in 80..95",
        NotificationPlanner.signinId("p1") >= 80 && NotificationPlanner.signinId("p1") <= 95);
    // Isolation: the same conversation under two profile keys never shares a
    // child id, so one profile's card can never replace the other's.
    check("same conversation id under two profiles gets distinct child ids",
        NotificationPlanner.childId("p1", "vi-1") != NotificationPlanner.childId("p2", "vi-1"));
    check("the legacy key namespaces like any other",
        NotificationPlanner.childId("legacy", "vi-1") != NotificationPlanner.childId("p1", "vi-1"));
    check("a profile key keeps one stable child id",
        NotificationPlanner.childId("p1", "vi-1") == NotificationPlanner.childId("p1", "vi-1"));
    // Group keys are namespaced per profile.
    check("group key is the profile-namespaced group",
        "voice-inbox:p1".equals(NotificationPlanner.group("p1")));
    check("the legacy profile gets its own group key",
        "voice-inbox:legacy".equals(NotificationPlanner.group("legacy")));
  }

  /**
   * RECHECK-3: the service's auto-dismiss keep-set. The dismissed conversation
   * leaves the aggregate; every other standing entry must stay tracked — the
   * pre-fix inversion (keep = the dismissed id alone) fails the first check.
   */
  private static void idsAfterDismissSubtraction() {
    java.util.Set<String> held = new java.util.HashSet<>(Arrays.asList("vi-1", "vi-2", "vi-3"));
    java.util.Set<String> dismissed = new java.util.HashSet<>(Arrays.asList("vi-2"));
    java.util.Set<String> kept = NotificationPlanner.idsAfterDismiss(held, dismissed);
    check("a dismissal keeps every OTHER held entry",
        kept.size() == 2 && kept.contains("vi-1") && kept.contains("vi-3"));
    check("a dismissal drops the dismissed entry", !kept.contains("vi-2"));
    check("dismissing every entry empties the aggregate",
        NotificationPlanner.idsAfterDismiss(held, held).isEmpty());
    check("no dismissal keeps every entry",
        NotificationPlanner.idsAfterDismiss(held, new java.util.HashSet<String>()).size() == 3);
  }

  // --- helpers ----------------------------------------------------------------

  private static NotificationPlanner.Conv conv(String id, String state, int pending,
                                               String title, String request, String result,
                                               String nextAction, String... extra) {
    return new NotificationPlanner.Conv(id, state, pending, title, request, result,
                                        nextAction,
                                        extra.length > 0 ? extra[0] : "",
                                        extra.length > 1 ? extra[1] : "");
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}