/**
 * docs-lint — the budgeted-doc gate's single implementation (AI-242,
 * 2026-09-14).
 *
 * Two regrow-trim cycles in 24h on the bot+vi CLAUDE.mds (2026-09-13/14)
 * proved the check's placement wrong, not the check: budgets lived only in
 * pa/tests/docs-crossref.test.ts, reachable solely at push-gate time, so
 * feature waves landed over-budget brain rows and a separate trim wave
 * followed. This module is the same gate made reachable at commit time:
 * `pa docs-lint [--] [path ...]` runs it before a landing, and the test
 * suite imports it verbatim — the numbers, the CRLF-normalized measure, and
 * the same-file-trim counter exist here exactly ONCE. A second budget table
 * or a parallel checker is a defect; extend this file.
 *
 * Budgets measure content, not encoding: public Windows CI checks out CRLF
 * (PR #34 run 33436146842 measured bot CLAUDE.md at 12,073 vs 11,923 LF), so
 * every count below normalizes CRLF to a single LF. This is the same measure
 * as backlog-archive.ts's `backlogBudgetChars` — keep them identical.
 *
 * The escape hatch is a RAISE, recorded: every non-default entry below is a
 * {budget, since, justification} record — the dated, evidence-cited reason
 * the ceiling moved (the recorded-justification rule; a test in
 * pa/tests/docs-lint.test.ts rejects a bare bump). Precedent class:
 * voice-inbox 12k→13k→15k and telegram-bot 15k→17k (2026-09-14),
 * content-verified — raise-or-split per the trim doctrine, completeness-
 * audited, never a trim that would cut a rule.
 *
 * Numbers here MUST match docs/CONVENTIONS.md § "Brain-file organization" —
 * if you're changing one, change both, or this check silently drifts from
 * the rule it's supposed to enforce.
 *
 * CommonJS module — no ESM meta-url forms.
 */
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join, relative } from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

// ---------------------------------------------------------------------------
// Arm 1: size budgets
// ---------------------------------------------------------------------------

/** The docs-gate measure: chars with CRLF normalized to LF, so a CRLF file
 *  is never double-counted toward the budget. */
export function budgetChars(content: string): number {
  return content.replace(/\r\n/g, '\n').length;
}

export interface DocBudgetFailure {
  /** Repo-relative forward-slash path of the over-budget doc. */
  file: string;
  chars: number;
  budget: number;
  /** The full failure line, matching the test-suite messages verbatim. */
  message: string;
}

/** A non-default (raised) budget: the ceiling plus its recorded
 *  justification. `since` is the raise date (YYYY-MM-DD); `justification`
 *  names the raise-class and the evidence. Required by AI-242's escape
 *  hatch — a budget bump is legitimate only WITH this record attached. */
export interface RaisedBudget {
  budget: number;
  since: string;
  justification: string;
}

export const ROOT_CLAUDE_BUDGET = 48_000; // soft 40k / hard 48k per CONVENTIONS
// Router budget raised 4,000 -> 4,250 (2026-10-16, pa-lib split): the
// pa/src/lib row now names BOTH the seed-managed companion (pa-lib-auto.md —
// the sweep's router finding requires the destination string on a table row)
// and the hand file, and the Auto/Manual paragraph records the markerless
// companion. Landed at 4,108 — one-time split annotation, not router drift;
// the remedy stays "re-split", never a recurring raise.
// Raised 4,250 -> 4,600 (2026-10-23, test-inventory split): three new
// OWNERSHIP destinations (the s-z pa/tests companion and two voice-inbox test
// companions) each need their own router row -- the sweep's router finding
// fails without the destination string on a table row -- landing the router
// at 4,412. Same class as the 2026-10-16 raise: rows a split adds, not drift.
export const FILE_INVENTORY_BUDGET = 4_600; // router budget
// BACKLOG.md became a ROUTER over backlog/open-*.md on 2026-09-18 (AI-316): open
// items moved to per-section files and the root file keeps only the preamble,
// the normative Standard, and the drain-maintained section table. The router gets
// the established router/index class ceiling — the whole 12k→17k raise history is
// moot because the file is a different class now. Replaced, not appended to.
export const BACKLOG_ROUTER_BUDGET = 4_000;
// backlog/open-*.md — ONE glob-class budget covering every present AND FUTURE
// section file (a per-file table leaves a new section unbudgeted — the
// DOCS_FILE_BUDGETS coverage hole). The drain's auto-archive is the real
// outflow control, this number is a tripwire.
// Raised 24,000 -> 30,000 (2026-09-18): the 24k figure was sized off a stale
// 19,621-char Bugs measurement taken at spec time; by wave-landing the live
// file measured 24,699 over 47 items with ZERO DONE-class archivable rows, so
// the remediation message's remedy (archive DONE items) was unavailable and
// the gate sat red on audited growth — same-day backlog-blitz merges plus
// standing filings account for the delta. 30,000 restores ~18% headroom.
// 2026-09-26: open-bugs 39,933 via drain merges 9325f7e/05f3757 + 2026-09-25/26 fragments; archive ran 2026-09-25 19:25Z with 0 archivable DONE items.
// Raised 40,500 -> 78,000 (2026-10-02, B-gate fix): open-bugs 71,046 — a week of
// drain merges (2026-09-24: 29,749 -> 2026-10-01: 71,368, AI-402..405 fragments
// among them); `pa backlog archive --dry-run` reported archived:0 on 2026-10-02,
// so the message's remedy is again unavailable and every row is audited OPEN
// work. The tripwire has now fired twice on zero-DONE growth: the durable fix is
// a Bugs-section SPLIT (raise-or-split doctrine), filed as a follow-up, not this
// raise.
// Raised 78,000 -> 79,038 (2026-10-06 push gate, HEAD e208d68): open-bugs 78,838
// budget-chars (77,724 bytes at e9fc771 -> 79,194 at 6878136, the AI-422 drain
// merge) — the tripwire fired a third time on zero-DONE growth; `pa backlog
// archive --dry-run` reported archived:0 on 2026-10-06, so the message's remedy
// is again unavailable and every row is audited OPEN work. Raise = old ceiling +
// measured growth + 200 per doctrine; the durable fix remains the Bugs-section
// SPLIT, filed as a follow-up, not this raise.
// Raised 79,038 -> 80,229 (2026-10-06 push gate, HEAD 5037c12): open-bugs 80,029
// budget-chars after the evening's test-hygiene filings (AI-423..428 drains);
// `pa backlog archive --dry-run` reported archived:0, so every row is audited
// OPEN work. Fourth zero-DONE fire: the Bugs-section SPLIT is overdue.
export const BACKLOG_SECTION_BUDGET = 80_229;
// backlog/completed-index.md raised across 16,000 -> 20,000 (2026-08-23, Wave
// C W-C13) -> 21,000 -> 24,000 (2026-09-04, placement Phase-3: 16 DONE items
// pruned from BACKLOG.md landed as index rows) -> 25,000 (2026-09-06,
// backlog-blitz: three verified bug closures AI-202/206/208) -> 27,000
// (2026-09-08, AI-216's filing): three 1k-ish raises in about two weeks show
// 1k steps are too small for a file documented to grow monotonically -- a 2k
// step buys real room without weakening a gate whose bloat-control purpose
// this file class is explicitly exempt from. Do not trim this file to fit
// under budget -- raise instead; a prior trim pass already left several rows
// mid-word (e.g. "...kill every live tracked de |"), which trimming damages
// and a raise never does.
export const COMPLETED_INDEX_BUDGET = 27_000;

/** The pa CLI subsystem brain (directory-scoped, auto-loads under pa/).
 *  Budget = the class default per docs/CONVENTIONS.md. Extracted 2026-09-15
 *  from 50,155 chars to seven docs/pa-*.md topic files; linter-checked from
 *  the same day so it cannot silently regrow unbudgeted.
 *  Raised 12,000 -> 12,500 (2026-09-26, arch-foundations phase 3 WP-F): the
 *  phase-3 cadence pointer line landed the file at 12,140 — one pointer per
 *  landed subsystem, raise-class per doctrine, never a trim of a pointer.
 *  Raised 12,500 -> 13,000 (2026-09-26, arch-foundations phases 3/4/5 brain
 *  updates: cadence + taxonomy + integrations pointer lines and bullets —
 *  one pointer per landed subsystem, raise-class per doctrine).
 *  Raised 13,000 -> 13,500 (2026-09-26, budget single-source fix): the same
 *  waves' remaining pointer lines landed the file at 13,276 measured against
 *  the 13,000 ceiling set hours earlier — audited pointer growth, raise-class
 *  per doctrine, never a trim of a pointer.
 *  Raised 13,500 -> 15,500 (2026-09-27, channel wave W3): the delivery-demux
 *  pointer bullet plus same-day foreign rule bullets landed the file at
 *  14,312 — one pointer per landed subsystem, raise-class per doctrine.
 *  Raised 15,500 -> 16,000 (2026-09-29, approval-thread wave): the
 *  self-improver-review E2E voice-inbox-dist prerequisite pointer plus the
 *  wave's own bullets landed the file at 15,845 — one pointer per landed
 *  subsystem, raise-class per doctrine, never a trim of a pointer.
 *  Raised 16,000 -> 18,000 (2026-09-29, unified-routing-brain phase A
 *  WP-A5): the routing-provenance + constraint-rules single-source pointer
 *  (two new one-owner modules, their four call sites, the ban-over-pin rule
 *  and the retired-'ladder' ban) landed the file at 17,264 — one pointer per
 *  landed subsystem, raise-class per doctrine, never a trim of a pointer.
 *  Raised 18,000 -> 19,000 (2026-09-30, unified-routing-brain phase 0 WP-0F2):
 *  the model-router bullet's rung-3 floor-picker clause naming
 *  `lib/model-router/floor.ts` as the single source landed the file at 17,990
 *  against an 18,000 ceiling set the day before — one pointer per landed
 *  subsystem, raise-class per doctrine, never a trim of a pointer.
 *  Raised 19,000 -> 19,940 (2026-10-02, unified-routing-brain phase C WP-C12):
 *  the Model-router bullet's phase-C clause (the ladder's three rungs, rung 2
 *  intake-only, the `fallback-spawn:`/`fallback-empty` words the systemic D3
 *  detector reads, and the `runQuietStdout` stdout rule for `pa route-filing`)
 *  landed the file at 19,440 against a 19,000 ceiling set two days earlier — one
 *  clause per landed subsystem, raise-class per doctrine, never a trim. The
 *  companion arm does not apply: COMPANION_DOCS names none for this file. The
 *  ceiling is measured + 500 per the WP-C12 spec's Edit 9 formula.
 *  Raised 19,940 -> 20,500 (2026-10-03, unified routing brain phase D urb-d24):
 *  the lane-engine bullet landed the file at 20,404 — contract accrual, raise
 *  per doctrine.
 *  Raised 20,500 -> 21,500 (2026-10-04, routing-policy-as-prose wave WP-RP2
 *  verify): the scratch-junction mutation-proof note landed the file at 21,717,
 *  already over this ceiling before the routing-policy bullet below.
 *  Raised 21,500 -> 22,357 (2026-10-05, routing-policy-as-prose wave WP-RP21):
 *  the routing-policy-as-prose pointer bullet (routing policy as prose, the
 *  `lib/model-router/policy/` modules, the five jobs, the splice-only YAML
 *  writer, per-worker quota files, scoring-off byte-identity) landed the file
*  at 22,150 — contract accrual, raise per doctrine, never a trim of a pointer.
  *  Raise = the old ceiling + the measured growth + 200 per this wave's Edit 2
  *  formula (21,500 + 657 + 200), the 657 measured against the 21,493 base RP0a
  *  recorded (verify 2026-10-05: the file's own growth since that base is 433,
  *  21,717 -> 22,150, and it was already over the 21,500 ceiling when RP2's
  *  verify commit b7cc183 landed it at 21,717).
 *  Raised 22,357 -> 22,941 (2026-10-06 push gate, HEAD 69f475b): the
 *  CI-runner-differences bullet landed the file at 23,007 — 650 past this
 *  ceiling; the same fix compressed that bullet to 590 chars (22,741 total)
 *  preserving all six facts (four windows deltas, the POSIX trio, the
 *  CI-CLEAN-REPORT pointer) — raise = landed + 200 per doctrine, never a
 *  trim of a pointer.
 *  Raised 22,941 -> 23,160 (2026-10-06 push gate, HEAD 684145a): the catchup
 *  loop-stacking-fix bullet landed the file at 22,960 — audited rule growth, a
 *  single added line; raise = landed + 200 per doctrine, never a trim (the file
 *  was already compressed once today in 3287783).
 *  Raised 23,160 -> 24,150 (2026-10-20 landing, routing-brain consolidation +
 *  drain-drop incident): the drain's steerResolveFn/surfaces.resume rules and
 *  the routed-marker discriminator bullet landed the file at 23,923 (detail
 *  extracted to root-extracts.md § drain-routed-marker-discriminator);
 *  raise = landed + 227 per doctrine (landed + 200 formula), never a trim of a rule.
 *  Raised 24,150 -> 24,800 (2026-10-27, model-capability-SOT wave): the
 *  capability/roster split bullet under "Model router" (seed vs runtime
 *  overlay, catalog-derived attribution, the uncapabilityed flag) landed the
 *  file at 24,565 — a capability contract row, same never-trim raise-class;
 *  sized landed + ~235 per the landed + 200 doctrine.
 *  Raised 24,800 -> 27,300 (2026-11-03, plain-register/CI-cold-start/
 *  concurrent-hold waves): three audited invariant rows landed the file at
 *  27,129 measured — the brief-01 plain-register pins (typed-route golden
 *  strings in EIGHT files across BOTH packages, the FALLBACK_REASON_RE
 *  historic-ledger anchor, the TARGET_INJECTION_TEMPLATE python golden), the
 *  CI cold-start cadence + macos-runner-capacity traps on the CI-runners row,
 *  and the DDS-C resource-scoped concurrent-dispatch hold row — every row is
 *  live invariant content, never-trim class; sized measured + ~170 per the
 *  landed + 200 doctrine.
 */
export const PA_CLAUDE_BUDGET = 36_864; // Raised 35,982 -> 36,864 (2026-12-10, public CI repair on merge 7af2711): the release-flow/machine-exchange/alert-path brain lines landed the file at 36,364; public CI was red on all three OS and the shorten pass cannot run mid-repair — mechanical fallback per the 2026-11-14 precedent, raise = measured + 500; the pa/CLAUDE.md shorten-brain pass remains DUE. Raised 32,708 -> 35,982 (2026-11-27, push-gate self-heal): HEAD sat 33,860 over (progress-cadence/mac-work accrual) plus a ~1.6k uncommitted hunk pending; raise = measured (live tree 35,482) + 500; the pa/CLAUDE.md shorten-brain pass remains DUE. Raised 32,029 -> 32,708 (2026-11-23, push-gate repair): HEAD sat 179 over at 32,208 (post-2026-11-17 lane-engine/worker-rule accrual); the shorten pass could not run mid-repair (shared tree) — mechanical fallback per the 2026-11-14 precedent, raise = measured + 500; the pa/CLAUDE.md shorten-brain pass remains DUE. Raised 31,100 -> 32,029 (2026-11-17, card-noise wave Fix C): the log-only alert demotion seam bullet landed the file at 31,529 — raise = measured + 500; the pa/CLAUDE.md shorten-brain pass is DUE (joins the vi one in the backlog). Raised 27,300 -> 31,100 (2026-11-15, telegram-elimination landing-pass brain sweep): the host-flips lesson + drain sole-consumer + health counts-everything-hard + dist-orphan sweep + telegram-era cleanups landed ~3,300 net — mandated landings on top of the pre-existing 2,280 overage; the pa/CLAUDE.md shorten-brain pass is DUE (joins the vi one in the backlog) — raise = measured + 500 per doctrine, the durable fix is the shorten pass.

export const PROJECT_CLAUDE_DEFAULT_BUDGET = 12_000;

/** Named raise-class exceptions to the default 12k for
 *  projects/<x>/CLAUDE.md. telegram-bot raised to 15,000 (2026-09-06): the
 *  backlog-blitz night added five real subsystem sections in one wave set
 *  (command router, topic sources, voice-inbox bridge + pin self-heal,
 *  orchestrator threads) — growth matched by capability, not prose drift,
 *  the same raise-class as the job/knob catalogs. An initial 14,000 estimate
 *  predated the orchestrator rows. */
