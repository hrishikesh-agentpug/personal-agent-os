/**
 * Voice Inbox service worker (AI-201 WP-E, spec §9).
 *
 * Cache policy, pinned by the spec: versioned cache name, skipWaiting,
 * cache-first for the static shell, network-only for /api/*.
 */

// v40: feedback long-press, ellipsis button, feedback sheet (app.js, styles.css).
// v41: both footer record buttons carry the mic glyph (app.js, styles.css);
// rides above the uncommitted v40 bump above so installed clients re-fetch.
// v43: list status model v2 — five sections (Action needed/Ready/In
// progress/Viewed/Done), ready cue ring + viewed phase (app.js, styles.css);
// installed clients re-fetch the changed shell.
// v44: no 2-min recording cap; 32 kbps capture; 25 MB pre-send check; 30-min send nudge (app.js).
// v45: tiered answer card + long-URL overflow-wrap fix (answer-shapes.js,
// app.js, styles.css); installed clients re-fetch the changed shell.
// v46: quality restored — capture bitrate unpinned (browser default, ~120 kbps);
// recorder survives backgrounding; unexpected-stop salvage sends the partial;
// screen wake lock while recording; nudge at 25 min or 20 MB (app.js).
// v47: task attachments — paperclip in both footers + all three sheets, staged-file chips, per-turn attachment chips with image overlay (app.js, styles.css, index.html CSP img-src blob:).
// v48: InShort two uncapped versions — stored result_short lead, cap-free fallback lead (answer-shapes.js, app.js).
// v50: typed-input sheet gains the context pill header ("New conversation" /
// "Reply" + target label) and the recording sheet's reply label now uses the
// canonical conversation title (app.js only); rides above the uncommitted
// v49 uncapped-create bump so installed clients re-fetch the shell.
// v51: status-model design built (vi-84aa5bf5085e) — "In progress" retired
// for Running (substate: Planning/Building/Verifying from workers'
// task.progress step tags; the default 'started' checkpoint is not shown)
// above its own Waiting block (substate: Recorded/Transcribing/Routed);
// conversation header shows "State · Substate";
// approval widget for the design closed (app.js only).
// v52: uncapped-create residue — the recording nudge's 25 MB send-limit
// framing is gone (no cap by default, vi-39ab14f84f14); the nudge stays as a
// plain send-it reminder (app.js only).
// v53: vi-19787afc4b2e design build, client half — Done block capped at 10
// with Show more (+10) and an Older-conversations paginated view (20/page);
// book-icon knowledge-base view (collapsible cards over GET /api/v1/kb);
// share is now a bottom sheet (Web Share API Share action, Copy link with
// check feedback, mint-on-open, Stop sharing) replacing the inline panel
// (app.js, styles.css).
// v54: form widget kind — one-sheet questionnaire card with per-step options, notes, free-text escape, draft persistence and a single Submit (app.js, styles.css).
// v55: stale-shell recovery (vi-7790f35108f8) — SSE shell-version handshake
// with a server-side replay of missed reloads, boot-time controllerchange
// reload, and a Refresh action on the unsupported-type fallback card
// (app.js, server.ts, event-stream.ts).
// v56: raw-html answer shape — the free-form lane; a :::raw-html fenced block
// in an answer renders in a sandboxed iframe (app.js, answer-shapes.js,
// styles.css).
// v57: raw-html frames made interactive — the frame document is served by
// GET /frames/raw under the route's own inline-only CSP response header
// (a srcdoc frame could only inherit the shell CSP, so styles/scripts stayed
// inert), and the SW passes frame fetches straight to the network (app.js,
// answer-shapes.js, sw.js, server.ts, frame-route.ts).
// v59: notification body preview cap (vi-77c9ccd3865e) — every notification,
// in-app or push-delivered, shows a short word-boundary preview with an
// ellipsis instead of the full text (app.js, sw.js; the pa dispatcher's own
// copy lives in pa/src/lib/web-push.ts).
// v60: AI-246 live-view pane — a task streaming its browser screen shows it
// in the open conversation (app.js, styles.css).
// v61: AI-246 v2 live take-over — responsive pane fit plus fullscreen remote
// control (tap/scroll/pinch/type/key/nav) gated to fullscreen only
// (app.js, styles.css); the same shell also carries the design-audit pass —
// Telegram refs removed, share page structured rendering + plain labels +
// social meta + noscript, loading states, offline detection, sheet
// accessibility, backBar label split, manifest theme_color fix, plain error
// messages, first-run explanation, status subtitles, widget framing,
// WCAG AA contrast, ARIA live regions, focus management, touch targets,
// skip link (app.js, share.js, share.html, index.html, styles.css,
// manifest.webmanifest).
// v62: design-audit follow-up — row-ready padding, footer relayout with
// true-center mic, separate media/files attachment buttons in all footers
// and sheets, KB view padding + font fix, aria-live on notice slots and
// system body, attachment overlay dialog semantics (app.js, styles.css).
// v63: AI-246 v3 — local view-zoom on the live pane (pinch/double-tap zoom
// the IMAGE, not the remote page) + modularization: the pane subsystem
// moved out of app.js into live-pane.js (index.html, app.js, styles.css,
// live-pane.js).
// v64: answer presentation P0 — table cells carry data-label + inline
// markdown, and tables collapse to "Label: value" cards under 680px
// (app.js, styles.css).
// v65: P1 structured-data presentation layer dispatch (app.js).
// v66: concurrent share-surface wave + hardened structured fallback (app.js,
// share.js, share.html, manifest.webmanifest).
// v67: AI-234 chips fix — suggested_items is a TEXT column; the PWA now parses
// it (suggestedItemLabels) instead of testing the raw string with Array.isArray,
// so the quick-reply chips actually render (app.js).
// v68: answer presentation P2 — the comparison renderer: item cards (swipe row
// under 680px, grid above), per-item action controls, and the structured tiered
// card (app.js, styles.css).
// v69: archive + search + header-free list + footer fix — "All conversations"
// archive with server-side ?q= search, header-free list groups, finished pile,
// stateWord 'Finished', footer extras collapse to stop+More sheet (app.js, styles.css).
// v70: answer presentation P3 — the action controls wired: task (a new task
// carrying feedback_about), save (vi.saved bookmarks, toggling), share
// (navigator.share; the control is dropped where it is absent) (app.js).
// v71: P3 deep-recheck hardening — comparison attribute rows read own
// properties only (a prototype-named key like 'toString' no longer leaks
// Object.prototype source into sibling cards) and attributes must be a
// plain object (an array no longer renders index-number rows) (app.js).
// v72: P3 deep-recheck hardening — a `link` action's url must be http(s)
// before it becomes an href (the markdown renderer's own scheme rule);
// javascript:/data: urls render no control (app.js).
// v73: P3 deep-recheck — list classification tries line-start dash items
// BEFORE the enumerator route (t-311/D2): a bold-label lead above dash items
// ending in sentence punctuation no longer folds the label and item 1 into
// the lead with a literal `- ` left inside. The recap snippet now reads the
// same structure (plainAnswerSnippet) instead of a raw whitespace fold
// (answer-shapes.js, app.js).
// v74: P3 deep-recheck — the failed-state toast flattens result_summary
// through plainAnswerSnippet (markers no longer leak into the notification;
// never firstSentence — its ':'-clamp would truncate "quota exceeded: 429")
// (app.js).
// v75: answer presentation P4 — interactive form-sets: one step per screen
// inside the answer card, tap-tap options, branching, drafts, three submit
// modes (app.js, styles.css, task_complete.py).
// v76: answer presentation P5 — dedicated views for the last three
// structured types: listing rows, the checkable guide (vi.guide.done on
// the generalized name-store) and summary section cards (app.js,
// styles.css, task_complete.py).
// v77: P5 recheck pass-1 — the guide check's toggle repaints every step's
// state from the store (a repeated step name used to leave its twin
// checked-looking while the head counted it once); head now counts
// painted steps (app.js).
// v78: P5 recheck pass-2 — guide step bullets render through renderLines
// like summary points, so a URL inside a step stays a link (app.js).
// v79: P5 recheck pass-3 — a summary section's attributes printed twice
// (once as the itemDetailLine lead, once as the dl): itemLeadLine is the
// prose-only lead; itemDetailLine's attrs join stays the fallback for
// views with no dl (app.js).
// v80: answer-shapes LINE_DASH_ITEM_RE renamed ANSWER_LINE_DASH_ITEM_RE —
// a module-global regex with the same name silently clashed (44c6395)
// (answer-shapes.js).
// v81: desktop footer fix — the ≥681px .footer box needed width:100%
// inside its max-width:680px column; with right:auto it shrink-wrapped
// to ~208px of content and the absolutely-centred mic covered the stop
// button entirely (elementFromPoint = mic at every stop pixel). Found by
// the visual browser pass (styles.css).
// v82: answer presentation P6 — device awareness: POST /tasks carries a
// `surface` hint (phone|desktop, the creating viewport at <= 680px), stored
// on the task row at schema v13, and the comparison container starts in that
// device's layout (cmp-phone / cmp-desktop). The 680px media query still
// takes a desktop grid away on a narrow screen, and a task with no surface
// renders exactly as before (app.js, styles.css, ledger.ts, routes.ts).
// v83: answer presentation action buttons — .cmp-act action controls (link,
// call, task, save, share) get an accent border/text so they read as
// clickable on --raised cards instead of plain bold text (operator report
// 2026-09-16). Compound .act.cmp-act selectors beat the later .act/
// .act-quiet rules on specificity (styles.css).
// v84: light and dark themes — the app follows the device's light/dark setting
// in CSS alone (two token blocks in styles.css, no toggle). Icons draw with
// currentColor plus tone classes and the section-chip flash is a class, so an
// OS flip repaints an open page; scheme-aware color-scheme and theme-color
// metas; manifest colours follow the new dark ground (styles.css, app.js,
// share.js, index.html, share.html, manifest.webmanifest).
// v86: one feedback glyph everywhere — the list row's ⋯ affordance now draws
// the same flagIcon as the per-turn and act-row flags, so the feedback mark
// is uniform across list and conversation surfaces (app.js, styles.css).
// v87: cleaned request_text over the raw transcript — a voice turn shows the
// routing worker's tidied request, with the raw words one tap away behind a
// "Your exact words" disclosure when the two differ (app.js, styles.css).
// v88: thread lifecycle — the list shows the server's thread status in two
// bands (live, history) with four tones, Recent | Older conversations, Failed
// rows with Retry and Cancel plus a bulk bar, a view time recorded on the
// server instead of per-device read marks (uploaded once), and no reshuffle
// under the finger (app.js, styles.css).
// v140: WhatsApp-style notifications — pushes carry distinct per-event tags so
// they stack as separate tappable rows under one collapsed group instead of
// replacing each other under 'pa-attention' (sw.js, app.js; pa attention.ts).
// v89: notification fixes (operator report 2026-09-17) — a real monochrome
// badge icon (badge-96.png; Android's status-bar glyph needs alpha-only, and
// a colour icon was rendering as the Chrome fallback), renotify:false so a
// replaced 'pa-attention' notification never re-alerts, and the archive
// view's duplicated title block removed (app.js, sw.js, icons/badge-96.png).
// v90: the default 'started' worker checkpoint no longer surfaces as a
// Running substate — a running row reads plain 'Running' until a substantive
// phase (Planning/Building/Verifying) arrives (app.js only).
// v91: list rows — long-press opens a per-row actions sheet (Give feedback,
// Stop/Retry/Cancel, Select) instead of jumping straight to feedback; any-row
// multi-select entered from a row or the Failed bar, tapping a row toggles it
// (violet ring/glow), the bulk bar gates Retry/Cancel on the selection, and
// the feedback sheet + message flag reworded (app.js, styles.css only).
// v95: skill deliverables (schema v17) — a bolt glyph (skillMark via
// sourceMark) prefixes skill-sourced turns and rows, typed turns now draw the
// keyboard icon in triage/list, and the answer-provenance chip gains a
// 'Delivered by the <skill> skill' row for skill cards (app.js).
// v96: batched agent provenance (WP-T4) — the bare worker combination opens
// each task's expanded work-log, and a 'Who worked on this' chip inside the
// conversation summary expands to one line per unique combination with counts
// and a working-now marker (app.js only).
// v97: work-log step details + step snapshots (WP-5/WP-6) — asks fold into
// the step stream as work-sub rows, snap-carrying events show a work-snap
// thumbnail, live_input echoes leave the updates count, and a conversation's
// chip/state derive from its member tasks (a cancelled sibling never paints
// a live thread cancelled).
// v98: WP-7/WP-8/WP-8b — Needs You decays to Waiting on stale asks, list rows
// drop the duplicate updated chip + worker next_action (it lives in the
// detail now), and work-log asks/answers render compact ask/answer cards
// with kind labels, clamped prompts and option chips.
// v99: fix (vi-e02a0d7e7506) — the work-log step label, timestamp and any
// ask/answer/snap card were flex siblings in one wrapped row; a wide card
// squeezed the label to near-zero width, word-wrapping it one word per
// line. The label+time now sit in their own row; cards render full-width
// underneath.
// v100: operator closure (waiting-band cleanup, 2026-09-23) — an Acknowledge
// affordance posts /conversations/:id/acknowledge to clear a stored
// next_action the system can never observe completing: a menu-row on the
// row's long-press actions sheet, and a chip beside the thread's Next line.
// Both render only while an actionable next_action stands (suppressed
// none-leading/agent-ask values never reach the client).
// v101: poll-path notification coalescing — a 4s tick that trips several
// conversations posts ONE 'pa-updates' card ("Personal Assistant — N
// updates") instead of a burst of separate cards; a single trigger keeps
// its own titled card (app.js only).
// v102: fix (vi-2b48c4016586) — the work-line-head two-column grid landed in
// styles.css (2026-09-23, feedback vi-651f8e8e15ca) without a cache-version
// bump, so installed clients kept serving the pre-grid stylesheet cache-first
// regardless of page refresh (styles.css only).
// v103: fix (vi-812357cb75e5) — the work-line time track widens 52px -> 72px
// so '35 min ago' and the >48h date fallback stop overrunning the column and
// the times line up again (styles.css only).
// v104: fix (vi-360c44eafd24 / vi-62f8d75b2dd3) — .struct-attrs/.cmp-attrs cap
// the attribute-key column at min(45%, max-content) so a long label can no
// longer crush the value column into a one-word-per-line sliver (018dc8a);
// that commit changed styles.css only and, same as v102's incident, shipped
// without a cache-version bump, so installed clients kept serving the
// pre-fix stylesheet (styles.css only).
// v105: fix (vi-e3c6a25662ef) — the conversation footer's Attach action only
// lived behind the `More actions` (⋯) overflow, unlike the list-page footer
// where it is a visible icon; a direct attach icon now sits beside ⋯ in the
// footer's idle state, same two-icon width budget as the running state's
// stop+⋯ pair (app.js only).
// v106: fix (vi-bfb2e27b4f8f) — .work-log had no margin-top, so the work
// header's first line (the provenance/model line) sat flush against it with
// zero gap; added an 8px margin-top, same pattern as v102/v104's incident —
// a styles.css-only change needs its own cache-version bump (styles.css only).
// v107: fix (vi-7642f9baae03) — the dashboard's Running/Queued/Active topics
// counts could sit up to 10 minutes stale with no indication, and unlike
// every other screen the dashboard's poll never paused/resumed on
// visibilitychange; a time-chip beside "Threads" now shows the snapshot's
// age and the poll is wired into applyVisibility() (app.js only).
// v108: commands sheet (app.js, styles.css)
// v109: capture-failure triage — the mic error now names the real cause (no
// microphone / mic busy or system-blocked / permission off, split for the
// Android wrapper) instead of always saying permission denied (app.js).
// v110: notification tap opens the thread it is about — the Android wrapper's
// tap intents carry the conversation and the app reads a #c=<id> deep link at
// boot (app.js only; the wrapper APK rides on top of this shell).
// v111: fix (vi-d72acd7909e3) — the live-view pane head crushed its caption
// at phone width (one word per line, colliding with the Take over toolbar);
// the head now wraps deterministically at a 660px breakpoint (styles.css only).
// v112: fix (vi-33e18f1f63c5) — inside the wrapper, mic failures when the app's own permission is granted now point at Android's system-wide microphone switch instead of re-blaming the granted permission.
// v113: fix (vi-d4ae9aaf4b40) — wrapper builds without the permission probe get both possible causes (per-app permission, system-wide mic switch) named instead of the old blanket permission blame.
// v114: fix (tt-aafeccc65f74) — answer-card inline text renders [label](url) markdown links as tappable anchors (http(s)-only hrefs; app.js + share.js).
// v115: fix (vi-5d9565963888) — global notices (sends, errors, mic triage) render as a
// floating toast overlay instead of an inline banner at the top of the page, so they
// no longer push content down or vanish when scrolled (app.js + styles.css).
// v116: fix (tt-e9575663f7da) — non-image attachments now save via a server-minted
// short-lived signed download URL the browser navigates to, replacing the
// blob-anchor save chain (images keep the blob preview overlay).
// v117: fix (vi-3647b488b9b7) — when the microphone refuses to start the app retries on its own, names the actual cause, and sends a short diagnostic report to the inbox.
// v118: client diagnostic log (vi-6b5433e7a73c) — the app keeps an on-device
// ring of short failure notes (network, server errors, mic start, downloads)
// and silently uploads it to our own server on the next failure or signed-in
// boot; never any dictated or recorded content (app.js). Same shell:
// secret input cards carrying a sign-in link (params.auth_url, the auth
// broker's stdin-answer shape) render it as a tappable "Continue with
// <provider>" button above the answer field — the card previously asked
// for a code the operator could never reach (app.js).
// v119: fix (sign-in card wave 2026-09-28) — the secret input card's sign-in
// control no longer carries a sign-in link captured when the card rendered:
// the provider's link dies within a minute while the card can live a quarter
// of an hour, so the operator tapped a dead URL. The control now resolves a
// live link from the server AT TAP TIME, and an expired or cancelled sign-in
// card keeps a "Get a new link" button instead of rendering a bare line with
// no action (app.js).
// v120: fix (sign-in card, 2026-09-29) — that control is for PROVIDER SIGN-IN
// cards only, gated on the server's `signin` marker. A secret question with no
// sign-in link (mint a new API key) no longer offers a button that can only
// fail, and its settled form no longer offers "Get a new link" either. The
// Google sign-in button reads "Google" — never the name of a CLI on one
// machine (app.js).
// v121: change (routing brain phase A, 2026-09-29) — the "How this was answered"
// chip's "Chosen by" row now renders every routing decision the brain can reach
// (router, floor, rule, rung2, origin, plus the legacy ladder), each in the
// operator's own words; the retired 'ladder' literal is never produced, only
// still read (app.js).
// v122: device metadata — every task create also sends OS, installed-app-vs-browser, timezone and locale (app.js).
// v123: device metadata — the Android wrapper (a WebView, never display-mode: standalone) now reports install 'app' via its VoiceInboxApp UA token (app.js).
// v125: conversation steer/queue (unified routing brain phase B) — a reply into running work chooses
// Redirect now or After current finishes; waiting messages show their place with Start now instead and
// Cancel; the list row counts waiting messages; the post-send notice says what really happened.
// v126: card-level display fixes — leading producer `[pa assert]` lines stripped at the display
// seams, derived recap drops a repeated title echo, and the thread head carries a
// conversation-level feedback flag (app.js).
// v127: the strip reaches the notification toasts and the share view (app.js, share.js) —
// a `maybeNotify` body and every share card render the cleaned words (2026-10-04).
// v128: follow-ups into running work now queue by default instead of interrupting (app.js).
// v129: voice recordings get a real stop control (the play button's stop tap now stops instead
// of replaying) and every navigation away from a conversation stops playback + frees the blob (app.js).
// v130: a live member's next-action line and Acknowledge chip are suppressed while work runs (next_action_suppressed, app.js).
// v131: suggest chips on the newest answered turn (app.js).
// v133: attachments are materialized in memory at pick time; one automatic retry on upload network failure, with an honest (non-offline) message.
// v132: the diagnostic log now records which request failed, why (error name, online flag, upload size/type) and an attach-time readability check (app.js).
// v134: live pane — tap coordinates map from the displayed frame, soft keyboard is opt-in (Keyboard button), a ring marks each sent tap, pinch/rotate never click, Connecting/Reconnecting spinner (live-pane.js, styles.css).
// v135: client diagnostics upload sooner (3 s), flush on page hide, and a "Send diagnostics to support" row in the Commands sheet (app.js).
// v136: step screenshots are checkpoint-only and load lazily (visible turns only, cached, newest 3 turns; older behind "Show screenshot") (app.js).
// v137: attachments up to 90 MB per send (relay cap raised from 25 MB); a too-large send now says so plainly instead of "Something went wrong" (app.js).
// v141: the "How this was answered" chip's expanded details gain a plain
// "Placement" line when a task was placed by default because the automatic
// router produced no judgment — why it happened (timeout / unusable answer /
// uncertainty / router unavailable) (app.js).
// v142: desktop gets the two-pane master-detail split (list + conversation
// side by side, >=1024px); phone layout unchanged; off-scale radii folded
// onto the shared radius scale (styles.css, app.js).
// v143: comments on answers — select or tap part of an answer to comment on
// it (voice note optional), review and send the comments as one reply; the
// type-a-reply sheet gains its own record control (annotate-core.js, app.js).
// v144: phase-3 anatomy pass — archive month groups + triage/dashboard/kb
// login brought to the phase-1 design language (app.js, styles.css).
// v145: the Comment chip anchors BELOW the selection — above it sat the
// phone's own copy menu (app.js).
// v146: recording shows a small floating bar above the footer instead of a
// full-screen sheet — the page stays visible and scrollable while recording
// (app.js, styles.css).
// v147: a "Mark all read" bulk bar above the Ready rows (two or more) — one
// tap marks every waiting answer read (app.js, styles.css).
// v148: select-and-mark-as-read — the blanket action retires; the Ready bar
// grows a Select entry and the selection bar gains Mark as read (app.js).
// v149: phone fixes — the recording bar gets two-sided insets + a wrapping
// controls row, the steer choice (After-current ⇄ Redirect now) returns as a
// chip in the bar, and the earlier-conversation fold collapses only SEEN
// turns (app.js, styles.css).
// v150: pipe tables render again when a row drops its trailing `|` (a real
// card's last row did — vi-1523ed6349b3) and a delimiter-anchored table now
// extracts out of a mixed prose/table block, its lead/rest rendering as prose
// around it (answer-shapes.js, app.js). Installed clients re-fetch the
// changed shell; the SSE shell handshake reloads the rest.
// v151: progress steps carry the full plain-language update — a work-log step
// longer than one line clamps and expands on tap (app.js).
// v152: the reply steer default becomes 'auto' — the assistant picks queue vs
// redirect per reply (app.js, 2026-10-19); sends carry the shell version so
// the server can tell an operator pick from an old-shell default.
// v153: phone performance telemetry (timings ride the diagnostic upload) + poll overlap guard (app.js).
// v154: recorder review fixes — poll guard can no longer block on a hung fetch, upload byte cap on every path (app.js).
// v155: the Recent list and the open conversation re-validate with If-None-Match, so an unchanged poll downloads nothing (relay speed, app.js).
// v156: annotation comments — voice survives Save, send-time steer, readable compose, review sheet scrolls (app.js, annotate-core.js, styles.css).
// v157: durable annotation recordings (IndexedDB), comment validation, reply-sheet send-time steer (app.js).
// v158: annotation recordings — hydrate fix round (M1/M2/M3), single deadline, reaper.
// v159: messages answered together render as one turn (app.js).
// v160: a combined turn groups by each message's NEWEST turn marker; repeated steps fold only side by side (app.js).
// v161: honest dispatch status — status_detail line (app.js).
// v162: hotfix — workBlock const label crash on batched tasks (app.js).
// v163: the unified composer — one compact compose bar for the mic, keyboard,
// photo and file, with several recordings, notes and attachments in one message
// (app.js, styles.css).
// v164: image viewer surface — opaque .imgviewer with pinch/pan/double-tap
// gestures, tappable step screenshots, sw.js cache bump (app.js, styles.css, sw.js).
// v166: Settings & Models page — adaptive master-detail layout, gear button in
// the topbar, PATCH toggles with optimistic rollback (app.js, styles.css, sw.js).
// v167: zero-model CLIs get a full settings card — master switch, status,
// quota and cost render for a CLI with no declared model list; the CLI
// default shows as a quiet row (app.js, sw.js).
// v168: Models settings phone redesign — each card stacks two lines (full
// name + status dot, quiet meta line with status word · count), plain-language
// copy throughout (assistant, not CLI; zero-model = "Uses its own default";
// one-sentence summary), zero-model cards collapse to one line with no
// chevron; retired models from the CLI model catalog render dimmed and
// non-toggleable with a "Retired — kept for older records" badge
// (app.js, styles.css, sw.js).
// v169: quota windows grouped by pool (Gemini vs 3p) with per-pool rows and
// reset times on the models page (app.js, sw.js).
// v170: quota-family grouping captions on the model settings page — the
// .settings-q-group caption row styling (styles.css, sw.js).
// v175: restore the per-conversation push notification tag (deriveNotifTag) so
// v176: persisted per-version update-attempt ceiling (vi.shell_update_attempts,
// v177: async-work visibility — the orchestration turn renders as its own turn
// class with its request bubble visible and a "Working in the background" chip
// beside it, never folds while its lane is live, and the conversation list
// carries the same chip (app.js, styles.css, sw.js).
// v178: Models settings sections — Free open by default, Paid + Retired
// collapsed, long lists paginate 25 per page (vi-7ba17b9a19f5, app.js,
// styles.css).
// v182: group master knobs on the Free/Paid model sections — tri-state
// select-all per tier (vi-f829d3c382e9, app.js, styles.css).
// v183: shell-update-prompt T1 fix — rgba literal replaced with --shadow-strong token (app.js, styles.css).
// v186: the Acknowledge affordance reads "Done" everywhere (row sheet + thread chip, vi-79df192914f, app.js).
// v187: System surface redesign — failure sheet + Investigate, collapsed Activity summary, stats disclosure (vi-d96e3cbcf2e1, app.js, styles.css).
// v189: failover worker attribution — each worker hop gets its own heading (cli · model · effort), the switch line says why, the served model is shown, and background free stack progress nests under its own subheading (2026-10-30).
// v190: inline photos visible without taps — a tiered card hoists its photo nodes out of the "Show full answer" disclosure, photo-bearing earlier turns stay expanded in the recap fold (an explicit close still wins), and markerless result-* attachments render as a synthetic photo block at the tail of the answer (2026-10-31; app.js, sw.js).
// v191: photos carry captions natively — in tieredCardNodes hoist each photo with its following text up to the next photo/heading; same in the recap fold (2026-11-01; app.js, sw.js).
// v192: photo viewer Share and Save buttons — openImageOverlay top chrome carries Share (navigator.share with fallback) and Save (signed-download reuse; vi-044dda65b5a7).
// v193: a pending ask never folds — a turn carrying a pending input_request renders expanded even when older than the view stamp, so a newer follow-up card can no longer hide a live form behind the earlier-messages bar (vi-63f56f260012; app.js, sw.js).
// v194: dictation bubble toggle row in Health settings — bridge-gated, calls setDictationBubbleEnabled, shows overlay-permission hint on false-when-on return (WP-4-toggle).
// v195: plain work-log lines — hop headings say "Another helper took over" with a plain label (no CLI/model/effort tokens), one Started line per task, stored leaky ids/codes masked in displayed step/reason text (app.js).
// v196: WebSocket push replaces SSE + the always-on 4 s poll — nudges over /api/v1/ws, 30 s degraded-only poll (app.js).
// v197: scheduled/delayed visibility — Scheduled and Delayed chip words, a scheduled-callback card at the top of the conversation, and a stale waiting card that reads Delayed and names its blocker (app.js).
// v198: App version row in Health settings — bridge-gated, reads BuildConfig.VERSION_NAME via NativeBridge.appVersion() (WP-2; app.js, sw.js).
// v199: Glance answers render as plain language — plainGlanceText strips markdown headings/masks internal ids/drops UTC clock + basis furniture before render (2026-11-03 glance brief; app.js, sw.js).
// v201: WP-L readable triggers - the said-line (and its feedback flag) renders for EVERY turn; a system turn shows its user-readable trigger summary, never the machine prompt (app.js, sw.js).
// v200: plainGlanceText also strips an orphan (unclosed) `**` bold marker — the pair regex cannot match a truncated answer's residue (wave recheck F3; app.js, sw.js).
// v202: composer paste-objects — a paste chips as a text part, tap previews the full text and plays a staged take; split view: clicking the open row closes it (app.js, sw.js, styles.css).
// v204: model names return to the work log (workProvenanceText + Started/helper-switch lines) + bump shell cache
// v203: fix ReferenceError on closeTextPreview + bump shell cache to invalidate corrupted client cache
// v205: Glance answers carry their question - the working-section Glance block heads each answer with 'You asked: <question, whole words>'; answers are short whole-sentence paragraphs (app.js, sw.js).
// v206: agy + devin show model and effort separately (splitModelEffort: work log, answer details, Settings → Models rows) (app.js, sw.js).
// v207: work log names helper · model · effort in explicit headings again (first hop too, "Took over — …" for later hops, "Background build · …" for free-stack runs); Started line plain (app.js, sw.js).
// v208: helper, model and effort shown as separate labelled parts (Helper: · Model: · Effort:) in work-log headings, background builds and Who worked on this; answer details lead with Helper; zclaude labelled Z-Claude (app.js, sw.js).
// v209: compact headings again (helper · model · effort, no labels); one Background build heading per run with identity lines under it; effort split from the model name for every helper (app.js, sw.js).
// v210: readable model names (Claude · Opus 5.5; aggregators add the maker: Devin · Claude · Fable); Antigravity named as itself (app.js, sw.js).
// v211: Background build heading sits at the parent level, with the helper · model · effort line and the build's progress indented under it; tests follow readable model names (app.js, sw.js).
// v212: the earlier-turn fold follows the mail rule - only turns read before the page opened fold, frozen at open; turns answered or added while open stay expanded; opening lands on the newest turn (app.js, sw.js).
// v213: background builds show the effort they ran at (app.js, sw.js).
// v214: Settings → Passwords page (list + show/copy, auto-hide 30 s) (app.js, styles.css, sw.js).
// v215: Passwords page shows saved field names as plain words, e.g. "Recovery phrase" (app.js, sw.js).
// v216: Glance status checks render as one work-log line on the turn they describe (no separate answer card or "Glance answers" block); ids are stripped with their brackets (app.js, sw.js).
// v217: Nested bullet lists render as real sub-bullets instead of raw dashes; non-web links show their text instead of raw link syntax (app.js, sw.js).
// v218: Quota reset times name the day when the reset is not today - "tomorrow HH:MM", short weekday, or "D MMM HH:MM"; same-day stays time-only (app.js, sw.js).
// v219: Retried sends reuse the same request instead of duplicating the task; a change arriving mid-refresh triggers a follow-up refresh and a reopened socket polls once (app.js, sw.js).
// v220: Unknown states read "Unknown"; push subscriptions re-register so notices keep working after a pruned push path; notifications say "Needs You" like the app does (app.js, sw.js).
// v221: Settings TOTP login codes page (app.js, sw.js).
// v222: Models view - effort variants of one model collapse into one row with per-effort chips; a Filters sheet filters the model list by assistant, family and provider (app.js, styles.css, sw.js).
// v223: The Copy control under every answer carries a visible "Copy" label beside the glyph (flips to "Copied" on tap) - an icon-only control was missed on the phone; the per-code-block copy control stays icon-only (feedback vi-bbe47c8dd244).
// v224: A message bracketed by --- separator lines inside an answer renders as its own boxed panel with a Copy button that copies only that message, verbatim - not the whole answer (feedback vi-ee73e9e0c6e4).
// v225: Redirect now asks once before killing long-running work - the steer strip names how long the current task has been running, and an interrupt pick or send against work older than ten minutes opens a confirm sheet with a let-it-finish-first way out (audit c-1; app.js, sw.js).
// v226: Rate-limited "until" times on the Models page now read in your own clock ("tomorrow 05:30"), not a raw UTC stamp or a wrong "just now" (app.js, sw.js).
// v227: same-origin links navigate inside the app instead of bouncing to the system browser (linkTargetFor applied to all six anchor sites) - the app's own pages (e.g. the to-do transfer page) must run in the APK WebView where the app's storage lives; external links unchanged (app.js).
// v228: every conversation can pin an assistant, a model and an effort for its next messages - the reply bar shows the pick as a chip, the picker sheet walks assistant, model and effort one step at a time, and each answer's details say when your pick was honored or set aside (app.js, sw.js).
// v229: The Models page now shows each model of an assistant that is individually limited and until when, not just the assistant's overall status (app.js, sw.js).
// v230: Google sign-in button on the sign-in sheet (app.js, sw.js).
// v231: Devin on the Models page - its usage allowance shows as a bar like the other assistants', free and paid models split into their own sections even after a failed model-list refresh, and models priced differently per effort show as a price table - column 1 the model (maker over name, pinned left), one column per effort named once in the header, the model's switch as the last column (pinned right), each cell that effort's "$in/$out" price and its toggle (per 1M tokens, keyed once in the Paid header); when the columns do not fit the table swipes sideways and only rows with prices past the edge show a fade + chevron hint; the maker reads in the same grey on every row; a spent allowance is just the full bar, no repeating text line, laid out by styles.css (app.js, sw.js).
// v232: Follow-ups v2 - the split Send button, a waiting follow-up as one compact line, one status per follow-up with Undo on an automatic redirect, Ask answers under the question (app.js, sw.js).
// v233: static app-download footer in index.html for phone setup (index.html only; remove after migration).
// v234: footer's primary link becomes 1.4.2 (app-links VIEW filter for the ts.net origin - OAuth callback returns in-app) (index.html only; remove after migration).
// v235: Settings About section built - shell version + Android APK downloads at the user-profile level (app.js, sw.js).
// v236: About pane + footer primary link 1.4.2 -> 1.4.3 (Android 15 SecurityException crash fix) (app.js, index.html, sw.js).
// v237: prices in the Models page price grid read "$in / $out" with thin no-break spaces around the slash - the two numbers never jam together or wrap mid-price on a phone (app.js, sw.js).
// v238: remove the temporary app-download footer from index.html - phone setup is done; downloads live in Settings > About and /releases.html (index.html, app.js, sw.js).
// v239: Models page - versions read with their dots (GPT-5.6 Sol, Opus 4.6), fast/priority variants get their own row with one true price, the 795 Fusion combinations fold into one collapsed group, phone price cells sized to the widest price via styles.css (app.js, sw.js).
// v240: the conversation menu drops the dead "Open this thread in your assistant chat" link and System status drops the retired "Bot process" row (app.js, sw.js).
// v241: relay connection shows a plain note on Passwords and login codes (app.js, sw.js).
// v242: sign-in through the gateway, one-tap sign-in links, profile switch in About (app.js, sw.js).
// v245: the About pane download link re-points to VoiceInbox-1.5.3 (theme-adaptive + amber-processing bubble).
// v244: the About pane download link re-points to VoiceInbox-1.5.2 (a11y dictation bubble).
// v243: the browser-notification banner subscribes web push only on a direct origin — a relay or unknown origin grants the permission only, per the gateway contract (app.js, sw.js).
// v246: the About pane download link re-points to VoiceInbox-2.0.2 (gateway sign-in + debugging switched back on at startup and on Wi-Fi join) (app.js, sw.js).
// v247: Settings and About open instantly (each section fills as its data arrives, never blocking the page) and a one-tap profile chip in the top bar inside the app and the About pane download link re-points to VoiceInbox-2.0.3 (app.js, styles.css, sw.js).
// v248: on the phone app the sign-in screen leads with "Sign in with Google"; the pairing code sits behind "Use a pairing code instead" (app.js, sw.js).
// v249: after a wrong or failed pairing code on the phone app, the sign-in screen reopens with the code field already showing (app.js, sw.js); About download link -> VoiceInbox-2.0.4.apk (launcher profile shortcuts).
// v250: custom answer views load with a short-lived view ticket instead of the sign-in token; the server refuses the old address (app.js, answer-shapes.js, sw.js).
// v251: "Redirect now" no longer shows the redirected message twice — the cancelled waiting copy folds into its replacement (app.js, sw.js).
// v252: form questions show the option you picked (and the suggested default) instead of looking blank (app.js, sw.js).
// v253: to-do strip horizontal, max 3 visible (app.js, styles.css).
// v254: to-dos are stored on the server and sync across devices (app.js, sw.js).
// v255: to-do cards use the full box — tick and delete sit on the card border (app.js, sw.js).
// v256: every multiple-choice question also takes a typed or recorded answer of your own — options un-check when you type, typing clears the pick (app.js, sw.js).
// v257: spoken form-set answers persist to the reload draft, and typing over a picked option clears its dot (app.js, sw.js).
// v258: raw-html cards block WebRTC and DNS-prefetch beacons (app.js, sw.js, answer-shapes.js).
// v259: raw-html cards can no longer contain nested frames (app.js, sw.js, answer-shapes.js).
// v260: raw-html cards neuter navigation attempts — links, meta refresh, forms (app.js, sw.js, answer-shapes.js).
// v261: the raw-card guard is injected server-side so it no longer eats the card size budget (app.js, sw.js, frame-route).
// v262: raw-html cards close post-insertion link/meta attribute beacons (app.js, sw.js, frame-guard).
// v263: raw-html card strips use one quote-aware tag scanner (app.js, sw.js, answer-shapes.js, frame-guard).
// v264: raw-html cards disable the write surface — split-write beacons die at the call (app.js, sw.js, frame-guard).
// v265: raw-html guard pins land on EVERY prototype level — captured-native bypasses die (app.js, sw.js, frame-guard).
// v266: the local LFM3 helper (oclaude) shows as "Local (LFM3)" in the model picker instead of "A helper" (app.js, sw.js).
// v267: an unrecognised helper shows its own name in title case (e.g. "Oclaude"), never "A helper" (app.js, sw.js).
// v268: the local helper (oclaude) shows as "Local (Qwen)" after the switch from LFM3 to Qwen 3.5 9B (app.js, sw.js).
// v269: Android 2.0.5 download (safer sign-in hand-off); releases page 2.0.5 (app.js, sw.js).
// v270: a Models-page save that would leave no helper able to take tasks on its own warns first and asks before saving (app.js, sw.js).
// v271: the local helper (oclaude) shows as "Local (Bonsai)" after the switch from Qwen 3.5 9B to Ternary Bonsai 2.5 27B (app.js, sw.js).
// v272: Android 2.1.1 download (dictation bubble reacts to text-box focus and finds the box on X reply bars; the 2.0.6 fix on the renamed package); releases page 2.1.1 (app.js, sw.js).
// v273: conversation Notes and Ask side thread sheet (app.js, styles.css, sw.js).
// v274: Conversation notes: errors in the notes sheet always read as plain sentences.
// v275: Notes panel docks beside the conversation instead of covering it; compact header and composer; stray "null" text removed (app.js, styles.css, sw.js).
// v276: Voice recorders in forms, Ask, notes and comments use the standard mic button with a clear stop state.
// v277: Notes open read-only (pencil to edit), notes can be locked against the assistant, and the note composer row is tidied.
// v278: Notes and Ask panel visual polish: card surfaces, icon toolbar in the read view, pill composer with round send button, chat-style Ask thread (app.js, sw.js).
// v279: Notes Delete button is red (new --danger / --danger-ink tokens, dark and light) (styles.css, sw.js, app.js).
// v280: mid-turn Ask answers render as parts of the turn's answer (before or after the final answer, in the order shared) with one marker line in the work log; short status answers stay work-log lines and "thanks" is one Seen line; worker parts fold under "Shared earlier in this turn" (app.js, styles.css, sw.js).
// v281: the message composer looks like Cursor's input - one rounded card holding compact context pills (pasted text, notes, recordings, files) above the field; short single-line pastes stay in the field; a note can be quoted into a new message from the note's read view or from a Quote a note button in the composer; styles.css too (app.js, sw.js).
// v282: an Ask that needs new work waits as After this with a "Do it now" button; worker-part events never show as bare "Result ready" lines (app.js, sw.js).
// v283: the Notes panel hangs from the top bar on phones instead of docking at the bottom; its drag handle is on the bottom edge (app.js, sw.js).
// v284: conversations can be pinned - Pin / Unpin on the long-press menu and the ⋯ menu; pinned conversations sit at the top of Recent under "Pinned", newest pin first, with a small pin mark, and stay there however old; laid out by styles.css (app.js, sw.js).
// v285: Android 2.1.2 download (dictation bubble searches for the text box only while a keyboard is up; the 2.0.7 fix on the renamed package); releases page 2.1.2 (app.js, sw.js).
// v286: the to-do section is one quiet card in the Notes idiom - a header with a count, Clear done and a collapse toggle, a vertical checklist of at most 5 rows with Show all, and a pill field with a round plus button; styles.css lays it out (app.js, sw.js).
// v287: the to-do add field has a record button - dictate a to-do and the text lands in the field to check before adding; styles.css places it (app.js, sw.js).
// v288: a quick answer shows as a violet-framed question-and-answer card - a "You asked" label, the question (tap to expand when cut), a hairline rule, the answer, then the source line; styles.css frames it (app.js, styles.css, sw.js).
// v289: the to-do card stays put while nothing has changed - text being typed or dictated, the keyboard focus and a recording in flight are no longer wiped by the inbox's routine refreshes, and a real list change keeps the typed text (app.js, sw.js).
// v290: a record button shows its real state at once after you stop, even when the card it sits in was rebuilt during the take (the to-do, Notes and form record buttons share one recorder) (app.js, sw.js).
// v291: a dictated to-do goes straight onto the list when the box is empty (with text already typed, the take completes it there for checking); a record button that could not turn speech into text keeps its message after the stop (app.js, sw.js).
// v292: notes are formatted by their content - bold labels, real bullet and numbered lists, separate paragraphs, note styles in styles.css (app.js, sw.js).
// v293: search in notes - a search field on the Notes tab (this conversation or all of them, results grouped by conversation, tap to open the note), and the conversation search also lists matching notes; styles.css styles them (app.js, sw.js).
// v294: the notes search takes no room until asked for - a magnifier in the Notes header opens one compact row (field, This chat / All toggle, close); closing it brings the full list back (app.js, sw.js).
// v295: the Notes panel keeps its size when the keyboard opens (the page behind it shrinks instead), and the Add a note box steps aside while the search row is open (app.js, sw.js).
// v296: a to-do just added is shown even in a long folded list (the list unfolds when its row would be hidden and the row is scrolled into view), a to-do that could not be saved returns its words to the box and takes only its own row off the list, and a quick double-tap on a record button no longer opens the microphone twice (a take that cannot start releases it) (app.js, sw.js).
// v297: the record button on a comment-on-a-highlight no longer opens the microphone twice on a quick double-tap, and a take that cannot start releases it (app.js, sw.js).
// v298: the record button on a comment-on-a-highlight no longer starts a recording when its sheet was closed, saved, removed or replaced while the microphone was still opening - the microphone is released instead (app.js, sw.js).
// (v296-v298 shipped on Windows as v294-v296; renumbered when the Windows work merged with the Mac notes work v293-v295.)
// v299: the Notes search looks only at the conversation you are in - the This chat / All toggle is gone (app.js, sw.js).
// v300: the Notes search row has a microphone - say what to look for and the words are typed into the search box (app.js, sw.js).
// v301: Windows work merged with the Mac notes work v293-v300 - a message the running reply answered while it waited closes with that reply and sits inside that turn as one more request line (one that cannot join shows "Answered with the reply above"), and a voice message answered that way keeps its play button in that turn (shipped on Windows as v293 and v297) (app.js, sw.js).
// v302: a refused answer now says why instead of "Something went wrong." (app.js, sw.js).
// v303: an instance that signs in only through the sign-in door leads with that door and hides the on-this-server Google button and the pairing code (app.js, sw.js).
// v304: a running turn shows one live "Last heartbeat" line, and the old repeated "Still working" rows are hidden, with the line styled in styles.css (app.js, sw.js).
// v305: a fast second tap on the mic can no longer kill a just-started take — a keep-stop inside the recording's first second is ignored, so a desktop double-click can't bounce the take into 'Too short'; explicit discard still works instantly (app.js, sw.js).
// v306: a microphone that starts but delivers no audio and dies now retries once, then says plainly the microphone did not start (with the browser fix) and sends an automatic diagnostic report, instead of blaming a short tap (app.js, sw.js).
// v307: prompt-model-steering WP3 — manual_only selectable on the Models page, per-prompt + creation model selectors on the composer, honest 'Your pick' panel with 'unavailable' why-not and model-source words (app.js, sw.js).
// v308: every finished turn shows one timing line under its answer - asked at, replied at, and how long the turn ran in all (plus "waiting to start" when the queue hold reached a minute), a cancelled or failed turn says so with its span, and each shared part card carries the moment it landed; tapping the line opens a timeline sheet with the whole story on one card - asked, queued, routed, work started, each part as it landed, replied, with the gaps between (app.js, sw.js).
// v309: "Answer together now" on a waiting message cancels it and every message still waiting above it, and answers them together in one turn that starts right away - their words ride inside the new turn (its button asks first, naming how many) - and a message still waiting from before the redirect shows below that turn, not above it; undecided drafts and work already producing output are left alone (app.js, sw.js).
// v310: a microphone that switches off inside the recording's first second now counts as not started even when the browser hands back a few kilobytes of container data - the one automatic retry, the plain message and the automatic report now really fire in a real browser - and a stop or discard during the retry is honoured, a discard inside the first second is silent (app.js, sw.js).
// v311: when the browser refuses the second attempt at the microphone late, the take still ends as "the microphone did not start" with its report instead of being kept as a recording, and a second attempt abandoned by a stop or a discard can no longer touch the next recording (app.js, sw.js).
// v312: the composer model chip in an existing conversation now arms a one-shot pick for the next message only - nothing is PUT and no conversation default is written, and Auto clears an older standing default through the endpoint (app.js, sw.js).
// v313: a message sent right after Auto cleared an older model default now waits for that clear to finish, so the turn can no longer run on the old default - a failed clear never holds the message back, and a pick chosen just before sending survives (app.js, sw.js).
// v314: a first-ever open no longer offers an update that is not there, and a plain desktop browser reloads itself onto a new version when nothing is in progress — the Android wrapper keeps the ask-first bar (app.js, sw.js).
// v315: on a page whose first load had no controller, refusing the first activation now records the page as controlled, so a later controllerchange in that same page lands as a real update instead of being refused too (app.js, sw.js).
// v316: only a widget that can hold an answer counts as work in flight, so the out-of-date card's own "Refresh the app" button no longer waits forever, and typed text anywhere on screen (a note in the dock, a search, a pairing code) now holds the reload like a draft (app.js, sw.js).
// v317: the model picker groups very large model catalogs by provider/type before listing models, and a helper or model with no further real choice is selected immediately instead of hiding behind a lone Auto row (app.js, sw.js).
// v318: choosing a model no longer closes the composer underneath the picker; the draft and the armed one-message pick stay in place when the picker closes, and long model/category lists scroll instead of running off the screen; when catalog rows are switched off in Settings, the picker says so instead of leaving missing families unexplained (app.js, sw.js, styles.css).
// v319: Fusion is one picker category with its lead-model families as subheadings inside, and the picker's sheet explicitly allows vertical panning so long catalogs scroll on touch devices (app.js, sw.js, styles.css).
// v320: the phone app keeps the operator's place - going back to the thread list, the archive or a note list lands where it was left, and the update bar's Refresh (or any reload) comes back on the same page and scroll place instead of the top of the list (app.js, sw.js).
// v321: the phone app's place-keeping is sturdier - a reload from the bottom of a conversation comes back on the newest turn even if the page got shorter, the desktop split reloads as before, Settings and the Notes/Ask tabs remember their scroll place, and signing out forgets it (app.js, sw.js).
// v322: a button or a form on an answer now sends its request as the next turn of that conversation; it used to be marked as feedback, so the assistant investigated instead of doing the work (app.js, sw.js).
// v323: conversations can be forked and renamed, a fork shows where it came from, and stopping a delayed conversation cancels it and clears overdue scheduled follow-ups (built on Windows, merged 2026-12-09) (app.js, sw.js).
// v324: the quick-answer card reads like the final answer - a plain raised card with no box border, a small-caps "YOU ASKED" tag over the question at reading size (no longer tiny and bold), the time and source lines together at the foot, and clear space above it (styles.css, app.js, sw.js).
const SHELL_CACHE = 'voice-inbox-shell-v324';