export const PROJECT_CLAUDE_BUDGETS: Record<string, RaisedBudget> = {
  // voice-inbox raised to 13,200 (2026-09-14): content grew legitimately
  // (answer-register rule, raw-html lane invariants, form-widget rules —
  // 2026-09-13/14 waves); two trim cycles proved steady-state >12k and the
  // file re-proved it at 13,168 within hours of the 13,000 ruling — the
  // budget tracks verified rule content, not an arbitrary cap.
  // Raised 13,200 -> 15,000 (2026-09-14): 2 further feature waves' audited
  // brain rows the same day (committed 14,105) — the 2-trims-in-24h counter
  // mandates raise-or-split; completeness-audited (all rules, no fat);
  // per-wave-allowance follow-up is this module (AI-242).
  // Raised 15,000 -> 16,000 (2026-09-14, wave verifier): AI-244's worker-side
  // attach-path rule paragraph (7655b38, +6 lines) landed post-gate at
  // 15,378 measured — rule content under the file's own "RULES ONLY"
  // contract, so the doctrine's response is a raise, not a trim or a
  // relocation to FEATURE-NOTES (mechanics/stories live there, not rules).
  // Raised 16,000 -> 19,000 (2026-09-15): the AI-246 live-screencast wave's
  // rule rows (live-pane file layout, shell-version sync pin, input gating,
  // takeover coordination) landed the file at 18,757 measured — audited rule
  // growth, same doctrine response as the 09-14 raises.
  // Raised 19,000 -> 22,000 (2026-09-15): intervening waves' rule rows pushed
  // HEAD to 20,157 before the archive-search + header-free-list + footer-fix
  // wave landed (+1,092: header-free groups/archive pill/?q= search rules +
  // the two-control footer-cap invariant), 21,249 measured — audited rule
  // growth, raise per doctrine; never a trim that would cut a rule.
  // Raised 22,000 -> 24,000 (2026-09-15): the answer-presentation P4 wave's
  // form-set contract rules (8cc2f35 +19 lines: derived-path back-navigation,
  // per-task draft store, three submit modes, malformed-steps fallback —
  // renderer contract content under RULES ONLY) landed the file at 22,850
  // measured — audited rule growth, third same-day raise under the doctrine.
  // Raised 24,000 -> 25,000 (2026-09-16): the answer-presentation P6 wave's
  // device-awareness rule (the v13 `surface` column, the one-directional
  // media-query override, and the NULL-renders-as-before invariant that keeps
  // every pre-v13 answer stable) landed the file at 24,321 measured against
  // 261 chars of headroom — audited rule growth under RULES ONLY, raise per
  // doctrine; a trim to fit would have cut a live renderer invariant.
  // Raised 25,000 -> 27,000 (2026-09-16): the voice-transcription-latency wave's
  // brain rows (bot-process transcription drain, route-entry hold, one
  // shared transcription implementation, the fallback as a backstop, the
  // cleaned-request rule) landed the file at 25,954 against the 25,000
  // ceiling — audited rule growth, raise per doctrine, never a trim that
  // would cut a live rule.
  // Raised 27,000 -> 28,000 (2026-09-20): the router-metadata wave's rows —
  // decision-33 display contract on the provenance chip, the v16 router_*
  // column notes, and the stale-v14→v16 domino pass — audited rule growth,
  // same raise-class.
  // Raised 28,000 -> 31,000 (2026-09-22): the file was already 1,103 over at
  // HEAD when the provenance-telemetry wave landed its worker-provenance rule
  // bullet (+726) — audited rule growth under RULES ONLY, raise per doctrine;
  // a trim to fit would cut a live rule.
  // Raised 31,000 -> 34,000 (2026-09-24): the topic-lifecycle wave's rule
  // rows (broadest-area mint doctrine 3082d4f, noun-phrase topic naming +
  // rename tool dd4b76b, POST /acknowledge contract b76cccd) landed the file
  // at 32,628 — audited rule growth, same raise-class; a 3k step matches the
  // prior raise's scale.
  // Raised 34,000 -> 35,500 (2026-09-24): the continuation-mint-guard wave
  // (09a7dbb + plans/2026-09-24-continuation-mint-guard.md) rewrote the
  // route-stage formation bullets for the valid---topic-name contract, the
  // non-root mint refusal, and the continuation topic-pin fallback, landing
  // the file at 34,534 — 534 over a ceiling set the same morning. Audited
  // rule growth under RULES ONLY, same raise-class; the step buys ~1k of
  // headroom for the wave's still-in-flight cleanups.
  // Raised 35,500 -> 40,500 (2026-09-26, channel wave W2 WP-6): the
  // channel-engine contract bullets (engine gate + lane store + steer/cancel
  // + the deployment-flip ops path, spec-mandated brain rows) plus foreign
  // same-day rule bullets (JWT session auth, self-reroute, topics-segment
  // candidates) landed the file at ~39.6k — audited rule growth under
  // RULES ONLY, raise per doctrine.
  // Raised 40,500 -> 46,000 (2026-09-28, channel wave W5 WP-4): the pair-
  // endpoint/inbox_topic rule bullet (spec-mandated) landed on a file already
  // ~3.7k over at HEAD (44,174 from same-day foreign rule accrual) — audited
  // rule growth under RULES ONLY, raise per doctrine.
  // Raised 46,000 -> 61,000 (2026-10-02, B-gate fix): the file crossed the
  // fresh 46k budget within a day of that raise (46,854 on 2026-09-28) and
  // reached 55,312 by 2026-09-30 via three waves' audited brain rows (W5
  // control plane, steer/queue screens, answer-presentation). All growth is
  // committed rule content, none of it this wave's — pre-existing red, fixed
  // at the B-gate. Third raise in two weeks: the durable fix is a
  // RESTRUCTURE (split wave-mechanics detail into docs/, keep behavior
  // contracts here) — filed as a follow-up, not this raise.
  // Raised 68,600 -> 72,000 (2026-10-31, push-gate fix): the file sat at
  // 69,957 committed at HEAD (already 1,357 over the 2026-10-20 ceiling via
  // the failover/glance waves' brain rows) and its LIVE uncommitted owner was
  // actively growing it further (71,277 measured in the worktree at fix time)
  // — audited rule growth under RULES ONLY, raise per doctrine; the file has
  // a live owner so no trim or edit to the .md was permitted, only this raise.
  // Raised 72,000 -> 74,900 (2026-11-03, live-lines wave): the enqueue-time
  // queued-marker bullet (enqueueLaneTurn announces a queued turn itself via
  // markLaneTasksQueued), the SHELL_VERSION/SHELL_CACHE twins row, the
  // same-day dictation readDictation-dir incident row, and the orphaned
  // 2026-11-02 deferral-promise-close-guard bullet landed the file at 74,656
  // (commit-gate measured) — audited rule growth, raise per doctrine.
  // Raised 87,224 -> 89,947 (2026-11-16, telegram-rehome wave + followups-v2
  // integration landing): freeze-bullet amendment + remap brain bullet +
  // followups-v2 rows landed the file at 89,447 — raise = measured + 500.
  // Raised 92,838 -> 93,418 (2026-11-18, cloud-gateway wave WP-02+WP-05
  // landing): edge-trust/pass-door brain lines + behavioral-mutant gotcha
  // landed the file at 92,918 — raise = measured + 500. Raised again
  // 93,418 -> 94,086 (2026-11-18, WP-03+WP-08 landing) at 93,586. TWO raises
  // in one day: the SHORTEN PASS is a HARD WP-16 PREREQUISITE — WP-16 must
  // run shorten-brain on vi CLAUDE.md and may not raise this row again.
  // Raised 94,086 -> 95,148 (2026-11-23, push-gate repair): HEAD sat 562
  // over at 94,648; the push had been dark 12 days (450 commits unpushed)
  // and the shorten pass cannot run mid-repair on a shared tree with live
  // foreign hunks in this file — mechanical fallback per the 2026-11-14
  // precedent; the shorten pass is STILL the durable fix and STILL DUE.
  'voice-inbox': {
    budget: 40_144,
    since: '2026-12-10',
    justification:
      'Raised 38,000 -> 40,144 (2026-12-10, public CI repair on merge 7af2711): machine-noise gate, failed-card ring and routing-brain lines landed the file at 39,644 (docs-lint measured) — mechanical fallback mid-repair, raise = measured + 500; the shorten pass remains DUE. modularized to directory-scoped brains (operator 2026-11-27)',
  },
  'activity-data-sync': {
    budget: 13_345,
    since: '2026-11-27',
    justification:
      'Named raise 2026-11-27 (push-gate self-heal): the Strava-retire/COROS-only rows (25c8fd04) landed the file at 12,845 (live measured) over the 12,000 class default — raise = measured + 500; split follow-up stands.',
  },
  // telegram-bot raised to 15,000 (2026-09-06: five subsystem sections, see
  // the block comment above). Raised 15,000 -> 17,000 (2026-09-14): 43
  // feature landings' audited brain rows since that raise (committed
  // 16,473) — raise-or-split per the trim doctrine; completeness-audited
  // (all rules, no fat); per-wave-allowance follow-up is this module
  // (AI-242).
  // Raised 17,000 -> 18,000 (2026-09-14, AI-215 WP-B3): the orchestrator-
  // threads arming-pointer bullet was rewritten to state default-on +
  // explicit-false opt-out (the gate inverted to
  // `orchestrator_enabled !== false`) plus the resolved 2026-09-08
  // cancellation concern — correctness-critical invariant content the spec
  // (§4) requires to live in the brain file, not mechanics relocatable to
  // the companion doc; file landed at 17,332. Same raise-class.
  // Raised 18,000 -> 19,000 (2026-09-15, AI-246 WP-E): two new rule rows —
  // the silent-unknown-action-type hazard (the `{"type":"T"}` template
  // placeholder copied verbatim, spawns vanishing with no parse error) and
  // the late-sweep receipt-refusal retry (`THREAD_VOICE_REFUSED_RESULT_NOTE`
  // on the `\bexited 2\b` signature) + the routing-thread early-close quirk —
  // landed at 18,651 measured; audited rule content, same raise-class.
  // Raised 19,500 -> 21,000 (2026-09-16): the voice-transcription-latency wave's
  // brain rows (bot-process transcription drain, route-entry hold, one
  // shared transcription implementation, the fallback as a backstop, the
  // cleaned-request rule) landed the file at 19,848 against the 19,500
  // ceiling — audited rule growth, raise per doctrine, never a trim that
  // would cut a live rule.
  // Raised 21,000 -> 22,000 (2026-09-20, router-metadata wave WS3): the
  // PA_ROUTING_* provenance sentence on the WS3 bullet (the wave spec's
  // REQUIRED 4th raise — the file measured 20,994/21,000 at spec time, 6
  // chars of headroom, so the overrun was certain) — audited rule growth,
  // same raise-class.
  // Raised 22,000 -> 23,000 (2026-09-24): the topic-lifecycle wave's
  // never-ask-operator-for-agent-work rule + prompt bullet (6cc75d9) and the
  // placement-create noun-phrase naming rule (2101fe3) landed the file at
  // 22,112 — audited rule growth, same raise-class.
  // Raised 23,000 -> 23,500 (2026-09-26, arch-foundations phase 4 WP-G): the
  // fixed-taxonomy placement-demotion rule bullet landed the file at 23,400 —
  // audited rule growth, raise per doctrine.
  // Raised 23,500 -> 25,500 (2026-09-26, channel wave W2 WP-6): the
  // drain-extraction bullet on Voice-inbox bridge (spec-mandated pointer to
  // the pa/src/lib extracted cores + channelPolicy heal contract) plus
  // foreign same-day rule bullets (router-fallback lane, main_lane spawn,
  // PA_META envelope widening) landed the file at ~25.4k — audited rule
  // growth, raise per doctrine.
  // Raised 25,500 -> 29,000 (2026-09-29, unified-routing-brain phase A WP-A5):
  // the file measured 27,185 at HEAD — ALREADY 1,685 over this ceiling before
  // the phase-A wave touched it, and this WP's dispatch-parity + constraint-
  // rules bullet (C1 closed, the bag on `ThreadRecord.dispatch`, one stamp
  // producer shared with the PWA lane, bans honored at explicit attempts)
  // landed it at 27,880. Audited rule growth, raise per doctrine. Recorded
  // here rather than left red because the constant lives in a file this WP
  // owns; the 2026-09-26 raise simply stopped tracking the file.
  // Raised 29,000 -> 30,500 (2026-10-01, unified-routing-brain phase B WP-B20):
  // the file measured 29,330 at HEAD — ALREADY 330 over the ceiling before B20
  // touched it, and B20's brain-carry bullet (the `__brainCarry` consume seam,
  // never-a-second-ask, the fixed-mint-policy `new_area` rule) landed it at
  // 29,835. The detail itself lives in `VOICE-INBOX-BRIDGE.md`, which is this
  // file's own declared companion in COMPANION_DOCS — the bullet is a pointer by
  // design, and the alternative to raising is trimming another rule, which is the
  // one move this doctrine forbids. Same audited-rule-growth raise-class as the
  // two prior raises on this entry.
  // Raised 30,500 -> 31,500 (2026-10-03, unified routing brain phase D urb-d24):
  // the unified lane engine bullet landed the file at 31,099 — contract accrual,
  // raise per doctrine.
  // Raised 31,500 -> 32,100 (2026-10-16, push-gate trim pass): a full
  // phrase-level compression sweep (iteration-narrative clauses, duplicated doc
  // pointers, verbosities) recovered only ~140 chars and left the file at
  // 31,943 — 443 over, with every remaining clause a pinned rule/test-pin from
  // the phase-E turn-routing, W5 control-plane and promise-critic waves since
  // the last raise. Audited rule growth, same never-trim raise-class; sized
  // measured + ~160 margin.
  // Raised 32,100 -> 32,700 (2026-10-20 integration-gate fix round, inherited
  // red): the file sat committed at 32,375, 275 over the 2026-10-16 ceiling —
  // nightly/audit-wave rule rows since that trim pass; a fresh phrase sweep
  // found no stale rows to trim. Same audited-rule-growth raise-class; sized
  // measured + ~325 margin.
  // Raised 32,700 -> 33,100 (2026-10-20 landing, drain-drop incident):
  // routed-marker discriminator bullet (drainVoiceInboxRoutes injectedTaskIdsLogged
  // adapter) landed the file at 32,876 — audited rule growth, raise = landed + 224
  // per doctrine; never a trim that would cut a live rule.
  // Raised 33,100 -> 33,637 (2026-10-30, failover WP-3 test gotchas): the two
  // verified-true WP-3 gotchas (config-fixture worker-row throw → empty stamp
  // env fail-open; unified engine's always-on onDispatchPhase wrapper) plus the
  // WP-C resume-on-close rows landed the file at 33,713 — a doctrine-preserving
  // compression pass recovered 176 chars (33,537 landed) and no further trim
  // exists without cutting a live rule; raise = landed + 100 per doctrine.
  // Raised 33,637 -> 34,916 (2026-11-01, push-gate fix): the bot-test gotcha
  // rows (file-scoped PA_HOME hermeticity, fail-open fixture columns,
  // same-wave pin re-anchoring) from c8fc475/bfa51e8 landed the file at
  // 34,816 — audited rule growth; raise = landed + 100 per doctrine.
  // Raised 34,916 -> 35,300 (2026-11-01, CI round-4): the ENOTEMPTY
  // store-write teardown-race rule + rmTempDirWithRetry pointer from the
  // 41343196105 postmortem landed the file at 35,198 — audited rule growth.
  // Raised 35,300 -> 35,722 (2026-11-03, push-gate fix): the shared
  // e2e-thread-harness scaffold row (5a8e245) landed the file at 35,622 —
  // audited rule growth; raise = landed + 100 per doctrine.
  // Raised 35,722 -> 36,177 (2026-11-08, wave2 recheck): the lean-aware steer
  // admission bullet (WP-6) landed the file at 36,077 — audited rule growth;
  // raise = landed + 100 per doctrine.
  'telegram-bot': {
    budget: 36_855,
    since: '2026-11-12',
    justification:
      'bot-test gotcha rows (file-scoped PA_HOME hermeticity, fail-open fixture columns, same-wave pin re-anchoring; c8fc475/bfa51e8) landed at 34,816 — audited rule growth, raise = landed + 100 per doctrine. Raised 35,300 -> 35,722 (2026-11-03, push-gate fix): the shared e2e-thread-harness scaffold row (5a8e245) landed 35,622 — audited rule growth, raise = landed + 100 per doctrine. Raised 35,722 -> 36,177 (2026-11-08, wave2 recheck): the lean-aware steer admission bullet (WP-6) landed 36,077 — audited rule growth, raise = landed + 100 per doctrine. Raised 36,177 -> 36,855 (2026-11-12, worker-surface unification): the Feedback Rules bullet was rewritten to name the ONE renderer (renderStandingRulesSection) + the PWA standingRulesSection seam, landing the file at 36,355 — audited rule growth, raise = landed + 500 per convention',
  },
  // topic-vault registered (2026-10-31, push-gate fix): the project landed in
  // d1942ee as a full fresh project brain (a topic vault — per-topic folders,
  // run logs, Obsidian brain files) and was never registered
  // against the 12k default. No live owner; a 22k trim of a brand-new brain
  // file is not the doctrine response — the file is a complete brain, not
  // prose drift, so it is registered here at measured (34,158) + margin.
  'topic-vault': {
    budget: 34_500,
    since: '2026-10-31',
    justification:
      'd1942ee landed the project with its full brain file (34,158 measured) — registered per doctrine, not trimmed; a 22k trim would cut a fresh brain\'s rules, not prose drift',
  },
};