const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './answer-shapes.js',
  './live-pane.js',
  './annotate-core.js',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/badge-96.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      // `cache: 'reload'` on EVERY shell asset (2026-10-27): a plain addAll
      // fetch honours the HTTP cache, and inside the Android WebView that
      // cache happily served the PREVIOUS app.js into the NEW versioned
      // cache — so the shell version never actually changed and the client
      // reload-looped forever (the server's x-shell-version kept disagreeing
      // with the cached SHELL_VERSION). Forcing a network bypass is what makes
      // a version bump actually land.
      .then((cache) =>
        cache.addAll(SHELL_ASSETS.map((u) => new Request(u, { cache: 'reload' })))
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // API writes always go to the network
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Network-only for /api/* — telemetry and answers are never served from cache.
  if (url.pathname.startsWith('/api/')) return;

  // Network-only for raw-html frames (v57): per-response server documents
  // with their own CSP header — never cached under their payload URL, never
  // the offline shell fallback (a navigate-mode miss would otherwise render
  // index.html INSIDE the sandboxed frame).
  if (url.pathname === '/frames/raw') return;

  // Cache-first for the static shell.
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      const fetched = fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      });
      // Navigation requests fall back to the cached shell when offline.
      if (req.mode === 'navigate') {
        return fetched.catch(() =>
          caches.match('./index.html').then((shell) => shell || Response.error())
        );
      }
      return fetched;
    })
  );
});

// Notification body preview cap (vi-77c9ccd3865e) — mirrors src/contracts.ts
// NOTIF_BODY_MAX, the app.js showNotif copy, and the pa dispatcher's copy in
// pa/src/lib/web-push.ts. Catch-all: whatever the server sent still renders
// as a preview.
const NOTIF_BODY_MAX = 140;

function clipNotifBody(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > NOTIF_BODY_MAX
    ? t.slice(0, NOTIF_BODY_MAX - 1).replace(/\s+\S*$/, '') + '…'
    : t;
}

// Per-conversation notification tag (vi-d5d46b60498a, 2026-10-27). The server
// (pa/src/lib/attention.ts derivePushTag) already derives 'pa-' + <convId> from
// the push URL's '#c=<id>' and sends it as payload.tag. When a payload arrives
// without one, recover the SAME key from data.data.url so the
// close-conversation message handler's `tag === 'pa-' + id` arm can match a
// notification back to its conversation. NEVER fall back to a timestamp — that
// gives one conversation different tags across pings, breaking both replacement
// and the close match (the operator flagged repeated pings as spam).
function deriveNotifTag(data) {
  if (data && data.tag) return data.tag;
  const url = data && data.data && typeof data.data.url === 'string' ? data.data.url : '';
  const m = /#c=([A-Za-z0-9_-]+)/.exec(url);
  return m ? 'pa-' + m[1] : undefined;
}

// A push from the server (delivered even with no tab open) surfaces as an OS
// notification — except while the operator is already looking at the app: a
// visible window gets the row update live, and an OS notification over it
// reads as spam (2026-09-17). Payload is JSON when the server can encrypt it
// that way; plain text is a fallback so a malformed/unencrypted payload
// still shows something instead of throwing.
self.addEventListener('push', (event) => {
  let data = { title: 'Personal Assistant', body: 'New notification' };
  if (event.data) {
    try {
      data = event.data.json();
    } catch {
      data = { title: 'Personal Assistant', body: event.data.text() };
    }
  }
  const title = data.title || 'Personal Assistant';
  const options = {
    body: clipNotifBody(data.body || ''),
    icon: data.icon || './icons/icon-192.png',
    // Android's status-bar badge is rendered alpha-only — the colour launcher
    // icon painted as a solid block, so Chrome's own badge showed instead.
    badge: data.badge || './icons/badge-96.png',
    // Same-tag pushes replace the one notification; never re-sound/re-vibrate
    // a replacement (the operator flagged repeated pings as spam).
    renotify: false,
    tag: deriveNotifTag(data),
    data: data.data || {},
  };
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        const visible = clientList.some((c) => c.visibilityState === 'visible');
        if (visible) return;
        return self.registration.showNotification(title, options);
      })
  );
});

// A tap on one of the app's notifications brings the app forward: an existing
// window on this origin is focused (and navigated to the notification's
// target url, when given); with none open, a fresh one opens at that url.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || './';
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if (client.url.startsWith(self.location.origin) && 'focus' in client) {
            return client.focus().then((focused) => {
              try {
                if (focused && 'navigate' in focused) return focused.navigate(targetUrl);
              } catch { /* navigate unsupported or failed — focus already happened */ }
              return focused;
            });
          }
          return self.clients.openWindow(targetUrl);
        }
      })
  );
});

// Close conversation notifications when the operator opens the thread
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'close-conversation') {
    const id = event.data.id;
    if (!id) return;
    self.registration.getNotifications()
      .then((notifications) => {
        for (const notif of notifications) {
          if (notif.tag === 'pa-' + id ||
              (notif.data && notif.data.url && notif.data.url.includes('#c=' + id))) {
            notif.close();
          }
        }
      })
      .catch(() => {/* ignore */});
  }
  // unknown message types are ignored
});