export const DOCS_DEFAULT_BUDGET = 16_000; // operational-detail files
export const DOCS_EVERGREEN_BUDGET = 24_000; // ALL-CAPS-before-the-dot guides

/** Named raises inside docs/*.md on top of DOCS_DEFAULT_BUDGET. */
export const DOCS_FILE_BUDGETS: Record<string, RaisedBudget> = {
  // WORKERS_GUIDE.md NEW named raise (2026-11-15, telegram-elimination WP-12):
  // the retirement banner (frozen-history disclosure) landed the evergreen
  // guide at 24,306 — raise = measured + 500 per doctrine.
  'WORKERS_GUIDE.md': {
    budget: 24_500,
    since: '2026-11-15',
    justification:
      'WP-12 retirement banner (frozen-history disclosure) landed the evergreen guide at 24,306 — raise = measured + 500 per doctrine',
  },
  // multi-session-protocol.md raised 16,000 -> 17,500 (2026-09-15): two
  // budget trims in ~48h (d5161f2 09-13, ea103ad 09-14) already hit the
  // raise-or-split counter, and the growth since is audited rule content —
  // Rules 14-19 (update-brain pass, backlog drain, landing discipline, stall
  // disposition, testlock), the AI-243 git-guard claim-gate paragraph, and the
  // waterfall-v2 tier wording — never a trim that would cut a live rule.
  // Splitting rules out of the protocol doc would orphan them from the
  // enforcement section (same call as CONVENTIONS.md's 2026-09-14 raise).
  // Raised 17,500 -> 18,000 (2026-09-17): post-split growth is again audited
  // rule content — spawned-context supersession clause + dir-first git-guard
  // invocation detail; three further trim passes reached ~17,740 before
  // shaving live-rule phrasing.
  // Raised 18,000 -> 19,000 (2026-09-19): Rule 21 bus-topology + the
  // commit-skill push-gated doctrine lines (2026-09-18 wave) pushed the file
  // to ~18.5k; same audited-rule-accrual class as both prior raises, and a
  // fourth trim pass would shave live rules.
  // Raised 19,000 -> 20,500 (2026-09-20): Rule 22, the AI-264/AI-318 shared-tree
  // stash doctrine — stash is a named, owned hold, never a tree-cleaner; born
  // from the 2026-09-20 stash incidents. Same audited-rule-accrual class as
  // every prior raise; a trim would cut a live coordination rule.
  'multi-session-protocol.md': {
    budget: 21_491,
    since: '2026-11-23',
    justification:
      'Raised 20,500 -> 21,491 (2026-11-23, push-gate repair): post-Rule-22 coordination-rule accrual landed the file at 20,991 — same audited-rule-accrual class as every prior raise; a trim would cut a live coordination rule. Rule 22 shared-tree stash doctrine (AI-264/AI-318, 2026-09-20 incidents) — same audited-rule-accrual class as the 2026-09-15/17/19 raises, trims already bottomed out',
  },
  // self-improver-pipeline.md NEW named entry (2026-11-23, push-gate repair):
  // the file rode DOCS_DEFAULT_BUDGET (16,000) until pipeline rows landed it
  // at 16,096 — operational-detail accrual; raise = measured + 500.
  'self-improver-pipeline.md': {
    budget: 16_596,
    since: '2026-11-23',
    justification:
      'push-gate repair: pipeline rows landed the file at 16,096, past the 16,000 docs default — operational accrual, raise = measured + 500 per doctrine',
  },
  // voice-inbox-operations.md NEW named entry (2026-11-05, ws-push wave WP-F +
  // scheduled-visibility S4): the file rode DOCS_DEFAULT_BUDGET until the ws-push
  // cutover docs landed it at 18,974 measured — change-fanout/nudge-loop ops
  // section + the RUNNING/QUEUED/SCHEDULED/DELAYED taxonomy section are audited
  // ops accrual for a subsystem whose mechanism just changed (SSE→WS). Raise =
  // landed + ~500 per doctrine.
  'voice-inbox-operations.md': {
    budget: 25_725,
    since: '2026-11-18',
    justification:
      'WP-16 cloud-gateway wave: the Cloud gateway / Edge trust / Relay provisioning / DP-5(b) company-change sections landed the file at 25,225 (measured at edit time) — audited ops accrual for the gateway mechanism; raise = measured + 500 per doctrine. ws-push cutover + scheduled-visibility ops sections landed 18,974 — audited ops accrual after the SSE→WS mechanism change; raise per doctrine. Raised 19,500 -> 20,668 (2026-11-14, telegram-elimination wave): the drain-ownership post-bot section (WP-03) + engine-off suspension note + frozen-state closing section landed the file at 20,168 (commit-gate measured) — audited ops accrual, raise = measured + 500',
  },
  // awareness-publication.md NEW named entry (2026-11-11, unbound-run
  // silent-bookkeeper fix): the file rode DOCS_DEFAULT_BUDGET until the
  // operator-directed silencing of the WP-I unbound-run arm rewrote the
  // unbound-run section (recorded-not-delivered semantics, empty-taskId
  // rows superseding stale card-era vi- bindings) and landed it at 16,265 —
  // contract content under the recorded-justification rule, never a trim
  // that would cut a live contract line. Raise = landed + ~500 per doctrine.
  'awareness-publication.md': {
    budget: 17_313,
    since: '2026-11-11',
    justification:
      'WP-I unbound-run silent-bookkeeper paragraphs (operator feedback 2026-11-11) landed 16,265 — contract accrual, same raise-class as the other contract docs. Raised 16,800 -> 17,313 (2026-11-11, watchdog-no-junk-threads WP-1 docs): the lane-silence terminal-task guard + System-surface notice sentences landed the file at 16,813; raise = measured + 500, contract-accrual class.',
  },
  // model-router.md NEW named entry (2026-09-20): the file previously rode the
  // 16,000 DOCS_DEFAULT_BUDGET. The routing-metadata provenance section (the
  // seven PA_ROUTING_* env keys, the three stamping lanes, the router_* ledger
  // columns + task_telemetry recording, the fail-open rule, the PWA display
  // pointer, the no-turn-text/share-view invariants) landed it at ~17.5k —
  // contract content under the recorded-justification rule, never a trim that
  // would cut a live contract line.
  // Raised 17,500 -> 19,000 (2026-09-22): the router-as-orchestrator contract
  // rows plus the rate-limit interpretation doc additions (da68f25) landed it
  // at 17,819 — same contract-accrual raise-class.
  // Raised 19,000 -> 21,000 (2026-09-22): the effort-stickiness section
  // (ratchet rule, knobs, shadow fields, cache rationale, worker-stickiness
  // independence — plans/2026-09-22-effort-stickiness-SPEC.md) landed it at
  // 20,549 — same contract-accrual raise-class.
  // Raised 21,000 -> 25,500 (2026-09-29, unified-routing-brain phase A WP-A5):
  // the new "Dispatch surface and constraint rules" section (surfaces.dispatch,
  // hops vs the pinned chain field, the constraint-rule seam + ban-over-pin +
  // legacy rule, PWA per-dispatch ask until phase B) plus the six-word S16
  // provenance row and the retired-'ladder' sentence landed the file at 24,793
  // — same contract-accrual raise-class, never a trim that would cut a live
  // contract line. The spec's 24,500 was authored against a smaller landing;
  // a ceiling under the measured file would fail its own gate, so it was set
  // above the landing point instead.
  // Raised 25_500 -> 28_000 (2026-09-29, unified-routing-brain WP-A7): the
  // skill-dispatch section + the skill context-store line landed the file at
  // 27,080 — contract accrual, same never-trim raise-class.
  // Raised 28_000 -> 29_000 (2026-09-30, unified-routing-brain phase 0
  // WP-0F2): the cross-channel placement sentence + the "Rung-3 floor picker"
  // paragraph landed the file at 28,472 — contract accrual, same raise-class.
  // The SPEC's 22,000 figure was authored against a smaller landing and A5/A7
  // have since taken it to 28,000; a ceiling under the measured file fails its
  // own gate, so this raise sets it above the landing instead.
  // Raised 29_000 -> 30_500 (2026-10-01, unified-routing-brain phase B WP-B20):
  // the "Unified routing brain (phase B)" section (routeWorkItem, the union
  // placement question, the decision carry, confidence_floor, per-channel
  // staging, the new_area bucket rule) landed the file at 29,513, 513 over the
  // ceiling — contract accrual, same never-trim raise-class. No companion doc
  // exists for this file, so the detail could not relocate; the ceiling is set
  // above the landing point for the same monotone-raise reason as every prior
  // raise.
  // Raised 30_500 -> 32_334 (2026-10-02, unified-routing-brain phase C WP-C12): the
  // "Fallback ladder (unified routing brain phase C)" section (rungs 1-3, the judge
  // pick and slot, intake-only rung 2, the stamp/metering words, the health and
  // verify-install report rows, machine filings) landed the file at 31,834, 1,334
  // over the ceiling — contract accrual, same never-trim raise-class, and no
  // companion doc exists for this file so the detail could not relocate. The
  // ceiling is measured + 500 per the WP-C12 spec's Edit 9 formula.
  // Raised 32_334 -> 32_933 (2026-10-05, routing-policy-as-prose wave WP-RP21):
  // the profile-store pointer + D5 quota-read correction grew the file 399
  // (31,872 -> 32,271), which leaves it 63 UNDER the old ceiling — so this
  // raise is contract accrual that Edit 2 mandates, NOT a gate fix, and it is
  // sized as the old ceiling + the measured growth + 200. Contract accrual, same
  // never-trim raise-class, and this file has no companion doc, so the detail
  // could not relocate — the pointer names docs/routing-policy.md instead of
  // restating the three profile layers. (Verified by mutation proof 2026-10-05:
  // restoring 32_334 leaves docs-crossref green.)
  // Raised 32,933 -> 33,850 (2026-10-16, push-gate trim pass): growth since the
  // 2026-10-05 raise is the router-decline section (2026-10-16) plus the
  // phase-B/E contract rows; a phrase-level compression sweep recovered only
  // ~116 and left the file at 33,689 — the remainder is closed-vocabulary and
  // byte-identity pins that cannot trim. Same never-trim raise-class; sized
  // measured + ~160 margin.
  // Raised 33,850 -> 36,549 (2026-10-20, routing-brain-owns-dispatch wave WP-C/D,
  // integration-gate fix round): the § Resume/fresh (`surfaces.resume` flip 6)
  // section, the PWA-reach steer paragraph (`steer_mode: 'auto'` + steer-resolve),
  // the `resume?` shadow field, the `PA_ROUTING_RESUME` provenance row and the
  // v22 ledger-column row landed the file at 36,049 — contract accrual, same
  // never-trim raise-class; no companion doc exists for this file so the detail
  // could not relocate. Sized measured + 500 per the WP-C12 Edit 9 formula.
  // Raised 36,549 -> 37,765 (2026-10-27, model-capability-SOT wave): the
  // "Capability and roster" subsection under "Policy table semantics" (runtime
  // overlay over the shipped seed, per-model REPLACE, catalog-derived
  // attribution, the uncapabilityed flag) landed the file at 37,265 — contract
  // accrual, same never-trim raise-class; no companion doc exists for this
  // file, so the detail could not relocate. Sized measured + 500 per formula.
  // Raised 37,765 -> 39,753 (2026-10-29, no-defaults wave WP4): the § Model
  // resolution seam section (model-resolution.ts as the one seam, catalog +
  // Model Settings prefs, chains via gen-chains.mjs, floors, escapes) landed
  // the file at 39,253 — contract accrual, same never-trim raise-class. Sized
  // measured + 500 per formula; raise approved by the team lead same day.
  // Raised 41,830 -> 43,430 (2026-11-11, router cost+capability wave RC3): the
  // "Selection judgment seam (deterministic today, Jev planned)" section
  // (min-fit floor, 0.02-band cost tiebreak, the deterministicJudge seam
  // contract) plus the Devin per-token provenance paragraph landed the file at
  // 42,927 — contract accrual, same never-trim raise-class; no companion doc
  // exists for this file, so the detail could not relocate. Sized measured +
  // 500 per formula.
  // Raised 48,237 -> 50,496 (2026-11-16, devin usage/quota wave): the
  // quota-source/availability-display contract rows landed the file at 49,996
  // routing-policy.md + voice-inbox-config.md NEW named entries (2026-11-18,
  // tw-wean deep-recheck item 3): both rode the 16,000 DOCS_DEFAULT_BUDGET and
  // sat over at HEAD (routing-policy 16,252; voice-inbox-config 16,148) after
  // the 11-16/11-17 waves' spec-mandated sections landed — contract accrual,
  // raise = measured + 500 per doctrine, same class as the catalogs.
  'routing-policy.md': {
    budget: 16_752,
    since: '2026-11-18',
    justification:
      'tw-wean deep-recheck item 3: file measured 16,252 at HEAD (2026-11-17/18 wave sections accrued; contract content — a trim would cut live routing policy), raise = measured + 500 per doctrine',
  },
  'voice-inbox-config.md': {
    budget: 18_466,
    since: '2026-11-18',
    justification:
      'WP-16 cloud-gateway wave: the contract-2 gateway section (every key with type/default/validation + the no-owner rule) landed the file at 17,966 (measured at edit time); raise = measured + 500 per doctrine. Previous: tw-wean deep-recheck item 3 raised 16,000 -> 16,648 (file measured 16,148 at HEAD; wean + followups contract rows accrued; a trim would cut live config contracts).',
  },
  // — contract accrual, same never-trim raise-class. Sized measured + 500.
  // Raised 50,496 -> 52,221 (2026-11-28, dynamic CLI metadata wave).
  // Raised 52,221 -> 52,745 (2026-12-06, prompt-model-steering wave WP4).
  'model-router.md': {
    budget: 52_745,
    since: '2026-12-06',
    justification:
      'prompt-model-steering wave WP4: the § Operator model select section now carries the landed end-to-end contract — three applyManualSelect applications across two functions (row-4 carried-turn re-apply included), per-prompt + creation pick surfaces, block-list model resolution with default fill + PA_ROUTING_MODEL_SOURCE, the unavailable honor word, newest-created_at fold governance — plus the provenance-table OPERATOR_SELECT/MODEL_SOURCE rows and the twelve-column ledger line; the file measured 52,245 at edit time — contract accrual, never-trim raise-class, measured + 500. Previous: ' +
      'dynamic CLI metadata wave (operator directive 2026-11-28, vi-8c1531333eda): the live-roster sentence (Claude Code model catalog, Codex config default + models cache, Kilo --verbose) and the cost-provenance paragraph (what each source publishes, the zero-price rule, coding-plan credits, one relative-cost rule) landed the file at 51721 — contract accrual, never-trim raise-class, measured + 500. Previous: ' +
      'devin usage/quota wave: quota-source + availability-display contract rows; never-trim contract accrual, measured + 500. Raised 2026-11-14, model-capability-SOT wave: capability/roster split subsection (runtime overlay over shipped seed); never-trim contract accrual, measured + 500. Raised 2026-10-29, no-defaults wave WP4: resolution-seam section, contract accrual (team-lead approved) Raised 39,753 -> 41,830 (2026-11-08, fix-everything wave WP-4): the Glance placement, eligibility and shape section landed the file at 41,324. Raised 41,830 -> 43,430 (2026-11-11, router cost+capability wave RC3): selection-judgment-seam section + Devin per-token provenance paragraph landed the file at 42,927 - contract accrual, same never-trim raise-class, measured + 500 Raised 43,430 -> 48,237 (2026-11-14, operator model-select wave): the § Operator model select section (envelope, one-resolver/two-call-sites, chain-vs-pin application, floor-live carrier per Ruling 1, provenance word semantics per Ruling 3) + provenance-table corrections (CONFIDENCE/TIER/OPERATOR_SELECT rows; Thirteen keys; eleven columns) landed the file at 47,737 — contract accrual, never-trim raise-class, measured + 500',
  },
  // connections.md NEW named entry (2026-09-22): the dependency catalog rode
  // the 16,000 DOCS_DEFAULT_BUDGET until the inbox-outputs wave's connection
  // rows (294dfc4) landed it at 16,610 — per-connection contract content, the
  // same accrual class as the catalogs; a trim would cut a live dependency
  // contract line.
  // Raised 18,000 -> 20,000 (2026-09-24): the Antigravity un-demotion connection
  // row (operator directive 2026-09-22, failover priority 9->2 + model-router
  // table rows) plus the requeue-ladder/drop-dead-work rows (733a091,
  // 9ed80d1) pushed HEAD to 18,434 with the wave's remaining rows in flight
  // (~18.7k worktree) — same contract-accrual raise-class.
  // Raised 20,000 -> 21,500 (2026-09-25, telegram-optional-channel W1): the
  // §"Topic Names" registry-lock paragraph (WP-A, landed at 20,523) plus
  // WP-B's same-section saveTopicNames-funnel append landing in the same
  // wave — same contract-accrual raise-class.
  // Raised 21,500 -> 22,000 (2026-09-26, arch-foundations phase 4 WP-G): the
  // §"Topic Names" fixed-taxonomy paragraph (mint policy supersede, refusal
  // reason, area_proposed, seed pointer) plus the python-lock landed note
  // landed the file at 21,764 — same contract-accrual raise-class.
  // Raised 22,000 -> 24,500 (2026-09-26, channel wave W2 WP-6): the new
  // "Voice-inbox route queue — two channel files, two drains" section plus
  // the registry bullet's live-channels-semantics append landed the file at
  // 24,338 — same contract-accrual raise-class.
  // Raised 24,500 -> 27,000 (2026-09-27, channel wave W3): the
  // operator-output demux + delivery-DLQ connection rows landed the file at
  // 26,421 — same contract-accrual raise-class.
  // Raised 27,000 -> 31,000 (2026-09-27, topic-lane wedge wave WP-D): the
  // file was already 1,184 over at HEAD (28,184) when the new "Bot topic
  // lane -> lane watchdog -> lane-health file -> voice-inbox fallback"
  // section landed it at 30,092 — per-connection contract content, same
  // accrual class as every prior raise; never a trim that would cut a live
  // dependency contract line.
  // Raised 31,000 -> 33,500 (2026-09-28, channel wave W5 WP-4): the control-
  // plane + pairing + bot-mode connection section (spec-mandated) landed the
  // file at 33,138 — per-connection contract content, same accrual class.
  // Raised 33,500 -> 34,500 (2026-09-28, agy phone-reauth wave): the "Auth
  // relogin auto-trigger" connection section landed the file at 34,157 —
  // per-connection contract content, same accrual class.
  // Raised 34,500 -> 37,500 (2026-09-29, unified-routing-brain phase A WP-A5):
  // the new "Dispatch seam — constraint rules + the router's bag" section
  // (four constraint-rule call sites, ban-over-pin, the one brain + bag, the
  // one stamp producer, shadow-stamps-floor) landed the file at 36,108, plus
  // the command-palette lane-provenance sentence rewrite — per-connection
  // contract content, same accrual class as every prior raise. The spec's
  // 35,000 sat under the measured file, so the ceiling was set above it.
  // Raised 37,500 -> 38,500 (2026-10-03, unified routing brain phase D urb-d24):
  // the unified lane engine paragraph landed the file at 38,193 (it was already
  // 37,6xx-class under the phase-B/C accretion when this WP arrived) — contract
  // accrual, raise per doctrine.
  'connections.md': {
    budget: 42_355,
    since: '2026-12-10',
    justification:
      'Raised 41,819 -> 42,355 (2026-12-10, public CI repair on merge 7af2711): the release-privacy ownership line landed the file at 41,855 (docs-lint measured) — contract accrual, raise = measured + 500. Raised 40,718 -> 41,819 (2026-11-18, lane librarian wave WP-L4): the registry-writers row gained the --map/--undo-map clause and the delivery-demux paragraph gained the arm-0 remap + one-time merge-note sentence, landing the file at 41,319 (docs-lint measured) — contract accrual, raise = measured + 500. Raised 39,908 -> 40,718 (2026-11-17, demux-parity fix): the successor-remap seam + dead-target refusal clauses landed the file at 40,218 (commit-gate measured) — contract accrual, measured + 500. default-placement wave (2026-10-28): the channels-block row gained the voice-inbox default-place resolver rung — contract accrual, raise per doctrine. Raised 38,900 -> 39,908 (2026-11-14, telegram-elimination wave): the operator_output card-delivery re-wording + widget-reauth chokepoint rewrite landed the file at 39,408 (commit-gate measured) — contract accrual, raise = measured + 500',
  },
  // NEW named entry (2026-10-03, unified routing brain phase D urb-d24): the
  // unified lane engine section landed the file at 18,501 — contract content,
  // raise per doctrine.
  // Raised 19,000 -> 19,671 (2026-10-05 push gate, HEAD db317f9): the file
  // landed 19,471 — 471 past the urb-d24 ceiling — contract accrual, old
  // ceiling + measured growth + 200 per doctrine.
  // Raised 19,671 -> 21,340 (2026-10-30, answer-completeness WP-C): the
  // spec-mandated Resume-on-close section landed 21,009; the F2 doc-line
  // correction (ed4ead9) landed 21,240 while this raise was in flight —
  // measured live-HEAD before coding the constant (the stale-basis gotcha);
  // raise = landed + 100 per doctrine.
  'bot-orchestrator-threads.md': {
    budget: 23_554,
    since: '2026-11-18',
    justification:
      'raised 21,840 -> 23,554 (2026-11-18, tw-wean deep-recheck item 3): post-wave growth measured 23,054 at HEAD — frozen-history tombstone + pointers accrual, raise = measured + 500 per doctrine',
  },
  // auth-broker.md NEW named entry (2026-09-23, agy/auth-relogin wave WP-2b):
  // the file rode the 16,000 DOCS_DEFAULT_BUDGET until the Phase-B relogin
  // section (CLI re-login: verified provider table, CliAuthProfile schema,
  // four driver kinds, watchdog/exit-code contract — spec-mandated brain
  // update, plans/2026-09-23-agy-progress-and-auth-relogin-SPEC.md) landed it
  // at 16,949 — contract content under the recorded-justification rule,
  // never a trim that would cut a live contract line.
  // Raised 18,000 -> 21,000 (2026-09-28, agy phone-reauth wave WP-C): the
  // auto-trigger section + agy stdin-answer profile flip + six new
  // CliAuthProfile field rows (plans/2026-09-28-agy-phone-reauth-SPEC.md §5)
  // landed the file at 19,772 — contract accrual, raise per doctrine.
  'auth-broker.md': {
    budget: 27_000,
    since: '2026-09-28',
    justification:
      'agy phone-reauth wave landed 19,772 (2026-09-28); credential-family runs + proactive push wave (signin-notify-family, 2026-09-30) added family keying/--wait/verifyRunLive/push sections — measured 25,637 — contract accrual, raise per doctrine',
  },
  // pa-voice-inbox-bridge.md NEW named entry (2026-09-26, channel wave W2
  // WP-6): the demux bullet plus the same-pass doc_lint debt split of the
  // mega-bullets landed it at 17,243 — mechanics/contract content, same
  // raise-class; a trim would cut a live fallback invariant.
  // Raised 18,000 -> 19,000 (2026-09-27, topic-lane wedge wave WP-D): the
  // lane-stall-gate bullet (fallback reads the bot's lane-health file only
  // through pa/src/lib/topic-lane-health.ts; never a second parser) landed
  // the file at 18,285 — mechanics/contract content, same raise-class.
  // Raised 19,000 -> 20,000 (2026-09-28, channel wave W5 WP-4): the
  // pair-mint-paths bullets (spec-mandated) landed the file at 19,552 —
  // contract accrual, raise per doctrine.
  // Raised 20,000 -> 21,000 (2026-09-28, approval-thread wave WP-6): the
  // review decision-task-invariants bullet landed the file at 20,122 —
  // contract accrual, raise per doctrine.
  // Raised 21,000 -> 24,822 (2026-10-20 integration-gate fix round, inherited
  // red): committed at 24,322, 3,322 over — fallback-invariant bullets since the
  // 2026-09-28 raise (open-bugs WP1fix guards, orphaned-running sweep verdicts,
  // AI-471 linger capture) crossed the ceiling without one; every bullet is a
  // live invariant under the never-trim class. Sized measured + 500.
  // Raised 24,822 -> 26,173 (2026-11-05, silent-park wave WP-E/E2): the
  // fleet-collapse visibility + dead-dispatch lane-live override section
  // landed the file at 25,673 — contract accrual, raise per doctrine
  // (measured + 500; the collapse/lane-live rules are never-trim class).
  'pa-voice-inbox-bridge.md': {
    budget: 26_681,
    since: '2026-11-17',
    justification:
      'Raised 26,173 -> 26,681 (2026-11-17, pair-gate security fix): the pairing-gate description corrected to the SSO-closed rule landed the file at 26,181 — contract accrual, measured + 500. fleet-collapse visibility + dead-dispatch lane-live override section (WP-E/E2, both 2026-11-04 live incidents) — contract accrual, measured 25,673 + 500, never-trim class',
  },
  // DEBUGGING.md NEW named entry (2026-09-26, budget single-source fix): the
  // file rode the 16,000 DOCS_DEFAULT_BUDGET and sits committed at 20,064 —
  // the per-CLI transcript-locations catalog grows one section per CLI/debug
  // surface the fleet ships, the same one-entry-per-item reference-catalog
  // raise-class as the job/knob catalogs; a trim would cut live per-CLI
  // debugging recipes.
  'DEBUGGING.md': {
    budget: 23_621,
    since: '2026-11-18',
    justification:
      'dispatch-self-adoption wave WL-4 raise (2026-11-11, +500); raised 22,902 -> 23,621 (2026-11-18, tw-wean deep-recheck item 3): post-wave growth measured 23,121 at HEAD — reference-catalog accrual, raise = measured + 500 per doctrine',
  },
  // pa-workers-and-resources.md NEW named entry (2026-09-23): the file rode
  // the 16,000 DOCS_DEFAULT_BUDGET and sat already-over at 16,718 at HEAD
  // (the 2026-09-21 worker-fault streak-ladder bullet landed it over; the
  // crossref gate is push-gate-time only so the overflow went unseen). The
  // agy-liveness wave's spec-mandated guard-bullet update (tool-loop detector
  // + wait-class exemption + evaluator digest + three-prefix fault gate,
  // plans/2026-09-23 spec WP-1) plus a doc_lint cleanup restructure landed it
  // at 16,618 — contract content under the recorded-justification rule.
  'pa-workers-and-resources.md': {
    budget: 20_163,
    since: '2026-11-15',
    justification:
      'file already over the 16,000 docs default at HEAD (16,718) when the agy-liveness wave landed its spec-mandated guard-bullet update — contract accrual, raise per doctrine. Raised 18,000 -> 20,163 (2026-11-15, availability-unification wave WP-E): the availability-module block (verdict ladder, retireNegative kinds + expiry live-entry guard, per-consumer fault postures, store reference; best-pool R3 correction per LANDING-NOTES) landed the file at 19,663, re-measured 19,739 after the doc-pass items — contract accrual, raise = measured + ~420 per doctrine rounding, split follow-up unchanged',
  },
  // bot-reliability-internals.md NEW named entry (2026-09-27, topic-lane
  // wedge wave WP-D): the file rode the 16,000 DOCS_DEFAULT_BUDGET at
  // 15,024 until the new "Topic lane watchdog" section (spec-mandated: why,
  // stage checkpoints/classes/exempts, the abandon sequence and fence,
  // requeue eligibility, the page family, the lane-health file, the knob and
  // kill switch, editor invariants, test files) landed it at 19,862 —
  // correctness-critical mechanics content under this file's own
  // "operational detail" contract, same raise-class as the 09-14 telegram-bot
  // raises; never a trim that would cut a live invariant.
  // Raised 20,500 -> 22,565 (2026-10-20 integration-gate fix round, inherited
  // red): committed at 22,065, 1,565 over — growth since the 2026-09-27 raise
  // (watchdog/refresh sections) crossed the ceiling without one; every section
  // is correctness-critical mechanics under the file's own operational-detail
  // contract, never-trim class. Sized measured + 500.
  // Raised 22,565 -> 23,509 (2026-11-05, daily-recon landing): the
  // concurrent-dispatch hold section (2026-11-02 failover-ladder hold
  // semantics + incident pin) landed it at 23,009 — same raise-class,
  // measured + 500.
  'bot-reliability-internals.md': {
    budget: 23_509,
    since: '2026-11-05',
    justification:
      'concurrent-dispatch hold section (2026-11-02 failover ladder: DDS-C refusal hold semantics, incident pin) landed it at 23,009 — same raise-class, sized measured + 500',
  },
  // The job catalog grows monotonically with every declared job — a
  // documented raise-class (budget doctrine): 18k since AI-198's 32nd job;
  // raised 26,000 -> 28,000 (2026-09-10, sanctioned by
  // plans/2026-09-10-launch-cadence-SPEC.md's WP-DOC): the
  // nonpaged-pool-watch job's paragraph (the 36th job) pushed the file past
  // its old ceiling — the same raise-class as before, one paragraph per
  // declared job the code still ships, never a trim inside the reference
  // catalog. Raised 28,000 -> 29,000 (2026-09-11): the
  // voice-inbox-fallback conversation-claim guard's paragraph (a landed
  // behavioral fix to a declared job, not a new job) pushed the file past
  // its old ceiling — same raise-class, same never-trim rule.
  // Raised 29,000 -> 31,000 (2026-09-14, wave verifier): the AI-239 bounded
  // transcription-retry landing (9645b82) extended the voice-inbox-fallback
  // job's own entry — a landed behavior fix to a declared job, the same
  // raise-class — leaving the file at 30,275 normalized.
  // Raised 31,000 -> 32,000 (2026-09-15, update-brain): the agent-bus wave's
  // busDrainJob paragraph (the 38th job) pushed the file to 31,241 — the same
  // raise-class as the 09-10/09-11/09-14 raises, one paragraph per declared
  // job the code still ships, never a trim inside the reference catalog.
  // Raised 32,000 -> 33,000 (2026-09-16): the voice-transcription-latency wave's
  // brain rows (bot-process transcription drain, route-entry hold, one
  // shared transcription implementation, the fallback as a backstop, the
  // cleaned-request rule) landed the file at 32,340 against the 32,000
  // ceiling — audited rule growth, raise per doctrine, never a trim that
  // would cut a live rule.
  // Raised 33,000 -> 34,000 (2026-09-17): maintenance job catalog grows one
  // entry per declared job; bus-prune (e8f45c4) pushed it to 33,320 over
  // 33,000; catchup-lane-wedge WP-G trims it to 33,210 — still over, so
  // raise per the raise-or-split doctrine, never a trim that cuts a live rule.
  // Raised 34,000 -> 36,000 (2026-09-18): two waves grew real content past
  // 34,000 the same day (slow-rca pool-watch paragraph + AI-316 per-section
  // drain rewrite → 35,150) — same raise-class.
  // Raised 36,000 -> 40,000 (2026-09-22): the rate-limit-interpreter job
  // paragraph (da68f25, the 39th declared job) landed the file at 37,733 —
  // one paragraph per declared job, the same never-trim raise-class.
  // Raised 40,000 -> 42,500 (2026-09-25, phase-1 awareness publication WP-B):
  // the observations-prune and orphan-ledger-prune catalog paragraphs (the
  // 42nd and 43rd declared jobs) plus the worker-edit-audit-sweep and
  // daily-recon paragraph updates landed the file at 39,837 against the
  // 40,000 ceiling — same never-trim raise-class.
  // Raised 42,500 -> 43,300 (2026-09-26, arch-foundations phase 2 WP-F): the
  // idle-gate runWhen/operator-active catalog paragraph plus the staleness-check
  // widening sentence landed the file at 43,091 — same never-trim raise-class.
  // Raised 43,300 -> 44,300 (2026-09-26, arch-foundations phase 5a WP-F): the
  // integrations-health catalog paragraph (a new declared job) plus the
  // daily-recon duplicate-detector sentence — same never-trim raise-class.
  // Raised 44,300 -> 45,500 (2026-09-26, arch-foundations phase 3 WP-F): the
  // end-of-day-commit catalog paragraph (a new declared job) plus the
  // registry-total line (44->45, 35->36 pa) — same never-trim raise-class.
  // Raised 45,500 -> 47,500 (2026-09-27, channel wave W3 WP-6): the pwa-dlq
  // source row + coverage-arm note landed the catalog at 46,811 — same
  // one-paragraph-per-declared-job raise-class.
  // Raised 47,500 -> 48,000 (2026-09-28, channel wave W5 WP-4): the
  // bot-host expected-quiet note (spec-mandated) landed the catalog at
  // 47,695 — one paragraph per declared behavior, never-trim reference.
  // Raised 48,000 -> 48,600 (2026-09-28, approval-thread wave WP-3R): the
  // self-improver-review job row (a new declared job) landed the catalog at
  // 47,952 + 466 — one paragraph per declared job, never-trim reference.
  // Raised 48,600 -> 51,596 (2026-10-05, routing-policy-as-prose wave WP-RP21):
  // this WP edited NO byte of this catalog, so the raise is gate visibility for a
  // failure that already existed, not this WP's accrual: WP-RP19's job rows took
  // the file 48,247 -> 51,467 (over the 48,600 ceiling) and WP-RP18's edit left
  // it at 51,325, still 2,725 over. One paragraph per declared job, the catalog's
  // never-trim class. Raise = the old ceiling + the wave's growth + 200 per this
  // wave's Edit 2 formula (48,600 + 2,796 + 200), the 2,796 measured against the
  // 48,529 base RP0a recorded. The raise record lives in the file this WP owns
  // (budget records only), which is why it lands here rather than with the
  // job-registration package.
  'maintenance-jobs.md': {
    budget: 74_252,
    since: '2026-11-23',
    justification:
      'routing-policy-as-prose wave: the file sat 2,725 over its ceiling (WP-RP19 rows) — gate-visibility raise, reference accrual per doctrine. Raised 51,596 -> 53,500 (2026-10-16): honest trim ceiling ~900 chars (trim-builder pass, transcribe-infra orphan line included) — the remainder is per-row admission-rule clauses and mandated registry record shape; raise per the 2026-10-05 reference-accrual precedent. Raised 53,500 -> 57,358 (2026-10-20 integration-gate fix round, inherited red): committed at 56,858, 3,358 over — job rows since the 2026-10-16 trim pass; record-shaped catalog, never-reword class, sized measured + 500. Raised 57,358 -> 58,300 (2026-10-29 no-defaults wave, inherited red): the retiring promo-catalog-refresh job row shrank the file 58,684 -> 57,794 budgetChars — still 436 over the old ceiling; raise = measured + 500 per doctrine, doc record-shaped never-reword class. Raised 58,300 -> 60,712 (2026-10-30, inherited red): the quota-source-drift (AI-413) and delivery-dlq-retention job rows landed the file at 60,212; raise = measured + 500, record-shaped never-reword class. Raised 60,712 -> 61,591 (2026-11-03, inherited red): the dictation-transcription prune job row (da0912d, Dictation bubble WP-2) landed the file at 61,091; raise = measured + 500, record-shaped never-reword class. Raised 61,591 -> 62,961 (2026-11-04, seamless-supervision WP-4 landing): the async-work-reconciler job row landed the file at 62,461; raise = measured + 500, record-shaped never-reword class. Raised 62,961 -> 64,496 (2026-11-06, AI-221 false-reroute wave): the WP-N live-tracked-run liveness bullets landed the file at 63,996; raise = measured + 500, record-shaped never-reword class. Raised 64,496 -> 66,615 (2026-11-06, dictation app-profile review job landing): the new job row + the reminders-liveness row landed the file at 66,115; raise = measured + 500, record-shaped never-reword class. Raised 66,615 -> 68,118 (2026-11-07, thread-brain-turns wave WP-2): the threadBrainTurnsJob row landed the file at 67,618; raise = measured + 500, record-shaped never-reword class. Raised 68,118 -> 69,024 (2026-11-11, watchdog-no-junk-threads WP-1 docs): the lane-silence terminal-task guard + System-surface notice sentences landed the file at 68,524; raise = measured + 500, record-shaped never-reword class. Raised 69,024 -> 72,892 (2026-11-14, telegram-elimination wave WP-07): the 69->64 recount line + Former-bot-host jobs section + 4 re-home rows landed the file at 72,392 (commit-gate measured) — record-shaped never-reword class, raise = measured + 500; CONVENTIONS cell corrected from its stale 48,600 (drift since 2026-09-28 — the silent-drift direction the tooling doc warns is unenforced). Raised 72,892 -> 74,252 (2026-11-23, account isolation WP-12: the knowledge-publish row landed the file at 73,752; raise = measured + 500, record-shaped never-reword class.'
  },
  // Raised 61_619 -> 62_500 (2026-10-03, unified-routing-brain phase D WP-D23):
  // the BotConfig table and the lane-engine env row landed the file at 62,217 —
  // contract accrual, raise per doctrine (measured + 500).
  // CONFIGURATION.md is the knobs catalog — one row per knob, the same
  // documented raise-class as the job catalog. Raised 28,000 -> 30,000
  // (2026-09-10, sanctioned by plans/2026-09-10-launch-cadence-SPEC.md's
  // WP-DOC): the PA_AGY_NO_PROGRESS_TIMEOUT_MS knob row pushed the file
  // past its old ceiling — the same raise-class as before, one row per
  // knob the code still ships, never a trim inside the reference table.
  // Raised 30,000 -> 35,000 (2026-09-11, the dynamic-worker-slots wave's
  // WP-2): the file sat 6 chars under the old ceiling; the four
  // dynamic-slot knob rows (PA_DYNAMIC_SLOTS, PA_SLOTS_MIN,
  // PA_SLOTS_PER_WORKER_MB, PA_SLOTS_SYSTEM_RESERVE_MB, +1,073 chars) and
  // the same-day routing_policy config section (+3,164 chars, another
  // wave's landed content) pushed it past. Same raise-class, same
  // never-trim rule; the step buys ~1.2k of headroom.
  // Raised 35,000 -> 37,000 (2026-09-11) by the slots-governor wave: two
  // dead knob rows removed and five added (three brake inputs plus the
  // worker-fault and recovery-wait knobs) with two rows rewritten; the
  // knobs catalog is a never-trim one-row-per-knob reference table, and the
  // measured landing point left only ~250 chars of slack with three other
  // sessions editing this file the same evening.
  // Raised 37,000 -> 37,500 (2026-09-14): six feature landings' audited
  // knob rows since the 2026-09-11 raise (committed 36,998, 2 chars of
  // slack) plus the held rollback-failed audit restoration landing in the
  // same commit — raise-or-split per the trim doctrine;
  // completeness-audited (all rules, no fat); per-wave-allowance follow-up
  // is this module (AI-242).
  // Raised 37,500 -> 39,000 (2026-09-17): the TypeSafe typed-routing wave
  // (WP-G) and Wave C's coexistence rows (1d56dfa) brought the file to 38,273,
  // and the judge-eval usage paragraph that ships with `pa typesafe eval --judge`
  // adds 512 — same never-trim raise-class, one combined move.
  // Raised 39,000 -> 42,000 (2026-09-22): the file was already 719 over at
  // HEAD when the provenance-telemetry wave landed three DAILY_MAIL_BRIEF_*
  // rows (FALLBACK_CMD, FALLBACK_CMDS binary=model, CODEX_CMD) plus two drift
  // fixes (+708) — one row per shipped knob, the catalog's never-trim class.
  // Raised 42,000 -> 43,000 (2026-09-23): the agy no-progress liveness wave
  // (plans/2026-09-23-agy-progress-and-auth-relogin-SPEC.md) landed the
  // PA_AGY_LOOP_REPEAT_N and PA_AUTH_RELOGIN_TIMEOUT_MS rows on a file already
  // ~719 over at HEAD — one raise covers both knob rows, same never-trim
  // one-row-per-shipped-knob class.
  // Raised 43,000 -> 44,500 (2026-09-25, telegram-optional-channel W1): the
  // `channels:` block section (ChannelsConfig table + top-level row)
  // landed the file at 44,042 — channels: block knob rows, one row per
  // shipped knob, never-trim catalog.
  // Raised 44,500 -> 45,000 (2026-09-26, arch-foundations phase 2 WP-F): the
  // idle: IdleConfig section (top-level row + three-field table) and the
  // PA_IDLE_GATE knob row landed the file at 44,924 — one row per shipped knob,
  // never-trim catalog.
  // Raised 45,000 -> 46,500 (2026-09-26, arch-foundations phase 3 WP-F): the
  // GitWorkflowConfig section rewrite (five cadence rows + auto-enable
  // sentence), the top-level row Default/Effect cells, and the provision
  // sentence landed it at 46,056 — one row per shipped knob, never-trim
  // catalog; the raise lands exactly on the wave spec's stop line.
  // Raised 46,500 -> 47,500 (2026-09-26, arch-foundations phase 4 WP-G): the
  // topics top-level row rewrite + the new § TopicsConfig section (yaml block
  // + four-row field table, incl. the legacy support knob) landed the file at
  // 47,464 — one row per shipped knob, never-trim catalog.
  // Raised 47,500 -> 48,500 (2026-09-26, bus-delivery WP-E): the bus_delivery
  // top-level row + the BusDeliveryConfig section (two field rows) + the
  // OPENCODE_SERVER_PASSWORD passthrough row landed the file at 48,196 —
  // one row per shipped knob, never-trim catalog.
  // Raised 48,500 -> 50,500 (2026-09-26, channel wave W2 WP-6 + foreign
  // BotConfig block): the PA_VOICE_INBOX_ENGINE/PA_VOICE_INBOX_PWA_LANE_MAX_RUNNING
  // env-knob rows, the channels: live-semantics rewrite, and the foreign
  // `bot:`/`BotConfig` block landed it at ~50.1k — one row per shipped knob,
  // never-trim catalog.
  // Raised 50,500 -> 52,000 (2026-09-27, topic-lane wedge wave WP-D, D8): the
  // file was already 654 over at HEAD (51,154) when the two watchdog/lane-
  // stall-gate knob rows (PA_TOPIC_LANE_STAGE_TIMEOUT_MS,
  // PA_VOICE_INBOX_FALLBACK_LANE_STALL_HOLD_MS) landed it at 51,822 — one
  // row per shipped knob, never-trim catalog.
  // Raised 52,000 -> 54,000 (2026-09-28, channel wave W5 WP-4): the control
  // field's live-semantics row + bot-mode matrix paragraph + the conditional
  // TELEGRAM_* / PA_OPERATOR_USER_ID secret rows (spec-mandated) landed the
  // catalog at 53,472 — one row per shipped knob, never-trim catalog.
  // Raised 54,000 -> 56,000 (2026-09-28, systemic-failure wave): the
  // self_improver top-level row + SelfImproverConfig section landed the file
  // at 55,350 — one row per shipped knob, never-trim catalog.
  // Raised 56,000 -> 61,000 (2026-09-29, unified-routing-brain phase A WP-A5):
  // the file was ALREADY 508 over its ceiling at HEAD (56,508) when the
  // cost_tier top-level row, the six `rules` field rows + the rules paragraph,
  // and the new ModelRouterConfig surfaces table (the `surfaces.dispatch` row
  // landed it at 59,308) arrived — one row per shipped knob, never-trim
  // catalog. The spec's 55,500 predates the 2026-09-28 raise to 56,000 and
  // would have LOWERED the ceiling below the measured file; the doctrine is
  // monotone raise, so the ceiling was set above the landing point.
  // Raised 61_000 -> 61_619 (2026-10-02, unified-routing-brain phase C WP-C12):
  // the four ladder.judge_fallback.* field rows landed the file at 61,119, 119 over
  // the ceiling - one row per shipped knob, the knobs catalog's never-trim class.
  // The ceiling is measured + 500 per the WP-C12 spec's Edit 9 formula.
  // Raised 62_800 -> 63_410 (2026-10-30, cli-fleet WP-F): the eight compacted
  // PA_MODEL_* governor rows landed the file at 63,210 — one row per shipped
  // knob, the knobs catalog's never-trim class; ceiling = landed + 200.
  // Raised 72,256 -> 74,964 (2026-11-28, router-cost-truth wave A2).
  'CONFIGURATION.md': {
    budget: 74_964,
    since: '2026-11-28',
    justification:
      'knob-row accrual committed on 2026-11-27 (commit f2a3675) without a raise left the file at 74464, 2,208 over the 72256 ceiling — contract accrual, never-trim raise-class, measured + 500. Previous: Raised 71,584 -> 72,256 (2026-11-23, pdur landing): HEAD sat 172 over at 71,756 (knob-row accrual committed without a raise) — a guaranteed docs-crossref red in the first deterministic push gate; measured + 500 per doctrine. cli-fleet WP-F (2026-10-30): one compact row per PA_MODEL_* governor knob — contract accrual, raise per doctrine. Raised 63,410 -> 64,570 (2026-11-07, thread-brain-turns wave WP-2): the thread_brain_turns table row + ThreadBrainTurnsConfig section landed the file at 64,070 — one row per shipped knob, the knobs catalog never-trim class, raise = measured + 500. Raised 64,570 -> 65,777 (2026-11-12, profiles wave Phase 0): the canonical-resolver paragraph in the PA_HOME section landed the file at 65,277 — contract accrual, raise = measured + 500. Raised 65,777 -> 71,584 (2026-11-14, profiles wave Phase 2): the new Profiles section (profile block, machine index, pa profile verbs, cli_env merge order, service-env export rule, shared-allowlist one-way bridge, darwin pa svc arm) landed the file at 71,084 — contract accrual for a shipped mechanism section, raise = measured + 500.',
  },
  // ARCHITECTURE.md keeps its own 28,000 ceiling, split out from
  // CONFIGURATION.md's branch (2026-09-10) now that the two diverge.
  // Raised to 28,000 (2026-09-04, AI-179 WP-4): the blackboard section
  // documents the landed tri-state lock renewal — one sentence for a
  // landed P1 fix, the same raise-class doctrine as the knobs catalog
  // (trimming would cut live reference content).
  // Raised 28,000 -> 30,000 (2026-09-23, agy/auth-relogin wave WP-2b): the
  // auth-broker Phase-B paragraph (provider-registry/relogin-driver/
  // secrets-writer) plus same-day lint-required paragraph splits landed the
  // file at 28,258 — reference accrual, same never-trim raise-class.
  // Raised 30,000 -> 31,500 (2026-09-27, channel wave W3): the
  // telegram_output.conversation frontmatter row plus the delivery-demux
  // paragraph landed the file at 30,740 — reference accrual, same
  // never-trim raise-class.
  // Raised 31,500 -> 32,000 (2026-09-28, channel wave W5 WP-4): the
  // channel-wave-W5 architecture paragraph (bot mode + control plane +
  // pairing + install shape, spec-mandated) landed the file at 31,660 —
  // reference accrual, same never-trim raise-class.
  // Raised 32_000 -> 33_000 (2026-09-29, unified-routing-brain WP-A7): the
  // worker + worker_pin frontmatter rows landed the file at 32,832 — the file
  // had 29 chars of headroom before this wave, so the ceiling had to rise
  // before the row could land — reference accrual, same never-trim
  // raise-class.
  'ARCHITECTURE.md': {
    budget: 33_000,
    since: '2026-09-29',
    justification:
      'unified-routing-brain WP-A7: the worker + worker_pin frontmatter rows landed 32,832 — reference accrual, raise per doctrine',
  },
  // CONVENTIONS.md raised 24,000 -> 27,000 (2026-09-14, AI-242): the file sat
  // at 24,399 — already over the evergreen ceiling — when this wave opened,
  // from the multi-session-protocol rule splits and doctrine paragraphs
  // landing through the day; AI-242's own allowance+gate paragraph added
  // ~1.3k more. Convention accrual is monotone growth of the same class as
  // the catalogs — a split of the budget doctrine out of its own doc would
  // orphan the contract from its enforcement section.
  // Raised 27,000 -> 28,000 (2026-09-17, WP-C5): the jargon-gate paragraph.
  // Raised 28,000 -> 29,000 (2026-09-22): recording the same day's
  // voice-inbox + CONFIGURATION budget raises added ~95 chars to the table —
  // conventions accrue monotonically, same raise-class as the catalogs.
  // Raised 29,000 -> 29,100 (2026-09-26, arch-foundations phase 5a WP-F):
  // recording the phase-5a integrations budget raises in the table's two
  // history cells added ~94 chars on only 42 of headroom (phase-2's landed
  // same-day raises consumed the 151 the wave spec had measured) — same
  // raise-class, never a trim of a history cell.
  // Raised 29,100 -> 29,600 (2026-09-26, arch-foundations phase 3 WP-F):
  // recording the phase-3 job-catalog/knobs-catalog/pa-lib raises in the
  // table's cells landed it at 29,297 — same raise-class, never a trim of a
  // history cell.
  // Raised 29,600 -> 30,000 (2026-09-26, arch-foundations phase 4 WP-G):
  // recording the phase-4 budget raises (connections/CONFIGURATION/pa-lib/
  // placement-registry/telegram-bot) in the table's history cells landed it
  // at 29,665 — same raise-class, never a trim of a history cell.
  // Raised 30,000 -> 31,500 (2026-09-28, channel wave W5 WP-4): recording
  // the wave's nine budget raises in the table's history cells (plus the new
  // pa-voice-inbox-bridge row) added ~830 chars on 188 of headroom — same
  // raise-class, never a trim of a history cell.
  // Raised 31,500 -> 32,000 (2026-09-28, systemic-failure wave): recording the
  // wave's budget raises (pa-lib/placement-registry/CONFIGURATION) in the
  // history cells landed the file at 31,616 — conventions accrue monotonically.
  // Raised 32,000 -> 33,000 (2026-09-28, approval-thread wave WP-6): recording
  // the wave's budget raises (pa-voice-inbox-bridge/placement-registry) in
  // the history cells landed the file at 32,201 — conventions accrue
  // monotonically.
  // Raised 33,000 -> 33,500 (2026-11-03, live-lines wave): recording the vi
  // raise (the 2026-10-31 72k lag + this wave's 74.9k) in the table's vi
  // history cell added 214 chars on 57 of headroom (the same-day pa-cell
  // correction had already consumed the rest) — same raise-class, never a
  // trim of a history cell.
  // Raised 33,500 -> 34,500 (2026-11-05, ws-push wave WP-F): the file sat at
  // 34,053 at HEAD — committed over its own 33,500 ceiling via foreign growth —
  // and the registry/ops-doc raise-cell edits this wave adds ~120 chars; the
  // raise covers the inherited over + the cells, conventions accrue
  // monotonically.
  'CONVENTIONS.md': {
    budget: 36_968,
    since: '2026-11-23',
    justification:
      '2026-11-23 push-gate repair: recording the gate-repair raises (pa/CLAUDE 32,708, vi CLAUDE 95,148, multi-session-protocol 21,491, NEW self-improver-pipeline 16,596) in the cells of this table landed the file at 36,468 — the table accrues its own raises; raise = measured + 500. 2026-11-18 WP-16 cloud-gateway: file was 645 over at 35,145; the voice-inbox-config named row + ops/config raise cells landed it at 35,871 — raise = measured + 500, conventions accrue monotonically. Earlier: inherited over (34,053 at HEAD) + ws-push raise-cell additions — conventions accrue monotonically, same raise-class. Raised 34,500 -> 35,073 (2026-11-14, telegram-elimination wave): the wave raised three budget cells it documents (vi CLAUDE 87,224, operations 20,668, connections 39,908) and the cell updates landed the file at 34,573 (commit-gate measured) — the budget table accrues its own raises; raise = measured + 500. Raised 35,073 -> 35,684 (2026-11-15, telegram-elimination landing pass): the wave raised four cells it documents (vi CLAUDE 87,224, operations 20,668, connections 39,908, maintenance-jobs 72,892) and pa/CLAUDE 31,100 — the cell updates landed the file at 35,184 (commit-gate measured); the table accrues its own raises; raise = measured + 500',
  },
};

export const INVENTORY_DEFAULT_BUDGET = 16_000; // manual inventory files

// Inventory files exempt from EVERY budget (2026-10-16 pa-lib split): the
// seed-managed stub companion (inventory_seed.py OWNERSHIP → `pa/src/lib/*.ts`,
// MARKERLESS_DESTS) — its size is bounded by the glob set, never by editing
// discipline, so a budget here would just mint nightly raise-pressure toward
// the file this split exists to end. Exact filenames, never a pattern: a
// sibling manual inventory file at the same size still fails. pa-lib.md itself
// is hand-maintained from the same split and now carries a named raise (2026-11-27)
// past the class default.
export const BUDGET_EXEMPT_INVENTORY_FILES: ReadonlySet<string> = new Set([
  'pa-lib-auto.md',
]);
// The auto-managed glob-derived class ceiling: a file the update-brain
// skill rewrites wholesale from one glob() pattern gets the higher ceiling
// -- its AUTO:FILE-INVENTORY-* marker pair is what makes it that class.
// Raised 18,000 -> 20,000 (2026-08-30): pa-lib.md crossed 18k on legitimate
// growth -- one new entry per new lib module, and the lib only grows.
// Trimming inside the AUTO markers is futile (update-brain owns it). The
// durable fix is the split pa-lib.md's own header names (maintenance/ out);
// 20k is headroom toward that, not permission to grow unbounded.
// Raised 20,000 -> 23,000 (2026-09-03): the handover waves' new lib modules
// (topic-tasks/-events/-executor, orphan-ledger, daily-recon, grammars)
// pushed pa-lib and telegram-bot past 20k on legitimate per-module growth.
// Raised 23,000 -> 26,000 (2026-09-06): the backlog-blitz night added five
// bot modules in one wave set (command-router, orchestrator,
// thread-executor, session-capture, topic-threads) — same per-module class.
// Raised 29,000 -> 33,000 (2026-09-11) by the slots-governor wave:
// pa-lib.md was ALREADY 1,647 chars over the old ceiling when this wave
// opened, from another wave's peak-window.ts and routing-policy.ts rows.
// That wave added one lib module's row and rewrote another; trimming inside
// the AUTO markers is futile because update-brain owns that span. The step
// is 4,000 rather than the ~2,000 that would just clear it because the
// nightly sweep appends its own stub for each new lib module.
export const INVENTORY_AUTO_BUDGET = 33_000;

/** Named raises inside inventory/*.md on top of the class defaults. */
export const INVENTORY_FILE_BUDGETS: Record<string, RaisedBudget> = {
  // tests.md raised 33,000 -> 34,400 (2026-11-05, daily-recon landing): the
  // nightly update-brain sweep appended rows for files landed since 2026-09-16
  // (gateperf wave, failover hold/park, dictation-records, launcher-pin,
  // build-fail-propagation) taking the auto-managed file to 33,844 —
  // glob-derived content, trim inside AUTO markers is futile, same
  // raise-class as pa-lib.md. Sized measured + 500, rounded.
  'tests.md': {
    budget: 34_900,
    since: '2026-11-15',
    justification:
      'raised 34,400 -> 34,900 (2026-11-15, telegram-elimination WP-12): the deleted telegram_notify test entries retired with their files (a WP-12 annotation rode them at measured + 500) — glob-derived inventory, never a trim inside AUTO markers',
  },
  // pa-lib.md raised to 35,000 (2026-09-15, update-brain): the deterministic
  // inventory sweep seeded five waves' landed files (bus-queue, bus-acp,
  // backlog-archive, browser-launcher, docs-lint) taking the auto-managed file
  // to 33,657 — raise-class per the doctrine (stepwise 18k->33k; the row in
  // docs/CONVENTIONS.md documents the code), never a trim of a glob-derived
  // inventory.
  // Raised 35,000 -> 36,000 (2026-09-17): the spawned-context supersession
  // sweep landing (6dbc25c) extended reservations.ts's entry to 35,689 —
  // same raise-class, trim inside AUTO markers is futile.
  // Raised 36,000 -> 37,000 (2026-09-17, same day): the registry-reap +
  // claim-latency entries (reapBusRegistry, test-env-scrub session markers)
  // pushed it to 36,409 — same class, same day, documented.
  // Raised 37,000 -> 43,000 (2026-09-20, router-as-orchestrator wave WP-6):
  // the wave landed 7 legitimate rows (availability.ts NEW, classifier/
  // policy-table/router/context-reader/ledger/typesafe-client extensions)
  // taking it to 42,210 — same raise-class, trim inside AUTO markers is
  // futile; the durable fix stays the split pa-lib.md's header names.
  // Raised 43,000 -> 46,000 (2026-09-22): the rate-limit interpretation
  // module row (da68f25) plus the 2026-09-20 auto-refresh sweep landed it at
  // 43,803 — glob-derived content, never a trim inside AUTO markers.
  // Raised 46,000 -> 48,000 (2026-09-23, agy/auth-relogin wave WP-2b): the
  // auth/ directory row (broker-api, provider-registry, secrets-writer,
  // relogin-driver) landed it at 46,877 — same raise-class.
  // Raised 48,000 -> 48,800 (2026-09-26, arch-foundations phase 2 WP-F): two new
  // lib rows (operator-activity, idle-gate) plus seven clauses landed it at
  // 48,320 — same raise-class, never a trim inside AUTO markers.
  // Raised 48,800 -> 49,800 (2026-09-26, arch-foundations phase 5a WP-F): the
  // lib/integrations/ directory row plus the integrations-health job row —
  // same raise-class, never a trim inside AUTO markers.
  // Raised 49,800 -> 50,300 (2026-09-26, arch-foundations phase 3 WP-F): the
  // git-cadence.ts row plus tracked-scope/clock clauses on the brain-sweep
  // and maintenance/ rows landed it at 49,850 — same raise-class, never a
  // trim inside AUTO markers.
  // Raised 50,300 -> 51,500 (2026-09-26, arch-foundations phase 4 WP-G): the
  // topic-registry/conversation-mint stub rows became real clauses and the
  // topic-events row gained the area_proposed enum note — landed at 51,335;
  // same raise-class, never a trim inside AUTO markers.
  // Raised 51,500 -> 52,000 (2026-09-26, bus-delivery WP-E): the bus-deliver
  // lib row + the jobs/bus-deliver job row + the bus-queue unseenBusMessages
  // clause landed it at 51,729 — same raise-class, never a trim inside AUTO
  // markers.
  // Raised 52,000 -> 55,000 (2026-09-27, channel wave W3): the
  // operator-output + delivery-dlq lib rows landed the file at 54,264 —
  // same raise-class, never a trim inside AUTO markers.
  // Raised 55,000 -> 56,500 (2026-09-28, channel wave W5 WP-4): the
  // bot-mode + pairing-codes lib rows landed the file at 56,263 — same
  // raise-class, never a trim inside AUTO markers.
  // Raised 56,500 -> 58,000 (2026-09-28, systemic-failure wave): the file
  // measures 57,726 — same raise-class, never a trim inside AUTO markers.
  // Raised 58,000 -> 60,000 (2026-09-28, same wave): update-brain's nightly
  // AUTO rows grew the file to 58,576 overnight (~850 chars/night) — the
  // raise buys ~17 nights of headroom at the observed rate.
  // Raised 60,000 -> 63,000 (2026-09-29, approval-thread wave + brain update):
  // the six new lib entries (rollback-exec, self-improver-decisions,
  // self-improver-review-text, self-improver-review, self-improver-reviews,
  // maintenance/jobs/self-improver-review) landed the file at 61,523 while
  // the nightly sweep keeps adding ~850 chars — same raise-class, never a
  // trim inside AUTO markers.
  // Raised 63,000 -> 68,000 (2026-09-29, unified-routing-brain phase A WP-A5):
  // the five new phase-A lib rows (constraint-rules, routing-provenance,
  // model-router/classification-text, model-router/dispatch-decision,
  // model-router/dispatch-hops) landed the file at 65,016 — the sweep keeps
  // existing entries verbatim, so these hand-written rows are what a fresh
  // install reads; same raise-class, never a trim inside AUTO markers.
  // Raised 68,000 -> 70,000 (2026-09-30, unified-routing-brain phase 0 WP-0F2):
  // the phase-0 model-router/floor.ts row on top of the nightly AUTO sweep's
  // PENDING stub rows reaches 68,995 in the gate's CRLF-normalized measure;
  // HEAD measured 67,251, UNDER this ceiling. The sweep's rows are NOT this
  // wave's — land the raise with or after them, never before.
  // Raised 70,000 -> 72,500 (2026-10-01, unified-routing-brain phase B WP-B20):
  // the four phase-B module rows (model-router/brain.ts,
  // model-router/brain-placement.ts, conversation-events.ts, steer-compose.ts)
  // REPLACED the AUTO sweep's one-line stubs with hand-written entries and landed
  // the file at 71,782, 1,782 over the ceiling. The rewrite is what a fresh
  // install must read — a stub names the file and nothing else — so trimming
  // inside the AUTO markers is the wrong trade here for the same reason every
  // prior raise took it: the content is the per-module contract, and the
  // alternative is a row that cannot be acted on.
  // Raised 72_500 -> 74_077 (2026-10-02, unified-routing-brain phase C WP-C12):
  // the three phase-C module rows (model-router/ladder.ts, judge-ask.ts,
  //  judge-run.ts) landed the file at 73,577, 1,077 over the ceiling — auto-managed
  //  glob-derived inventory, raise-class per doctrine, never a trim inside the AUTO
  //  markers. The ceiling is measured + 500 per the WP-C12 spec's Edit 9 formula.
  // Raised 74_077 -> 75_000 (2026-10-03, unified routing brain phase D urb-d24):
  // the three lane-engine module rows + the topic-registry twins clause landed
  // the file at 74,928 — auto-managed glob-derived inventory, raise-class per
  // doctrine, never a trim inside the AUTO markers.
  // Raised 75,000 -> 86,593 (2026-10-05, routing-policy-as-prose wave WP-RP21):
  // the wave's twenty-three new `pa/src/lib` rows (decision-card,
  // voice-inbox-split-siblings, six model-router modules, ten policy modules,
  // the five new job modules) grew the file 11,393 (74,919 -> 86,312), landing it
  // 11,312 over the ceiling. Auto-managed glob-derived inventory, raise-class per
  // doctrine, never a trim inside the AUTO markers. Raise = the old ceiling + the
  // measured growth + 200 per this wave's Edit 2 formula (75,000 + 11,393 + 200).
  // The split named in this file's own header remains the durable fix and is
  // unchanged.
  // 2026-10-16 pa-lib split: the 'pa-lib.md' named raise above (87,230,
  // 2026-10-05) is REMOVED — the file is hand-maintained from that date (its
  // former AUTO region moved verbatim to the marker-free pa-lib-auto.md
  // companion, which is exempt from every budget via
  // BUDGET_EXEMPT_INVENTORY_FILES below) and rides INVENTORY_DEFAULT_BUDGET
  // like any manual inventory file. The raise ladder never re-attaches to a
  // hand file: new lib modules seed into the companion, so the file's size is
  // now bounded by hand-curated entries only.
  // telegram-bot.md NEW named entry (2026-09-28, channel wave W5 WP-4): the
  // control-plane.ts module row landed the auto-managed file at 33,962, past
  // the 33,000 INVENTORY_AUTO_BUDGET — glob-derived module rows, same
  // raise-class as pa-lib.md; never a trim inside AUTO markers.
  // Raised 34_500 -> 35_300 (2026-10-20 landing, inherited red): committed at
  // 35,087 at HEAD over 34,500 ceiling via auto-managed update-brain passes;
  // raise per doctrine (measured + 213 margin); never a trim inside AUTO markers.
  'telegram-bot.md': {
    budget: 35_300,
    since: '2026-10-20',
    justification:
      'inherited red: auto-managed glob-derived inventory sat committed at 35,087 over 34,500 ceiling — named raise per doctrine; never a trim inside AUTO markers',
  },
  'pa-lib.md': {
    budget: 17_071,
    since: '2026-11-27',
    justification:
      'Named raise 2026-11-27 (push-gate self-heal): 16,571 measured over the 16,000 manual-inventory default (member-fence worker-pids/lib rows) — raise = measured + 500.',
  },
  // Budget raised to 110,000 for placement-registry.md only (2026-09-03,
  // placement wave-1): it is an every-item-exactly-once census index — 263
  // 12-column machine-checkable rows validated by the placement
  // completeness checker (A1-A9), the raise-class per this file's own trim
  // doctrine. Splitting it would break the checker's single-file contract;
  // growth is bounded by census re-gates (~4 bytes/char per row), not prose
  // drift. Raised 110,000 -> 130,000 (2026-09-10): measured file was
  // 109,961 chars, 39 chars under budget with no split shipped yet — the
  // next registry row from any session would have gone red with no
  // warning. The raise buys headroom only; the split (tracked in
  // BACKLOG.md) is still the durable fix.
  // Raised 130,000 -> 131,500 (2026-09-26, arch-foundations phase 4 WP-G):
  // the fixed-taxonomy 12-cell cluster row (24 surfaces) landed the file at
  // 131,320 — same every-item-exactly-once class, raise buys headroom toward
  // the tracked split.
  // Raised 131,500 -> 134,500 (2026-09-26, channel wave W2 WP-6 + foreign
  // jwt-session-auth row): two census rows landed the same day — the
  // pwa-channel-lanes row (30 surfaces, committed in the WP-6 wave) and the
  // JWT-session row (in-flight foreign work, ~2.4k total) — same
  // every-item-exactly-once class, raise buys headroom toward the tracked
  // split.
  // Raised 134,500 -> 135,500 (2026-09-27, channel wave W3): the
  // delivery-demux census row landed the file at 134,893 — same
  // every-item-exactly-once class, raise buys headroom toward the tracked
  // split.
  // Raised 135,500 -> 137,500 (2026-09-27, topic-lane wedge wave WP-D): the
  // file was already 216 over at HEAD (135,716) when the topic-lane-watchdog
  // census row landed it at 136,892 — same every-item-exactly-once class,
  // raise buys headroom toward the tracked split.
  // Raised 137,500 -> 140,000 (2026-09-28, channel wave W5 WP-4): the
  // telegram-optional-w5 census row (spec-mandated placement verdict) landed
  // the file at 138,948 — same every-item-exactly-once class, raise buys
  // headroom toward the tracked split.
  // Raised 140,000 -> 142,000 (2026-09-28, systemic-failure wave): the file
  // measures 141,113 — same every-item-exactly-once class, raise buys
  // headroom toward the tracked split.
  // Raised 142,000 -> 144,000 (2026-09-28, approval-thread wave WP-6): the
  // self-improver-review census row landed the file at 142,521 — same
  // every-item-exactly-once class, raise buys headroom toward the tracked
  // split.
  // Raised 144,000 -> 146,000 (2026-09-30, unified-routing-brain phase 0
  // WP-0F2): the floor.ts census row landed the file at 143,990, ten chars
  // under a ceiling set two days earlier — same every-item-exactly-once class,
  // raise buys headroom toward the tracked split.
  // Raised 146_000 -> 146_525 (2026-10-02, unified-routing-brain phase C WP-C12):
  // the unified-routing-brain-ladder census row landed the file at 146,025, 25
  // chars over a ceiling set three days earlier - same every-item-exactly-once
  // class, raise buys headroom toward the tracked split. The ceiling is measured
  // + 500 per the WP-C12 spec's Edit 9 formula.
  // Raised 146_525 -> 147_500 (2026-10-03, unified routing brain phase D urb-d24):
  // the unified-lane-engine census row landed the file at 147,332 — same
  // every-item-exactly-once class, raise buys headroom toward the tracked split.
  // Raised 147,500 -> 150,875 (2026-10-05, routing-policy-as-prose wave WP-RP21):
  // the routing-policy-as-prose census row (PUBLIC mechanism / PRIVATE data) and
  // the pwa-split-siblings census row (PUBLIC, framework-core) landed the file at
  // 150,377, 2,877 over the ceiling — same every-item-exactly-once class, raise
  // buys headroom toward the tracked split. Raise = the old ceiling + the measured
  // growth + 200 per this wave's Edit 2 formula (147,500 + 3,175 + 200). The split
  // is still the durable fix.
  // Raised 150,875 -> 151,387 (2026-10-06 push gate, HEAD 684145a): one more
  // census row landed the file at 151,187 — same every-item-exactly-once class;
  // raise = landed + 200, the split is still the durable fix.
  // Raised -> 152,500 (2026-10-17, push-gate fixer): 4b80ed4's two private-script census rows landed the file at 151,559 — same every-item-exactly-once census class; raise buys headroom toward the tracked split.
  // Raised 152,500 -> 154,570 (2026-10-30, cli-fleet WP-F): seven governor/hop/cli-add/manifest/lane rows landed the file at 154,370 — same census class; raise buys headroom toward the tracked split.
  // Raised 154,570 -> 155,265 (2026-10-30, AI-264 WP-6): resolving the 11-file PRIVATE/PUBLIC overlap (narrowed rows + dated evidence) and the provision-hooks row landed the file at 155,065 — same census class; raise = landed + 200.
  // Raised 155,265 -> 156,000 (2026-10-30): +735 for the answer-completeness placement row (plans/2026-10-30-answer-completeness-SPEC.md WP-A); registry rows are census doctrine, not prose.
  // Raised 156,000 -> 157,000 (2026-11-05, ws-push wave WP-F): the relay WS
  // broker PUBLIC row + the server/client surfaces companion row landed the
  // file at 156,825 — same census class; raise = landed + ~200.
  // Raised 157,000 -> 157,350 (2026-11-09, Passwords wave): the vault-key-backup/
  // PRIVATE census row landed the file at 157,122 — same census class; raise =
  // landed + ~230, the split is still the durable fix.
  // Raised 157,350 -> 158,116 (2026-11-11, request-status wave WP-05): the
  // task-state chart census row landed the file at 157,616 — same
  // every-item-exactly-once census class; raise = landed + 500.
  'placement-registry.md': {
    budget: 164_958,
    since: '2026-11-14',
    justification:
      'request-status wave WP-05: task-state chart census row landed 157,616 — same census class, raise buys headroom toward the tracked split. Raised 158,116 -> 159,598 (2026-11-14, profiles Phase 2): the SPLIT profiles-wave census block (PUBLIC mechanism row + docs row + PRIVATE runtime row) landed the file at 159,098 — same every-item-exactly-once census class; raise = landed + 500. Raised 159,598 -> 161,416 (2026-11-14, operator model-select wave): the N3c operator-model-select PUBLIC framework-core row landed the file at 160,916 — same census class; raise = landed + 500.',
  },
};

/** All budgeted docs as repo-relative forward-slash paths — the exact set
 *  both arms cover. Scoped invocations (`pa docs-lint -- <paths>`) filter
 *  this list; a named path outside it simply carries no budget. */
export function budgetedDocFiles(repoRoot: string): string[] {
  const files: string[] = [];
  const push = (abs: string) => {
    if (existsSync(abs)) files.push(relative(repoRoot, abs).split('\\').join('/'));
  };
  const docsDir = join(repoRoot, 'docs');
  push(join(repoRoot, 'CLAUDE.md'));
  push(join(repoRoot, 'pa', 'CLAUDE.md'));
  push(join(repoRoot, 'FILE_INVENTORY.md'));
  push(join(repoRoot, 'BACKLOG.md'));
  push(join(repoRoot, 'backlog', 'completed-index.md'));
  const backlogDir2 = join(repoRoot, 'backlog');
  if (existsSync(backlogDir2)) {
    for (const f of readdirSync(backlogDir2).filter((f) => /^open-.+\.md$/.test(f)).sort()) push(join(backlogDir2, f));
  }
  const projectsDir = join(repoRoot, 'projects');
  if (existsSync(projectsDir)) {
    for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) push(join(projectsDir, entry.name, 'CLAUDE.md'));
    }
  }
  if (existsSync(docsDir)) {
    for (const f of readdirSync(docsDir).filter((f) => f.endsWith('.md'))) push(join(docsDir, f));
  }
  const inventoryDir = join(repoRoot, 'inventory');
  if (existsSync(inventoryDir)) {
    for (const f of readdirSync(inventoryDir).filter(
      (f) => f.endsWith('.md') && !BUDGET_EXEMPT_INVENTORY_FILES.has(f),
    )) push(join(inventoryDir, f));
  }
  return files;
}

/** Normalize a caller-supplied path to this module's repo-relative
 *  forward-slash spelling (absolute paths under repoRoot are re-relativized;
 *  a leading ./ is dropped). */
export function normalizeDocPath(repoRoot: string, p: string): string {
  let s = p.split('\\').join('/');
  if (s.startsWith('./')) s = s.slice(2);
  const rootFwd = repoRoot.split('\\').join('/').replace(/\/+$/, '');
  if (s.startsWith(rootFwd + '/')) s = s.slice(rootFwd.length + 1);
  return s;
}

/**
 * The size-budget arm: every budgeted doc at/over its gate yields one
 * failure whose message matches the test suite's historical wording.
 * `only` (repo-relative paths) restricts the check to a landing's own file
 * set — the commit-skill/wave-landing call shape; omitted = the full
 * budgeted set, the post-wave/orchestrator shape.
 */
export function docBudgetFailures(repoRoot: string, only?: string[]): DocBudgetFailure[] {
  const wanted = only ? new Set(only.map((p) => normalizeDocPath(repoRoot, p))) : null;
  const failures: DocBudgetFailure[] = [];
  const check = (rel: string, content: string | null, budget: number, message: (len: number) => string) => {
    if (wanted && !wanted.has(rel)) return;
    if (content === null) return; // absent in the public mirror
    const len = budgetChars(content);
    if (len > budget) failures.push({ file: rel, chars: len, budget, message: message(len) });
  };
  const read = (rel: string) =>
    existsSync(join(repoRoot, rel)) ? readFileSync(join(repoRoot, rel), 'utf8') : null;

  check('CLAUDE.md', read('CLAUDE.md'), ROOT_CLAUDE_BUDGET, (len) =>
    `CLAUDE.md is ${len} chars, over the ${ROOT_CLAUDE_BUDGET.toLocaleString()}-char hard budget -- run /shorten-brain`);

  check('pa/CLAUDE.md', read('pa/CLAUDE.md'), PA_CLAUDE_BUDGET, (len) =>
    `pa/CLAUDE.md is ${len} chars, over its ${PA_CLAUDE_BUDGET.toLocaleString()}-char budget -- read docs/pa-*.md pointers or extract a new topic file`);

  check('FILE_INVENTORY.md', read('FILE_INVENTORY.md'), FILE_INVENTORY_BUDGET, (len) =>
    `FILE_INVENTORY.md is ${len} chars, over the ${FILE_INVENTORY_BUDGET.toLocaleString()}-char router budget -- it has stopped being a router, re-split`);

  check('BACKLOG.md', read('BACKLOG.md'), BACKLOG_ROUTER_BUDGET, (len) =>
    `BACKLOG.md is ${len} chars, over the ${BACKLOG_ROUTER_BUDGET.toLocaleString()}-char router budget -- it has stopped being a router; open items belong in backlog/open-*.md`);

  check('backlog/completed-index.md', read('backlog/completed-index.md'), COMPLETED_INDEX_BUDGET, (len) =>
    `backlog/completed-index.md is ${len} chars, over the ${COMPLETED_INDEX_BUDGET.toLocaleString()}-char budget -- it's a lookup table, not an archive, and should stay scannable`);

  // backlog/open-*.md — the section files. Glob-class (E1): every file present
  // gets the same section budget; absent files (public mirror, pre-migration)
  // simply aren't listed.
  const backlogDir = join(repoRoot, 'backlog');
  if (existsSync(backlogDir)) {
    for (const f of readdirSync(backlogDir).filter((f) => /^open-.+\.md$/.test(f)).sort()) {
      check(`backlog/${f}`, read(`backlog/${f}`), BACKLOG_SECTION_BUDGET, (len) =>
        `backlog/${f} is ${len} chars, over its ${BACKLOG_SECTION_BUDGET.toLocaleString()}-char section budget -- archive DONE items to backlog/completed-<date>.md`);
    }
  }

  const projectsDir = join(repoRoot, 'projects');
  if (existsSync(projectsDir)) {
    for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = `projects/${entry.name}/CLAUDE.md`;
      const abs = join(projectsDir, entry.name, 'CLAUDE.md');
      const budget = PROJECT_CLAUDE_BUDGETS[entry.name]?.budget ?? PROJECT_CLAUDE_DEFAULT_BUDGET;
      check(rel, existsSync(abs) ? readFileSync(abs, 'utf8') : null, budget, (len) =>
        `${abs} is ${len} chars, over the ${budget}-char budget`);
    }
  }

  const docsDir = join(repoRoot, 'docs');
  if (existsSync(docsDir)) {
    for (const f of readdirSync(docsDir).filter((f) => f.endsWith('.md'))) {
      // Evergreen guides are ALL-CAPS-before-the-dot (BOT_GUIDE.md,
      // CONFIGURATION.md); extracted operational-detail files are
      // lowercase-hyphen (repo-topology.md). Named raises live in
      // DOCS_FILE_BUDGETS with their recorded justifications.
      const isEvergreenGuide = /^[A-Z][A-Z0-9_]*\.md$/.test(f);
      const budget =
        DOCS_FILE_BUDGETS[f]?.budget ?? (isEvergreenGuide ? DOCS_EVERGREEN_BUDGET : DOCS_DEFAULT_BUDGET);
      check(`docs/${f}`, readFileSync(join(docsDir, f), 'utf8'), budget, (len) =>
        `docs/${f} is ${len} chars, over its ${budget.toLocaleString()}-char budget`);
    }
  }

  const inventoryDir = join(repoRoot, 'inventory');
  if (existsSync(inventoryDir)) {
    for (const f of readdirSync(inventoryDir).filter((f) => f.endsWith('.md'))) {
      // Seed-managed stub storage is outside every budget (exact filename).
      if (BUDGET_EXEMPT_INVENTORY_FILES.has(f)) continue;
      const content = readFileSync(join(inventoryDir, f), 'utf8');
      // AUTO:FILE-INVENTORY-* marker pair = the auto-managed glob-derived
      // class; named per-file raises live in INVENTORY_FILE_BUDGETS.
      const isAutoManaged = content.includes('<!-- AUTO:FILE-INVENTORY-');
      const budget =
        INVENTORY_FILE_BUDGETS[f]?.budget ??
        (isAutoManaged ? INVENTORY_AUTO_BUDGET : INVENTORY_DEFAULT_BUDGET);
      check(`inventory/${f}`, content, budget, (len) =>
        `inventory/${f} is ${len} chars, over its ${budget.toLocaleString()}-char budget`);
    }
  }

  return failures;
}

// ---------------------------------------------------------------------------
// Arm 2: budget-pressure doctrine — same-file-trim counter (operator
// directive 2026-09-03, docs/CONVENTIONS.md § "Brain-file organization").
// The doctrine clause: "never trim the same file twice in a day — the
// second trim triggers a contract-look, and the contract picks the
// response"; its last line names this checker as the mechanical
// enforcement ("docs-lint's same-file-trim counter"). Coverage is exactly
// the files the size-budget arm covers.
//
// Discriminator: one `git log --numstat --reverse` invocation per budgeted
// file; a commit is a TRIM iff its summed deletions exceed its summed
// additions (net-negative line delta = the file got smaller). Raises
// (net-positive) and balanced mechanical moves never qualify, whatever the
// churn volume. Each trim candidate additionally gets one memoized
// `git show --name-status` probe (commitMdStatus), read by TWO split arms: a
// candidate that CREATES a .md file, or one that carries an A/M row on the
// trimmed file's documented COMPANION_DOCS (the relocation landed in a doc
// that already existed, so there is no `A` status to see — the 2026-09-14
// bot-CLAUDE shape). Either is a split and resets the counter instead of
// counting.
//
// Window: the doctrine's own landing commit is the rule's effective date —
// the rule cannot forbid the six-trim night that motivated it, and without
// this anchor the counter's very first suite run would fail on exactly that
// pre-doctrine history. In steady state (doctrine older than 24h ago) the
// anchor is older than now-24h and the window is the plain last 24h. No file
// is exempt; this is when the rule came into force, not a carve-out. When
// the marker is absent from this checkout's history (public mirror before
// its next sync, shallow checkout) the plain 24h window applies.
// ---------------------------------------------------------------------------

export const TRIM_DOCTRINE_REF =
  'docs/CONVENTIONS.md § "Brain-file organization" — Budget-pressure doctrine (operator directive 2026-09-03)';
export const TRIM_DOCTRINE_CLAUSE =
  'never trim the same file twice in a day — the second trim triggers a contract-look, and the contract picks the response';
export const TRIM_WINDOW_MS = 24 * 60 * 60 * 1000;
export const TRIM_COMMIT_LIMIT = 2; // fail at >= 2 trim commits inside the window
const DOCTRINE_MARKER = 'Budget-pressure doctrine';

// The doctrine's split remedy relocates content "at the natural fault line"
// into a companion doc. When that doc ALREADY exists the commit carries no
// `A` status, so recognition needs the destination named. Exact paths, per
// budgeted file (repo-relative, forward-slash keys — budgetedDocFiles()'s
// spelling). Extend this map with a documented precedent, never widen the
// match: an unrelated .md edit riding the same commit must not earn the
// reset, and a split to a NEW companion needs no row here (the A-status arm
// already sees it).
export const COMPANION_DOCS: Record<string, string[]> = {
  'projects/telegram-bot/CLAUDE.md': [
    // 2026-09-14 regrowth trim: the 8th test rule -> bot-test-rules.md, the
    // mutation-pass detail -> bot-incident-records.md (both M rows, same commit).
    'docs/bot-test-rules.md',
    'docs/bot-incident-records.md',
    'projects/telegram-bot/VOICE-INBOX-BRIDGE.md',
  ],
  'projects/voice-inbox/CLAUDE.md': [
    // 2026-09-07 CONTRACTS split; 2026-09-14 regrowth trim -> FEATURE-NOTES.md.
    'projects/voice-inbox/CONTRACTS.md',
    'projects/voice-inbox/FEATURE-NOTES.md',
  ],
};

// Prefix companions: documented relocation targets whose paths carry a date —
// an exact-path row would rot daily. Kept separate from COMPANION_DOCS so that
// map's exact-path rule stays literal; each prefix here is still a documented
// precedent, never a wildcard.
export const COMPANION_PREFIXES: Record<string, string[]> = {
  'BACKLOG.md': [
    // The backlog-drain convention IS this file's documented split: DONE items
    // relocate verbatim to backlog/completed-<local-date>.md (the drain job's own
    // header names this exemption; BACKLOG.md's footer and the size checker's
    // "move more DONE items to backlog/" remedy document it). A first-of-day
    // drain shows an A row; same-day follow-up drains carry M rows on the
    // existing dated file (live shape: f4c808a + 38733fa, 2026-09-14).
    'backlog/completed-',
    // 'backlog/open-' (2026-09-18, AI-316): a router trim that relocates into a
    // section file reads as a split (counter reset), not a trim.
    'backlog/open-',
  ],
};

// ---------------------------------------------------------------------------
// Arm 3: user-facing jargon blocklist (Wave C WP-C5, AI-264, 2026-09-17).
// The spec's code block binds: the lexicon is exactly the tokens listed in
// plans/2026-09-17-public-install-package-WAVE-C-SPEC.md §WP-C5, scope is
// only sections the author marked user-facing via
// `<!-- user-facing -->` ... `<!-- /user-facing -->` HTML-comment fences
// (agent-facing sections are exempt), and every hit is a finding with rule
// tag `J1`. Invocation/exit contract lives in commands/docs-lint.ts:
// `pa docs-lint --jargon <file>` — exit 1 on ANY J1 finding, exit 0 clean,
// exit 2 usage. A second jargon checker anywhere is a defect; extend this
// file (the header's one-implementation mandate covers every arm).
// ---------------------------------------------------------------------------

/** The blocklist lexicon — exactly the spec §WP-C5 mechanism-block tokens.
 *  Matched case-insensitively on word boundaries (`\bconfig\b` does not
 *  match "configuration", by design: agent-facing prose may name the
 *  category without being user-facing text). Extend only by spec amendment,
 *  never ad hoc. */
export const JARGON_LEXICON: string[] = [
  'claude', 'codex', 'npm', 'git', 'config', 'env', 'path', 'repo', 'clone',
  'build', 'deploy', 'API key', 'token', 'MCP', 'hook', 'YAML', 'scheduler',
];

const USER_FACING_OPEN = '<!-- user-facing -->';
const USER_FACING_CLOSE = '<!-- /user-facing -->';

export interface JargonFinding {
  /** Repo-relative or caller-supplied path the content came from. */
  file: string;
  /** 1-based line number of the hit. */
  line: number;
  /** The lexicon token that matched. */
  term: string;
  /** The full finding line, matching the test-suite messages verbatim. */
  message: string;
}

/** The J1 message shape the CLI prints and the tests assert verbatim. */
export function jargonFindingMessage(f: Omit<JargonFinding, 'message'>): string {
  return `J1: ${f.file}:${f.line}: user-facing jargon "${f.term}" — rewrite in plain language (docs/CONVENTIONS.md § "Jargon gate")`;
}

/**
 * The jargon arm: extract the `<!-- user-facing -->` fenced regions of
 * `content` and return one J1 finding per lexicon hit inside them. A file
 * with no fences yields no findings (agent-facing files are exempt by
 * construction); an unclosed fence runs to end-of-file (the gate must not
 * go silent because an author forgot the closer).
 */
export function jargonFindings(file: string, content: string): JargonFinding[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const findings: JargonFinding[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes(USER_FACING_CLOSE)) {
      inFence = false;
      continue;
    }
    if (line.includes(USER_FACING_OPEN)) {
      inFence = true;
      // A hit on the marker line itself cannot exist (the marker is the
      // only thing this line may carry — the fence is HTML-comment text);
      // keep scanning from the next line.
      continue;
    }
    if (!inFence) continue;
    for (const term of JARGON_LEXICON) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`\\b${escaped}\\b`, 'i');
      if (re.test(line)) {
        findings.push({ file, line: i + 1, term, message: jargonFindingMessage({ file, line: i + 1, term }) });
      }
      // Multiword entries and word-boundary overlap: "API key" can share a
      // line with a bare "token"; no dedup needed — one finding per
      // (line, term) pair is the contract.
    }
  }
  return findings;
}

const execFileP = promisify(execFile);

export async function gitLog(repoRoot: string, args: string[], extraEnv: Record<string, string> = {}): Promise<string> {
  const { stdout } = await execFileP('git', args, {
    cwd: repoRoot,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...extraEnv },
  });
  return String(stdout);
}

const doctrineAnchorCache = new Map<string, string | null>();

/**
 * The doctrine's landing commit time (ISO), or null when this checkout's
 * history doesn't carry it. ONE git invocation, memoized per process AND
 * per repoRoot — the fixture-repo tests run several roots through this in
 * one process, so a single global memo would leak the real repo's anchor
 * into fixture scans.
 */
export function doctrineAnchorIso(repoRoot: string): Promise<string | null> {
  const cached = doctrineAnchorCache.get(repoRoot);
  if (cached !== undefined) return Promise.resolve(cached);
  return gitLog(repoRoot, [
    'log',
    `-S${DOCTRINE_MARKER}`,
    '--format=%cI',
    '-1',
    '--',
    'docs/CONVENTIONS.md',
  ])
    .then((out) => {
      const iso = out.trim().split(/\r?\n/)[0]?.trim() ?? '';
      const anchor = iso ? new Date(iso).toISOString() : null;
      doctrineAnchorCache.set(repoRoot, anchor);
      return anchor;
    })
    .catch(() => {
      // Not a repo / git missing / marker absent: the plain window applies,
      // and the per-file lookups below fail closed with a clear message.
      doctrineAnchorCache.set(repoRoot, null);
      return null;
    });
}

export interface TrimScan {
  file: string;
  trimCount: number;
  trimShas: string[];
}

/**
 * Memoized per repoRoot+sha: the commit's raw `git show --name-status` rows
 * over `*.md`. ONE probe serves both split arms — creation (statusAddsDoc)
 * and relocation into an existing companion (statusTouchesPath).
 */
const mdStatusCache = new Map<string, string>();

async function commitMdStatus(repoRoot: string, sha: string): Promise<string> {
  // `git log --numstat` cannot see file creation: a created file shows a plain
  // `added<TAB>0<TAB>path` row, byte-identical to a modify that only adds lines
  // (the `-`-marker form is --stat's, and binary files'.) The truth is one
  // name-status probe per trim candidate.
  const key = `${repoRoot}\n${sha}`;
  const cached = mdStatusCache.get(key);
  if (cached !== undefined) return cached;
  const out = await gitLog(repoRoot, ['show', '--name-status', '--format=', sha, '--', '*.md']);
  mdStatusCache.set(key, out);
  return out;
}

/** A created `.md` file: a name-status `A` row (the create-a-new-doc split arm). */
function statusAddsDoc(status: string): boolean {
  return status.split(/\r?\n/).some((line) => /^A\t.*\.md/.test(line));
}

/**
 * An `A`/`M` row whose final path field is exactly `path` — content was
 * created at or modified in that doc by this commit (the relocate-into-an-
 * existing-companion split arm). Renames (`R100<TAB>old<TAB>new`) only match
 * on their destination field; a `D` deliberately does not count — a companion
 * deleted alongside a trim is not a relocation INTO it.
 */
function statusTouchesPath(status: string, path: string): boolean {
  return status
    .split(/\r?\n/)
    .some((line) => {
      const fields = line.split('\t');
      return (fields[0] === 'A' || fields[0] === 'M') && fields[fields.length - 1] === path;
    });
}

/**
 * Same row shape as statusTouchesPath but matched on a path PREFIX — for
 * companions whose names carry a date (`backlog/completed-<date>.md`). All
 * rows are already `*.md`-filtered by the commitMdStatus probe.
 */
function statusTouchesPrefix(status: string, prefix: string): boolean {
  return status
    .split(/\r?\n/)
    .some((line) => {
      const fields = line.split('\t');
      return (fields[0] === 'A' || fields[0] === 'M') && fields[fields.length - 1].startsWith(prefix);
    });
}

/**
 * ONE `git log --numstat --reverse` per file: `%H` lines delimit commits;
 * numstat lines (`added<TAB>deleted<TAB>path`, `-` for binary) accumulate per
 * commit, streamed OLDEST-FIRST (--reverse) so a split's reset clears exactly
 * the trims that accumulated before it — in git log's default newest-first
 * order the reset would fire before anything accumulated and wipe the wrong
 * end (the live window's split, 48929c4, is its newest trim). A commit counts
 * as a trim iff deleted > added — except a split (both arms in the loop
 * below), which resets the counter instead of counting.
 */
export async function findTrimCommits(repoRoot: string, file: string, sinceIso: string): Promise<TrimScan> {
  const out = await gitLog(repoRoot, [
    'log',
    `--since=${sinceIso}`,
    '--reverse',
    '--numstat',
    '--format=%H',
    '--',
    file,
  ]);
  const commits: Array<{ sha: string; added: number; deleted: number }> = [];
  let currentSha: string | null = null;
  let added = 0;
  let deleted = 0;
  const flush = () => {
    if (currentSha !== null) commits.push({ sha: currentSha, added, deleted });
    currentSha = null;
  };
  for (const line of out.split(/\r?\n/)) {
    if (/^[0-9a-f]{40}$/.test(line)) {
      flush();
      currentSha = line;
      added = 0;
      deleted = 0;
      continue;
    }
    const m = line.match(/^(\d+|-)\t(\d+|-)\t/);
    if (m && currentSha !== null) {
      added += m[1] === '-' ? 0 : Number(m[1]);
      deleted += m[2] === '-' ? 0 : Number(m[2]);
    }
  }
  flush();

  let trimCount = 0;
  const trimShas: string[] = [];
  const companions = COMPANION_DOCS[file];
  const companionPrefixes = COMPANION_PREFIXES[file];
  for (const { sha, added: a, deleted: d } of commits) {
    if (d <= a) continue;
    // Split recognition (doctrine amendment 2026-09-03; companion arm added
    // 2026-09-14): a net-negative commit executing the doctrine's own
    // split-or-raise remedy is not a trim — its deletions moved to a
    // companion doc and the file's contract changed. Reset the counter:
    // pre-split trims don't count against the post-split file. Two
    // mechanical shapes qualify, both read off one memoized name-status
    // probe: the commit CREATES a new .md (destination didn't exist), or it
    // carries an A/M row on one of the file's documented COMPANION_DOCS
    // (destination already existed — live shape: the 2026-09-14 bot/vi
    // regrowth trim whose -6/-14 net traveled with M rows on
    // bot-test-rules.md, bot-incident-records.md and FEATURE-NOTES.md).
    const status = await commitMdStatus(repoRoot, sha);
    const isSplit =
      statusAddsDoc(status) ||
      (companions ?? []).some((c) => statusTouchesPath(status, c)) ||
      (companionPrefixes ?? []).some((p) => statusTouchesPrefix(status, p));
    if (isSplit) {
      trimCount = 0;
      trimShas.length = 0;
      continue;
    }
    trimCount += 1;
    trimShas.push(sha);
  }
  return { file, trimCount, trimShas };
}

function trimFailureMessage(scan: TrimScan, windowStartIso: string): string {
  return [
    `${scan.file} was trimmed in ${scan.trimCount} commits within its 24h trim window (window started ${windowStartIso}; commits: ${scan.trimShas.join(', ')}).`,
    `${TRIM_DOCTRINE_REF}: "${TRIM_DOCTRINE_CLAUSE}".`,
    'Respond per this file\'s contract, not with a third trim: an auto-managed glob-derived inventory or an every-item-exactly-once index gets its documented ceiling RAISED; genuine prose/scope growth gets a SPLIT at the natural fault line.',
  ].join('\n');
}

/** All failing files (>= TRIM_COMMIT_LIMIT trims inside the window), message per file. */
export async function sameFileTrimFailures(repoRoot: string, files: string[], nowMs: number): Promise<string[]> {
  const anchor = await doctrineAnchorIso(repoRoot);
  const windowStartMs = Math.max(nowMs - TRIM_WINDOW_MS, anchor ? Date.parse(anchor) : Number.NEGATIVE_INFINITY);
  const sinceIso = new Date(windowStartMs).toISOString();
  const failures: string[] = [];
  for (const file of files) {
    let scan: TrimScan;
    try {
      scan = await findTrimCommits(repoRoot, file, sinceIso);
    } catch (err) {
      failures.push(
        `${file}: same-file-trim counter could not read git history (${String(err)}) — fix the environment; this check fails closed`
      );
      continue;
    }
    if (scan.trimCount >= TRIM_COMMIT_LIMIT) {
      failures.push(trimFailureMessage(scan, sinceIso));
    }
  }
  return failures;
}
