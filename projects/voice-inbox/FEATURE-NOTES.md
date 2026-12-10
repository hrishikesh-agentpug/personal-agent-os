# voice-inbox feature mechanics — per-wave detail

Companion to `CLAUDE.md` (rules live there; this file carries the per-wave mechanics,
incident stories and verification harnesses they compress, relocated 2026-09-14 under
the push-gate trim). Sections are dated; newest last within each group. Wire contracts:
`CONTRACTS.md`. Operator/ops detail: `docs/voice-inbox-operations.md`.

## Answer rendering

### Inline attachment images (2026-10-30, :::img lane)

Product photos attached to a task now render inline in the answer text. The `:::img <attachment-name>` marker parses in `answer-shapes.js` `splitAnswerBlocks` as an `attach-image` block (single-line, no closing fence). `app.js` `ANSWER_COMPONENTS` routes it to `renderAttachImageBlock`, which fetches the attachment via authenticated `fetch` (Authorization Bearer), creates a `blob:` URL, and inlines it. Tap/click opens the existing image overlay (`openAttachment`). Security: CSP `img-src 'self' blob:` unchanged; the raw-html frame still loads no subresources; non-image extensions fall back to "Photo unavailable: <name>" without fetching. Styles: `.answer-inline-img { margin: 8px 0; }` and `.answer-inline-img img { display:block; width:min(100%, 420px); border-radius:12px; border:1px solid var(--hairline); }`. Tests cover parsing, stripping, estimation (4 lines), and renderer success/failure/no-taskId/non-image paths.

### Tiered answers (2026-09-13, vi-ffb0a6d3cb44)

`answerTier(text)` gates every result_summary: an answer estimated at >15 rendered lines
(`estimateAnswerLines`, a deterministic block/shape walk at 46 chars/line) renders as a
tiered card — an `answerLead()` IN SHORT lead (stump openers <40 chars are skipped,
uncapped since vi-6ff65d97f391), section chips from heading/label-value/list-lead
anchors, and the full original render behind a `Show full answer · N words` quiet
disclosure (`tieredAnswerNodes` in app.js; open state lives in `state.expandedAnswers`,
and `renderBlocks`' optional 4th param maps a chip to its top-level node index). Short
answers render byte-identically as before; the Copy button stays outside the collapsed
detail so it works while collapsed. The same change ships the long-URL overflow fix
(`.turn-assistant, .recap-item-reply { overflow-wrap: anywhere }` — the 2318px-vs-390px
audit defect from vi-80d40a939c32) and bumped the shell to v45 (v44 was taken by the
concurrent recording-limit bump; riding convention). `stripAnswerMarkers` is the shape
layer's own minimal marker strip — a fourth pinned duplicate beside app.js's
`stripInlineMarkers`, kept in sync by the answer-shapes suite. Verification harness:
`scratch/verify_answer_tiers.py` (its negative control strips the overflow rule and MUST
detect the bad state).

### Comparison renderer (2026-09-15, answer presentation P2)

`renderStructuredAnswer` dispatches `type: "comparison"` to `renderComparison`; every other
type keeps the P1 fallback. `comparisonCards` is the shared core — one card per item
(`.cmp-card`: name, a `.cmp-attrs` dl, an `.cmp-actions` row), one DOM for both layouts, with
the CSS switching a desktop grid to a swipe row under 680px (`.cmp-swipe`, added at 3+ items
only). Attribute rows share one key order (`comparisonAttributeKeys`, first-seen union) so the
desktop grid scans column-to-column; values run through `renderLines`, so a bare URL is a real
link. Actions: `call` → `tel:`, `link` → a new tab with `rel="noopener"`, and `task`/`save`/
`share` → real buttons whose single wiring seam is `runStructuredAction` (P3 replaces that body
only). `answerRegionParts` is the structured/markdown seam in `renderTurnContent`: structured
data wins when it renders something, an empty render falls through to markdown. The tiered card
is now shared — `tieredCardNodes` builds the IN SHORT card, chips, toggle and disclosure for
both `tieredAnswerNodes` (markdown detail) and `tieredStructuredNodes` (structured detail); the
structured lead chain is `result_short` → `recommendation` → `answerTier`'s lead, and chips jump
to the item card itself (`chipRow` now takes `{ text, node }` anchors as well as
`{ shape, startIndex }`). Shell at `voice-inbox-shell-v68`.

### Action integration (2026-09-15, answer presentation P3)

`runStructuredAction(action, task, control, itemLabel)` dispatches the three wired kinds; the
renderer builds each button first and attaches the listener to it (`control.addEventListener`),
because the handler needs the control itself — the P2 doc comment's "the call site does not
change" promise was not keepable. `task` → `createTask({ text, continuesTaskId: task.task_id })`: the next turn
of the answer's own conversation, so it carries that conversation's history, lands in its topic
and runs under the standing work order (until 2026-12-05, vi-9f4273f7a5b4, it rode
`feedback_about` as a self-rooted task — a marker that since the 2026-10-25 feedback-turn
contract briefs a turn as a problem report with a diagnose-don't-do order); the control disables
on tap and re-enables only on failure, and there is no `pollRoute` (the operator stays on the answer). A prompt-less action falls back to its label —
the server validator requires only `label` + `kind`. `save` → `vi.saved`, one localStorage key
holding `{ "<task_id>": ["<item name>", …] }` (the readMarks idiom: permissive parse, fail-closed,
200-task bound, emptied tasks dropped); the button toggles `Saved ✓` ↔ the worker's label in place
via `applySavedLabel`, and an unsave removes the bookmark. `share` →
`navigator.share({ title: <answer title>, text: <item name>, url: location.href })`, an
`AbortError` treated as the operator's own dismissal; a device without `navigator.share` gets NO
share control (the conversation share sheet's own rule). Shell at `voice-inbox-shell-v70`.
Hardened same-day (P3 deep-recheck, shell v71): comparison attribute rows read OWN properties only
(`Object.prototype.hasOwnProperty.call`, not `in`) — one card declaring a prototype-named key like
`toString` no longer leaks Object.prototype's function source into sibling cards; and `attributes`
must be a plain object in both `comparisonAttributeKeys` and `comparisonCards` (an array no longer
renders numeric-index rows — the validator's dict requirement, the fallback's own guard). And a
`link` action's `url` must match `^https?://` before it becomes an href — the markdown renderer's
own scheme rule, applied to structured actions (the server validator checks label+kind only, so a
`javascript:`/`data:` url otherwise became an executable anchor in the app origin); non-http(s)
links render no control. Shell at `voice-inbox-shell-v72`.
Hardened further (P3 deep-recheck, shell v73 — t-311/D2): `classifyBlock` tries line-start dash
items BEFORE the ≥2-enumerator route — a literal `- ` at column 0 is unambiguous, while a
bold-label lead ending in `**` never matches the enumerator lookbehind; the old order found marks
starting at item 2 only and folded the label AND item 1 into `lead` with a literal `- ` left
inside it. The same dash-first order now applies in `plainParagraphText` (the list row's clamped
snippet, `lineDashSplit` mirroring `answerLineDashSplit`), and `turnSummaryText` reads
`plainAnswerSnippet` for `result_summary` — the same structural read as the answer card instead
of a raw whitespace fold that leaked `**` and `- ` markers into the recap line. Pinned by the
`t-311/D2` fixtures in `answer-shapes.test.ts` (classifier) and `structured-answer.test.ts`
(snippet, mutation-proven — the old order cannot produce the asserted output). Same pass also
closed the emitter-side contract gap: `task_complete.py --help` — the shape reference the
injection guidance names — now names the per-kind action target fields (`call`→`value`,
`link`→`url` http(s), `task`→optional `prompt`); an action missing its target field renders no
control, and the documented `{label, kind}`-only shape let a worker emit a call/link that
validated yet painted nothing (pinned by `test_complete_structured_help_names_per_kind_action_fields`).
The same collapsed-consumer sweep closed the last raw-fold: `maybeNotify`'s failed-state toast now
flattens `result_summary` through `plainAnswerSnippet` (never `firstSentence` — its `:`-clamp would
cut "quota exceeded: 429" down to "quota exceeded"); pinned structurally in
`comparison-renderer.test.ts`. Shell at `voice-inbox-shell-v74`.

### Interactive form-sets (2026-09-15, answer presentation P4)

`renderStructuredAnswer`/`structuredDetail` dispatch `type: "form-set"` to
`renderFormSet(data, task)`; a payload the normaliser (`formsetSteps`)
rejects falls back to `renderStructuredFallback` — a readable step list,
never a blank card. One step per screen inside the answer card: choice and
confirm tap their option and slide on ~200 ms (a `navSeq` generation guard
cancels a stale hop so a changed mind never double-advances); choice steps
also carry a typed escape lane; text and file steps take an explicit Next;
Back is always on screen and walks the DERIVED path — visited indexes
recomputed from the answers every render, never stored, so a
backward-pointing branch is terminal, a self-target ends the flow, an unknown
target falls back to declaration order, and changing an earlier answer prunes
its stale trail. Step shape accepts the SPEC's `prompt` OR the widget
schema's `title`, `type` defaults `choice`, confirm defaults Yes/No; `locked`
steps carry `answer`. Drafts: `vi.formset.<task_id>` →
`{answers, at, done, updatedAt}` (the `vi.saved`/`vi.form.` idiom: permissive
parse, fail-closed, 30-day lazy sweep); `at` is the view pointer, a stale or
off-path value clamps to the furthest reachable step; a done draft re-renders
the completion state. File answers live in `formSetFiles` (page memory) — a
restored filename is dropped and the step asks again. Submit modes:
`create-task` and `update-conversation` → `continuesTaskId`
then `refreshConversation().then(scrollFollowUpIntoView)` (until 2026-12-05 `create-task` rode
`feedbackAbout` as its own conversation — see § Action integration); `save-only` → the
done-marked draft IS the record (blocked outright when a file is staged —
a phantom filename submits nothing). `submit_early` adds a mid-flow Submit
early once any step is answered. `formsetAnswersText` writes the submission
as the operator would ("Title: answer" per VISITED step — skipped branches
never leak in). Server side, `task_complete.py --structured` validates the
whole step contract two-pass (ids `^[a-z0-9][a-z0-9-]{0,39}$` unique first,
then per-step shape: prompt-or-title, locked.answer, type allowlist, unique
option labels, preselected ∈ labels / free text on text steps only, branch
keys ∈ option labels or the locked answer, targets declared + non-self,
save-only forbids file steps) and the injection guidance names form-set
(`route_task.py` + `bridge-writer.ts`, byte-equal). Shell at
`voice-inbox-shell-v75`.

Recheck tightening (same day, three findings): the P1 fallback's step label
now reads `name → prompt → title` — a `title:`-spelled set that fails
normalisation still lists its steps (C2's both-spellings-bind rule reached
the safety net). The validator seeds a confirm-without-options step's labels
as Yes/No, so `preselected: "Yes"` validates and a `branch` key outside
Yes/No is rejected — before, the implicit option set went unchecked in both
directions. And a `save-only` done-draft strips file-step answers that have
no staged File — a name claiming a nonexistent attachment is the phantom the
mode exists to refuse, and an off-path file answer could otherwise persist
one.

Pass 2 added two more guards: the normaliser now requires the server's id
family `^[a-z0-9][a-z0-9-]{0,39}$` — a prototype-named id (`__proto__`)
records no answer (the `answers` setter ignores the write) and would
soft-lock the flow on a corrupt row. And a tap hop is guarded TWICE: `navSeq`
inside the render plus `formSetGenerations`, a per-task counter bumped by
every `renderFormSet` call — a teardown/rebuild (the same hazard
`audioPlayerState` exists for) kills a hop armed on the detached copy, which
otherwise fires `doSubmit` behind the rebuilt card's back. Pass 3 closed the
twin of that race: `submitFormset` reads the draft first, and a `done: true`
draft is the receipt — a rebuilt card restored from a pre-done draft can
still reach Submit, and re-sending files a duplicate task. Task modes report
`sent` (save-only `saved`) with no `createTask` call. Also in pass 3: the
branch map is `Object.create(null)` — `__proto__`/`constructor` are legal
option labels the validator accepts, and on a plain object the write is
swallowed while the read hits `Object.prototype` (truthy → the branch
silently falls through to declaration order, so a valid answer loses its
jump). The same pass: a `preselected` that names no option on a choice or
confirm step (a validator-bypassed payload) is dropped instead of applied —
a ghost answer the operator never made would otherwise light up in the
escape lane as if typed. The file step also gained a Remove control: the
save-only 'blocked' notice tells the operator to remove the attachment, and
the control has to exist for that instruction to be actionable — detaching
clears `formSetFiles`, the answer, and re-disables Next/Submit. Pass 7 caught
the restored-done line: a save-only record that never left the device now
says "saved on this device" on rebuild too, not "sent" — the done card reads
the mode, same as the submit path does.

### Device awareness: the surface hint (2026-09-16, answer presentation P6)

`createTask` in `public/app.js` reads `window.innerWidth <= 680 ? 'phone' : 'desktop'`
once per create and appends it to BOTH body shapes — `fd.append('surface', surface)` on
the multipart path and `payload.surface = surface` on the JSON path. None of the seven
call sites changed: the hint is a property of the app, not of any caller. `<= 680` is the
CSS phone breakpoint, not a second number; the plan's `< 680` disagreed with its own
`@media (max-width: 680px)` at exactly 680px.

`createTaskHandler` (`src/routes.ts`) reads the field from both shapes, allowlists
`phone|desktop` with `400 surface must be "phone" or "desktop"`, and passes it to the
ledger. An omitted hint stores NULL — never a `phone` default, which would have stamped
every non-PWA and every stale-shell task with a layout it never asked for and made the
NULL path unreachable. `publicTask` needed no edit: it is a spread-drop of two fields, so
the column reaches the client the moment it is on `TaskRow`; `routes.test.ts` asserts that
by reading `surface` back off `GET /tasks/:id`, so an allowlist rewrite of `publicTask`
fails there.

Schema **v13**: `surface TEXT`, nullable, appended at the tail of `tasks`.
`migrateAddV13Column` is the `table_info`-probe pattern of v7-v12 — idempotent, no
backfill, never demotes `user_version`. The v13 migration test builds a hand-made v12
file, asserts the column is absent first (the known-bad control), opens it, and pins the
seeded row's `surface` at NULL: an older answer must render exactly as before, which is
the regression that would otherwise change every historical answer silently. The same
bump exposed an inert check — `does not demote a newer user_version` seeded 13, which
`setUserVersion` now short-circuits on, so it was bumped to 14.

Rendering: `surfaceLayoutClass(task)` maps the hint to `cmp-phone`, `cmp-desktop` or
`''`, and `comparisonCards` APPENDS it to the existing count-modifier expression rather
than replacing it — `(cards.length >= 3 ? 'cmp-cards cmp-swipe' : 'cmp-cards') + …` — so
the P2 source pins keep matching and a task with no hint produces a byte-identical class
string. Everything that is not exactly `'phone'` or `'desktop'` contributes no class, so
the fail-open path and the historical path are one path.

The CSS override is **one-directional**, and that is the phase's real decision. The
source SPEC §6.2 said a phone-sourced answer reflows to the grid on desktop; the PLAN's
"Done when" said it renders phone-first at 1280px. Both-directions is self-refuting — if
CSS won at every width the class could never change a pixel — so the PLAN binds.
`styles.css` § device surface declares `.cmp-cards.cmp-desktop { display: grid }` and
re-declares the SAME two-class selector inside `@media (max-width: 680px)` as a flex
column: the specificities tie, so source order decides and the later media query wins.
There is deliberately no min-width rule taking the stack away from `cmp-phone` — a 390px
screen cannot show a 200px-minimum grid whatever asked for it, but a wide screen can show
a stack. Comparison only: P5 reserved `.cmp-` for exactly this, and `.lst-`/`.gde-`/
`.sum-` stay CSS-only.

Instrument honesty: node cannot compute a cascade, so `device-surface.test.ts` does not
claim to. It asserts the two mechanical properties that decide it — both selectors carry
exactly two classes, and the media-query copy is later in the file — plus the declarations
on each side; the known-bad states it discriminates are a bare `.cmp-cards` inside the
media query (loses the specificity tie) and the section placed above the P2 media query
(loses the order). The pixel proof is the 390px smoke test. Shell at
`voice-inbox-shell-v82`.

### Pattern renderers: listing, guide, summary (2026-09-15, answer presentation P5)

`renderStructuredAnswer`/`structuredDetail` dispatch `type: "listing"` to
`listingCards`/`renderListing`, `type: "guide"` to `guideSteps`/`renderGuide`
and `type: "summary"` to `summarySections`/`renderSummary` — every declared
type now has a dedicated view; the P1 `renderStructuredFallback` covers
unknown types only. A view that finds no usable item returns `{node: null}`
and the answer falls through to the markdown path, same as an empty
comparison. Item conventions: `item.summary` is the one-line gloss
(`item.description` the fallback, else the attribute pairs joined on one
line via `itemDetailLine`), `item.points` a bullet list (summary sections
and guide steps), `item.done` the guide's initial check state. The guide is
a checklist — "N of M done" + a `<progress>` bar repaint per toggle — whose
marks persist at `vi.guide.done` through `toggleNameInStore`, the P3
saved-item store generalized (`nameStore`/`nameStoreList`/`nameStoreHas`,
`isItemSaved`/`toggleSavedItem` kept as the vi.saved wrappers); the worker's
`done: true` marks seed a task with no stored list, and a seeded result is
kept even when empty so an unchecked default stays unchecked. Steps carry
the step number inside the check circle (the check icon swaps in on
`aria-checked`), and every pattern view returns `{text, node}` anchors so
the tiered card's chips land on the row, step or section they name. Layout:
`.lst-` rows, `.gde-` steps, `.sum-` section cards (two columns above
680px) — `.cmp-` stays comparison-only so P6's device classes never leak
onto these views; `.cmp-actions`/`.cmp-act`/`.cmp-lead`/`.cmp-attrs` are the
shared pieces. The server validator shape-checks `summary`/`description`
(string), `points` (non-empty-string array) and `done` (boolean) when
present — permissive, unknown fields still pass — and the injection
guidance names all five types. Shell at `voice-inbox-shell-v79` (v77 = the
P5 recheck pass-1 repaint fix: a toggled guide check repaints every step's
state from the store — a repeated step name no longer leaves its twin
stale — and the head counts painted steps, not distinct names; v78 = the
pass-2 fix: guide bullets render through `renderLines` like summary
points, so a URL inside a step stays a link; v79 = the pass-3 fix:
`itemLeadLine` (prose-only) feeds the summary card's detail line so
attributes no longer print twice when the section also draws the dl).

### Two uncapped versions (2026-09-13, vi-6ff65d97f391)

Schema v8 adds nullable `tasks.result_short` — a worker-written standalone short
summary written by `task_complete.py --short`, NEVER clamped or trimmed anywhere in the
pipeline; the injection twins teach it (`--short "<one or two plain sentences>"`, funded
by compressing existing template sentences inside the pre-verified steer budget — stress
render 3942 ≤ `ROUTE_TEXT_MAX` 3950). `tieredAnswerNodes` prefers the stored short
(marker-stripped) and falls back to the uncapped `answerLead` for pre-v8 rows (NULL);
the 240-char cap + ellipsis path is DELETED — fragments are added whole or not at all,
and the sentence window is unbounded so a long first sentence splits at its true end.
Verified at phone width (390x844): a stored 298-char short renders byte-exact, and the
fallback lead exceeds the old 240 cap with no ellipsis. Shell at `voice-inbox-shell-v48`
(v47 was taken by attachments).

### Flat-prose presentation guard (2026-09-23, vi-4399b3419c50)

The operator's second "the card printed as a wall of text" complaint was NOT the
renderer: the stored `result_summary` itself was one unbroken 524-character line — the
closing worker typed flat prose despite the rich-formatting instruction, and
`renderAnswerNodes` cannot invent structure the text lacks (a real-Chrome render of a
rich sample confirms the conversion layer: headings demote to bold leads, `**bold**`,
dash lists, pipe tables, code fences + copy button, bare links all survive; escaping is
exactly single). The mechanism, therefore, sits at the WRITE boundary: `task_complete.py`
now refuses a summary over 300 characters carrying none of blank-line paragraphing, a
line-start heading/bullet/table line, `**bold**`, or two line-start numbered items —
`flat_prose_refusal()`, the same shape rule as `migrate_answer_format.py`'s
`needs_migration` (the 2026-09-09 answer-format standard), wired into BOTH the
completion mode (`parser.error` beside the receipt guard, pre-ledger, exit 2) and
`--create` (`fail()` before the ledger opens; `--long`/`--long-file` both covered).
Refusing at close keeps the worker present to reformat — the one moment a fix is cheap.
Short answers never fire; one dash bullet or one heading line is enough to pass (they
promote alone in the renderer), but a lone `1)` line does not (the renderer needs ≥2
digit marks — SINGLE_NUMBERED_ALONE). Tests: `test_flat_prose_guard_*` +
`test_complete_refuses_long_flat_prose_then_accepts_rich` (test_worker_scripts.py),
`test_create_refuses_long_flat_prose_answer_body` (test_task_complete_create.py), and
the rich-sample classification + no-entity-escape block in answer-shapes.test.ts.

### Plain-words short + rich markdown answers (2026-09-13, vi-ecbf5d33801a)

The operator refined the two-version contract by voice: the short is NOT a one-or-two-
sentence summary — it is however many simple sentences it takes to actually explain the
answer to an average non-technical user, in the product's own terms (still never capped,
still never a truncated start); and both versions actively use rich markup — the
injection's old "no markdown" sentence became a "format richly" sentence teaching the
card's vocabulary (### headings, **bold**, - or 1) lists, pipe tables with a |---| row,
code fences, [text](url) or bare links). The renderer caught up: markdown links render
as real `a` elements (http(s) only — `javascript:` and other schemes stay literal text,
pinned by the ADVERSARIAL corpus), inline `` `code` `` renders as a code node, table
cells parse inline markdown, and links nest inside **bold**. `stripAnswerMarkers` and
app.js's `stripInlineMarkers` both unwrap `[text](url)` so leads/chips/snippets stay
plain text. Steer budget re-measured: stress render 3917 ≤ 3950. Verified at phone
width via the extended harness (table/link/code facts, multi-sentence plain-words short,
scheme gate). SPEC: `plans/2026-09-13-inshort-plain-words-rich-html-SPEC.md`.

### Answer components and copyability (2026-09-11)

`public/answer-shapes.js` is the pure shape layer for `result_summary` (no DOM, no
storage; loaded by index.html before app.js): `splitAnswerBlocks` extracts fenced code
blocks first, then blank-line paragraphs; `classifyBlock` maps each paragraph to
`label-value | table | heading | list | prose` (the list rule mirrors app.js's untouched
`findEnumerators` plus a line-start dash-bullet case — the copy is pinned byte-exactly
by `src/tests/answer-shapes.test.ts`, third copy of the rule beside
`migrate_answer_format.py`); `looksStructured` flags prose that still looks structured;
`shapeFingerprint` is its structural signature. app.js's `ANSWER_COMPONENTS` registry
renders those kinds with a recursion depth cap of 2. `renderProseBlock` calls
`noteUnhandledShape`, which records structured-but-unhandled shapes in localStorage key
`vi.answer-shapes` (fingerprint → count/lastSeen/200-char example, 50 entries max) and
`console.info`s each new fingerprint once — detection is automatic, promotion into a
registry component is a human/agent decision (read the key, diff against the registry,
add a matcher + renderer). Every answer turn with a `result_summary` carries a Copy
button (raw `result_summary` string, byte parity with Telegram; async Clipboard API +
execCommand fallback); each code block carries its own. `answer-shapes.js` is a shell
asset: it goes in `SHELL_ASSETS`, and `voice-inbox-shell-v*` bumps whenever ANY shell
file changes — without the bump the installed TWA never fetches the new shell.

`scripts/migrate_answer_format.py` (2026-09-10) is the one-time backfill for
`result_summary` rows written before the formatting instruction landed:
`needs_migration()` finds flat/bold/heading legacy text, an external LLM command
reformats it, and an equivalence gate (`same_content()`, whitespace/`**`/`#`-insensitive)
plus a shape gate reject anything that changed a word, dropped a sentence, or left the
text still flat, before `--apply` (never the default) snapshots the ledger and updates
only the accepted rows.

## Attention + push

### Browser notifications mechanics (2026-09-11, vi-08b2360d27b3)

`maybeNotify()` rides the 4 s poll inside `refreshConversations()` BEFORE the signature
early-return, diffs `notifSeen` per conversation, fires only while `document.hidden` +
permission granted, on needs-you / `done` / `failed` transitions (tag `pa-<id>`, first
scan seeds only, never throws into the poll loop). The enable button in
`signOutBlock()` shows only at permission `default` and removes itself. `sw.js` gained
`notificationclick` (focus or open the app); ANY shell change bumps
`voice-inbox-shell-v*`. The code-driven channel (`pa ping`: Windows toast + private-chat
mirror, called by `task_complete.py` / `task_input.py`) is RETIRED to opt-in — no-ops
unless `PA_ATTENTION_ENABLED=1` (`PA_NOTIFY_DISABLED=1` stays the kill switch); the
spawn reports `disabled` honestly and never fails the ledger outcome. Gotcha:
`notifSeen` is a const Map kept fresh by clear-and-refill — do not reassign it.

### Web Push subscriptions + VAPID key vending (WP2, 2026-09-11)

`src/web-push-store.ts` owns `~/.pa/voice-inbox/push-subscriptions.json` and
`~/.pa/voice-inbox/vapid.json` on THIS side — `getSubscriptions`/`saveSubscription`/
`removeSubscription`/`pruneSubscriptions`/`getOrCreateVapidPublicKey`, each taking an
optional trailing `storageDir` test seam (mirrors `pa/src/lib/web-push.ts`'s own seam).
It does NOT duplicate the RFC 8291/8292 encrypt+dispatch engine — that stays in
`pa/src/lib/web-push.ts` (WP1), which is the only writer of actual push deliveries.
BOTH files are read/written by both processes; `getOrCreateVapidPublicKey` reproduces
`getOrCreateVapidKeys`'s exact algorithm (verified by round-trip: either side generating
first, the other reads the same public key back byte-for-byte) — do not change the JSON
shape here without changing it there in lockstep.

Routes (`src/routes.ts`, all under the same Bearer-auth gate as `/me`/`/topics`):
`GET /api/v1/push/vapid-public-key`, `POST /api/v1/push/subscribe`,
`POST /api/v1/push/unsubscribe`, `POST /api/v1/push/test`. `/test` shells out to the
compiled `pa/dist/bin/pa.js ping --payload-file <tmp> --no-toast --no-ping` (never
throws — spawn/timeout/parse failures all resolve `sent:0`) rather than re-implementing
encryption here. Gotcha: `pa ping`'s toast/telegram-mirror legs are opt-in-disabled by
default, but its webPush leg is NOT gated by that same switch — `/api/push/test` relies
on exactly this asymmetry (the two flags it passes silence only the other two legs).

`RouteDeps.pushStorageDir?` lets tests point subscription/VAPID storage at a temp dir
instead of the real `~/.pa/voice-inbox`; `server.ts` wires it to `voiceInboxDir()` (the
same default `web-push-store.ts`'s own functions fall back to when the field is
omitted).

## Audio

### Playback route + player (2026-09-11)

`GET /api/v1/tasks/:id/audio` (same Bearer-auth gate, tenant-scoped via `getTask`,
under `src/routes.ts`) streams the original recording for a voice task — available the
moment the upload lands (state `transcribing`) and unchanged once transcription
completes, since the file is written synchronously in `createTaskHandler` before the
task ever queues. 404 for a text task or a voice task whose file never landed (the
AI-223 too-short floor and the storage-failure path both leave none). The extension
varies by upload, so `findAudioFile` reads the task's `files/<task_id>/` directory
rather than assuming `.webm`. `ApiResponse.file` (`{path, contentType}`) is a third
response shape `server.ts` recognizes beside `body`/`html` — `sendFile` streams it
directly, no Range support: `public/app.js`'s player fetches the whole body with its
bearer header (an `<audio src>` attribute cannot carry one), then plays a `blob:` URL,
so native scrubbing needs no further round-trip. Shell bumped to v20.

### Playback failure handling (2026-09-12, vi-dd79dee2dae1)

A real operator recording confirmed via ffprobe that Chrome's MediaRecorder writes webm
with no duration in the container header (`Duration: N/A`) — the file itself carries
real, non-silent audio, but the `<audio>` element that replaces the button on tap
reported `duration === Infinity`/`NaN` and needed a seek-to-end-then-back to compute
the real duration before scrubbing/autoplay behave. The original handler also had no
`error` listener: any decode/stream failure left a dead, controls-less element in place
of the button with no way to retry. `audioPlayer()` (`public/app.js`) does the duration
fix-up on `loadedmetadata`, calls `.play()` explicitly (swallowing autoplay-policy
rejections — native controls stay visible for a manual tap), and on the element's
`error` event restores the original button plus a notice so a failure is always
recoverable. Shell bumped to v26.

### CSP root cause of the errors themselves (2026-09-12, vi-b65386204dfa)

The fix above made failures recoverable but didn't stop them — EVERY recording still
hit the `error` listener, `MediaError.code === 4` ("Media load rejected by URL safety
check"). `public/index.html`'s CSP was `default-src 'self'` with no `media-src`, and
per the CSP spec `'self'` does NOT match `blob:` URLs even when the blob was created
same-origin — `fetchAudioUrl()`'s whole design is a `blob:` URL (the `<audio src>`
attribute can't carry the bearer header the API needs), so the browser blocked every
playback at the CSP layer before it ever reached the decoder; ffprobe on the on-disk
files and a byte-diff of the API response both confirmed the audio itself was always
fine. Fixed by adding `media-src 'self' blob:` to the CSP meta tag. Verified with
headless Chrome via the DevTools protocol (fetch the real audio route with a minted
test session, assign the blob to an `<audio>` element, read `.error`): a fresh profile
against the old CSP reproduced `AUDIO_ERROR:4` with the exact `Log.entryAdded`
CSP-violation text, a fresh profile against the fixed CSP loaded the same file clean —
the "check must be able to fail" bar, not just a post-fix sanity check. Shell bumped
again (index.html is a shell asset).

## Capture reliability + restored quality (2026-09-13, vi-9c17b02e9171)

`public/app.js`'s capture path follows one rule: a recording runs until the operator
stops it, and what was captured is never silently discarded. Three mechanisms enforce
it. (1) The bitrate is deliberately UNPINNED (`new MediaRecorder(stream)` — browser
default, ~120 kbps measured; the 32 kbps pin from vi-ed1d56beebe1 was rejected as
quality loss); recordings of any size send (caps are opt-in since vi-39ab14f84f14), and
the time-or-size nudge (`RECORDING_NUDGE_MS` = 25 min, `RECORDING_NUDGE_BYTES` = 20 MB
— 20 MB lands near 29 min at the default bitrate) is a plain send-it reminder, not a
limit. (2) `visibilitychange → hidden` no longer stops/discards a recording — only
read-aloud, polling and SSE pause. (3) All teardown funnels through `finalizeCapture()`
(exactly-once via `cap.done`), driven by the recorder's own `stop`/`error` listeners
and audio-track `ended` — registered in `startCapture`, replacing the old
`recorder.onstop`-inside-stopCapture assignment, which was the root cause of total
capture loss on an OS-initiated stop (recorder.stop() then threw InvalidStateError and
the blob was never assembled). `stopCapture(discard)` is only the operator entry: it
marks `userStop`/`discarded`, then stops the recorder. A system stop sends the partial
with an honest "interrupted after m:ss" notice. `keepScreenAwake` holds a screen wake
lock during recording (silent no-op if unsupported or denied) — screen auto-lock was
the most common mid-speech cutoff trigger, and the lock is re-requested on visible if a
capture is still live. Shell at `voice-inbox-shell-v46`.

## Send durability (2026-09-22, WP-4)

A failed send never destroys the draft. The TEXT path (`openTextSheet`) closes
its sheet only after `createTask` resolves — a failure keeps the sheet open
with the draft intact, disables Send for the flight duration, and pins a
notice; a 401 gets "Session expired — sign in again, then tap Send. Your draft
is still here." (the login overlay already explains the session half). The
VOICE path (`submitCapturedTask`, covers recordings + voice feedback) can't
keep a sheet open — the recording is already finalized — so a failed send
stashes `{conv, blob, feedback, files}` in `state.failedSend` and shows a
persistent `.send-failed` bar appended to `document.body` (survives view
swaps, including the login view a 401 produces): **Retry** re-runs
`submitCapturedTask` with the same payload, **Discard** drops it for real. A
successful send clears `failedSend` and hides the bar.

## Work-log step details + step snapshots (2026-09-22, WP-5/WP-6)

The work log reads like the work felt. `task.input_needed` /
`task.input_received` events fold their ask in as indented card rows — a
compact ask card (kind chip in plain words — *asks for a code* / *asks you to
choose* / *asks a question* / *needs a private answer* — plus the prompt
clamped to two lines with a show-more toggle, and option chips on choice
asks) and an answer card (`You answered` with a quote for text/choice/
confirm answers, `You answered (kept private)` for secret/oauth/file/form)
instead of a bare "Input needed" line, and events with a snapshot carry a
small screenshot of what was on screen at that step (`.work-snap` thumbnails,
fetched with the session token). Operator live-input echoes still render as
lines but no longer inflate the "N updates" count.

Snapshots exist because the live frame store keeps only the newest frame.
`startStepSnapshots` (wired in `server.ts`) watches the ledger and writes the
current frame to `files/<task_id>/snaps/snap-<event_id>.jpg` on ask-created,
answer-received, and progress events carrying a step or live_input — 20 per
task, oldest pruned, frames older than 90 s skipped (a stale frame is not "the
screen at that step"). `GET /tasks/:id/snaps/:eventId` serves them
(session auth; digits-only ids). Detail payloads gain `snap_event_ids` and
per-request `answer_text` — displayable answers render (≤ 4 KB for
text/choice/confirm), everything else masks to the literal `answered`; none of
it reaches the public share view.

A conversation's chip/state now derives from its member tasks, not the newest
one. Any live member (working or waiting on you) keeps the thread live — "needs
you" beats "working" — and a cancelled or finished newest sibling can never
paint a still-running thread cancelled/done (the vi-45aa7cf610c5 defect: a
cancelled join hid two live members). Each member's own cancelled/failed state
still shows on its own line items.

Dead threads carry no instruction (WP-7). Cancelling or failing the last live
member clears the stored "next step" the session left behind — the exact
residue that kept 'Scan the QR…' reading Needs You ~40 minutes after
vi-45aa7cf610c5 was killed — and the summary suppresses a stored next step on
any thread with nothing live, no pending ask and a dead newest member. A
finished member's next step is exempt: that is the ask the thread still owes.

Needs You decays to Waiting (WP-8). A pending ask, a parked waiting-for-you
member, or a stored next step older than a day (`needs_you_stale_ms`, default
24 h) reads Waiting — dimmed, sorted below live work and ready answers but
still above finished threads — instead of every parked row shouting Needs You
(the "rows all Needs You, most idle for days" rejection). A member parked that
long also stops holding the thread live, so an unseen answer behind it reads
Ready. Rows tighten to title + chip + one summary line + ages; the updated
chip drops when it duplicates created; a stale next step never renders as an
instruction in the row (a real pending ask shows "Needs your answer"; the
detail view keeps the stored "Next: …" line).

## Live updates (SSE, 2026-09-11, vi-6b1014ea197b) — mechanics

`GET /api/v1/stream` (Bearer via `?token=`, `EventSource` cannot set headers) is a
single one-way push channel, handled directly in `server.ts` before the request ever
reaches `routes.ts` (that router returns a resolved `Promise<ApiResponse>` and cannot
express "hold this connection open"). `src/event-stream.ts` owns two watchers, both
feeding the same `EventHub.broadcast(event)`: `startChangeWatcher` polls `PRAGMA
data_version` on its own dedicated ledger connection (a connection never sees its own
writes as a version bump, and the ledger is also written by out-of-process Python
worker scripts, so only a second, otherwise-idle connection sees every commit from
every source) and fires `changed`; `startShellWatcher` polls `public/sw.js`'s mtime and
fires `reload`. `changed` re-triggers `pollTick()` (near-instant refresh, same
de-duped re-render as the poll); `reload` calls `updateAndReload()`, which asks the
current service-worker registration to `update()`, reloads the tab on
`controllerchange` (or after a 3 s fallback if there was nothing new to install).
`startShellWatcher` is deliberately independent of the server process restarting: a
`public/`-only deploy never touches `dist/.build-stamp` (build.mjs only compiles
`src/*.ts`), so it never trips the watchdog's stale-build restart — server-process
freshness is the separate Task Scheduler watchdog on `dist/.build-stamp` vs
`server.lock` (`docs/voice-inbox-server-lifecycle.md`); do not duplicate that logic.

## Thread lifecycle list (2026-09-17, schema v14) — mechanics

The list is one Recent view (`GET /conversations?view=recent`) in two header-free bands
split by a gap: live (Needs You, Recorded/Transcribing/Routed, Failed, Running, Ready,
Waiting), then history (Viewed, Concluded, Cancelled). A Recent | Older conversations switch
heads the list and the archive. The server sends each row's `status`, `status_rank` and `band`
already sorted; the PWA maps the token through `THREAD_STATUS_TEXT` to a word and through
`statusToneClass` to one of four tones.

The tones are attention (Needs You, Ready: accent ink), problem (Failed: full ink, weight
600 and a steady `--ring` inset ring on the row, because the theme has one accent hue),
neutral (in progress: dim) and muted (Waiting and history: faint — a parked ask
reads quieter than a live one). Ready keeps the `.row-ready` accent
ring and pulse. Rows keep the two compact age chips (plus-circle = created, clock = last
updated), and `listSignature` keeps its one-minute bucket and adds `status`, `band` and
`failed_unresolved`, so a clock-only move (Viewed → Concluded) re-renders on the 4 s poll.

The server records the view time, so the per-device read marks are gone.
`postConversationViewed` posts once per answer (key `<conversation_id>|<answer_landed_at>`)
when an open conversation's answer is unviewed and the page is visible.
`uploadLegacyReadMarks` posts each old `vi.read` mark whose answer is still unviewed, with
the mark's own open time, then removes the store; a network failure keeps it for the next
load.

Rows never reshuffle under the finger: a poll re-render waits while a touch, wheel or scroll
happened within `LIST_IDLE_MS` (2.5 s) and the list is scrolled away from the top, and
`flushHeldListRender` applies it on idle or at the top. Retry, Cancel and Select re-render at
once. Failed rows carry Retry and Cancel; two or more add a bar with Retry all, Cancel all and
Select (checkboxes, then Retry selected, Cancel selected and Done).

Cancel always confirms in a sheet, because a Failed thread can also hold running work. The
"Not placed yet · N" row, the Finished pile and the All-conversations pill are gone, and no
list control opens the triage view any more (the view itself remains).
`read-state.test.ts` slice-executes the real functions.

**Waiting-band cleanup + Acknowledge (2026-09-23).** A stored `next_action` only counts
as a needs-you signal when `isNextActionSuppressed` (`ledger.ts`) allows it: the
none-leading family ("None.", "Nothing outstanding.") normalizes to NULL on write and
suppresses on read, and the agent-ask family ("say go to push", "review the diff",
"run the commit skill") suppresses on read while storing verbatim — the record stays
honest inside the answer body, the worker briefing and the share. `Nothing urgent —
<real action>` keeps its chip deliberately. The row sheet's Acknowledge affordance
posts `POST /conversations/:id/acknowledge`, which clears the stored action and stamps
the view time (`{ok, changed, viewed_at}` — `changed` is "something material flipped",
re-stamps are `changed:false`); pending asks and task states never move, so a thread
whose chip is a live question keeps it.

## Sticky queue headers (2026-09-12, vi-39dd908f1ffd) — story

`app.js` re-renders the topbar inside a wrapper div (`#list-topbar-slot`) with no CSS
sizing of its own, which made it `.topbar`'s sticky containing block with zero spare
height — `position: sticky` had nowhere to hold it. Fixed with
`#list-topbar-slot { display: contents; }`, which removes the wrapper's own box so
`.topbar`'s containing block becomes the real page-height ancestor.

Gap found on the operator's "still broken after refresh" follow-up: the fix itself was
correct and live on the server the whole time (byte-identical, verified via direct
`curl` against the running instance), but the fix's own commit never bumped
`voice-inbox-shell-v*` per the shell-asset rule, and the original verification rendered
the raw DOM/CSS in headless Chrome rather than going through the actual PWA delivery
path (the service-worker's cache-first shell). Any browser/TWA that already had the old
service worker installed kept serving its cached pre-fix files — a plain refresh can't
dislodge a cache-first SW that never saw a reason to update. Lesson: verifying a
shell-file fix requires bumping `voice-inbox-shell-v*` and confirming the fix survives
the SW cache path, not just confirming the DOM/CSS renders right.

## Back-to-back voice notes (2026-09-12, vi-6cb5faaf1b74) — story

Two voice notes recorded 14 seconds apart, both about the same task, spawned two
unlinked conversations. Root cause: `listOpenConversations` built the routing worker's
"Open conversations" menu from each candidate's ROOT task's `request_text` — for a
voice task still mid-transcription that's the literal `VOICE_TRANSCRIBING_PLACEHOLDER`
(`"(voice recording)"`), not real content, and transcription (Groq/OpenAI/Deepgram)
routinely takes 1-4+ minutes, so the very-recent sibling most likely to be a
continuation is exactly the one most likely to still be mid-transcription when the
second note's routing entry is built. The menu gave the model a snippet
indistinguishable from no information, so it never emitted `--continues`, made an
independent routing call, and (compounding it) the deterministic fallback
(`pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts`) then raced in and re-routed the
same task to its generic default 5 seconds after the model's own (already-independent)
route — `route_task.py`'s state gate allows re-routing FROM `routed` (needed for the
legitimate stale-routed replay), so nothing stopped the fallback from clobbering a
route a live worker had just made. Fixed both ends: honest transcribing label + recency
suffix, and the fallback's `handleReceived` re-reads the task's live state
(`isStillReceived`) immediately before calling `route_task.py`. Neither fix changes the
wire format of `conversationsSegment`'s own instruction sentence (bridge-writer.ts) —
only the snippet CONTENT `listOpenConversations` feeds into it.

## System status view (2026-09-12/13) — story

`GET /api/v1/system/status` (Bearer-gated, NOT tenant-scoped — the data is global)
serves live thread/queue/worker/CPU/mem/disk stats for the PWA's "System status" view
(`state.view === 'system'`, the gauge icon next to sign-out, 3s poll while visible).
Spec: `plans/2026-09-12-system-status-view-SPEC.md`. All reads of `~/.pa/
topic-threads`, worker pids, `blackboard.json` and psutil-derived system numbers are
owned by `scripts/system_status.py` — a one-shot script printing one JSON line (ported
from the retired dashboard's `server.py`; reusing its proven psutil logic beats
re-implementing Windows disk/process reads in Node). `src/system-status.ts` spawns it
with stale-while-revalidate semantics: the 2026-09-13 recurrence of vi-2d9444e29d52
showed the collector takes 10-25s on a degraded machine (the ~33k-file pa-dir walk
alone measured 11.5s) and the original 8s spawn timeout 500'd every poll whose
dir-size cache had lapsed; the first re-fix's 30s cold timeout still 500'd an
idle-then-first-click the same day (cold collections measured 13-35s). Final shape:
CACHE_TTL_MS 10s fresh, MAX_STALE_MS 10min hard floor, refresh in the background
deduped onto ONE in-flight spawn, TIMEOUT_MS 60s cold, and a keep-warm interval
(KEEP_WARM_INTERVAL_MS 30s, armed on the first request, `.unref()`ed so it never holds
the process open, cleared by `__resetSystemStatusForTests`) so clicks are always served
from a ≤30s-old snapshot. Any new module-level timer in this module must follow the
same reset/seam pattern or test runs leak it. `system_status.py`'s dir-size walk
refreshes every 300s (was 60s). Serving semantics pinned by
`src/tests/system-status.test.ts` (injected runner + clock). The earlier standalone
`projects/system-dashboard/` (python http.server, port 8942) is RETIRED — archived at
`projects/system-dashboard.retired-2026-09-12/` for reference only; do not run it or
fork a second copy.

Dashboard staleness fix (2026-09-26, vi-7642f9baae03): the view never showed the age of
the served snapshot, so a 9-minute-stale number looked identical to a fresh one, and its
poll loop (`systemPollTimer`) was never wired into the app's shared `applyVisibility()`
pause/resume-on-visibilitychange handling that every other screen uses. `renderSystemBody`
now shows a `time-chip` (the same component conversation rows use) next to "Threads" with
the snapshot's age, derived from the existing `generated_at` field; `applyVisibility` now
stops/restarts `systemPollTimer` for `state.view === 'system'` the same way it already does
for `'list'`/`'triage'`, via new `startSystemPolling()`/`stopSystemPolling()` helpers.
Gotcha: `generated_at` is Python `time.time()` — epoch SECONDS, not milliseconds — so the
frontend multiplies by 1000 before building a `Date`. Backend caching semantics
(`src/system-status.ts`, `scripts/system_status.py`) are untouched.

## One mic glyph (2026-09-13) — story

The app has ONE mic mark — the `micMark` that prefixes every spoken turn — reused
everywhere a microphone is meant, never a second design. It sits beside the title in
`topBar()` (16px) and the login screen's "Voice Inbox" title (24px) as a `.brand`
inline-flex row in `public/styles.css` (`min-width: 0` keeps the topbar title's
ellipsis working inside it), and — the operator's actual request, corrected same day
after the lockup misread — it faces the bottom-bar record control (`micButton()`, 24px
inside the accent ring) on BOTH footers: the list/triage page and the
conversation-detail page. The solid `.mic-core` dot it replaced is deleted, which
sharpens the recording sheet's contrast: ring + glyph = idle, solid halo = recording.
The caption that used to spell out what the app does is gone; the glyph carries that
meaning now. Shell: v37 lockup, v41 record control (v41, not v40 — the
concurrently-built feedback-longpress feature's still-uncommitted bump took v40; the
record-control bump rides above it per the riding convention as v39).

## Task attachments (2026-09-13, vi-09a8fa82b5f0) — UTF-8 verification

The typed-text path is byte-exact end to end for non-ASCII (verified 2026-09-13 by
repro through the compiled handler): textarea → `JSON.stringify`/`FormData` (browsers
serialize strings as UTF-8 only) → relay byte-passthrough → `readBody` Buffer-concat →
a single `toString('utf8')` (JSON parse and multipart `text` part each decode once,
whole-buffer) → better-sqlite3. A lone U+FFFD in stored `request_text` therefore means
the string arrived pre-mangled from the client (keyboard/IME/paste artifact) — not a
server decode bug; em-dash, en-dash and ✓ all store byte-exact on both create paths.
The PWA's paperclip staging lives in all three sheets + both footers, with a per-turn
chip row (bearer fetch → blob → image overlay or download).

## Depth history + KB + share (2026-09-13/14, vi-19787afc4b2e; archive+search 2026-09-15, v69) — mechanics

Archive + search (2026-09-15, v69; the list itself is § Thread lifecycle list since
2026-09-17): the archive view (`state.view='archive'`, titled "Older conversations"): pages the WHOLE tenant from
offset 0 (`ARCHIVE_PAGE_SIZE=20`, no `startBase`) via
`GET /conversations?limit=&offset=`; server-side `?q=` search (AND across
whitespace terms, LIKE-OR across `request_text`/`transcript`/`result_summary`/`title`/
`recap`, ESCAPE `'!'`); `total` is the filtered count when `q` is set. Server
side: `countConversations(db, tenant, q?)` and
`listConversationsPage(db, tenant, {limit, offset, q})` gain the filter;
`conversationsListHandler` validates `q` (trim; empty → unfiltered; >200 →
400) and routes through the paged path when `q` is present (even at offset
0). KB view and share unchanged.

Earlier (vi-19787afc4b2e): Done block capped `DONE_BLOCK_CAP` (10) with
`Show more` (`DONE_BLOCK_STEP` 10); older view paged `OLDER_PAGE_SIZE` (20)
from `startBase` = payload length (the "only 2 items" bug — now fixed by
paging from offset 0). Server: `countConversations` + `listConversationsPage`
(SQL paging, `updated_at DESC, conversation_id DESC`). KB: book icon in
`topNavActions`; `kbSectionNodes` groups bullets into `ul`; collapsible
recap-idiom cards (`kbCardOpen` Set). Share: `openShareSheet` in feedback-sheet
idiom; mint → active flow.

Conversation footer (2026-09-15, v69): extras cluster collapsed to
`stopControl` (running only) + `moreActionsButton` (`⋯`); attach
media/files, thread link, share live in `openConversationActionsSheet`
(`.menu-row` entries); stop confirm is `openStopConfirmSheet` (a `.sheet`,
not an inline `.act-row` swap). `.footer-compact-row` has no `flex-wrap`
(wrap was the overlap mechanism under the absolute mic).

## Notification badge + dedupe (2026-09-17, v89) — mechanics

Operator report: mobile notifications carried the Chrome badge, and repeated
notifications were flagged as spam. Three changes:

- `badge` now points at `icons/badge-96.png` (new): the mic glyph extracted
  monochrome/alpha-only from `icon-192.png`. Android renders `badge`
  alpha-only; the colour launcher icon painted as a solid block and Chrome's
  own badge showed instead. Set in `sw.js` (push handler default +
  `SHELL_ASSETS`), `app.js` `showNotif`, and the pa dispatcher copy
  `pa/src/lib/web-push.ts`.
- `renotify: false` on both `showNotification` callers: same-tag pushes
  replace the one `pa-attention` notification without re-sounding.
- The push handler skips `showNotification` while any window client on this
  origin is `visible` — the row update already reaches the operator live,
  and an OS notification over the open app reads as spam.
- Page-side OS notifications are skipped once `pushSubscribed` is true
  (set by `subscribeWebPush` on an existing or freshly-registered
  subscription): the server already pushes on task completion/input, so
  `maybeNotify`'s in-app copy under a different tag made every event a
  doubled notification — the spam signal. In-app notifications remain the
  fallback only when no subscription exists.

Archive view cleanup (same bump): the `.summary` title block repeating
"Older conversations" under the backbar title and the active switch button
is gone; `Load more` no longer `scrollIntoView()`s the rows container back
to the viewport top on each page.

## Message-level + in-conversation feedback (2026-09-16, v85) — mechanics

Extends the 2026-09-13 long-press feature: the backend (`feedback_about` task id →
task-level framing + target-conversation briefing in `route_task.py`) was already
level-agnostic; this wave adds the visible controls. `messageFeedbackButton(task,
conv, variant)` renders a `flagIcon` per turn — bare `.turn-fb` (36px quiet flag)
inline at the end of every `.turn-said` row and absolute top-right on collapsed
`.recap-item`s (a sibling of the header button — `<button>` inside `<button>` is
invalid); `'chip'` gives the 44px `linkish icon-btn` beside Copy in the answer's
act-row. The flag's `pointerdown` is stopPropagation'd so a press can't also arm
the row's long-press timer; `contextmenu` still bubbles so right-click opens the
same sheet. An expanded recap item hides its header flag via
`.recap-item:has(> .recap-item-body:not([hidden])) > .turn-fb` — the body's
turn-said flag takes over. Thread-level inside the conversation lives as the
"Give feedback" `.menu-row` in `openConversationActionsSheet` (footer stays at its
two-control cap). All per-turn calls open `openFeedbackSheet({ about: task.task_id,
title: turnText(task) })` — the sheet's secondary pill names the message's own
first words, identifying the target directly; the long-press call sites were moved
to the same title so gesture and button show identical "about" text.

v86 unifies the mark: the list row's feedback affordance was the `⋯` text glyph
while every other surface drew the flag; the row's `ellipsis` button now renders
the same `flagIcon(18, 'currentColor')` (`.row-feedback-btn` gains inline-flex
centering for the svg, keeping its 36px/0.55-opacity quiet recipe) so the
feedback symbol is uniform across list and conversation surfaces.
`SHELL_VERSION`/`SHELL_CACHE` are pinned together at v86.

## Light and dark theme (2026-09-16) — mechanics

The app follows the device's light or dark setting through `prefers-color-scheme` alone;
there is no in-app toggle. `public/styles.css` declares every colour as a token in two
blocks: the dark scheme is the `:root` default and the light scheme overrides it inside
one `@media (prefers-color-scheme: light)` block. Both blocks declare the same 19 names;
`--pad` and other non-colour tokens live in the dark block only. A future manual toggle
would wrap the light block in one extra selector and move nothing else.

Roles follow the pair model shared by Material 3, Radix and Primer. `--ground`,
`--raised` and `--raised-hover` are surfaces; `--ink`, `--dim` and `--faint` are text.
`--ring` marks control borders at 3:1, while `--hairline` is a decorative separator.
`--accent` is the solid gold fill that carries text, with `--on-accent` dark in both
schemes because a bright gold needs dark text. `--accent-ink` is gold used as text,
stroke, border, ring or small indicator, with `--on-accent-ink` for a glyph on it. The
`--accent-tint*` ladder holds translucent containers, and `--scrim` plus
`--scrim-alpha` hold the modal wash. Choose by property: a rule painting `color`,
`border`, `outline`, `stroke` or an indicator uses `--accent-ink`; a text-bearing
fill uses `--accent`.

Nothing outside the two token blocks names a colour. Icons are drawn with
`stroke="currentColor"` and take a `tone-accent`, `tone-dim` or `tone-faint` class, so
an OS flip repaints icons already on screen. The section-chip scroll flash is the
`.chip-flash` class, and that rule must stay last in the file: it beats the
equal-specificity `.cmp-card` and `.sum-card` backgrounds only on source order. The
raw-html frame already follows the device through its own `color-scheme: light dark`
base style, and the worker injection text says "Never hard-code colours in HTML."

`index.html` and `share.html` carry `color-scheme` `dark light` plus one `theme-color`
meta per scheme, each equal to that scheme's `--ground`. The manifest holds one scheme, so
it keeps the dark ground and the installed app's splash stays dark under a light phone
setting. The auth-callback pages carry `color-scheme` `light dark` so they follow the
device with browser defaults.

Checks. `theme-tokens.test.ts` covers literals, the token set, contrast floors in both
schemes, the metas and the header. `theme-icons.test.ts` covers icon call sites, resolved
colours in scripts, tone classes and the chip flash. Each detector has an inline known-bad
fixture, and `THEME_PUBLIC=<dir>` points both suites at another `public/` tree.
`scripts/theme_gate.mjs` drives the real app in headless Chromium under both schemes and
reads computed styles only. It checks palette membership, fixed token values, a live flip
without reload (icons included), the theme-color metas, the raw frame and the chip flash.
Run it with `PLAYWRIGHT_CORE_PATH=<playwright-core dir> node scripts/theme_gate.mjs
[--public <dir>] [--shots <dir>]`. It prints one `THEME GATE: PASS|FAIL|SKIPPED` line and
exits 0, 1 or 2. A membership check alone cannot fail on a page whose tokens never switch,
which is why the fixed values and the live flip carry the gate. Full design, research
sources and contrast tables: `plans/2026-09-16-voice-inbox-light-dark-theme-SPEC.md`.

## Test & contract detail (from CLAUDE.md, 2026-09-14 trim)

### Injection-text pin sweep (full form)

The target injection text (incl. the auth broker's standing instruction) exists in
THREE hand-copies that move together (detail: `docs/auth-broker.md`), and its sentence
text is pinned in FIVE places: `scripts/route_task.py`, `src/bridge-writer.ts`,
`EXPECTED_TARGET_TEXT` in `tests/test_worker_scripts.py`, and the `AUTH_SENTENCE` +
`SUMMARY_SEGMENT` consts in `src/tests/bridge-writer.test.ts`; a future template edit
must sweep all five. The briefing slot is a `${}` interpolation INSIDE the pinned
backtick, never a `+`-joined segment outside it, because `sync-twins.test.ts`'s
extraction regex cannot see the latter. The briefing's format, selection rule and
budget live in `CONTRACTS.md`'s "Conversation briefing" section (golden implementation
`src/conversation-briefing.ts`, python twin `route_task.py`); the budget exists because
the bot's thread-lane steer limit (`STEER_MESSAGE_MAX`) is 4,000 characters, pinned in
CONTRACTS.md against a test that reads the bot's source.

### ROUTE_TEXT_MAX budget narrative

`ROUTE_TEXT_MAX` is 8000 — DECOUPLED from `STEER_MESSAGE_LIMIT` by the 2026-11-04
route-clamp incident (vi-7a1b2c3d4e5f). A plain route entry is a worker prompt injected via
the route queue, never a Telegram message — no consumer caps its length; the old
Telegram-derived ceiling (`STEER_MESSAGE_LIMIT - 50` = 3950, recalibrated 2026-09-13 from
-200) clamped a 604-character operator message to 34 characters plus a pointer. Python
`route_task.py` reads `PA_ROUTE_TEXT_MAX` (default "8000"); the TS twin pins
`ROUTE_TEXT_MAX = 8000` (`conversation-briefing.ts`); `test_route_steer_budget.py` asserts
`== 8000` and `STEER_ROUTE_TEXT_MAX < ROUTE_TEXT_MAX`. Steer entries (queued-steer
continuations) keep the Telegram-bound `STEER_ROUTE_TEXT_MAX` =
`STEER_MESSAGE_LIMIT - STEER_PREFIX_RESERVE` = 3800, unchanged. The former "do NOT widen"
rule is superseded: the ceiling was widened deliberately by the incident fix, and template
growth now fails the budget tests against 8000 first — raise the ceiling only deliberately,
never by retieing it to the steer limit.

Historical, at the 3950 ceiling (pre-2026-11-04): template growth was absorbed by the
stress fixture, not the limit. The light/dark theme clause "Never hard-code colours in
HTML." (2026-09-16, 33 characters) took the 1,200-character stress render from 3,908 to
3,941 (9 chars headroom); on real routes with long requests it shortened the conversation
briefing by the same 33 characters. The whole-conversation summary-lines clause
(2026-09-25, 132 characters) shrank the stress fixture's request 1000 → 868 (render 3937
against 3950, 13 chars of headroom).

### Fire-and-forget record fires + the afterEach seam (2026-10-20)

`firePwaRecords` runs fire-and-forget at the steer refire sites
(`pwa-thread-steer.ts:291/320`), and its pre-execution async (AI-426 claim-time
continuation) can outlive the test that started it — the late execution then lands on
the NEXT test's store and completes/rewrites ITS record (the 2026-10-20 SR11/SR14
suite-only failures; both passed alone, minimal repro `{SR8|SR11}`/`{SR9|SR11}`).
Any vi suite that reuses lane key + record-id shapes across tests must await the
`_waitForPwaFiresForTest()` seam (`pwa-thread-adapter.ts`, module-level in-flight set,
mirrors `_waitForThreadExecutionsForTest`) in an `afterEach` before fixture-dir removal.

### Schema-bump test sweep

A schema bump sweeps FOUR test surfaces in `src/tests/ledger.test.ts` — every
`user_version` equality pin, both C10 `slice(-N)` column-order pins, the previous
migration describe's reopen assertions, and every last-column-name pin
(`columnNames[columnNames.length - 1]`, plus the v5 `conversation_meta` column list) —
not just the newest describe. The FIFTH surface is the pa-side hand-copy:
`FIXTURE_SCHEMA_SQL` in `pa/tests/voice-inbox-fallback.test.ts` mirrors
`LEDGER_SCHEMA_SQL`'s task tables byte-for-byte (AI-405 same-wave rule) — the v22
wave (2026-10-19) missed it and the fallback fixture guard failed with
`column set drifted from LEDGER_SCHEMA_SQL`; sweep it in the same edit as the
producer schema.
`src/tests/answer-shapes.test.ts` pins the uncapped-lead invariants: fragments taken
whole, no ellipsis, a >160-char first sentence splits at its true end.

## Conversation briefing: lookup reference instead of full-text dump (2026-09-18, t-3) — mechanics

Operator-approved change (Option 2 of a 5-option fix for dropped conversation context /
status tags): rather than inlining the full conversation history, the briefing hands the
worker the linked conversation's id plus a runnable ledger lookup so the worker can pull
the full record itself if it needs it, instead of every prior turn's `request_text` and
`result_summary` being dumped inline.

`buildConversationBriefing` (`src/conversation-briefing.ts`) / `build_conversation_briefing`
(`scripts/route_task.py`) keep the existing head (`Conversation so far (...): N earlier
turn(s), oldest first.` + optional `Title:`/`Where it stands:`/`Next:` lines from
`conversation_meta`) and foot (`End of the conversation record.`) unchanged, but replace
the old per-turn `You asked:`/`Answered:` dump and its "{K} older turn(s) ..." drop line
with a single unconditional lookup line:

```
Full turn-by-turn record: sqlite3 "{ledger_path}" "SELECT created_at, request_text, result_summary FROM tasks WHERE conversation_id = '{conversation_id}' ORDER BY created_at ASC".
```

Workers already run direct `sqlite3` queries against this exact ledger file in production
traces, so this is a proven, working retrieval path, not a dead-end bare id. The dead
turn-rendering/selection code (`renderTurn`/`dropLine` in TS,
`_render_briefing_turn`/`_briefing_drop_line` in Python, plus the newest-first fill loop in
both) is deleted; the terminating guard (`result.length > maxChars` ⇒ `''`) is now a
simple all-or-nothing check since there is no more turn-selection/truncation to do.
`renderField`/`_render_briefing_field`, `ledgerPathOf`, `briefingBudget`, and all the
`CONVERSATION_BRIEFING_*`/`ROUTE_TEXT_MAX`/`STEER_MESSAGE_LIMIT` constants are unchanged —
they still gate whether/how big a briefing budget is, even though the actual output is now
much shorter and roughly constant-size.

The feedback re-pointing logic in `route_task.py` (`briefing_conversation_id = target_conv`
when a task is feedback about another conversation, around route_task.py:1079-1110) is
UNCHANGED — it still decides WHICH conversation gets briefed; this wave only changed WHAT
gets rendered for whichever conversation is being briefed. The named regression test
`test_route_feedback_carries_referenced_conversation_briefing` in
`tests/test_worker_scripts.py` (pinned against the 2026-09-15 "stuck thread ... looping 33
reroutes" incident) still asserts the briefing is built from the referenced conversation's
id, now via the lookup line's `conversation_id = '{target_conv}'` clause rather than a
turn dump.

### Attachments segment + UTF-8 chain (full form)

The injection texts carry the one canonical attachments segment
(`buildAttachmentsSegment` ↔ `build_attachments_segment`, sync-twins-pinned via the
shared `ATTACHMENTS_SEGMENT_SUFFIX` literal; the target template gained an
`{attachments}` slot — the interpolation map moved with it). A multipart `text` part
validates even when an `audio` part is present (defensive — no client path sends
both); its upper bound is the opt-in `max_text_chars` (no bound by default), which
replaced the earlier hardcoded 4000 (vi-39ab14f84f14). The PWA gained paperclip staging
in all three sheets + both footers and a per-turn chip row (bearer fetch → blob →
image overlay or download).

### Request log (full form)

`logs/requests.log` gets one JSONL line per HTTP request via `src/request-log.ts`:
`{ts, method, path, status, bytes_in, bytes_out, ms, session_ok, host, via}` in that
exact key order (`host` = the request's Host header verbatim, `''` when absent;
`via` = `'relay'|'direct'` from `edgeFactsOf`, serialized LAST — cloud-gateway
contract 1.5) — no headers, no bodies, no query VALUES (`redactPathForLog` keeps
keys only).
`session_ok` = the request was `/api` and did not fail auth (status ≠ 401); false for
static and 401s — never the token. Writes are fire-and-forget; a log failure degrades
to console.error, never a 500. Rotation is append-time size-cap: 5MB →
`logs/requests-<stamp>.log`, newest 4 shards kept — pa's archive pruner is NOT
involved (its suffix allowlist would keep these forever; this package never imports
pa/dist). Wired in server.ts only; routes.ts is untouched.

### Cancellation/steer detail

The ledger is the source of truth for cancellation; the bot reads it read-only through
`pa/dist/src/lib/voice-inbox-ledger.js` (fail-open — a read error returns an empty
set, never throws). `PA_WORKER_RESOURCE` is byte-identical to the worker-pids `skill`
key. `conversation_id` is `NOT NULL DEFAULT ''` and always set by `createTask`.
A recording can be made as a steer into the conversation it continues (`POST /tasks`
`steer` with `continues`, recorded in `tasks.steer_mode`); `route_task.py` writes a
`kind:"steer"` route-queue entry and decides nothing else; the bot resolves the target
from the ledger each tick and steers a thread, steers a topic dispatch, folds before
start, or holds — never an unrelated follow-up; `worker_dispatch_id`
(`PA_WORKER_DISPATCH_ID`) identifies the DISPATCH, and a bare topic resource is never
killed without it.

### Telemetry work-line render (full form)

`workLineText()` (app.js, 2026-09-10) renders the REAL telemetry text in the expanded
per-task event block: `payload.step` for `task.progress` (the `start` command's
`started` → "Started"), `payload.reason` for `task.failed`, and the fixed label plus
`payload.reason` as a second line for `task.routed`/`task.rerouted` — clamped by
default, expandable in place via its own per-step tap toggle (`workLineMeta()`,
2026-09-13, AI-230). `task_telemetry.py` leaves `summary` NULL for all of these, so
`EVENT_FALLBACK` is the last resort, never the render path (pre-fix every progress
line read "Progress update" with the step discarded).

### Ledger open convention (full form)

The five Python worker scripts open the SAME sqlite file with WAL +
busy_timeout 3000 and refuse to create anything: a missing file or schema errors with
`ledger missing: start the server first`. Each script sets the PRAGMA itself
(`route_task.py`/`task_telemetry.py`/`task_input.py`/`task_complete.py`/
`task_transcribe.py` — `migrate_answer_format.py` too); a new worker script repeats
all three, never just WAL.

### Test-harness gotchas (from CLAUDE.md, 2026-09-14 trim)

`relay_smoke.mjs` HANGS in teardown after its verdict — LOG lines are the verdict;
kill the child tree by captured PID. `bridge-writer.test.ts` "survives concurrent
appends" used to ELOCK on full-suite runs (AI-237, fixed 2026-09-14): N
same-process callers raced proper-lockfile's mkdir, whose retry budget
(~1.25s) is sized for cross-process holds — `appendRouteEntry` now serializes
in-process callers through a per-path promise mutex before locking, the
reservations.ts/topic-tasks.ts pattern. The slice-execute
source harnesses (`answer-shapes.test.ts` renderRawHtmlBlock, frame-route.test.ts
mount pins) must use a FRESH element recorder per `h()` call once the sliced
function pushes MORE THAN ONE node — a shared recorder lets the last element
overwrite the first's recorded attrs, and both entries read identical.
Route-source pins anchor on the longest unique form
(`!url.pathname.startsWith('/api/')`), never a substring that appears earlier in
the file.

**`new Function` stub-arg positional drift (2026-11-05, ws-push cutover incident).**
The eval harnesses pass globals as positional params to `new Function(...)`
and bind them with positional args — `'EventSource'` between `getComputedStyle`
and `WebSocket`. Deleting a param WITHOUT deleting its arg shifts every later
binding left (URL←bare class, rAF←UrlShim class → TypeError when called,
indexedDB←rAF fn, MediaRecorder←rAF fn): 31 suite fails across
annotation-durable/capture/validation + reply-sheet-steer families, while
harnesses whose tests never call the shifted stubs stay green — a SILENT
misalignment, not a loud one. Fix pattern when retiring a stub: delete the
param and ONE arg in the same edit, and grep the file's OTHER `new Function`
factories (annotation-capture/-durable/-validation share the shape). Tsc sees
nothing — the factory call is `(…args: any[])`.

### STATE_TEXT and THREAD_STATUS_TEXT pins

`public/app.js`'s `STATE_TEXT` (the task-level word, used inside a conversation and on the
triage row) has its keys pinned to `ledger.ts`'s `TASK_STATES` by `sync-twins.test.ts`
(AI-219, 2026-09-14). `THREAD_STATUS_TEXT` (a thread's word) is pinned, keys and words, to
`src/thread-status.ts`'s `THREAD_STATUS_WORDS` by the same file (2026-09-17). An unmapped
task state renders the non-terminal fallback rather than raw vocabulary.

## Raw-html answer lane (2026-09-14) — mechanics

From the CLAUDE.md bullet: a `:::raw-html` … `:::` fenced block in `result_summary`
renders in a sandboxed iframe — `allow-scripts`, NEVER `allow-same-origin`. The frame
document (`rawHtmlFrameDocument` in answer-shapes.js: base style + CSP meta + the
model html verbatim) is served by `GET /frames/raw` (server.ts pre-router zone +
`frame-route.ts`): the app base64url-encodes the document into the query and the
route serves it verbatim under its OWN inline-only CSP response header
(`default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'`). That
response header is what a srcdoc cannot do — a srcdoc frame inherits the app page's
stricter shell CSP and a frame meta can only tighten it — so served frames run model
styles/scripts while `default-src 'none'` forbids every subresource load. That CSP does
not stop a document sending data out, so the
address and the document carry nothing secret. The address instead carries a
frame ticket: `?d=<document>&ft=<ticket>`, a two-minute ticket bound to that exact
document (`frame-route.ts` is the only minter and verifier; CONTRACTS.md § Raw-html
frames). The app mints one POST per render pass (`POST /api/v1/frames/tickets`,
flushed on a microtask), caches by `d` in memory and reuses only during the first
half of the server-stated lifetime. The frame node mounts with no `src`; the ticket
fills it exactly once. With no ticket the frame becomes the inert srcdoc copy behind
a plain-language notice ("could not load live").

**Frame exit guard (2026-11-27, U-EXFIL ⚑U-DEC-1 options 1+2)**: the route's
inline-script CSP lets model scripts RUN, and a card payload demonstrably
reached a loopback STUN/TURN collector (`RTCPeerConnection` ICE USERNAME rides
inside the sandbox). Frame-injected prefetch-family `<link>` tags fired
speculative DNS resolution — as parser markup and as script-injected
`createElement('link')` calls (the meta alone does not stop those, measured).
`rawHtmlFrameDocument` now prepends the guard (`RAW_FRAME_GUARD`, first head
script) and an `x-dns-prefetch-control: off` meta.

`stripFrameLinks` drops prefetch-family `<link rel=…>` tags (dns-prefetch,
preconnect, prefetch, prerender, preload; case/quote/multi-token insensitive;
stylesheet/icon survive; link-free html byte-identical) from the model html
BEFORE the body concat. The guard also defangs prefetch-family link ELEMENTS
at create, insert and MutationObserver-sweep time (href and rel removed).
On the frame's own realm it freezes the five WebRTC constructors
non-writable/non-configurable (construction throws; delete returns false and
redefine throws), closing the demonstrated IN-FRAME payload channel.

Known limit, measured on Chrome 158: a card-embedded child iframe gets a
fresh opaque origin the frame cannot reach, so a payload that constructs
WebRTC inside a child (or grandchild) iframe still has a live
`RTCPeerConnection` — closing that requires narrowing model HTML
(forbidding iframes), which was explicitly not chosen. Every guard hook is
individually try/catch'd so an honest card can never break; the guard avoids
dotted `window`/`document` member access (this file's DOM-free purity pin).
The guard bytes ride the route's encoded budget, so the model-html body
boundary for the live route moved from ~6326 to ~5646 chars; larger cards
take the pre-existing inert srcdoc fallback. Shell bumped to v256 for the SW
cache.

**Frame exit guard round 2 — nested-frame ban (2026-11-27, orchestrator
ruling 03:11Z, binding)**: the round-1 E2E measured its own known limit —
on the guarded build, payloads minting child and grandchild iframes still
exfiltrated (9+9+18 TURN arrivals; the round-1 entry's "known limit"
paragraph above). The ruling therefore forbids nested browsing contexts in
raw-html cards outright. Two layers, sharing the one builder.

Builder layer: `stripNestedFrames` drops every `iframe`/`frame`/`frameset`/
`object`/`embed`/`portal`/`fencedframe` element from the model html before
the body concat. It removes start tag through matching end tag, in any case,
quoting and self-closing form; honest html is byte-identical. A nested open
leaves a stray end tag, which a second pass removes.

Guard layer: `createElement`/`createElementNS` THROW for those names. The
trap is patched on the document-class prototype, because a post-
`document.open()` document is a new object of the same class — instance-level
traps die on the write-after-load reset, and the round-1 instance wrap had
exactly that hole (the E2E write leg demonstrates the survival). The
string-taking insertion APIs sanitize their string: innerHTML/outerHTML
setters, insertAdjacentHTML, setHTML[Unsafe], Range.createContextualFragment,
DOMParser.parseFromString for html types, document.write/writeln (all
varargs). Insertion methods deep-scrub fragments (template-content clones),
and document.open() re-arms the per-document backstops — a MutationObserver
sweep that REMOVES any nested-frame element still materializing, plus the
capture-phase load killer. Every patch lands non-configurable/non-writable.

E2E on desktop Chrome 158 against the live route: all injection vectors
produce 0 TURN arrivals on the guarded build vs 4-7 on BASE. The vectors are
createElement+srcdoc, parser iframe, innerHTML, insertAdjacentHTML,
document.write and the depth-2 grandchild. The DNS netlog stays 0 on all
five host legs with controls alive, and honest in-frame DOM renders and
scripts run. Measured along the way: Chrome aborts the srcdoc load of an
iframe disconnected within the same task (0 arrivals on BASE with the
insert+remove completed), so the MutationObserver microtask sweep always wins
the race.

Budget: the guard grew 2624 → ~4650 bytes, moving the honest-card body
boundary ~5646 → 3935 chars; larger cards take the inert srcdoc fallback.
The in-budget unit probe re-pinned 5000 → 3000. Shell bumped to v257 for the
SW cache.

**Frame exit guard round 3 — navigation-attempt DNS beacons (2026-11-27,
orchestrator ruling 04:27Z, binding)**: the round-2 verify lane measured
its own open leg — an in-frame navigation ATTEMPT (script-built `<a>` +
untrusted `click()`, `<meta http-equiv=refresh>`) fires Chrome's speculative
preconnect: a REAL resolver request for the attacker-chosen host, before any
policy refuses the navigation. Measured first this round: self-navigation is
not CSP-governed at all (no `navigate-to` directive ships). On the unguarded
build the frame actually NAVIGATES AWAY to the attacker host — anchor click,
meta refresh and `location.href`/`assign()`/`replace()` all replace the card
with the dead-host error page. Form submission alone is structurally closed
pre-existing: the frame sandbox lacks `allow-forms`, so Chrome blocks it with
no network event (cannot-fail by design; the guard's `submit()` no-op fires
before Chrome's block would).

Builder layer (`stripNavBeacons`, both render paths): drops every
`<meta http-equiv=refresh>` tag and moves `href`/`ping` (on `a`/`area`),
`action` (on `form`) and `formaction` (on `button`/`input`) into inert
`data-vi-*` twins — the value survives as data, no live navigation attribute
remains. A tag carrying none of them passes byte-identical.

Guard layer (all patches frozen): capture-phase `click`/`auxclick`/`submit`
listeners `preventDefault()`. They are armed per document and re-armed across
`document.open()`; a live hash-only href is exempt so in-page fragment jumps
keep working. `click()` on anchor/area and `submit()`/`requestSubmit()` on
form become no-ops. The `href`/`ping`/`action`/`formAction` IDL setters and
`setAttribute`/`setAttributeNS` route into the `data-vi-*` twins (the
getter reads the twin back).

The string sanitizers drop refresh metas and rewrite nav attributes. The
MutationObserver sweep (attributeFilter extended) moves nav attrs off
materialized nav elements and removes refresh metas — closing
`setAttributeNode` and createElement-built metas. Fragment-link semantic
line: PARSER-produced hash-only hrefs stay LIVE (builder strip, element
sweep, click listener); script-created hrefs move even when hash-only
(ruling-literal, disclosed).

E2E on desktop Chrome 158, every card riding the live route on both builds.
aclick / mref / setattr / innerHTML-anchor all show real resolver requests +
preconnect jobs on BASE (4 raw / 1 dns / 1 preconnect each, thrice-measured
across modes) and structurally ZERO on the guarded build. The guarded frame
never navigates and the honest DOM stays intact, while every BASE nav vector
destroys the card content — the guard is an anti-hijack improvement, not only
DNS. All round-1/2 TURN legs stay 0 (direct, delete/redefine
tamper, createElement/parser/innerHTML/insertAdjacentHTML/document.write
children, depth-2 grandchild, same-task insert+remove; post-open
createElement still throws). All four link-rel legs 0 on guard vs 4/4 on
BASE. Measured residual, NOT closed (Location is unforgeable; the ruling
says do not try): `location.href`/`assign()`/`replace()` from the frame each
fire a real resolver request + preconnect job on BOTH builds and navigate
the frame away.

Budget: the guard grew ~4650 → ~7400 bytes, moving the honest-card body
boundary 3935 → ~1242 chars — the route is now alive only for compact cards;
closing that structural squeeze (guard out of the document body, or a route
cap decision) is flagged for the ⚑U-DEC-1 follow-up. The in-budget unit
probe re-pinned 3000 → 800. Shell bumped to v258 for the SW cache.

**Frame exit guard round 4 — the guard moves out of the card budget
(2026-11-27, orchestrator ruling 05:27Z, binding)**: three guard rounds
grew the guard head to ~7.4 KB. Every byte rode the base64url budget of
EVERY frame document. The honest-card live-route boundary collapsed to
~1242 chars, so real cards silently lost their scripts to the inert srcdoc
fallback. The ruling moves the guard out of `d`.

The route payload (`rawHtmlFrameDocument`) is now guard-FREE — it pays for
the head shapes only, and all round-1..3 model-html STRIPS stay (they only
shrink `d`). The server injects the guard head when it serves:
`injectFrameGuard` in `frame-route.ts` inserts the guard script immediately
after the builder CSP meta. The injection happens AFTER ticket verification
— the ticket keeps binding the exact `d` the client sent. `server.ts` reads
the canonical text `public/frame-guard.js` ONCE at startup (a missing file
throws at boot — fail loud, never serve unguarded) and passes it into
`decideRawFrame`, which stays pure (text in, verdict out). A document
without the builder anchor serves verbatim; real traffic cannot produce
one, since the app mints tickets only for builder `d`.

The srcdoc fallback keeps the guard inline: `rawHtmlFrameSrcdoc` (client,
no URL budget) embeds `RAW_FRAME_GUARD` as the first head script. ONE guard
text, TWO pinned copies — the client string and `public/frame-guard.js` —
because the srcdoc builder is a synchronous pure function (a runtime fetch
would break both) and the srcdoc's `default-src 'none'` CSP forbids
external script loads. The twin pins make drift impossible:
`answer-shapes.test.ts` pins the two copies byte-equal, and
`frame-route.test.ts` pins the served document byte-identical to the client
srcdoc document.

Measured: the live-route boundary returns to 8602 chars — within the
ruling's 300-char gate of BASE's 8658. The full E2E battery re-ran green on
both launch modes; every round-1..3 leg is 0 on the guarded build and
can-failing on BASE. The ~8 KB honest card rides the LIVE route on the
guarded build with its honest DOM green, and the injected guard kills an
in-card `RTCPeerConnection` leg (7 arrivals on BASE, 0 on guard). The
in-budget unit probe re-pinned 800 → 3000. Shell bumped to v259 for the SW
cache.

**Frame exit guard round 5 — post-insertion attribute beacons (2026-11-27,
orchestrator ruling 06:50Z, binding)**: the round-4 verify measured two
resolver-beacon channels still open on the guarded build. A script-injected
`<link>` whose `rel`/`href` complete AFTER insertion fires the resolver
synchronously — before the MutationObserver microtask can defang it. A `<meta>`
appended clean and given `http-equiv=refresh` plus `content` in a later task
beacons and navigates the frame (`http-equiv`/`content` were not in the
observer's attribute filter). The fix is synchronous, at the setter layer, so
ordering cannot win.

The gate `GA(el, name, value)` rules every link and meta attribute write. On a
link, a `rel` write carrying a prefetch-family token (dns-prefetch, preconnect,
prefetch, prerender, preload) is inerted into `data-vi-rel`; `href`/`as` writes
on a prefetch-rel link ride the twin too. On a meta, an `http-equiv` write that
would become `refresh` is inerted into `data-vi-http-equiv`, and a `content`
write on a refresh meta into `data-vi-content`. The gate rides the
`HTMLLinkElement` `rel`/`href`/`as` and `HTMLMetaElement`
`httpEquiv`/`content` IDL setters, `setAttribute`/`setAttributeNS`, and
`toggleAttribute` (additions only — removals always pass).

Token-list and attribute-node paths sit under the same gate. A link's
`relList` returns a cached Proxy whose `add`/`replace`/`toggle`/`value` cannot
introduce a prefetch token (honest tokens pass). `NamedNodeMap`
`setNamedItem`/`setNamedItemNS`, `Element.setAttributeNode`/
`setAttributeNodeNS` and `Attr.value` refuse a `rel`-with-prefetch or
`http-equiv`-with-refresh attribute outright; a detached attr cannot stage the
value, and an attached write routes into the owner's inert twin. The
`Element.attributes` getter wraps the map in the same gate.

The string sanitizers drop every `<link>` tag whose rel carries a
prefetch-family token, closing the parser-string insertion surface (stylesheet
links byte-identical). The MutationObserver stays the second layer; its
attribute filter now covers `http-equiv` and `content`. All new patches are
frozen non-configurable/non-writable.

Measured: every new vector is 0 arrivals on the guarded build and can-fails on
BASE — same-task link completion 4→0, later-task 2→0, relList 4→0,
setNamedItem 4→0, and both meta-refresh paths (setAttribute and the IDL
accessors) 1 dns + 1 preconnect + frame-gone → 0/0/frame-stays. The full
18-mode battery re-ran green in both launch modes; the live-route boundary
stays 8602 (the guard rides no budget). Shell bumped to v260 for the SW cache.

**Frame exit guard round 6 — quoted-`>` tag scanning (2026-11-27,
orchestrator ruling 11:28Z, binding)**: the round-5 verify measured one
resolver-beacon channel left open. `innerHTML='<link href="//h/a>b"
rel=preconnect>'` passed both the builder strip and the guard's string
sanitizer. Every `[^>]*` tag regex ends the tag at the first raw `>`, while
the browser tokenizer keeps reading through the quoted value. The host
resolved on the guarded build exactly as on BASE.

The fix replaces every `[^>]*`-style tag regex in the three builder strips and
the runtime string sanitizer with ONE quote-aware tag scanner. The scanner is
shared byte-exactly by `public/answer-shapes.js` and `public/frame-guard.js`;
the vi-scan twin pin fails if the copies drift. The scanner implements the
tokenizer's tag states: a `>` inside `"…"`, `'…'` or unquoted values never
ends a tag, a quote in a name position is a name character, and attribute
values are entity-decoded before the prefetch/refresh token tests — the
scanner sees what the parser acts on.

A whole-string inert DOM parse was considered and rejected: a template parses
in body context, so table fragments in honest writes would lose structure, and
every write would re-serialize. Per-tag DOM normalization drifts bytes the same
way. The scanner is byte-preserving outside a matched tag, and `sf` keeps the
earlier regexes verbatim as `sfLegacy` — the fail-closed belt behind its
try/catch. The round-2 pairing semantics are unchanged (first same-name end
tag; lone starts removed alone; hash-only hrefs stay live).

Measured (E2E, both layers, 10 legs, both launch modes for the full battery):
every beacon-capable vector is 0 on the guarded build and >0 on BASE and the
round-5 build — double/single-quoted `>`, `>` in another attribute, mixed
case, entity-encoded rel token, and newline inside the value, each through
`innerHTML` AND the card source, plus the quoted-`>` refresh meta on both the
builder and sanitizer paths (frames stay put). Two ruling variants measured
already-closed on the round-5 build (rel before href; entity-encoded `>`) and
stay 0 as regression legs. The honest stylesheet control survives byte-intact.
Boundary 8602 (unchanged); units 171/171 with 8 new pins; blast radius
base-level; the location residual unchanged; shell bumped to v261.

**Frame exit guard round 7 — the write surface removed (2026-11-27,
orchestrator ruling 12:40Z, binding)**: the round-6 verify measured one
resolver-beacon channel left open. A prefetch link split across two
`document.write` calls (`write('<link rel=precon')` + `write('nect
href=//host/>')`) carries no complete tag in any single sanitized argument.
The parser's tokenizer state persists across the write boundary and completes
the link in the live document; the MutationObserver loses the resolver race
for this shape. The channel predates round 6.

The fix removes the capability instead of buffering across calls:
`document.write`, `document.writeln` and `document.open` throw a fixed inert
error on the Document prototype AND the document instance, frozen like every
other guard patch. The kill holds identically through
`Function.prototype.call`/`apply`/`bind` and in every nested same-origin realm
the kit covers. The round-2 wrappers — the per-argument write sanitizer and
the `document.open` re-arm — are gone with them, and the four unit pins that
rode those wrappers now pin the throw with nothing reaching the parser stream.

Measured (E2E, three new modes, both launch modes for the full battery): the
exact vector and every ruling variant are 0 on the guarded build —
split-after-`<link`, three-way, writeln, post-load `open()+write`, `.call`,
`.apply`. Each reads >0 on BASE and the round-6 build. The nested-realm variant
stays 0 on every guarded build (the round-2 realm-creation kill); its can-fail
is BASE. Honest cards — the six fixtures, the
links card and the ~8 KB live-route card — are byte-identical to BASE plus the
documented insertions, and none uses the write surface. Boundary 8602
(unchanged); units 174/174 with 3 new pins; blast radius set-equal to BASE;
the location residual unchanged; shell bumped to v262.

**Frame exit guard round 8 — every pin lands on every prototype level
(2026-11-27, orchestrator ruling 14:10Z, binding)**: the round-7 verify
measured the F5 captured-native bypass. The write-surface throw pins sit on
the frame document's instance and its nearest prototype level; a real browser
defines the same members one level further up, so `Document.prototype` keeps
the native `write`/`writeln`/`open`. A captured native invoked via
`.call`/`.apply`/`Reflect` runs directly on the document with no property
lookup, so neither pin intercepts. The F4 split-write beacon resurrects
verbatim (dnsEv 2 across three independent reproductions on the round-7
build).

The fix closes the class: every pin and wrap helper walks the full prototype
chain and replaces every own definition with the same frozen pin or wrap.
`pvC`/`pvF`/`wpC` carry the value and wrap pins; the accessor helpers loop the
chain per owning level. `HTMLElement.prototype.click` — the shared second
owner of click — is now pinned too. The walk only replaces definitions the
members already own, and never touches `Object.prototype`: the shared
intrinsic is refused as a pin target and skipped as a walk level (a dedicated
unit pin locks this, after the first draft pinned frozen methods onto it and
the suites caught the collateral).

The unit suite carries the ruling's self-audit: a browser-shaped realm whose
document owns the write surface and `createElement` at two prototype levels,
whose window owns the RTC accessors at two levels, and whose anchor rides a
modeled shared base level. The audit walks every pinned name through every
owning level and asserts each is frozen and not the realm's original native.

Measured: the exact F5 vector and its `.apply`/`Reflect.apply`/`.bind`/
writeln/two-level-walk variants each read dnsEv 4 on the round-7 build.
The `open.call` bypass reads the reset-regime signature; every leg reads 0
after the fix. BASE can-fails read 4 (2 for the open regime). The same pattern
against every earlier pin reads 0 on the round-7 build at its true layer
(setter, sweep or click pin) with BASE can-fails at 4; the form-submit leg is
a witnessed cannot-fail on both builds (the sandbox blocks form submission, as
disclosed since round 3). Boundary stays ~8602; twin pins unchanged; units
180/180 with 6 new pins; shell bumped to v263.

The route checks in a fixed order: method, any `token` (refused permanently),
`Sec-Fetch-Dest`, the document, then the ticket. Every refusal is one fixed notice
document, and every response sandboxes itself (`sandbox allow-scripts` on a
served frame, plain `sandbox` on the notice).
`frame-ancestors 'self'` keeps foreign pages from embedding the address. An old
cached shell sends `?d&token` and sees the fixed notice until the shell bump
reloads it; the request log tells current shells (`?d&ft`) from old ones
(`?d&token`).

Over
`RAW_ROUTE_MAX_ENCODED` (12 000 encoded chars — twin constant, pinned by
frame-route.test.ts; keeps the URL under Node's 16 KB request-header cap) the frame
falls back to the inert srcdoc render behind a plain-language notice. The share page
never renders raw-html: it prints a notice, and the verbatim-port rule covers inline
markdown only. The SW passes
`/frames/raw` straight to the network — never cached under its payload URL, never the
offline shell fallback. One frame ≈12 estimated lines (two tier); the IN SHORT lead
strips raw-html fences whole. Recurring shapes are the weekly digest's graduation
candidates (first-tag/class grouping).

## Row actions, violet multi-select, answer provenance (2026-09-18, v93, schema v15) — mechanics

Three operator-directed workstreams landed together; all provenance vocabulary
is plain-language (the answer register — the chip shows the model name itself,
never internals).

**Row actions sheet** (`openRowActionsSheet`, app.js): long-press and the flag
button open one contextual menu — "Give feedback" on every row, **Stop** on
in-flight rows (`ACTIVE_STATUSES`: running/recorded/transcribing/routed/
needs_you, reuses the existing stop-confirm), **Retry + Cancel** on failed,
**Select** on any row. Long-press is inert during select mode; the inline
Retry/Cancel buttons on failed rows stay. The feedback sheet's pill now reads
"Give feedback on this" and the per-message flag "Give feedback on this
message".

**Violet multi-select** (`state.failedSelect` generalized to any row): entered
from a row's own menu ("Select") or the bar's Select. Tapping a row toggles
(`aria-pressed`); the checkbox is gone. Selected rows carry a violet ring +
glow via the `--select*` tokens and `.row-selected` — deliberately NOT gold,
which means "ready". Bulk actions are intersection: Retry enables only when
every selected row failed; Cancel when any selected is non-terminal
(`TERMINAL_STATUSES`: viewed/concluded/cancelled/done). Stale ids are pruned.

**Answer provenance** (ledger schema v15 + bot env injection): answered cards
show a quiet chip (`answerProvenanceRow`, attached in `renderTurnContent` —
NEVER inside `answerRegionParts`, whose body is verbatim-pinned by
comparison-renderer.test.ts) that expands to model / effort / which assistant
ran it / how it was asked / the task reference. All three columns NULL → no
row at all (legacy cards byte-identical); a row with only `worker_effort` set
shows no chip but would show it in a chip-bearing row's details. The row only
renders when `task.result_summary` exists — a running card that already
stamped progress must not show a chip mid-run (verifier fix, 2026-09-18).

Data path: `tasks.worker_cli/worker_model/worker_effort` (migrateAddV15Provenance,
idempotent per-column ALTERs) are written by `task_telemetry.py` at
`task.progress` from env `PA_WORKER_CLI/_MODEL/_EFFORT`, stamped by
`buildWorkerProvenanceEnv` (`projects/telegram-bot/src/dispatch.ts`) through
`RunOptions.getEnv` at the two executor dispatch sites (task-executor,
thread-executor lifecycle). worker-exec evaluates getEnv with EACH failover
hop's own WorkerConfig and merges it AFTER the static `env` (and after
`filterSecretsForWorker`, so the stamp survives secret_allowlist stripping) —
the recorded CLI is the hop that actually answered, never the first-chosen
worker. Resolution mirrors `buildTopicTierExtraArgs` exactly — record `model`
pin in the overrides slot, topic `tunable_defaults` slice, worker's own spec →
`KNOWN_CLI_DEFAULT_*` fallbacks. Resolution is pin-only now (D12,
2026-10-30): `resolveWorkerPinnedLlm`/`resolveWorkerPinnedEffort` return only a
value actually passed to the CLI (a hop/session override or an enabled args
pin) — never a default — so the stamp carries only values that ARE dispatched;
unresolvable stays NULL (display surfaces keep `resolveWorkerLlm` unchanged).

**Provenance-telemetry wave (2026-09-22, shell v96)** closed the `pa run` lane
and batched the render. `run.ts`'s `buildSkillProvenanceEnv` stamps the same env
triple at both dispatch sites — `pa run` passed no `getEnv` before, so every
skill-created task recorded all-NULL provenance. `task_telemetry.py` stamps on
`task.failed` as well as `task.progress`. `task_complete.py` completion mode
stamps the env triple in `transition_task`'s `sets`, so a task that never emitted
progress still records its worker. Last-writer-wins is superseded (D9/D12,
2026-10-30): per-event `payload.worker` + one `worker_switch` line record every
hop; the row stays the hop serving now, and within one hop a stored non-NULL
`worker_model` is kept so a served model is never overwritten by that hop's
later pin-or-NULL calls. Model honesty: served > pin > NULL, never a default.

`--worker-*` flags on `--create` carry env-less producers: `run_brief.py`
records its composing CLI in `LAST_LLM_PROVENANCE` and appends the flags to its
`--create` argv. The flags are atomic — `--worker-cli` takes all three from the
flags and ignores env. `workProvenanceText` prepends a bare
`<cli>[ · <model>][ · <effort> effort]` line inside the expanded work-log.
`conversationProvenanceBlock` adds a `Who worked on this` chip inside the
summary — collapsed label only — whose details list one combination per line in
first-appearance order, `unrecorded` last, an all-NULL conversation
byte-identical. Accepted gaps: a `pa run` failover task records only its
creating hop; cmd-skill coverage is `run_brief` alone (deterministic digests);
`verify-install.ts` stays uninstrumented; no backfill — pre-wave rows keep NULLs.

### topic-rename — junk-named registry topics (operator-triggered)

`rename_topics.py propose` drafts rename candidates; `apply` runs
`editForumTopic` + a registry tmp+rename write. `apply` renames only EXISTING
registry rows. A rowless topic (one the nightly brain writer titled
`topic-<thread>` by fallback) needs a registry row added first, and its
BRAIN.md H1 retitled by hand to match; the INDEX self-heals nightly. CLAUDE.md
§ Topic formation mechanics carries the one-liner.

### Failover worker attribution + served-model provenance (2026-10-30, shell v189)

Spec: `plans/2026-10-30-failover-worker-attribution-SPEC.md`. Extends the stamp
with per-hop history and honesty:

- **Cascade facts (D2)**: `createFailoverHopTracker` (pa
  `routing-provenance.ts`), one per cascade, feeds `PA_ROUTING_FAILOVERS`
  (started hops before this one; absent on hop 1), `_HOP_FROM` (previous
  started hop) and `_HOP_REASON` (closed word for the previous hop's failure)
  into the per-hop env. The human lane's private counter is retired — the
  count now means "started hops" (skips no longer count).
- **Per-event attribution (D3)**: every `task.progress`/`task.failed` carries
  `payload.worker {cli, model?, effort?}`, only when `PA_WORKER_RESOURCE` +
  `PA_WORKER_CLI` are both set; a sub-worker line (D13) never carries `worker`.
- **Switch at hop start (D4/Q3)**: an attributed call on a running task whose
  stored `worker_cli` differs writes ONE `worker_switch` event first —
  `{from, to, failover?, reason?, from_model?, from_effort?}` — then the new
  hop's own event (a bare `start` writes its `started` line). `failover` only
  when `PA_ROUTING_HOP_FROM == from`; neutral switches bounded once per
  `(from,to)` pair per task; the routed→running entry never switches.
- **Copy (D5, answer register)**: `{from} stopped before finishing, continuing
  on {to}`; reason phrases: "reached its usage limit" (`limit`), "needs signing
  in again" (`signin`), "has run out of credit" (`credit`), "was overloaded"
  (`busy`); non-failover: `Continuing on {to} instead of {from}`. Reasons come
  only from `hopReasonFor`'s closed map over `RateLimitClassification` (D6);
  unknown → none, never guessed.
- **Renderer (D8/D11)**: `workBlock` opens a heading per attribution change; a
  switch renders under the OLD heading, the new heading opens after it; a
  failed hop lists in "Who worked on this" only if it did work (≥1 non-`started`,
  non-switch progress event). Free-stack lines never open a hop and a free
  stack candidate is never listed (Q9).
- **Dedup (D7)**: re-keyed to (step text, attributed cli, sub-worker identity)
  on running tasks only — the same text from another hop or candidate posts; a
  duplicate skips only the event, the identity UPDATE always runs. Supersedes
  B8 (`9b10745` — its early return swallowed failover re-stamps ~11 h) and the
  `526b042` hotfix's "identical step from a failover hop writes no event" pin.
- **Served model (D12/WP-7)**: `RunOptions.onServedModel` records the
  claude-family init-line model raw (once per DISTINCT raw model per attempt);
  until init the heading/chip show the pin or nothing. **No backfill**: zclaude
  rows before 2026-10-30 may carry the guessed catalog default `glm-5.3` (the
  wrapper actually serves `glm-5.3-flash[1m]`). The catalog's `zclaude.default`
  stays cli-fleet-owned data; after D12 it feeds display only.
- **Free stack runs are sub-workers (D13, WP-8)**: a detached lane run posting
  into `LANE_TASK_ID` carries `payload.sub_worker {run, cli?, model?}` on every
  progress line (`--sub-worker-run/-cli/-model`). The writer ignores inherited
  `PA_WORKER_*`/`PA_ROUTING_*` env whenever `--sub-worker-run` is present — no
  `worker` key, no switch line, no identity UPDATE, so the run never re-stamps
  the serving hop's row (R16). Accepted only as a `task.progress` step on a
  `running` task. The app nests the lines under a `free stack · <cli · model>`
  subheading inside the hop heading open above, chronologically — a line
  written after the launch hop failed over nests under the NEW hop's heading
  (never reordered). Both launch routes (worker-shell recipe and
  `launch-lane.ps1`'s WMI start, correction 15) behave alike because the guard
  lives in the writer. `model` rides only for opencode/kilo (invoked with
  `-m`); a kg label is never a model and dclaude's token is unverified.

### Unified System surface — client redesign (v187, 2026-10-29)

Pointer: `CLAUDE.md` "Unified System surface". A non-vi attention row OPENS
something: `vi-` → the conversation, `doctor-problem` → Health, everything else
the failure sheet (`openFailureSheet`, GET `/system/failure?id=` id-cached in
`state.failureSheet`, footer Investigate = POST /tasks JSON `{text}` via
`investigateFailure`). Activity collapses to one `systemActivitySummary` row
(`state.systemActivityOpen`, view-local, default collapsed, problems
full-strength + `system-row-quiet` dims the rest). Threads/Workers/System hide
behind ONE `System status` `system-stats-toggle` disclosure
(`state.systemStatsOpen`). The six unbuilt settings sections park under ONE row
in both lists (`SETTINGS_BUILT = ['models','health']` in app.js).

### No-restate + tap-to-dial instructions added to the shared injection (2026-09-25)

Operator feedback (voice task vi-8799d1cb48d3, about conversation vi-6f1d767dd640) flagged
two gaps from a single run: a full seven-item recap got restated twice back-to-back inside
one conversation, and a phone-callable context surfaced only bare digits with no tap-to-dial
affordance. Both are now taught to every worker via the two shared injection surfaces rather
than any one topic's memory:

- `buildTargetInjectionText` (`src/bridge-writer.ts`) and its Python twin
  `TARGET_INJECTION_TEMPLATE` (`scripts/route_task.py`) now point workers at
  `task_complete.py --structured`'s `{"kind":"call","value":"<phone number>"}` action for a
  tap-to-dial control, in place of the old `[text](url)` claim.
- `build_conversation_briefing`'s foot line (`src/conversation-briefing.ts` /
  `scripts/route_task.py`) now ends "Do not restate what is already recorded above — state
  only what is new or changed." — this lives in the 1200-char `CONVERSATION_BRIEFING_MAX`
  surface (only rendered when a task has prior turns, i.e. exactly the restatement-risk case),
  not the tight base-template budget, and costs zero budget on a fresh task with no history.

The old `[text](url) or bare links.` wording in the base template was also a false claim,
independent of this feedback: a direct read of `public/app.js` and `public/share.js`
(`extractLinks`/`parseInlineText`) confirms neither has a `[text](url)` bracket-link parser —
only bare `https?://` URLs auto-link. The 2026-09-13 entry above ("Plain-words short + rich
markdown answers") describes the injection text as it stood on that date and is not being
edited; as of today's code read, the renderer does NOT parse bracket-links, so that entry's
description of `[text](url)` rendering is stale and worth its own separate investigation
(possible regression between 2026-09-13 and now) — out of scope for this change, which only
stopped teaching the syntax to workers.

Budget: replacing the false claim with the call-action nudge grew the base template by 35
characters (`bare links, or a --structured call action for a phone number. ` vs the old
27-character clause). A real stress render (`test_route_text_stays_under_the_steer_limit`'s
scenario: 5 prior 2000-char-summary turns + a 1000-char current request) now measures 3937
chars against `ROUTE_TEXT_MAX = 3950`, i.e. **13 characters of headroom** as of this change —
down from the ~48 measured immediately before it. The 2026-09-16 entry elsewhere in this file
citing "9 chars of headroom" was already stale before today and remains unedited; neither
number should be read as current — only this one is.

### Native Android wrapper — the "possible spam" notification path (2026-09-25)

Operator feedback (voice task vi-91566a2946cf, following up on vi-ff0b2353b2ee's "possible
spam" notification labels) asked for the previously-discussed fix: stop delivering the PWA's
alerts as web-push notifications, which Chrome/Android screens with a "possible spam" card on
an installed TWA, and post them as native app notifications instead.

`android/` is a second, thin app that replaces the installed Bubblewrap TWA in place (same
`com.exampleterm11.voiceinbox` package id, same signing key — verified by comparing
`apksigner verify --print-certs` on both APKs, SHA-256 `f3b43e1674db86aaa7945ea62f25b114ab64b747c6d5793001e860d775fd5ab8`
— and `versionCode` 4 > the shipped 3, so it installs as a normal update, not a conflicting
package). It is not a rewrite of the PWA: `MainActivity` loads the existing `public/` app in a
plain `WebView` at its production URL, unchanged — the same screens, same JS, same service
worker. The one behavioural change is delivery:

- `NotificationService` (`android/app/src/main/java/.../NotificationService.java`) is a
  foreground service that polls `GET /api/v1/conversations?view=recent` with the session token
  the WebView handed over (read out of the page's `localStorage['vi.session_token']` on every
  load/resume), diffs the previous scan against the fresh one, and posts native
  `NotificationManager` notifications — never the web-push/website-notification path, so
  Android's spam screening for websites never applies; these are ordinary app notifications.
- `NotificationPlanner` (pure Java, no Android APIs, unit-tested in `android/test/` —
  `test.ps1` runs it against a plain JDK, no device/emulator needed) is the decision layer and
  mirrors `public/app.js`'s own `maybeNotify()` transition rules exactly, so the wrapper and
  the browser app never disagree about what counts as an event: `awaiting_input` (or a growing
  pending-input count) → `needs_you`, `done` → `answer_ready`, `failed` → `needs_you` (a failure
  needs the operator, same as the PWA's own "Didn't work" toast).
- Two channels, per the ask, BOTH loud (`IMPORTANCE_HIGH`, vibration on): `needs_you` and
  `answer_ready` — plus a third `connection` (`IMPORTANCE_MIN`, silent) channel for the
  foreground-service's own persistent notification, which Android requires a service to show
  while it holds a `specialUse` foreground type. Correction (2026-09-25, same day, vi-f03f03364574):
  the first build shipped `answer_ready` quiet (`IMPORTANCE_LOW`, no vibration/sound) — a
  same-thread carry-over from the earlier "loud needs-you / quiet answer-ready" framing the
  planning discussion used as a *default example*, not an instruction. The operator's actual
  ask, repeated after the first build shipped: **both channels loud**, no quiet one — a quiet
  "answer ready" repeats the exact problem this wrapper exists to fix (missing the signal). Two
  workers separately misread a "both should be loud" correction as being about the *unrelated*
  AI-346 backlog item (mirrored work-thread / progress-hint asks) instead of this shipped
  channel design, because both threads were live in the same conversation chain at once —
  worth remembering next time a correction arrives while more than one recent decision could be
  its target: check which artifact the correction's wording actually names before filing it.
- A conversation seen for the first time only seeds the diff map (no backlog storm on a fresh
  install or reboot); nothing is posted while the app UI is visible — `MainActivity.onStart`/
  `onStop` toggle `NotificationService.setUiVisible`, and the seen-map keeps updating quietly so
  the next emit after backgrounding only reports genuinely new transitions.

Built without Gradle — `android/build.ps1` drives the Android SDK build-tools directly
(`aapt2` → `javac` → `d8` → `zipalign` → `apksigner`) and publishes the signed APK to
`public/download/VoiceInbox-<version>.apk`; `android/test.ps1` (which `build.ps1` runs first,
skippable with `-SkipTests`) is the JVM-only `NotificationPlanner` test. Both scripts and their
build products (`android/build/`) are new, untracked at the time of this entry. No download
page in `public/` links the APK by name yet — the file lands in the same `public/download/`
folder the original `VoiceInbox-1.0.0.apk` already sat in, so whatever already serves that
static folder serves the new one too; sideloading it onto the phone (the actual install-in-place
step) is a device action outside this codebase.

**WebSocket nudge channel (ws-push wave, 2026-11-05, APK 1.3.5+).** The service holds one
OkHttp socket to `<inbox>/api/v1/ws?token=` — server frames are `{"event":"changed"|"reload"}`
nudges and text `pong` replies; the client sends only text `ping` every 25 s. A nudge just
reschedules the same HTTP poll for 1 s out (the socket carries no payload). 35 s without any
frame → drop + degrade: 30 s poll + reconnect on the `{1,2,5,10,30}` s ladder. Connected →
the poll slows to a 10 min probe. OkHttp/okio ship via `fetch-libs.ps1` (SHA-256-pinned jars
in `%LOCALAPPDATA%\vi-android-libs`, outside the repo) — javac `-classpath`, d8 **positional**
inputs (`--lib` would silently skip dexing them). `WsNudge` is a separate pure-JVM class
because org.json can't run on `test.ps1`'s plain-JDK classpath.
**Gotcha — self-rescheduling Handler runnables must be cancelled on teardown.** A Runnable
that re-posts itself (the keepalive) survives its owner's replacement unless explicitly
removed: the first WS build left a pending keepalive armed across `dropSocket()`, so it could
fork a permanent second chain or run its stale-silence check against the NEW socket and kill
it. Rule: every `dropX()`/`onDestroy` path must `removeCallbacks` every self-rescheduling
runnable the resource feeds, and `lastWsFrameAt`-style timestamps reset at resource creation,
not only on first success.

### Mid-task self-reroute (2026-09-25)

`route_task.py --self-reroute --topic <key>` re-homes a `running` task to another topic: state and
worker identity stay untouched, and the conversation root's `routed_to` follows. The destination
topic receives ONE plain route-queue entry — the standard target injection text, its `ref_id` the
new `task.rerouted` event's. The reason is a composite (`"<given reason> (task moved here mid-task —
continue the running work, do not start over)"`), stored on the row, in the event payload and in the
entry's header. The drain needs no change; a same-topic call is a no-op redelivery reusing the
stored event's `ref_id` and reason through `append_route_entry_once` (python writer only), and a
no-history call appends nothing. Verification: `pytest -k self_reroute` (moves, identity, queue
text, dedup, refusals) plus `-k headroom` (the briefing-margin growth gate) and the sync-twins trio
pin.

## Whole-conversation summary lines (2026-09-25, vi-1a2b3c4d5e6f) — mechanics

Operator report: a conversation row's title and recap (the list subtext) reflected only the
conversation's LAST turn. The incident conversation (vi-9f8e7d6c5b4a) was a four-turn
home-repair thread — a contractor-quote question → a mis-routed "pick the cheapest" reply → the
correction → a why-did-it-happen question — and ended titled "Why the 'pick the cheapest' mix-up
happened", so the subject the operator came for was invisible in the list.

Root cause: every completing worker rewrites `conversation_meta.title`/`recap` via
`task_complete.py --title/--recap` (the overwrite semantics are deliberate — CONTRACTS.md
§ Conversation summary lines), and the completion-time guidance asked only for "a short noun
phrase for the conversation" / "one or two plain sentences on what is happening and where it
stands" — turn-scoped readings the workers followed literally. All four workers in the
incident wrote their own turn's topic (the router's initial title, from the root turn, was
the only whole-conversation one).

Fix: the summary-lines sentence in the target injection text — both twins,
`TARGET_INJECTION_TEMPLATE` (`scripts/route_task.py`) and `buildTargetInjectionText`
(`src/bridge-writer.ts`), with golden copies `EXPECTED_TARGET_TEXT`
(`tests/test_worker_scripts.py`) and `SUMMARY_SEGMENT` (`src/tests/bridge-writer.test.ts`) —
now states the three lines describe the whole conversation, never just this turn: `--title`
names the conversation's subject and changes only when that subject really changed; `--recap`
covers the whole conversation and where it stands. The bot's closure bullet carries the same
clause (`context.ts`, `task-executor.ts`, `examples/bot-instructions.example.md`, the live
gitignored `bot-instructions.md`; pin `SUMMARY_STANDARD_BULLET` in `context.test.ts`).
Budget: the sentence grew 132 chars, so the steer-limit stress fixture's request shrank
1000 → 868 (render back to 3937 against `ROUTE_TEXT_MAX` 3950 — 13 chars of headroom, the
same boundary as before; `ROUTE_TEXT_MAX` itself is untouched). The incident conversation's
stored meta was corrected in place to a whole-conversation title/recap.

## Session auth: signed JWTs (2026-09-22) — mechanics

`src/jwt.ts` is a ~90-line zero-dep HS256 codec (`createHmac` +
`timingSafeEqual`, secret passed in — pure, no I/O). `signJwt` signs any claim
set verbatim (tests mint deliberately wrong claims); `verifyJwt` validates in
a fixed order — 3 non-empty base64url segments → header `alg === 'HS256'` →
signature compare (byte-length pre-check, then timingSafeEqual) → guarded
`JSON.parse` → `iss`/`sub`/`iat`/`exp` checks → `exp + 60s` vs the injected
clock — and never throws. Header `kid`/`jku`/`x5u`/`x5c` are parsed but
ignored; there is no key-reference resolution to attack.

The migration's one real runtime win: `authenticateSession` used to do a
`SELECT sessions` + `UPDATE last_seen_at` on EVERY request. Under JWT the
read path is signature-verify + `SELECT tenants` — the `sessions` table
became mint-time audit storage (`token_hash = sha256(jwt)`), never read or
written on auth. `last_seen_at` is stamped at mint and never updated.

The legacy opaque sha256 path was retired 2026-09-26 (`a91f2e4`) — every
Bearer verifies as a JWT, signature + claims → `SELECT tenants`; a token
failing verification is a 401 even when a matching audit row exists (the hash
lookup would authenticate any minted JWT under a rotated secret and silently
defeat the delete-the-secret kill-switch — the rotation-bypass rule). Before
retirement the dual-accept was a SHAPE partition for exactly this reason: a
try-then-fallback would have hash-looked-up `sha256(jwt)` rows. The two
dedicated rotation-bypass tests remain (tampered JWT with matching row → 401;
rotated-secret JWT with row → 401).

Secret resolution: `VOICE_INBOX_JWT_SECRET` verbatim → else get-or-create
`~/.pa/voice-inbox/jwt-secret` (`randomBytes(32)` base64url, `mode: 0o600`,
bare text — the VAPID precedent). Module cache keyed by
`(env value, paHome())` so PA_HOME-flipping fixtures re-resolve;
`__resetJwtSecretForTests()` is the in-process rotation seam. The var is in
pa's `DEPLOYMENT_ENV_SCRUB` so a deployment key can never ride a gate-run's
inherited env into a test process that mints real sessions.

Test fixture rule: every session-using test file pins
`process.env.VOICE_INBOX_JWT_SECRET` at module top UNLESS it already sets
`PA_HOME` to its temp dir before the first `createSession` (the three
screencast/live-input files). Files with the env pin: identity, routes,
conversations, thread-endpoints.

## Channel engine + demux (2026-09-26, channel wave W2) — mechanics

The voice-inbox server hosts the pwa dispatch surface itself; there is no second
service. `channel-engine.ts` drains `route-queue-pwa.jsonl`, one drain instance
beside a typed-route drain and a transcribe drain created at start
(`createRouteQueueDrain` + the two `createVoiceInbox*` factories out of
`loadEnginePa()` — the single lazy dynamic-import surface into `pa/dist`, so
`server --check` stays clean on a tree without a pa build). The gate is layered:
`PA_VOICE_INBOX_ENGINE !== '0'` is checked before any pa resolution, then pa
loads, then `resolveChannels(loadConfig().channels).pwa.enabled` decides. Any
failure returns the inert engine — `enabled() === false`, `kick()` no-op, the
pwa file untouched — which is exactly the rollback row.

Writers demux every append before taking the file lock. The registry `channel`
field wins; absent ⇒ chat `0` ⇒ pwa, else telegram. A channel literally
`enabled: false` demotes its appends to the other channel's
`default_conversation`, rewriting `chat_id`/`thread_id` and stamping
`fallback_from` as the LAST serialized key (contract v5).

`route-queue-pwa.jsonl` is created on the first pwa-targeted append. The heal
guards are per-file: the bot heals a pwa line out of the telegram file
byte-identical, the engine drops a telegram line out of the pwa file with a
warn, and a foreign line never injects on either side.

Lane stores (`lanes/<key>.json`, engine single-writer) hold `{version:1, key,
next_th, running[], queued[]}`. Dispatch resources are `pwa-<key>-th<n>` minted
from `next_th` — monotonic, never reset across a restart, so a stale kill or a
restart-adoption sweep can never collide with a live thread. Concurrency is
thread-shaped: `PA_VOICE_INBOX_PWA_LANE_MAX_RUNNING` else
`PA_MAX_RUNNING_THREADS_PER_TOPIC` else 10 per lane. Restart adoption drops
`running` rows as orphans (the pa fallback re-delivers) and repumps `queued`;
a corrupt store is preserved to `.corrupt-<epoch>` and replaced fresh.
`stop()` clears the sweep without awaiting in-flight dispatches.

Steer/cancel act on the lane store, resolved against the ledger every drain
tick (`voiceInboxConversationState` — a verdict frozen at routing time goes
stale). Interrupt on a pwa resource kills via
`stopWorkerByResource(resource, undefined, dispatchId)` and front-unshifts
`{origin}\n\n{STEER_PREFIX_INTERRUPT}{text}`; queue mode appends
`{STEER_PREFIX_QUEUE}{text}`. A steer aimed at a non-pwa resource is dropped —
the pwa drain never reaches across channels. Cancel purges the named lane's
queued+running rows whose `task_ids` hold the entry's `task_id`; the kill runs
only on an exact dispatch-id match. Lane PA_META accepts `question` (real
`task_input.py create` subprocess), `watch_job`, `kb_note`, gated `run_skill`
(regex + `PA_META_PROTECTED_SKILLS`); every other type is rejected into
`~/.pa/topic-brains/<key>/turns.log` as `_(action '<type>' is not available on
this lane)_`.

`0_0` is the reserved pwa inbox lane (`kind:'ops'` — `isRouteCandidateEntry`
excludes it, so its turns drain without competing with ordinary mints). Mint
paths: `route_task.py --create-topic --channel pwa` mints `0_<seq>` via
`mint_pwa_lane` under the registry lock (policy-exempt — chat `0` has no
bucket); `pa conversation mint --channel pwa` is the ops mint path.
E2E proof: `src/tests/channel-engine-e2e.test.ts` — five arms on a scratch
`PA_HOME` (create→mint→route→lane dispatch→complete, queue+interrupt steer,
cancel only proven, demotion, restart adoption, rollback) driving the REAL
python scripts through a subprocess `runTurnFn`.

Phase D mechanics (2026-09-29): the unified engine's pwa adapter (`src/pwa-thread-adapter.ts`) builds the prompt and
options with the legacy `prepareLaneDispatch`. It never surfaces FYIs, treats empty stdout as success (the worker
closes its own ledger task), and never marks tasks failed (the fallback re-delivers). `src/pwa-thread-steer.ts` is the record-store steer and cancel, and
`src/restart-adoption.ts` is the restart adoption.

## Drain ownership post-bot (2026-11-14, telegram-elimination WP-03) — mechanics

The plan's premise 6 ("transcription is driven by the bot's poll tick; retiring the bot
stalls every voice note") was only half-true. Verified call sites of the drain kick at the
pinned HEAD (`8e96ea8`):

- `projects/telegram-bot/src/main.ts:2616` — `voiceTranscribeDrain.kick()` per poll: the
  SECOND, redundant driver; dies with the bot (WP-12).
- `projects/voice-inbox/src/channel-engine.ts:837` — `pa.createVoiceInboxTranscribeDrain()`
  created by the vi server; `:946` — `transcribeDrain.kick({ bypassScanThrottle: freshKick })`
  on every tick; `:998-1005` — an unconditional `setInterval` sweep (`sweepMs` default
  5000, `:611`) keeps ticking regardless of queue state; route-queue appends schedule
  immediate fresh ticks (`kickPending`, `:932-935` + `:1019`). These SURVIVE the bot.

So the vi server already drives the drain continuously (5 s sweep + the drain's 5 s scan
throttle ≈ today's bot latency), for BOTH queue sources — the task arm and the dictation
arm share `kick`. Deep-planner decision (plan §2.2): the engine tick is the surviving
owner; NO new scheduling code. DK1 (`channel-engine-fresh-kick.test.ts`) pins it: a sweep
interval elapsing with no route-queue activity and no `engine.kick()` still kicks the
drain, and a route-queue append between sweeps (the real `registerRouteQueueKick` wake
path, `bridge-writer.ts`) kicks with `bypassScanThrottle: true`. Engine-off
(`PA_VOICE_INBOX_ENGINE=0` or `channels.pwa.enabled: false`) leaves the pa
`voice-inbox-fallback` job the only transcription driver — silent-stall backstop only
(CLAUDE.md "Voice pipeline").

## Command palette + lane provenance (2026-09-27, channel wave W4) — mechanics

The "Commands" sheet's server half is `src/command-palette.ts`, reached as
`GET`/`POST /api/v1/commands` below the session gate. `COMMAND_ALLOWLIST` mirrors
`command-router.ts`'s four fixed regex→`dispatchGitWorkflowSkill` mappings 1:1 —
the same parity the Telegram slash triggers carry — and a name outside the map
is 404, never a 400-with-echo. Execution is the lane-executor's verbatim detached
spawn (`pa run <skill>`, `detached, stdio:'ignore', shell:true, windowsHide:true`)
plus a bounded settle: the handler answers on the first of `spawn`, `error`, or
`COMMAND_SPAWN_SETTLE_MS` = 3 s. `200 {status:'started'}` is the only success
shape — `pa run`'s lock-busy is a wait of up to half the skill timeout, which no
HTTP ack can observe in bounded time, so it reaches the operator through the
skill's own delivery instead. A spawn error answers 500 and DELETES the dedup
entry so the same `client_id` can retry the never-started run; a silent 3 s
answers 200 + warn (a wedged spawn can never hold the request open).

Dedup covers the relay's at-most-once claim → client-retry window:
`${tenant_id}\x00${client_id}` (NUL-separated) in a per-instance Map, 600 s TTL, lazy sweep. A
restart forgets the window — accepted; the `pa run` git-workflow lock is the
second moat against a true duplicate. The limiter is `COMMAND_RATE_LIMIT` = 6
accepted POSTs / 60 s per tenant, evaluated AFTER dedup so a suppressed retry
never spends budget; a request rejected before the record point never enters
the window. Every command decision appends to `logs/command-audit.jsonl` —
outcomes `started`/`dedup-suppressed`/`rate-limited`/`unknown-command`/
`spawn-failed` with a fresh `s-<12hex>` ref_id each — a command-semantic record,
not a success log. `lock-busy` is deliberately absent (unreachable over HTTP) and
`client_id` wire-400s are never audited (WP-1 deviation ruling); audited
`command`/`client_id`/`detail` fields are clamped at the writer to
`AUDIT_FIELD_MAX` = 200 chars so an authenticated client cannot grow the log
unboundedly outside the rate budget.

The PWA side mints `client_id = crypto.randomUUID()` once per press — stable
across the sheet's own auto-retry — and the four notice strings are frozen plain
language (no ids, no technical terms; the result arrives as its own delivery).
`GET` returns names + labels only; the row's label doubles as the start notice.

Lane provenance: a lane asks the routing brain once per dispatch and stamps
the word that answer earned, from the single pa-core producer
`buildRoutingProvenanceEnv` — `router` when the router's chain and per-hop
model/effort were applied, `rule` for a lane pin, `floor` for today's static
order. The `'ladder'` literal is retired; it names rows written before
2026-09-29 and nothing writes it now. A `steer`-marked turn adds
`PA_ROUTING_STEER='steer'` + `PA_ROUTING_STEER_BY='operator'`
together-or-absent, and an effort projection rides `PA_ROUTING_EFFORT_PROJ`.
`placement`/`target` are never stamped — the lane does not place turns;
`PA_ROUTING_FAILOVERS`/`_HOP_FROM`/`_HOP_REASON` come from pa's per-cascade
failover-hop tracker (2026-10-30). Markers
live on the queued row's `steer` field: `'queue'`/`'interrupt'` from
pwa-steer's literal writes, `'deadline'` from a route entry's `steer_mode`;
fold texts and plain turns carry no key, and a `'wait'` steer_mode collapses to
`'queue'` (the wait pane row is unreachable on PWA lanes v1 — documented
asymmetry). These stamps are what light up the "How this was answered"
routing rows on PWA tasks.

**Lane-claims latency measurement (the WP-4 REPORT arm).**
`logs/lane-claims.jsonl` records one line per claimed turn —
`{ts, key, th, q_id, queued_ts?, queue_delay_ms?}` — appended in `pumpLane`
after `saveLaneStore` and outside the lane mutex (the mint is durable before it
is measured). `queued_ts` is the route-queue line's append ts carried through
the lane store; `queue_delay_ms = max(0, claimMs − Date.parse(queued_ts))`,
absent when `queued_ts` is missing or unparseable — honest absence, never a 0
that lies. Procedure post-deploy: the file's `queue_delay_ms` population IS the
create→dispatch latency; the expected bound is `≤ kickMinIntervalMs` (1 s)
`+ sweepMs` (5 s) on the append→claim leg under the current cadence — the kick
fires on same-process route-queue appends and ledger `changed` broadcasts, and
the sweep backstops anything the kicks miss. A REPORT reading this file is
required after landing; a pass/fail gate is not — the mechanism is the
deliverable, the file is the evidence.

## Notification tap opens its thread (2026-09-28, vi-043ff85a4383, wrapper v1.2.0) — mechanics

The wrapper's notifications used one shared tap PendingIntent: every tap opened
the app wherever it was. The deep-link contract is a URL fragment,
`<inbox-url>#c=<conversation_id>`, chosen over a query string because a fragment
never reaches the network — the navigation request stays byte-equal to the
cached shell's url, so the service worker's cache-first fetch still hits and the
offline fallback keeps working.

Three producers, one consumer:

- **Cold start** — `NotificationService.openAppIntent(conversationId)` puts the
  id in the `MainActivity.EXTRA_CONVERSATION_ID` intent extra with a
  per-conversation request code (`id.hashCode()`; `Intent.filterEquals` ignores
  extras, so a shared request code would collapse every conversation's
  PendingIntent into the last-posted one). `onCreate` reads the extra BEFORE
  `buildWebView()` and the first `loadUrl` carries the fragment. The page's
  `boot()` consumes it via `consumeNotificationLink()` after `showList()`, so
  the conversation sits ON a list history entry — its back bar returns to
  All answers instead of exiting the app.
- **App already alive** (`launchMode="singleTask"` → `onNewIntent`) — a fragment
  alone never re-runs boot, so the activity calls the page's
  `window.VIPage.openConversation(id)` seam through `evaluateJavascript`. On an
  older cached page without the seam it falls back to setting the fragment and
  reloading — the cold-start path consumes it identically.
- **Any link** targeting `#c=<id>` gets the same treatment; the fragment is
  cleared immediately on consume (`replaceState` to pathname+search) so a later
  reload never jumps back.

The shell rule applied: app.js changed → `SHELL_CACHE`/`SHELL_VERSION` bumped
to v110 together (sync-twins pins the pair). E2E-verified against a real server
(PA_HOME-isolated, pairing-code → JWT → real page in a browser): fresh load of
`/#c=<id>` boots into the conversation view with the fragment cleaned, back
returns to the list, and the seam navigates a live page. Wrapper APK rides at
`public/download/VoiceInbox-1.2.0.apk` (versionCode 6, same signing key).

## Mic capture error triage — the catch-all "permission denied" lie (2026-09-28, vi-110868de1187)

Operator report: microphone permission granted when asked, yet the app said
"Microphone permission denied or unavailable." Root cause was ours, not the
phone: `startCapture`'s catch had one string for EVERY `getUserMedia` failure —
busy mic, OS privacy block, no device, permanently-denied app permission all
printed "permission denied", telling an operator who had just granted the
prompt the opposite of the truth.

The fix (`micFailureMessage(err)` in `public/app.js`) triages by error name:
insecure context → secure-connection message; NotFound → no microphone;
NotReadable/TrackStart → mic busy or system-blocked; NotAllowed family →
split on the Android wrapper (UA contains `VoiceInboxApp/` — its denial path is
Android's own per-app Microphone permission, which the site prompt can never
grant, so the guidance is Android Settings → Apps → Voice Inbox → Permissions)
vs browser (`permissions.query({name:'microphone'})` distinguishes "granted but
browser needs a restart" from "site permission off → padlock site settings");
anything else → generic. WebView has no microphone Permissions API, so the
wrapper branch short-circuits before the query.

Gotcha worth remembering: the shell-version twin. app.js carries BOTH
`SHELL_VERSION` (line ~55) and the shell cache lives in sw.js — bumping sw.js
alone fails `sync-twins`/`comparison-renderer`/`device-surface` ("SHELL_VERSION
drifted from SHELL_CACHE") and makes every client's stale-shell signal
meaningless; the server SSE-compares the client's `?shell=` against sw.js and
nudges spurious forced reloads. Both twins move together on every shell change.
Verified: scoped suites 59/59 after the twin fix; landing queued as
tt-017ff4f1e745 (rides the same files as the deep-link wave).

## Mic triage: the granted-but-still-blocked case (2026-09-28, vi-33e18f1f63c5, wrapper v1.2.2)

The wrapper's NotAllowed message blamed the per-app Microphone permission even
when that permission was already granted — on Android 12+, the system-wide
mic switch (Settings → Privacy → Microphone) OFF leaves the per-app permission
reading granted while every capture fails. Fix: `NativeBridge.micPermissionGranted()`
probes the permission the page cannot see; `micFailureMessage` in app.js splits
the wrapper NotAllowed path into "permission off → Android Settings" vs
"permission on → the system-wide mic switch / a busy mic". Shell twins bumped
v111→v112; APK `public/download/VoiceInbox-1.2.2.apk` (versionCode 8).

## Mic triage for wrapper builds without the permission probe (2026-09-28, vi-d4ae9aaf4b40)

The v112 triage (above) only routes correctly on wrapper builds that carry
`NativeBridge.micPermissionGranted()`. On any older build the probe is absent
and the fallback re-blamed the per-app permission the operator had already
allowed — the exact loop vi-110868de1187 keeps hitting. `micFailureMessage`'s
wrapper branch now distinguishes three states: probe says granted → system-wide
switch / busy mic; probe says not granted → per-app permission; no probe at all
→ both causes named. Shell twins bumped v112→v113.

## Steer and queue screens (unified-routing-brain phase B, 2026-10-01) - mechanics

Three surfaces carry the redirect-or-wait choice. The REPLY SHEET asks it up front: a segmented control (`When should your message run?`) with `Redirect now` (stops the current work and starts yours immediately) and `After current finishes` (starts the moment it's done), preselected to Redirect, and the send button reads `Send & redirect` or `Send & queue` to match. The RECORDING SHEET asks it at stop time instead — the nudge becomes `Tap to stop and redirect` or `Tap to stop and queue`, and the stop button's aria-label follows. Either way the status strip above a running card prefixes `Working on: ` the task being displaced.

Two card states read the outcome. A RUNNING card offers `Redirect`. A WAITING card (per the WAITING rule in `CONTRACTS.md` § Serial conversations) reads `Waiting for the current task — next up` and offers `Start now instead` and `Cancel` in a `.waiting-acts` row. A list row shows `<n> waiting` for the whole conversation.

A landing that could not interrupt says so honestly — `Couldn’t interrupt — queued instead`. A Start-now failure reports `Could not start it now: <message>`. The expanded provenance view adds a `Confidence` row reading `low — a best guess`. Every follow-up, whatever it was sent as, answers with the same post-send notice `Sent.`

Operator decision Q6 (2026-09-29), settled: the card left behind by "Start now instead" keeps TODAY's cancelled-turn presentation — the request bubble plus the working step and any partial output, shown as cancelled — with the cancel note `Started now instead — see the newer message`. There is deliberately NO new collapse style for it, and while the task is still WAITING it renders the `.waiting-acts` row rather than that cancelled view. The three old `Sent — interrupting the current run.` notices are all retired to the single `Sent.`

One accepted limit (spec risk R16): a WAITING task cancelled while its steer already sits in a Telegram thread's `pendingInput` cannot be un-folded. The redirect path supersedes the thread anyway, so the stale pending input is never delivered; the app shows the cancelled card and the superseded thread, and there is no recovery path back to the waiting task.

## Local UI screenshots: JWT mint + headless Chrome over CDP (2026-10-03/04) — mechanics

Verifying operator-reported UI defects needs the REAL rendered app — the API alone hides layout and recap rendering (used for the card-recap strip wave). No URL-token seam exists (checked), so authenticate by minting a session JWT directly: HS256, key = `~/.pa/voice-inbox/jwt-secret` (raw bytes, strip whitespace), header `{"alg":"HS256","typ":"JWT"}`, payload `{"iss":"voice-inbox","sub":"t-1000000000","iat":now,"exp":now+3600,"jti":"<any>"}`, base64url no padding. Then `localStorage.setItem('vi.session_token', <jwt>)` ON THE APP ORIGIN (`http://127.0.0.1:8787`) — localStorage is per-origin, so navigate to the app first, set, then reload. Tokens are 1h by default; a screenshot run failing with the login screen usually means an expired token.

Drive: headless Chrome (`--headless=new --remote-debugging-port=<port> --user-data-dir=<fresh dir>`) + Node 22's built-in WebSocket global against `http://127.0.0.1:<port>/json`; `Page.navigate`, `Runtime.evaluate`, `Emulation.setDeviceMetricsOverride` (412×915 mobile), `Page.captureScreenshot`. The app's `navigate('conversation', id)` is callable from Runtime.evaluate once boot() has run — wait ~1.5–2.5 s after navigation, or the call lands before the function exists and you screenshot the list instead.

Gotchas, each cost real time:
- `chrome.kill()` kills only the launcher — the whole headless tree ORPHANS and the next run's port bind silently hits the OLD chrome. Kill by captured PID with a full process-tree kill (`Stop-Process`/taskkill /T) and grep cmdline (`--headless`) — never by image name (operator rule). Sweep orphans between runs.
- Git Bash mangles `taskkill /PID` into a path (`D:/Program Files/Git/PID`) — use PowerShell `Stop-Process -Id <pid>` or `taskkill //PID`.
- `sed`-editing the driver script (port/profile swaps) has silently broken argv order — regenerate the invocation rather than patching it.

## Single notification + a switch-off path for the always-on notice (2026-10-06, vi-4612a44ad338, wrapper v1.2.4) — mechanics

Operator report, two items: every conversation's alert arrived as its own line
item in Android's notification panel, and the persistent "Watching for
questions and answers" line should go.

**One notification (first ask).** `NotificationService` no longer posts one
notification per conversation (`conversationId.hashCode()` ids); every notice
lands in ONE slot (`UPDATES_NOTIFICATION_ID = 3`) through a pure-Java
`NotificationPlanner.Aggregate` (newest first, `MAX_LINES = 5` — InboxStyle
renders at most five lines). One event keeps its own titled card exactly as
before; several read as `Personal Assistant — N updates` with one line per
event — the same copy the PWA's own coalesced burst uses (app.js maybeNotify,
v101). The card rides the newest event's channel (both channels stay loud), a
tap opens the newest conversation (deep link unchanged), and dismissal resets
the aggregate: `pollOnce` checks `getActiveNotifications()` before adding new
notices, so the next event starts a fresh card instead of resurrecting what
was already seen. JVM planner tests grow four aggregate cases (51 checks).

**The always-on line (second ask).** Android requires a foreground service to
show a notification, and the system bumps an app-created IMPORTANCE_NONE
channel back up (AOSP NotificationManagerService: "Increase the importance of
foreground service notifications unless the user had an opinion otherwise") —
no app-side trick can hide it; only a USER channel toggle is respected (the
same constraint ntfy documents for its instant-delivery service). What the app
can do is make that toggle one tap: `MainActivity` offers a one-time dialog
("Hide the always-on notice?") that deep-links to the connection channel's own
settings row (`Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS` +
EXTRA_CHANNEL_ID), offered only while the channel is still on and
notifications are enabled, with a toast confirmation when the operator returns
with it off. `createChannels` became static `ensureChannels(Context)` so the
activity reads the channel state without racing the service's onCreate.

APK `public/download/VoiceInbox-1.2.4.apk` (versionCode 10, same signing key
`f3b43e1674db86aaa7945ea62f25b114ab64b747c6d5793001e860d775fd5ab8`); the
served URL's bytes hash-match the built file. No shell change — app.js
untouched, no SW twin bump.


## UI redesign phases 1-3 (2026-10-14..17)

Phase 1: status spine on list rows (state-colored .row-spine-*), row anatomy (title/summary/one .row-meta line), radius+type token scale (--r-sm/md/full, --text-xs/sm), topbar icon-only <=420px, dismissible notif banner (vi.notify_banner_dismissed). Phase 1.1: inter-row hairlines removed (whitespace grouping). Phase 2: desktop master-detail split >=1024px (.split-wrap two-slot grid, #split-list 400px | #split-detail; phone never builds it; state.listSignature split from conversation-refresh signature; markSelectedRow no-ops for absent ids). Phase 3: archive month-group headers (.archive-month), triage re-anatomy (spine + one meta line + .row-failed ring), dashboard .stat-row grid + .list-block-title headers, kb group headers, login spacing, share-page #share-turns bottom clearance (share.js untouched). Structural pins: styles.css appends BEFORE .chip-flash (T4c last-rule); no undeclared var() tokens (T1); .ann-mark 3px and :focus-visible 4px are documented-deliberate radius exceptions (desktop-split P2 allowlist); whole-app vm sandboxes stub window WITHOUT matchMedia (guarded-init); read-state sandbox needs sliceFunction stubs per new sliced collaborator. Harnesses: scratch/ui-redesign/verify/ (shoot-fresh/shoot-nosw = SW-kill + cache-disable; pixdiff; verify-v/shoot-verify = structural probes).

## Ready bulk bar (2026-10-18, vi-4b1dc98517b9, shell v147)

One slim bar above the first Ready row once two or more live-band rows read
Ready (`readyBulkBar` fed from `renderListBody`'s `readyRows` — the failed
bar's idiom and skeleton, `.ready-bar` shares `.failed-bar`'s CSS): a count
plus one "Mark all read" action. Selection mode leaves it out — the failed
multi-select owns that header. `markReadyConversationsRead(rows, button)`
posts the thread-view endpoint (`POST /conversations/:id/viewed`, body `{}`)
once per row whose current answer is unviewed, skipping rows the page already
posted for (`viewPosts` registration, dropped again on failure — the same
store `postConversationViewed` guards, so an open can never double-post) and
disabling the button while the posts fly. No confirm sheet: the write is the
same low-stakes one a thread open performs, and the server-side rule (write
only while the answer is unviewed) is the only gate — a row that turned
Viewed mid-flight no-ops. Full failure says "Could not mark those as read"
and re-enables; partial says how many of how many; a session-expired post
goes silent (login is already up). The list refresh is forced either way.
Harness: `src/tests/select-mark-read.test.ts` (originally
`ready-bulk-bar.test.ts`; superseded the same day by the course correction —
see the next section; re-pinned capture-bar's shell-version pin to v147 per
wave convention).


## Select-and-mark-as-read (2026-10-18, vi-19c1b3e037c7)

The course correction over the ready bar: "I mean select and mark as read
like in mail inbox". The blanket "Mark all read" is retired — the ready
bar's one action is now Select, which opens selection mode with the Ready
rows prechosen (two taps to clear the pile, and the choice retained).
Selection mode itself generalized: `state.failedSelect` became
`state.selected` (any row, any band — a row's long-press Select, either
bar's Select), the failed bar became the shared `bulkBar`, and its
selecting branch now leads with Mark as read — enabled when any chosen row
carries an unviewed answer, the same `unreadAnswer` predicate the post loop
reads, so the button never offers a mark the posts would skip.
`markConversationsRead` (ex `markReadyConversationsRead`) posts
`POST /conversations/:id/viewed` body `{}` once per unviewed answer —
viewPosts registration/drop, no confirm sheet, the server-side unviewed
gate as the only gate, all unchanged — then ends selection (the sibling
Retry/Cancel idiom, on partial and all-fail alike) before a forced refresh.
Full success is silent; partial says how many of how many; all-fail says
"Could not mark those as read"; a 401 goes silent (login is already up).
The hoisted selection
bar renders above the whole body — including over an empty live band, where
the old in-band selection header would have vanished — and `renderView`
ends selection on any navigation, so the archive can never hold a dead
selection; an emptied list ends it too, and the row sheet's Select appears
exactly where the list body renders (list view, plus the split desktop's
list pane beside an open conversation — never the archive). Naming: the old
`failedSelect` name described the feature's origin, not its scope.

Harness: `src/tests/select-mark-read.test.ts` (source pins + real-slice
behavioural arms; its placement arms walk the band nesting the old file's
never matched). Shell bump v148 (adversarial-verify catch: the operator
having seen the v147 bar is what triggered this correction, so v147 has
reached a device and this wave needed its own bump); the read-state test's
bulk-bar arm was re-pinned to the new names — the same wave that deletes a
pinned behavior must grep `src/tests/` for `sliceFunction('<old-name>')`
consumers, not just its own test file.

## § tap-coords — Screencast tap-coordinate contract: conversion mechanics + harnesses (2026-10-14)

Rule (CLAUDE.md): the pane sends coords in the frame it DISPLAYS; the bridge converts frame px to CSS px per kept frame. Mechanics: `img.naturalWidth/Height`; status dims only pre-decode — the status poll lags a size change ~2 s. `frameCssScale` = screencast `metadata.deviceWidth/Height` over the JPEG's SOF dims; keepalives use `Page.getLayoutMetrics`. Pre-fix the bridge sent frame px as CSS px — viewports above the 1024x768 default capped taps off.
Harnesses: `~/.pa/topic-brains/-1000000000000_29/scratch/tapfix/` (`run.mjs`, `bridge_e2e.mjs`). Unverifiable without a phone: Android soft-keyboard/visual-viewport shifts in native fullscreen.

## § soft-keyboard — Live screencast soft keyboard opt-in: mechanics + harness (2026-10-14)

Rule (CLAUDE.md): take-over, taps, scrolls and long-presses never focus `.live-type`; only the fullscreen toolbar's `Keyboard` toggle (`setLiveKeyboard`, `liveInput.kbd`) focuses it, and only while on does `refocusLiveType` re-raise the keyboard after a gesture.
Harness: `scratch/tapfix/kbd.mjs` (`LIVEPANE=<alt file>` for before/after).

## § tap-marks — Tap marker ring + gesture-safety signatures: mechanics + harness (2026-10-14)

Rule (CLAUDE.md): a SENT tap/longpress draws a ring only when `postInput` returned true; multi-touch start cancels a queued tap; a real layout change cancels in-flight gestures and queued taps; taps within the resize-quiet window are dropped. Mechanics: ~44px ring (`.live-mark`, filled `.live-mark-long`) in a `.live-marks` layer riding the img's view transform; positioned from the POSTed page point at POST time (`liveMarkLayout`). A REAL layout change = `liveGeomSig` window+viewport box differs (resize/orientation/visualViewport); quiet window is `LIVE_RESIZE_QUIET_MS` (300). The signature also guards a late resize (headless emulation delivers it 250ms+ after reflow).
Harness: `scratch/tapfix/gest.mjs` (`LIVEPANE=<alt file>`; `gen_before.py` builds the reverted copy).

## § step-snaps — Step snapshots checkpoint-only: pins + real-Chrome harness (2026-10-14)

Rule (CLAUDE.md): snapshots write ONLY on `task.input_needed`, `task.input_received` and `task.completed` (cap 6/task, newest kept); `task.progress` NEVER snapshots — per-step shots flooded conversations and saturated the relay. The app loads snaps lazily (IntersectionObserver), caches blob URLs per (task,event) per session, auto-loads only the newest 3 snap turns; older ones sit behind a 'Show screenshot' tap.
Pins: `step-snapshots.test.ts` (SS-3/4/6); real-Chrome fetch-count harness `scratch/snaptest/snaptest.mjs` (`TEST_PUB=<alt public dir>` for before/after).

## § inline-md-tests — Inline-markdown renderer test harness gotchas (2026-09-28)

`sliceFn`'s `\nfunction ` boundary makes the extractLinks slice swallow the EMPHASIS_RE const line — never re-prepend a const a slice already contains. Slice/eval INSIDE each `it`, not at describe-collection time — a collection-time throw leaves `node --test`'s exit code at 0, silently defusing a discrimination proof. The tappable-link and mixed-line tests are the real discriminators. The >1000-char-URL case passes even with the markdown pass unwired — the bare-URL pass extracts the URL from inside `[label](...)` identically (mutant-proven 2026-09-28). Known boundary: the tiered "IN SHORT" lead and `itemDetailLine` are deliberately text-only — no inline links.

## § canfail-neuter — Can-fail neuter technique, full recipe (2026-09-29, WP-5 proofs)

Neutering a steer/gate condition with a literal `if (true)` / `else if (false)` FAILS TO COMPILE (TS18048 — the dead branch is still type-checked), and a failed build leaves dist stale so the runner refuses (AI-180). The working neuter is a runtime flag the compiler can't fold: `else if (!CANFAIL_FLAG)` with `const CANFAIL_FLAG = true;` atop the function. Revert + rebuild + re-run green before reporting; verify with `git diff` (must be empty). A neuter inside `public/app.js` needs no rebuild dance — but `git diff` on app.js is NOT empty in a shared tree, so verify the revert with a pre-neuter file HASH, not `git diff`.

## § sw-cache-shots — Screenshot harness service-worker cache: mutant-shot procedure (2026-10-15/18, UI-redesign verifies)

`scratch/ui-redesign/shoot.mjs` (and any fresh Chrome profile) registers the PWA's service worker on first load. The cache-first shell serves CACHED styles.css/app.js — an injected CSS defect re-shot without a shell bump looks IDENTICAL to the clean shot (observed live). Before the mutant shot: unregister the SW + `caches.delete` + `Page.reload {ignoreCache:true}` (pattern: `scratch/ui-redesign/verify/shoot-nosw.mjs`). The unregister→reload clear itself RACES the page's own SW re-registration (2026-10-18, phone-fixes verify): a mutant cached by an earlier run kept serving through two clear+reload cycles and poisoned the next run's load-1. Durable pattern: CDP `Network.setBypassServiceWorker {bypass:true}` on the tab before any load (pattern: `scratch/ui-redesign/verify/phone-fixes-shots.mjs`).

## § scratch-mirror — Scratch-mirror mutation proof for dist-consumed tests, recipe (2026-10-03, D12 verify)

Copy `dist/` to `scratch/<x>/projects/voice-inbox/dist` (SAME DEPTH), junction `scratch/<x>/pa` → the real `pa` AND `scratch/<x>/projects/voice-inbox/node_modules` → the real one (mirrored tests resolve `../../../../pa/dist` and bare `yaml` by walking up), run `node --test` on it, mutate the mirrored module, re-run. Sanity-run the UNMUTATED mirror first (red must be the mutation's doing, not the mirror's). `rmdir` the junctions BEFORE any recursive delete — `rm -rf` over a junction follows it.

## § idem-mechanism — Second-run idempotence tests must reach the mechanism (2026-10-02, D14 verify)

Running a migration twice can pass while the mechanism under test never executes. Observed: run 1 cancelled the records, so run 2's dedupe loop was dead code — disabling the `have.has(k)` check still passed 6/6. A crash-mid-flight state (side effects saved, records not yet cancelled) must be constructed by hand. Pin: `pwa-lane-migration.test.ts` MG5b, mutant-proven.

## § formset-renderer — Structured form-set renderer + drafts: flow mechanics (P4)

Rule (CLAUDE.md): a `form-set` renders an interactive one-step-per-screen flow; the back walk is DERIVED from answers each render, never stored; `locked` steps carry the worker's answer. Mechanics: choice and confirm tap their option and slide on ~200 ms; choice steps carry a typed escape lane, text and file steps take an explicit Next. Back walk: visited indexes recomputed from answers each render — a backward branch is terminal, a self/unknown target ends or falls through to declaration order, a changed earlier answer prunes its stale trail.
Drafts live per task at `vi.formset.<task_id>` (`{answers, at, done, updatedAt}`, 30-day lazy sweep). File answers persist as File objects in page memory only — a restored filename is dropped and re-asked. `submit` = `create-task` (default) or `update-conversation` (both `continuesTaskId` — a follow-up into the answer's conversation, never `feedbackAbout`), or `save-only` (the done-marked draft is the record — never with a file step). A malformed `steps` payload falls through to the readable step list, never a blank card.

## § structured-renderers — Remaining structured types + guide persistence: render mechanics (P5/P3)

Rule (CLAUDE.md): `listing`/`guide`/`summary` renderers are compact rows / numbered checklist / section cards; guide marks persist at `vi.guide.done` via the P3 saved-item store; a worker-seeded `done: true` fills a task with no stored list and an emptied seed stays `[]` so an unchecked default never resurrects.
Mechanics: item-level `summary`/`description`/`points`/`done` are shape-checked when present — permissive; unknown fields still pass. Guide persistence: `toggleNameInStore`, head count + progress bar repaint every toggle; `nameStore`/`nameStoreList`/`nameStoreHas` are the generalized store, `isItemSaved`/`toggleSavedItem` the vi.saved wrappers. Structured actions: `call` → `tel:`, `link` → a new tab, `task` → `createTask({ text, prompt, continuesTaskId: task.task_id })` (the next turn of the answer's conversation — never `feedbackAbout`, the "Give feedback" marker), `save` → a `vi.saved` localStorage bookmark (`{ "<task_id>": ["<item name>", …] }`, toggling, 200-task bound, `Saved ✓`), `share` → `navigator.share`, its control NOT rendered where the API is absent. A tapped `task` control disables one-shot; a save toggle repaints its label in place (`applySavedLabel`). NULL, unparseable, or an empty structured render falls back to the markdown path; other types keep the P1 fallback.
`comparison` renders as item cards — one DOM, a swipe row under 680px and a grid above, per-item action controls — behind the markdown tier gate, item names as chips. The `surface` field picks the comparison container's STARTING layout class: `cmp-phone` keeps the stacked/swipe layout at any width, `cmp-desktop` the grid.

## § sync-twin-extraction — sync-twins source-extraction regex gotchas (AI-405 era)

The pa fixture guard: `FIXTURE_SCHEMA_SQL` hand-copy is name-set-guarded against `LEDGER_SCHEMA_SQL` in BOTH directions (AI-405 guard, 59520e9). A schema change that skips the fixture copy turns pa's scoped run red, naming the drifted column. The guard compares NAMES only — a type/constraint-only change still needs the same-wave human copy.
Source-extraction regexes in sync-twins: `exec(...)?.[1]` needs a CAPTURE GROUP. A lazy `\n}` anchor stops at the builder signature's own column-0 `}` (the `input: {...}` param object) — anchor on `): string {` like the target-template pin does.

## Annotation-comments repro harness (2026-10-21, annotation-comments WP-D)

`C:/example repo/scratch/annotation-comments/` contains the verification harness for the annotation-comments wave. It mints a 30-minute session token from the live `jwt-secret` at run time, drives the CDP Chrome on port 9222, bypasses the SW and answers every non-GET `/api/v1/*` request with a fake 200, so nothing reaches the ledger. Scripts: `repro.mjs` (Save race), `repro2.mjs` (view defects: pre-line, scrollable sheet, chips only on voice), `repro3.mjs` (batched messages = one turn). They seed and then delete one `vi.annotate.*` draft key. Run with `node scratch/annotation-comments/repro.mjs` (etc.) against a live server.

## § audio-playback — Audio playback funnel: exit sites + in-flight race mechanics (v129, 2026-10-08)

Rule (CLAUDE.md): every playback exit funnels `stopAudioFor(taskId)`. Mechanics: entries carry `restore` (rebound on re-render). Exit sites: the play button's stop tap, `onended` (BOTH audioPlayer branches), the error/catch paths, `renderView`'s leave-/different-conversation branch, and `showLogin` (direct on 401, bypassing renderView).
In-flight-fetch race: the play tap CLAIMS the map slot (`{audio:null,...}`) BEFORE `fetchAudioUrl` awaits, so a navigation mid-fetch runs `stopAllAudio()` over the claim. The resume bails (revoke the fetched blob, never play) when the claim is gone or already superseded — the existing map claim, not a view/conversation re-check, is the cancel signal. Pins: `vi-play-stop.test.ts` PS1–PS7; PS7 fails on pre-fix code.

## § live-screencast-mechanics — Live screencast stores + file layout (AI-246, 2026-09-14)

Rule (CLAUDE.md): in-memory stores only — frames and queued input never touch disk; token split (bridge `screencast_ingest_token`, PWA paired-device Bearer); fullscreen-gated input; view-zoom LOCAL.
Mechanics: `screencast-store.ts` is newest-frame-only, TTL-evicted; `taskDetail.live` = `store.has(id)`, routes-derived, no ledger column. The input queue (`screencast-input-store.ts`) is in-memory, bounded per-task. File layout: all `/api/v1/live/*` routes live in `routes-live.ts` (`handleLiveRoute`); all PWA pane code lives in `public/live-pane.js` (classic script, loaded BEFORE app.js — its boot() reaches `stopLiveWatch()` during its own eval). View-zoom: pinch/double-tap transform the image, never the remote page.

## § ui-forms-mechanics — Attachment staging, notice slots, image overlay: UI mechanics (2026-09-15, v62)

Rules (CLAUDE.md keeps the one-liners): `makeAttachmentStaging()` returns `mediaButton`/`fileButton`/`openMediaPicker`/`openFilePicker` — NOT `button`/`openPicker`; `opts.picker` in `openTextSheet` is a STRING, not boolean `true`; every transient notice slot div carries `aria-live: polite`; `openImageOverlay` needs tabindex AND the scrim focus call.
Mechanics: media input has `accept: 'image/*,video/*'`; file input is unrestricted. All three sheets (recording, feedback, text) render `staging.mediaButton, staging.fileButton`. The notice-slot list: `#list-notice-slot`, `#system-body`, `#triage-notice-slot`, `#archive-notice-slot`, `#kb-rows`, `#kb-notice-slot`, `#conv-notice-slot`, login error notice — without `aria-live: polite`, screen readers are silent on every state change; new notice slots must add it. `openImageOverlay` carries `role: dialog`, `aria-modal: true`, `tabindex: -1`, an `aria-label`, focuses the scrim on open (`scrim.focus()`), and handles Escape to close — the `tabindex` without the focus call is dead, both must be present.

## § f1-briefing-fallback-coverage — pa-side fallback composer briefing gate + steer-clamp corner (2026-10-19, WP2/AI-494)

Rule (CLAUDE.md): a continuation entry ALWAYS carries the briefing block; a composed continuation lacking it is refused.
WP2 mechanics: the fallback composer (`pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts` x2, stale-routed + dead-dispatch) keys on `conversationBriefingFloor` (never `CONVERSATION_BRIEFING_MIN`) over a WP-2-clamped request (truncate + task_request.py pointer; the clamp rides the DELIVERED text, not just the budget). On a refusal the task stays routed for the existing retry/lap-cap ladder. In the WP-2 degenerate corner the fallback composes WITHOUT an attachments segment (attachments stay in the ledger), so the request degrades to the pointer, never the block; the truly-uncappable corner refuses loudly. The drain's deadline-release arm skips the briefing consult + prepend when the entry text already carries `Conversation so far (` (post-F1 the route composer bakes it in; a released steer must not double-brief); absent => prepend as before, seam and budget math untouched. The two pa files each hold their own `Conversation so far (` literal (the head template is private to the producers); move them together.
AI-494 corner (OPEN): re-measured post-c26d443, the pointer-only steer base is 3476 chars, so the minimal entry (no reason/attachments/device) plus the floor block is 3844 > the 3800 `STEER_ROUTE_TEXT_MAX` cap; the floor grows 1:1 with the ledger path length (pytest tmp paths leave the three corner tests unsatisfiable and drift further with each pytest run number).
WP3/WP4 detail: the head renders INLINE after the request in TARGET_INJECTION_TEMPLATE (hence no line-start anchor; spec deviation recorded in the WP3 report). An absent/foreign/wrong-shape head is treated as ABSENT per each site's WP1/WP2 semantics (refuse or refresh; outcomes unchanged). `sync-twins.test.ts` asserts the head prefix, id-escape class, turn-count tail + trailing newline and unanchored shape identical across the three scanners.

## § annotation-comments — durable recordings, validation, send-time steer, cue-point splice, one turn (2026-10-21/22)

## § annotation-comments — CLAUDE.md sub-bullets moved verbatim 2026-11-04 (budget)

Moved from CLAUDE.md so the brain file stays under its 74,900-char budget; the parent rule bullet (detail pointer) stays in CLAUDE.md. This section already owned these mechanics (above).

- **Durable recordings**: IndexedDB `vi-ann-audio`, store `blobs`, from the recorder's `stop` until a confirmed send or Remove; a reload or app update keeps them. Every call is try/catch + timeout and degrades to memory-only; `annLostVoiceNotice` fires only on genuine loss.
ts`) rides the channel engine tick, no new timer. It closes a record whose voice tasks have all finished (queued at once; running after 3 min continuous, stopping a verified-live worker by its dispatch id), supersedes duplicate live records for one task (`pickTaskOwner`; two LIVE workers only warn), re-dispatches an orphan record in-store, and logs `lane dispatch start overdue` once per run. The fallback defers a `0_*` row a lane record covers, and liveness is pa's `classifyLaneRun`, never a second predicate. `status_detail` (`src/lane-status.ts`) is the ONE status text on the API; the client never derives a reason. Texts and log lines: `docs/voice-inbox-operations.md`.
- **Doctor seam (2026-10-26)**: ONE producer — `pa/scripts/doctor/doctor.sh`, spawned as `bash <script> --
- **Doctor false alarm fixed (2026-12-01, operator feedback "Fix the doctor")**: the Doctor card said no AI helper had responded while the battery had probed nothing. Bash was started with a PATH lacking Git's `usr/bin` (the server is launched from a scheduled task), so `build_ladder` died under `set -u` and came back empty; the same false alarm had already appeared on 24 Nov. `handleDoctorRun` now passes a full environment with the bash directory first on PATH, and `doctor.sh --app-json` reports an empty line-up as `BLOCKED` "could not run its helper probes" (exit 1) and an all-quota/cooldown line-up as untestable, while keeping the committed mapping for real outcomes through ONE result/report writer. Six REAL-battery tests in `doctor-api.test.ts` (real script text, stubbed line-up/probes) pin the mapping; five were proven to fail on a defective intermediate mapping. Contract: `src/CLAUDE.md` § Doctor engine.
  - **Bare annotations are impossible**: Save needs a typed comment OR a recording, review Send and `submitAnnotationReply` refuse otherwise, and a highlight closed without Save is not kept. The recorder's `stop` listener is the ONLY writer of `voiceSecs` and the blob, and Save and Remove `await` it.
nswer (OD-4; `awaiting_input` members are never closed), and the client renders one turn (`groupCombinedTurns`: merged requests, one work block, one answer). A multi-id dispatch prompt ends with `oneTurnContract(ids)` (pa `lib/steer-compose.ts`): ONE answer, ONE `task_complete.py` call on the first id. Contracts: `CONTRACTS.md`.
- **Lane reconcile (2026-10-22, dispatch-durability)**: PWA `0_*` lane records are reconciled ONLY in-server — `reconcilePwaLanes` (`src/lane-reconcile.
  - **Send-time steer**: reply sheets (`submitAnnotationReply` and the ordinary text/voice sheet) recompute steer and `continuesTaskId` at SEND from the live `state.conversation`, never at open time. Review rows have Edit.
  
- **Phase B — one turn (2026-10-21)**: a batched message is ONE turn. A turn marker is written at dispatch (`task_steer.py turn`: `turn_group` + `turn_tasks`), one completion closes every `routed|running` member `done` with `answered_in` and a copy of the a
- **Per-slot transcripts ride RIFF cue points**: the client writes a `cue ` chunk and pa slices the stitched WAV per segment. `task_transcribe.py --segments-file` then fills each 🎙 slot line (`(nothing audible)` if empty; a count mismatch appends as before).


Rule (CLAUDE.md): see the Annotation comments, Phase B and Lane reconcile bullets.

Mechanics:

- Save/stop ownership: the recorder's `stop` listener is the ONLY writer of an annotation's `voiceSecs` and blob; Save and Remove `await` the stop (the race the repro harness reproduces).
- Durability (WP-A7, OD-1): IndexedDB `vi-ann-audio` / store `blobs`, keyed by annotation id. Written by the stop listener, read lazily by `annHydrateConversation` (conversation poll, review open, send), deleted on a confirmed send, on Remove and when an empty highlight is dropped. A failed read is NOT a verdict: only a successful read that finds no row marks a recording lost (`annHydrateTried`); a transient failure retries on the next open. A hydrate-tried guard must be cleared on a failed read, and a sheet-close cleanup must never treat "blob not yet hydrated" as "empty".
- Validation (OD-2): Save is disabled until a typed comment or a recording exists (`.ann-save-hint`); review Send names the offending `Comment N (“quote”)`; `submitAnnotationReply` refuses defensively. `ANN_BARE_HIGHLIGHT` and the `(highlighted, no comment)` compose branch were never built.
- Send-time steer (OD-5): `submitAnnotationReply` resolves the conversation at send from `state.conversation` (or the captured fallback); the ordinary text/voice reply sheet recomputes `opts.steer` at send the same way. Existing pins (`steer-queue-ui` UQ7, `app-steer-default`) require the literals `steer: choice ? choice.mode : opts.steer` and `steerMode || replySteerMode(conv)`, so the code rebinds before the call.
- Cue points: the client writes a RIFF `cue ` chunk after `data`, one cue point per voice segment; pa's transcription step slices the stitched WAV at the offsets and `task_transcribe.py --segments-file` splices per-slot texts into the caption. Review Edit: tapping a marked passage opens that annotation.
- A `public/*` file edited after its shell bump was served needs its own bump; check the server's request log for `/sw.js` and `/app.js` fetches between the bump and the edit.
- One turn: `task_steer.py turn` writes the marker at dispatch; `task_complete.py` closes the members; the client groups by `turn_group`.

## § f1-briefing-fallback-coverage — verbatim CLAUDE.md text (moved 2026-10-23)

Moved from the CLAUDE.md bullet "A continuation entry ALWAYS carries the briefing block" so the brain file stays under budget; the rule itself stays there.

**A continuation entry ALWAYS carries the briefing block, steer included (F1, 2026-10-19)**. The old `briefing=""` steer contract ("a steer lands in a worker that already holds the conversation") was the verified vi-f297dc3cd5f6 misdirection. A queued steer (`tasks.steer_mode` set) is a fresh worker's ONLY context.

All `route_task.py` composition sites gate on `conversation_briefing_floor` (never `CONVERSATION_BRIEFING_MIN`), clamp the request via `build_route_base(max_text=…)` (steer uses `STEER_ROUTE_TEXT_MAX`), and a composed continuation entry missing `Conversation so far (` refuses the route loudly.

Covered same day (WP2 follow-up): the pa-side fallback composer (`voice-inbox-fallback.ts` ×2, stale-routed + dead-dispatch) keys on `conversationBriefingFloor` over a clamped request, and REFUSES a composed continuation re-delivery lacking `Conversation so far (` (no append, ONE `voice-inbox-briefing-missing` page, task left routed for the retry/lap-cap ladder). A briefing THROW still falls back to the plain unbriefed render (E32/E33). The two pa files each hold their own `Conversation so far (` literal: move together. Clamp and degenerate-corner mechanics: `FEATURE-NOTES.md` § f1-briefing-fallback-coverage.

The drain's deadline-release arm skips the briefing consult + prepend when the entry text already carries `Conversation so far (` (post-F1 the route composer bakes it in — a released steer must not double-brief). Absent ⇒ prepend as before, seam untouched, budget math untouched. The two pa files each hold their own `Conversation so far (` literal (the head template is private to the producers) — move them together. WP3 (same day, spoof-hardened): presence = the OWN conversation's full head line, never a bare literal — every scanner (`route_task.py` `carries_own_briefing_head`, fallback ×2 + drain `carriesOwnBriefingHead`) matches `Conversation so far \(<own id>\): \d+ earlier turn\(s\), oldest first.\n`.

A quoted/foreign/wrong-shape literal is ABSENT (refuse/refresh per site). The head renders INLINE after the request, so there is deliberately NO line-start anchor. A steer entry with no prior turns renders byte-identically to pre-F1. Pins: `tests/test_steer_continuation_briefing.py` (incl. spoof cases), S1 in `tests/test_route_steer_budget.py`.

WP4 (2026-10-19): the three WP3 scanners are twin-pinned — `src/tests/sync-twins.test.ts` extracts all three predicate bodies and asserts the head-shape contract identical (details: FEATURE-NOTES § f1-briefing-fallback-coverage). Edit all three copies in one commit. The steer clamp rung's degenerate corner stays OPEN (backlog AI-494): the minimal pointer-only entry plus the floor block exceeds the 3800 `STEER_ROUTE_TEXT_MAX` cap, so no caller-supplied degradation closes it (numbers: same FEATURE-NOTES section).

## § claim-time-continuation — verbatim CLAUDE.md text (moved 2026-10-23)

Moved from the CLAUDE.md bullet of the same name so the brain file stays under budget; the rule summary stays there.

**Claim-time continuation (AI-426, 2026-10-17)**: a queued-steer record whose steer-time continuation fell through is retried AT CLAIM in `firePwaRecords` (`claimTimeContinuation`: only `pwa.steer==='queue'` + conversationId + seam present. The optional `steerPrefixFor` lane seam strips the queue prefix — absent, the goal rides verbatim). On accept: wake, then `cancelOneThread` (a failed cancel warns and SKIPS the fire — the text is durable in the woken incumbent. Never a fall-through), then pump, never dispatch.

Pins assert no consult was ACCEPTED, not zero consults. `firePwaRecords` is async, per-record try/caught (a throw cannot starve siblings). The wake text is `pwa.leanGoal` when stored (contract v8; `pwaLeanText` drops a lean payload over the 4000-char lane-input cap, falling back to full text). The gate skips a record already holding `pendingInput`: a wake keeps `pwa.steer`, so without the skip a woken record re-continued at claim, losing the new turn (pins PA20, PA23, PA24).

## § signin-card-link — verbatim CLAUDE.md text (moved 2026-10-23)

Moved from the CLAUDE.md bullet of the same name so the brain file stays under budget; the rule summary stays there.

**Sign-in card link resolution (2026-09-28/29)**: `POST /api/v1/auth-requests/:id/refresh-link` is the ONE place a sign-in card gets a link. Tenant-gated first: another tenant's row answers the SAME 404 an unknown id does (cross-tenant existence is unobservable). `pa/dist` is `require`d LAZILY, fail-open: absent pa/dist → plain 503, never an import crash. The route supplies `spawnAutoRelogin` = pa's real `maybeAutoRelogin` — a spawned RUN, never a server-minted link.

A pasted code is redeemable only by the process that made its PKCE verifier. Gates are advisory: while the tapped row is `pending` and unexpired, the `live-request` dedup declines (a dead run's card 503s until the window passes). Copy says "sign-in is not running", never a reason code. Since pa's AI-380 pid-identity check a "live" run record must also pass the process-snapshot cmdline check (reused-pid ⇒ `starting`; tests use `__setPaLinkLivenessForTests`).

Pin: `src/tests/signin-card.test.ts`.
## Dictation bubble (2026-11-02) — mechanics

A floating microphone bubble on the Android app that works over any other app. The operator installs the new app version, enables "Display over other apps" and the Voice Inbox accessibility service, then toggles "Dictation bubble" on in the app's System tab → Health pane.

Mechanics: the bubble is a draggable circle-clipped mic icon added via `WindowManager` with `TYPE_APPLICATION_OVERLAY`, owned by `DictationAccessibilityService` — the only user-visible owner (the IME architecture is deleted wholesale: no keyboard ships). Every `TYPE_WINDOWS_CHANGED` event re-runs `evalBubble()`: query the active-window root → `findFocus(FOCUS_INPUT)` → field eligibility `FieldFocusPolicy.dictatable(isEditable, isPassword, getInputType)` → deny-or-self `BubbleDenylist.isDenied(pkg) || own package` → `A11yBubblePolicy.decide(toggleOn, captureInFlight, fieldEligible, deniedOrSelf)` → show iff `toggleOn && !deniedOrSelf && (fieldEligible || captureInFlight)`; deny beats in-flight. The bubble snaps to the nearest horizontal edge on release. Tap stamps `DictationService.requestedTargetApp` from the focused node's package (self-filtered) then starts the engine as a foreground service — "Recording…" rides the FGS-from-tap `SYSTEM_ALERT_WINDOW` exemption; a second tap stops and uploads ("Turning speech into text…"). The audio uploads as multipart to `POST /api/v1/dictations` (Bearer = the mirrored session token from `SharedPreferences`). The server stores the audio and a `record.json` under `~/.pa/voice-inbox/dictation/<id>/` — no ledger row, no conversation, no route-queue entry. The pa transcription drain (same `defaultTranscribe` implementation, same slot budget, same `voice-inbox-transcribe` claim family with a `dictation:` prefix) picks up `pending` records, transcribes, and writes `done` + `text` or `failed` + `error` back to the record. The engine polls `GET /api/v1/dictations/<id>` every 2 s for up to 5 min; on `done` it calls `DictationAccessibilityService.INSTANCE.insertText(clean)`, which re-queries the focused editable at delivery and routes `InsertPlan.decide`: `SET_TEXT` (`combinedInsertText` append semantics + the hint/"message" placeholder-empty rules) → `ACTION_PASTE` → clipboard + "Copied — paste where you were typing" toast; `insertText` refuses denylisted and own packages too (a denied surface gets clipboard instead).

`DictationService` is lazy and capture-only — it `stopSelf()`s ~4 s after reaching a terminal state and shows no idle notification. The `captureActive`/`captureInFlight` statics plus the `updateCaptureVisual` push keep the tap toggle and tint honest (`setProcessing` before `setRecording`). The `dictation_bubble_enabled` pref gates the feature per-eval, never the process; toggling off mid-capture stops the engine.

**Text cleanup before insertion (signpost).** The transcribed text passes through `pa/src/lib/dictation-cleanup.ts` before the engine inserts it: the Jev gate, then a Groq `gpt-oss-20b` cleanup, then the NN1 name normalizer against THE HOME's `pa/data/name_corpus.json`. Which home runs the drain therefore changes the output (a profile home with a different corpus normalizes names differently). The module header holds the detail.

Accessibility declaration: `BIND_ACCESSIBILITY_SERVICE` + `res/xml/dictation_accessibility.xml` is the sole declaration — `typeWindowsChanged`, `canRetrieveWindowContent="true"`, `feedbackGeneric`, `notificationTimeout="10"`, `settingsActivity` → `MainActivity`; no `setServiceInfo` anywhere (the old code-side re-assert was the bug class this wave removes). The declaration is the minimal Wispr-Flow shape: the old `typeAllMask` declaration was the screen-reader signature the banks reacted to. Denylist = banks + credentials + system surfaces (operator-narrowed, D4) + self. The OS auto-pause on data-sensitive screens is Flow parity — recovery is the OS "tap to re-enable" notification and the pause state is not queryable (D1); `FLAG_SECURE` and other secure surfaces return null roots, so no bubble (double-covered). Residual honesty: focus moving text→non-text inside one window produces no event, so the bubble can linger until the next window change — insertion is still correct because `insertText` re-queries at delivery; `typeViewFocused` became the fix on 2026-11-30 with operator sign-off (2.0.6 — see the android-wrapper bullet "Dictation bubble: hears focus + finds the box").

Install story:
1. Install `VoiceInbox-1.5.2.apk` from the app's download link (updates in place over 1.4.5).
2. In Android settings, allow Voice Inbox to "Display over other apps".
3. In Android settings, turn on the Voice Inbox accessibility service — sideloaded builds may first need App info → ⋮ → "Allow restricted settings" (it is used only to type the dictated text into the field you were in).
4. In the app: System tab → Health pane → "Dictation bubble" → on.
5. Use: tap the bubble anywhere, speak, tap again — the text appears in the field you were typing in.

Setup card (`maybeOfferDictationSetup`): one card, two legs — overlay (`canDrawOverlays` → `ACTION_MANAGE_OVERLAY_PERMISSION`) and a11y (`isDictationA11yEnabled` → `ACTION_ACCESSIBILITY_SETTINGS`). The probe reads `AccessibilityManager.getEnabledAccessibilityServiceList(FEEDBACK_ALL_MASK)`, never `Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES` (a restricted read — the same crash class as the Android-15 `ENABLED_INPUT_METHODS` incident); on SDK ≥ 33 the dialog pre-warns the "Allow restricted settings" step.

Latency expectation (SPEC D7): text lands at the drain's pace — the transcribe drain's claim cycle plus ASR time (seconds to about a minute), never live. The bubble shows a "thinking" state via the notification while waiting.

Out of scope (this wave, SPEC §12): no server/pa/PWA changes, no `app.js` edit, no shell bump, no auto-toggle of foreign accessibility services, no `typeViewFocused`/`typeViewClicked`/`canPerformGestures`, no ExampleBank verification beyond the denylist. Still out: boot persistence, live partial transcription, LLM cleanup pass, translation, iOS, desktop, the LLM-conversation branch.

Bridge contract (implemented in `NativeBridge.java`, called by PWA settings toggle):
- `dictationBubbleSupported()` → `true` (minSdk 26)
- `dictationBubbleEnabled()` → reads pref `dictation_bubble_enabled`
- `setDictationBubbleEnabled(boolean on)` → persists pref; if `on` and `!canDrawOverlays` → launches overlay-permission settings, returns `false` without persisting; else persists and returns `true` — the a11y service owns the bubble, so there is nothing to start; if `off` → persists false, stops `DictationService` (`ACTION_STOP_DICTATION`), returns `false`.

Pure JVM units (JVM-tested, no Android deps): `BubblePositionMath.java` (clamp-to-screen + edge-snap), `DictationStateMachine.java` (`idle → recording → uploading → waiting → inserting → idle` + `failed` side-exit), `InsertPlan.java` (`(canSetText, canPaste)` → `'set_text' | 'paste' | 'clipboard_notice'` — now consumed for real by the a11y `insertText`). A11y policy seams: `FieldFocusPolicy.java`, `A11yBubblePolicy.java`, `BubbleDenylist.java`.

Version: build lands as `-VersionName 1.5.2 -VersionCode 10502` (vc10502, over 1.4.5's vc10406; 1.5.0/1.5.1 were interim a11y builds never published); the MainActivity UA token follows `BuildConfig.VERSION_NAME` → `VoiceInboxApp/1.5.2`.

PWA settings toggle (bridge-gated): row appears only when `window.VoiceInboxNative && typeof window.VoiceInboxNative.dictationBubbleEnabled === 'function'`. Copy: title "Dictation bubble", sub "Floating mic button you can use while typing in other apps". Tap calls `setDictationBubbleEnabled`, re-renders from returned value; on false-when-on shows "Allow 'Display over other apps' first" hint. Shell bump required (`SHELL_CACHE` + `SHELL_VERSION`).

Maintenance: `dictation-prune` job deletes `dictation/<id>/` dirs whose `record.json` is terminal and older than 24 h (declared in `pa/src/lib/maintenance/registry.ts` with `RetentionTarget`, per AI-100).


## § system-view + glance-status-section — system-view bullet verbatim (moved 2026-11-06, budget); glance rules rewritten 2026-11-10 (NOT verbatim)

Moved so the brain file stays under its 74,900-char budget; the rule pointers stay in CLAUDE.md.

- **Unified System surface (2026-10-29)**: ONE topbar control (the old gauge+gear pair absorbed) opens `state.view: 'system'` — three sections in order: Needs attention → Activity (the old dashboard stats lead the audit feed) → Settings (rows into the existing settings view; the gear is gone, settings stays one tap from the surface). Server: `GET /api/v1/system/attention` + `/system/activity` (`src/system-surface.ts`; Bearer, NOT tenant-scoped; readers fail-open). Attention derives ONLY from failures (lane failed/escalated, maintenance job consecutiveFailures>0, doctor DEGRADED/BLOCKED ≤24 h) — the badge counts what needs attention and nothing else. Infra notifications are POINTERS, not turns: `maybeNotifySystem` diffs the attention list (const Map `sysNotifSeen`), fires hidden+granted only, deep-links `#sys=<id>` to its Activity row (`VIPage.openSystem` the twin) and never enters a conversation. A failing infrastructure run is ALWAYS loud; a healthy one never notifies. Server push for escalations stays pa's async-escalation-router — no second push transport. Pins: `system-surface.test.ts` + `system-view.test.ts`. Client redesign (2026-10-29, v187, FEATURE-NOTES § system-view): every non-vi attention row OPENS something (vi→conversation, doctor-problem→Health, else the failure sheet); Activity is one collapsed summary row; Threads/Workers/System hide behind one disclosure; unbuilt settings park under one row.

- **Glance lines (2026-11-10; replaces the 2026-10-31 status section)**: a Glance-answered task is NOT a turn. ONE predicate pair decides it: `glanceAnsweredSql`/`hiddenTurnSql` in ledger.ts (hidden = housekeeping OR glance-answered; every conversation render/summarize reader takes it) in SQL, the payload parse in `glanceLinesByTurn` for the detail's `glance_lines`; `RECENT_CANDIDATES_SQL` deliberately does NOT (candidate superset, housekeeping only).
  - Attach rule: payload `glance_for` when it names a conversation turn; else the newest turn live at the answer time (live, or ended after it); else the newest turn at or before it. Times compare with `Date.parse` because python writes `+00:00` microseconds, TS `Z` milliseconds.
  - Client rendering: `glanceLineNode` draws each line, fold key `<turn id>:g<glance task id>`, interleaved after the newest event at or before `at`, never counted as an update, top-level in hop mode. A queued target renders the `.glance-lines` block under its waiting row; the ONE switch `GLANCE_AUTO_OPEN_UNSEEN` opens an unseen line's log once against `state.foldOpenViewedAt`.
  - G13 rule is ONE switch: `GLANCE_STEER_PICK_RULE` (glance.ts, `'chase-still-answered'`) — a status chase with an explicit steer pick is still answered; any other message with a pick goes to a helper.
  - Completion side: `task_complete.py --glance-for <id>` needs `--glance`, is NOT in `VALUE_FLAGS`, and must name another task in the same conversation. A glance completion keeps `next_action`, skips the attention ping, and the conversation `is_newest` query ignores glance-answered tasks.
  - Retired 2026-11-10: the "Glance answers" block, `glanceQaFromLedger`, the `/conversations/:id/glance` endpoint and `glance-sessions.ts`. The side-session FILE still exists for writer context and is written only after a delivered answer.
  - Sanitizer twin (kept): `plainGlanceText` (app.js) ↔ pa `toPlainGlanceText` — edit BOTH in one pass; now including the bracketed-id line. Raw text nodes + `<br>`, never `parseInlineText`; stored mid-word cuts are not re-truncated (`truncateWords` owns boundaries).
  - Pins: `src/tests/glance-status.test.ts`, `glance-lines.test.ts`, `glance-line-e2e.test.ts`, `glance-twins.test.ts`, `tests/test_glance_completion.py`, pa `glance-precheck.test.ts`, `glance-writer.test.ts`.
  - Known behaviour (audit S7, CONFIRMED, no change planned): a pending question stays answerable for up to 220 seconds after a follow-up replaces it. The replacement happens when the follow-up lands, not when it is created.

## try-again-model (2026-11-08)

`answerAndResume` appends an instruction note to the steer text for an answered exhausted ask (choice offering both labels): `TRY_AGAIN_NOTE` / `ANSWER_NOW_NOTE` — verbatim twins of pa `close-resume.ts` (pin `answer-resume-exhausted.test.ts`); the note also tells the worker the label is an instruction, never the result. The executor reads the Try-again note (in the drained text OR the fresh record's goal — an answered task's steer spawns a NEW record, `fallback-redelivery`) and re-dispatches via `applyRetryExclusions` on a hop not in the voice task's siblings' `excludedHops` (next catalog model of the same CLI, else the next helper); `armCloseResume({servedWorker})` records the stopped hop from the `observeHopEnv` trace (a restart loses the trace → nothing recorded, never a guess). `task_complete.py` refuses a done close whose short/summary IS or quotes a choice label of the task's own asks (choice-echo guard, `test_task_complete_choice_echo.py`). E2E: `pwa-try-again-e2e.test.ts`. Needs a vi RESTART (pa-core in-process) to go live.

## unread-fold

**The earlier-conversation fold follows the MAIL rule (2026-11-09, v212; supersedes the v149 live-stamp rule)**: only turns read BEFORE the page opened fold. `refreshConversation` snapshots the payload's `viewed_at` once per open (`state.foldOpenViewedAt`, reset in `showConversation`) onto `conv.fold_viewed_at` — the live `viewed_at` advances when `postConversationViewed` stamps and used to fold a just-answered turn on the next poll. A null snapshot = never viewed = nothing folds; no `fold_viewed_at` key (stale list row) keeps the legacy all-folded default. `conversationTurns` also freezes the FOLDED id set at the first render of an open (`state.foldOpen` holder, `conv.fold_open`): later renders fold only those ids, so a turn in view at open, added, or answered during the live session never moves into the bar until re-open. Pending-ask turns never fold; manual fold/unfold overrides. Open lands on the newest turn once (`state.openScrolled`); the scroll target carries a `scrollMarginBottom` equal to the fixed footer's clearance (72px + safe-area), or the answer's end lands under the footer. Checks are INLINE (UQ13 injects exactly five names). Pin: `phone-fixes.test.ts` 'unread fold' (drives the real `refreshConversation` + `conversationTurns`).

## batch-coverage

**Batched-turn coverage is decided DURING the reply (2026-11-09)**: `task_complete.py` on a batch anchor REFUSES the close (nothing written) while any `routed|running` member is neither covered nor declared; the worker declares in the SAME call with `--covers <id>` (repeatable) / `--covers-all`, or `--uncovered <id>` to leave a member open for its own answer. The closure never writes `failed` for a member any more (`failed` = real dispatch failure only). Falsely-failed legacy rows (`task.failed {uncovered:true}`) are repaired ONLY via `--task <anchor> --repair-covers <id> --reason ...` (same turn group required; other groups are not repairable — leave them). The worker text lives in `pa/src/lib/turn-completion-rules.ts` + `steer-compose.ts` `oneTurnContract` (pinned); contract: CONTRACTS.md § One completion closes the turn. Worker-less runtime closers (`completeVoiceTask`, `orchestration-turn-close`) pass `--uncovered-all` (`leaveBatchOpen`) or a batch anchor could never close. The batched e2e driver (`combined-turn-e2e.test.ts`) must follow the contract text: a prompt with no `task_telemetry.py` mention is only recognised as a work playbook by its `close the turn ONCE` line. Never restore the after-the-fact fail.

## answer-card-nested-render (2026-11-10, vi-695d2f20baa8)

nested `  - ` dash lists are REAL sub-lists — `answer-shapes.js answerLineDashSplit` emits `{ text, subs }` items (plain strings whenever no indented dash exists; every corpus pin depends on that), and app.js `renderListBlock` + share.js list case nest `<ul|ol class="answer-list answer-sublist">`. A first line that is itself an item mark (`- ` / `1)`) is NEVER a label-value label. Non-web `[label](url)` markdown links render the LABEL text only — `MARKDOWN_LINK_RE` matches any scheme (one balanced-paren level), `parseInlineText` anchors only `/^https?:\/\//i`; app.js and share.js must stay twins (nested-lists.test.ts runs both). `stripAnswerMarkers` strips indented dashes too. Gotchas: (1) app.js's local `lineDashSplit`/`plainParagraphText` mirrors still use the OLD fold rule — list-row snippets may show folded sub text until unified; (2) `inline-links.test.ts`'s non-http pins were flipped to the label-only contract in the same wave (zero anchors kept, URL string asserted absent).

## sandbox-slice-gotchas (2026-11-10, signin-card land)

**The h slice already carries `const SVG_NS`; a sandbox param of that name is a duplicate-declaration SyntaxError (2026-11-10, signin-card land)**: sliceFn's end boundary is the next `\nfunction`, so `function h(` slices THROUGH `const SVG_NS` into svgEl's signature — SVG_NS is already in the sandbox scope and adding it as a `new Function` param kills every suite at construction. Same class: a sliced `messageFeedbackButton` pulls the unsliced `flagIcon` in as a stub param (its `strokeIcon` chain stays out), and renderTurnContent's gesture helper (`wireFeedbackGestures`) arrives as a no-op stub like `wireAnswerAnnotations`. Also keep `new Function` params/args POSITIONALLY ALIGNED when extending the sandbox — a misaligned extension passed 18/23 with dead/undefined params because the slices shadowed most of them; only the run-time collaborator errors surfaced.


## § task-state-spec — the task-state spec, its derived copies and their pins (request-status wave 1, 2026-11-10)

Rule (CLAUDE.md): `src/ledger.ts`'s state spec is the only gate; `docs/voice-inbox-task-states.md` is generated from it.

- **What the spec holds (ledger.ts):** `TASK_STATES`; `TASK_TRANSITIONS` (static edges); `TASK_CONDITIONAL_TRANSITIONS` (edges that open only on a proven condition: `live_run` done to cancelled, `glance` received to done, `turn_member` failed to done, each naming its python `allow_*` flag); `TRANSITION_EVENT_KINDS` (the event each target state takes); `EVENTLESS_TASK_TRANSITIONS` (`task_input.py cancel` moves awaiting_input to running with no event); `TASK_STATE_LABELS` (the one word per state) and `UNKNOWN_TASK_STATE_LABEL`. The three pre-run states read Recorded, Transcribing and Routed, never "Sent". The TS gate proves only `live_run`; the python mirrors prove all three.
- **Derived, never copied:** `TERMINAL_TASK_STATES` (every out-edge goes to cancelled), `LIVE_TASK_STATE_LIST` and `LIVE_TASK_STATES` (the rest, in TASK_STATES order), `LIVE_STATE_SQL_LIST` (their SQL IN body).
- **Copies that cannot import are pinned:** python `TERMINAL_TASK_STATES`, the `allow_*` flags and every `transition_task` call's event kind (`tests/test_worker_scripts.py`, the `test_sm1_*` tests); `public/app.js` `STATE_TEXT` with `WAITING_SUBSTATE_TEXT`, `TERMINAL_STATES` and `isWaitingTask` (sync-twins); `thread-status.ts` `LIVE_MEMBER_STATES` (a value import back into ledger.ts would be a load-order cycle; `task-state-spec.test.ts`); pa `VOICE_INBOX_TERMINAL_STATES` (the bot's `voice-inbox-state-copies.test.ts`). `src/tests/task-state-copies.test.ts` fails on any new hand-copied full state list in voice-inbox `src`.
- **WAITING:** the TS derivation is `contracts.ts` `newestSteerMarker` plus `isWaitingTaskState`. `public/app.js` `isWaitingTask` and `scripts/task_steer.py` `newest_marker` are its twins, and `tests/fixtures/steer-marker-cases.json` pins all three. A turn_group-only payload is not a steer or landing marker. `ledger.ts` `taskStatusInputsFor` and `waiting-sweep.ts` `newestMarkerTs` use it too.
- **Chart:** after any spec edit run `npm run build && node scripts/gen_task_chart.mjs` and commit the doc; `task-chart.test.ts` fails on a stale chart.
- **Red-first in the shared tree:** voice-inbox, pa and the bot build with noEmitOnError, so a test written before its export exists reads that export at run time through a namespace import. A named import of a missing export breaks every parallel builder's build.
## models-effort-groups + facet-filter (2026-11-12, vi-226af1f6629b, shell v222)

**M1, the grouped row.** Effort variants of one base model collapse into ONE row per live section. `settingsModelGroups(c, rows)` keys on `splitModelEffort(c.id, m.id, '').model`. A one-member group renders `settingsModelRow` verbatim, so a lone variant keeps today's exact shape.

A multi-member group renders `settingsModelGroupRow`: base display name, a Default badge when ANY member is default, one fact on the right, one `settings-effort-chip` per distinct effort word, and a master settings-switch. Limited-until wins the fact slot in warn style when ANY member is limited. Otherwise the fact is the first non-empty `settingsModelFact` among members.

Chip and master both dispatch `settingsToggleModelGroup`. That gives select-all semantics, one PATCH, the CLI flip when turning on while the assistant is off, and optimistic rollback. The master carries `aria-checked="mixed"` on a mixed group. Chips carry `aria-checked` true/false/mixed plus a `settings-effort-mixed` class. Pagination and the pager range count GROUPS.

Inside an expanded card a text query keeps a whole group when it matches the base id, its display name, or any member id or name. Retired sections stay per-row.

**M2, the Filters sheet.** A Filters button beside the search box opens a bottom sheet (`openSettingsFacetSheet`), built in the Commands-sheet idiom over the shared `sheetEl`/`scrimEl`. It holds three multi-select chip sections with live-row counts, sorted count desc then name. Assistant is the assistant name; Family is `m.family` when present, else the M1 base id. A chip search filters the chip lists only, never the model list.

Values derive client-side (`settingsFacetValues`). Provider is `modelDisplay`'s maker, else the capitalized org prefix via `SETTINGS_PROVIDER_ORGS`. An id resolving to neither carries no provider facet; never guess.

Selections are OR within a facet, AND across facets, and AND with the text search (`settingsModelFacetsOk` / `settingsFacetFilterClis`). A card hides when none of its live models matches. The summary line stays global.

The sheet's selection is a DRAFT. Apply commits it; the scrim or the close button discards it. An active-filter chip row above the list removes values individually. Facet state resets when leaving the Models pane (rail tap, back button, `settingsResetAll`).

**Pins + harness.** `src/tests/settings-ui.test.ts` carries the M1 + M2 describes. Its FakeEl now keeps function attrs callable and gained `focus`. The sheet rides the app's shared sheet vars, so the sandbox factory gained `sheetEl`/`scrimEl`/`sheetTrigger`/`closeSheet`/`armSheetKeyboard` params.

The new exports use `typeof` guards. A pre-implementation red run then fails per-test instead of killing the sandbox at construction. Styles append before `.chip-flash` (theme-icons T4c); tokens only.

## § desktop-split — Desktop master-detail split: verbatim CLAUDE.md text (moved 2026-11-15, budget)

- **Desktop master-detail split (2026-10-16, UI redesign phase 2)**: at ≥1024px `showList`/`showConversation` render into a `.split-wrap` grid (`#split-list` 400px | `#split-detail`); phone never builds it. Split CSS is double-scoped (media query + `.split-*`), NO transform/filter/contain on the panes; `#view-root`'s 680px cap is overridden only via `:has(> .split-wrap)`; the two 400px widths edit together.
  - `state.listSignature` (list) is separate from the conversation-refresh signature — sharing re-renders the open conversation every 4s tick. `markSelectedRow` no-ops for an id absent from the list payload (synthetic navigate can hit it). Pin: `desktop-split.test.ts`; shots: `scratch/ui-redesign/verify-v/shoot-verify.mjs`. The app has NO settings page — that surface is the Dashboard; auth-callback pages are a documented C2 shooting follow-up.

## § footer-theme-v62 — Footer layout, actions sheet, v62 mechanics, theme: verbatim CLAUDE.md text (moved 2026-11-15, budget)

- **Footer layout** (2026-09-15, v62→v69): `.footer-menu` uses flex + absolute mic centering, NOT a 3-column grid — do not revert to grid. The conversation footer's right cluster is capped at TWO controls — `stopControl` (running only) + `moreActionsButton` — five extras overfilled the row and wrapped under the absolute mic; `.footer-compact-row` must never re-gain `flex-wrap`.
- Attach media/files, the assistant-chat thread link and share live in `openConversationActionsSheet` (`.menu-row` entries). `stopControl`'s confirm is a `.sheet` (`openStopConfirmSheet`), never an inline `.act-row` swap.
- **v62 UI mechanics (staging / notice slots / image overlay)** (2026-09-15): detail lives in FEATURE-NOTES § ui-forms-mechanics — `makeAttachmentStaging()`'s four-button return, `opts.picker` is a STRING, `aria-live: polite` on every notice slot, `openImageOverlay` needs tabindex AND the scrim focus call.
- **Theme** (2026-09-16): follows the OS light/dark setting in CSS alone. Colours live ONLY in the `styles.css` token blocks; no colour literal anywhere else in `public/`. Icons take `currentColor` plus a `tone-*` class. Detail: `FEATURE-NOTES.md` § Theme.

## § reply-steer-mode — replySteerMode + steer sheet/recording-bar rules: verbatim CLAUDE.md text (moved 2026-11-15, budget)

- **`replySteerMode(conv)` returns `'auto'` for any non-terminal conversation (2026-10-19; supersedes WP-4 'queue', shell v128)**: a follow-up never self-cancels — the drain's `steerResolveFn` ask settles queue vs interrupt once per entry. `steer: 'queue'|'interrupt'` is an operator pick ONLY with a valid `shell` (`/^v\d+$/`); an old shell's queue reads `'auto'`, never pins. BOTH sheet inits (`openTextSheet`, `beginCapture`) derive from `replySteerMode` — never re-hardcode a mode literal at a sheet path (pin: `app-steer-default.test.ts`). The recording-bar override is a THREE-position chip (Auto ⇄ After current ⇄ Redirect now): `.cap-bar-steer` names the CURRENT outcome, one tap flips `state.capture.steer` and re-derives wording via `recordingStopLabels`; renders only on `steerableConversation` reply captures (pin: `phone-fixes.test.ts`).

## § depth-kb-share — Recent/archive/search/KB/share rules: verbatim CLAUDE.md text (moved 2026-11-15, budget)

- **Depth/KB/share**: the Recent list (`?view=recent`) is header-free — live and history bands split by a gap; a poll re-render waits `LIST_IDLE_MS` after touch/scroll unless at the top. Older conversations = the archive view (`state.view='archive'`): pages the WHOLE tenant from offset 0 (`ARCHIVE_PAGE_SIZE=20`); server-side `?q=` search (AND across terms, LIKE-OR across the five text fields, ESCAPE `'!'`); `total` is the filtered count when `q` is set. KB: `GET /api/v1/kb` (Bearer, NOT tenant-scoped) → `src/kb.ts` — section lines keep raw bullets, ATX the only strip, client owns grouping (do not "fix" kb.ts). Topic brains stamped `folded-into=` (merged) skip BEFORE the 60-topic cap; a doc with no preamble H1 takes its title from the first `# ` line anywhere (2026-09-25). Share: hidden without `navigator.share`; `AbortError` = dismissal. (Mechanics context: § "Depth history + KB + share" above.)

## § android-mic-permission — wrapper mic needs MODIFY_AUDIO_SETTINGS (2026-09-28, v1.2.3/vc9): verbatim CLAUDE.md text (moved 2026-11-15, budget)

- **Mic capture in a WebView needs `MODIFY_AUDIO_SETTINGS` on top of `RECORD_AUDIO`** (2026-09-28, v1.2.3/vc9): without it Android's audio subsystem refuses to start the mic in the wrapper. This is the documented root cause of `NotReadableError` / "could not start audio source". Diagnostics: injected `MIC_SHIM` (MainActivity) + `NativeBridge.micFailed` — a Toast with the raw OS error, Android release and WebView version. It re-throws so the page's own triage still runs. Related triage sections above (§ mic capture error triage, § granted-but-still-blocked, § builds without the permission probe).

## § doctor-engine — Doctor engine spawn + consumed-artifact contract (2026-11-07 outage): mechanics (moved 2026-11-15, budget)

Mechanics behind the CLAUDE.md doctor rules (rules stay in CLAUDE.md): `src/doctor.ts` (spawn seam) runs a single-flight `doctor-run.json` lock (45-min window) and a 30 s watcher; a card is minted via `task_complete.py --create`; `doctor-result.json` is a side artifact of the consumed `report-*.md`. The watcher `setInterval` is allowlisted in `pa/tests/timer-inventory.test.ts`.
## follow-ups v2 — After this / Redirect / Ask (2026-11-15, shell v231, schema v26)

Design + review history: `docs/followups-v2-design.md` (r6, §15 "as built"). Contract: `CONTRACTS.md` "Follow-ups v2". Always on; the switch was retired 2026-12-01.

**Why.** The legacy path (steer chip, route-queue fold/hold, `pwa-steer.ts`, the waiting sweep, the marker-based WAITING rule) decided a reply's meaning in four places, restarted a redirected CLI with amnesia (`steer_resume` off), superseded a worker's open question at send, answered "how far along?" only on Claude-family conversations, and could stop a stranger's run on a bare resource. v2 decides ONCE (operator pick, else the routing brain's forced choice, else After this) and acts in ONE engine.

**Shape.** `followups.ts` is the only table writer (CAS by state + `version`); `followup-engine.ts` is tick + act + register (every dep injected); `followup-wiring.ts` builds the production deps from the channel engine's pa surface. The pa side is additive: thread-store `pendingItems` (+ `lineage`, `outputLog`), executor settle/redeliver + "interrupted run discarded" gate + `clearThreadInterrupt`, `session-history.ts`, `model-router/quick-ask.ts`, `followup-classify.ts`, `followup-answer.ts`.

**Cross-CLI hand-over (r7, 2026-11-16).** `lane-executor.ts` lists every lineage session (its history file + pa's worker-tee log) and, through the `sessionDigest` seam (pa `digestSessionSince`), digests the OTHER sessions into the prompt: since the resuming CLI's own `last_run_at` (dated histories; the undated tee log says "its latest activity"), or everything newest-first on a fresh turn. Claude user lines keep only the `## Your turn` text (`askedPart`), so pa's prompt boilerplate never eats the budget.

**Named sessions + source priority (r8, 2026-11-16).** `findSessionReferences` (pa) picks session ids out of the turn text (the CLI named just before the id, never across another id); `readReferencedSession` finds each one in ANY folder and reads own file → pa copy (lineage `output_log`, else a 64 KiB head scan of the tee dir for the id) → `turn-traces.jsonl`. The same tiers now back `readSessionHistory` (so Ask, the brain and the r7 digest fall back to run summaries too), with agy's binary store demoted below pa's copy. Asks that name a session get it via the engine's `readNamedSessions` dep. Scenarios S32–S34.

**pa's session copies (r9, 2026-11-16).** pa `session-copies.ts` — `worker-exec` appends every run that has a session id (header + prompt + newest 8 MB of output, redacted) to `~/.pa/session-copies/<cli>--<id>.jsonl` once its tee closes; `session-copies-gc` deletes a copy 2 days after its last append (operator decision). `readPaCopy` reads the copy plus a tee newer than it (the run in progress); `parseHistoryLines` dates a copy's undated output by its run header's `ended_at`, so the r7 "since your last turn" digest selects whole runs. Scenario S35; pa `tests/session-copies.test.ts` (incl. a real `executeWorker` run, and a failover hop copying only its own bytes of the shared tee file via the start offset).

**Deep recheck (2026-11-16).** Scenarios S36–S43 pin what it found: one redirect per record (S36 fails without the guard), a minted-goal record never stopped (S37), watched runs left to restart adoption (S38), orphans left to lane-reconcile A3 (S39), bare ids not reported as sessions (S40/S40b), the v2-off release (S41), an Ask after a CLI switch reading the run going on now (S42), an Ask's three delivery tries (S43), follow-up items on a record with no session — a CLI that never reports one, or a record that has not started — reaching the worker instead of being dropped by the goal-only fresh build (S44/S45, both lost the message before), a delivered item whose running stamp never landed being picked up, not re-delivered (S46), a conversation placed on another channel's lane released instead of stuck (S47), and a tap landing while the engine places the message — Ask instead (S48: answered AND delivered before) or Redirect now (S49: delivered framed as an after-this message before) — decided once, by version; pa X12b (a stopped run drops its interrupt signal — a leaked one cancelled the next test's first run), the fallback guard test, LR12/LR13, and `followups-v2-ui.test.ts`.

**Generous budgets (2026-11-16, operator: "real life can get complicated").** Decide 30 s (`followups_decide_seconds`, 10..180), Ask answer 60 s (`followups_answer_seconds`, 15..300). Inside a choice budget quick-ask gives TypeSafe at most a third and ≤ 10 s, tries the cheapest tool-less model only with ≥ 5 s left after keeping 6 s for Groq; leases outlive budgets (decide +30 s, answer +90 s); stops wait 30 s for the stopped run to exit; a run has 60 s to report its identity; the engine's own orphan refire waits 30 s; ledger scripts get 60 s. Pinned with a fake clock in pa `followups-v2-core.test.ts` ("generous budgets") and in scenarios S50/S51 (real 0.8 s / 1 s delays).

**UI polish from the screenshot pass (2026-11-16).** A "thanks" acknowledgement gets no "You asked" work-log marker (it asked nothing); editing a correction that is still counting down holds it first (Undo → After this) and the sheet's button reads "Save and redirect" — Cancel or tapping outside also redirects, so the old words never go out mid-edit; a follow-up that could not be delivered counts as waiting for the chip (the header no longer reads "Received"); the queued tag never squeezes the source icon. Screens: `docs/mockup-preview/v231-*.png` (`shoot-followups.mjs` against `app-preview-server.mjs`).

**Exactly-once, in one paragraph.** Decisions and taps are CAS transitions (the loser reads the winner's row); taps carry a client `action_id` stored with its result; an item is idempotent by its task id on the lane record and joins `voiceTaskIds` only when a dispatch takes it; a run settles what it took (done or failed), a dead run's taken items re-deliver at the next start while their tasks are live; a redirect signals the runSeq first (the stopped run writes nothing and never retries), stops only the dispatch id the record names, waits for the executor to exit, then bumps + refires; a signal that stopped nothing is withdrawn — which is why only ONE redirect per record may run at a time (`redirectsInFlight`; S36 fails without it); a run adopted after a restart is left to the adoption watcher; an orphaned running record belongs to lane-reconcile A3 (the engine refires one itself only when A3 is not wired). Taps return at once; the stop/answer finishes in the background.

**UI (shell v231).** Busy conversation ⇒ the composer's Send is a split button (`fu-sendpair`: verb + `▾` menu Send / Send after / Redirect now / Ask; Answer replaces Send after while the worker waits on a typed question); it resets to Send after each send. Each follow-up shows ONE status (`followupStatusNodes`): queued = dimmed text + `🕓 Queued` tag on its own line; automatic redirect = `↪ Redirecting in N s · Undo` + countdown bar + the brain's ≤4-word reason; Ask = the answer under the question (`followupAskBlock`) + a `💬 You asked …` marker in the running turn's work log; a redirect that stopped a run = `↪ Redirected by you …` marker in that run's work log (`redirect_marks`). Tap a follow-up for its options sheet (Redirect now · Ask instead · Edit · Remove · Retry as they apply; long-press stays feedback). Pending follow-ups trail the work in `conversationTurns` and render no work log/answer region until picked up. Harness gotcha: `renderTurnContent` only touches the v2 helpers when `task.followup` exists, so the older sandbox slices (UQ12, sign-in card) need no new stubs; `conversationTurns` gained `isPendingFollowup` (phone-fixes, UQ13 harnesses pass `() => false`).

**Verification harness.** `src/tests/followups-v2-scenarios.test.ts` — a `World` of fake claude/codex/agy CLIs (real-format history files, session ids, dispatch ids, obey stop/resume, close the tasks named in their prompt) + a fake brain, over the real ledger, real pa thread store/executor/lane executor/session history and the real `task_complete.py --glance`. Run it alone with `node --test dist/tests/followups-v2-scenarios.test.js` (its afterEach finishes every live run, including turns the drain starts meanwhile). HTTP edge: `followups-v2-routes.test.ts`. pa core: `pa/tests/followups-v2-core.test.ts`.

## Cloud gateway mechanics (2026-11-18)

Mechanics behind the CLAUDE.md gateway rules (rules stay in CLAUDE.md § Edge relay; contracts: CONTRACTS.md "Gateway door"; ops: docs/voice-inbox-operations.md § Cloud gateway). The pass check order lives once, at `plans/2026-11-17-cloud-gateway-briefs/SPEC.md` contract 6.

**Hand-off sequence (contracts 7/8).**

- The browser starts at `/start`; the gateway completes the Google flow at `/callback`.
- `/app/return?code=<code>` emits an `intent://` link that opens the APK; the browser gets a page.
- The APK redeems `POST /api/app/redeem {code, verifier}` (GatewayClient, 10 s timeouts, 1 MB cap). The reply carries the pass fragment (`PASS_FRAGMENT_KEY 'pass'`).
- `completeHandoff` opens `<origin>/...#pass=<fragment>`; the page POSTs `/api/v1/auth/pass {pass}`.
- The machine verifies in `src/pass-door.ts` (check order at the SPEC path above); the profile holds its session.

**Directory derivation.** The gateway's `/api/directory` is DERIVED, never hand-edited: for each entry of the KV `instances` index it fetches that instance's descriptor at `/api/instances/<id>/descriptor` and attaches the owner read via `enrolledOwnerOf(indexJson, id)`. The descriptor publish at vi start (`src/gateway-publish.ts`) is the writer path; the KV index itself is written only by `gateway_setup.mjs enrol`/`unenrol`.

**JWKS cache.** The gateway caches Google's JWKS by `kid`: TTL from `Cache-Control: max-age` clamped to 300..86400 s (default 3600 s); an unknown `kid` refetches at most once per 60 s; fetch timeout 5 s; env `VOICE_INBOX_GOOGLE_JWKS_URL` is honoured only when it matches `/^http:\/\/127\.0\.0\.1:\d+\//` (loopback-only test override).

**Trial-blind instruments.** The trial (2026-11-17 to the 2026-12-01 verdict) reads the Personal poller's claim log (`~/.pa/voice-inbox/logs/relay-poller.log`) from the trial's start line (baseline recorded 2026-11-17 06:56:55 UTC in `plans/2026-11-12-profiles-STATE.md`) — BLIND to every wave change except poller restarts (start lines) and real device claims; "no movement" in it proves nothing about the wave. Until the 2026-12-01 verdict (RUNBOOK R5 step 0) the Personal relay must not get: `relay_smoke.mjs --live` against it, a redeploy, a `relay_origin` in the Personal home's `gateway:` block, or the relay callback row on the OAuth client.
**Trial closed (2026-12-01).** The operator ended the trial without a verdict wait (operator directive 2026-12-01: no soak or trial waits); the restrictions above are lifted, and the AI-609 relay redeploys proceeded the same day.

**Single-owner tenant drift (2026-11-23).** On an empty ledger, Google SSO mints the owner tenant `t-<hash(google sub)>` (`src/identity.ts` ~405) while pairing uses `t-<PA_OPERATOR_USER_ID>` (`identity.ts` ~238). The two agree only if those values match, so after a ledger reset align `PA_OPERATOR_USER_ID` first or SSO and pairing split the owner into two tenants. Backlog fragment filed under bugs-auth ("Single-owner install...").
**Fixed (2026-11-28, single-owner convergence).** An owner-less-ledger OPERATOR SSO mint now adopts `t-<PA_OPERATOR_USER_ID>` (env → secrets.env, digit principals). A pairing exchange whose entry carries the operator principal binds an existing Google-bound owner row instead of minting a second one. One owner tenant results whichever runs first, including ledgers drifted before this fix. A Google-bound owner row disarms both arms, so a second Google account never takes the owner id; unset-principal installs and member pairings behave exactly as before. Test: `src/tests/tenant-single-owner.test.ts` (SO-1..SO-7).
**Arm-(b) member-pairing guard (2026-11-28).** Pairing rows mint with the schema-default role 'operator', so the SSO arm-(b) oldest-row bind once handed the owner's first Google sign-in to a member's row when the member paired first. With the principal known, arm (b) binds ONLY the unbound row at `t-<PA_OPERATOR_USER_ID>`; any other unbound row is never bound, and a miss falls through to the mint path (adopting `t-<principal>` when free). Digit principals resolve in their number-canonical form (`t-Number(principal)`, the id `pa pair` writes), so a leading-zero principal binds the same single row instead of splitting the owner or tripping the telegram_user_id UNIQUE guard (SO-13). With the principal unset everywhere, owner and member are indistinguishable and the oldest-row bind remains — a documented limit (SO-10). Test: `src/tests/tenant-single-owner.test.ts` (SO-8..SO-15).

**Upgraded app installs never fetch the gateway directory (2026-11-23).** SPEC contract 13.4: adoption keeps ONE profile and the directory arrives only through a gateway sign-in, so an upgraded install's profile switcher stays hidden. Workaround: sign out, then "Sign in with Google". Backlog fragment filed under bugs-voice-inbox; an in-app "Add a profile" fix in `public/app.js` was in flight the same day (check there before re-fixing).

## § android-wrapper — Android wrapper rules: verbatim CLAUDE.md text (moved 2026-11-18, budget)

Moved from vi CLAUDE.md § Android wrapper by the 2026-11-18 shorten; vi CLAUDE.md carries the pointer. New gateway-era rules land in this section too.

- **Mic capture in the Android wrapper needs `MODIFY_AUDIO_SETTINGS` on top of `RECORD_AUDIO`** (2026-09-28, v1.2.3/vc9) — the documented root cause of `NotReadableError`/"could not start audio source". Diagnostics + triage: `FEATURE-NOTES.md` § android-mic-permission.
- Build: `powershell -ExecutionPolicy Bypass -File build.ps1 -VersionCode N -VersionName x.y.z` from `android/` (NOT the npm build — no `@build` reservation; needs `APK_KEYSTORE_PASSWORD` from `~/.pa/secrets.env`). Output: `android/build/apk/` + a published copy under `public/download/`. Package id and signing key match the installed TWA, so an install is an in-place update — versionCode must increase each build.
- **Back stays inside the current profile (2.1.8, 2026-12-09, voice task vi-452281dd15a4):** all profiles share one WebView, so its back list held the previous profile's pages after a switch and back walked into them. `onBackPressed` now goes back only when the previous history entry's host (`ProfileHistoryPolicy.hostOf`, a lenient pure-Java parse that never throws) is one of the current profile's direct or relay hosts (`isCurrentProfileHost`); otherwise it falls through to the default back, as at the root. Nothing clears history: a clear-on-page-finished first attempt was dropped because the page can push its first view before onPageFinished fires. Pins: `ProfileHistoryPolicyTest`, `ProfileHistoryWiringTest` (also pins the absence of `clearHistory`). Residual: host-only comparison cannot separate two profiles that share a host.
- **Dictation bubble ownership (1.5.2, dictation-a11y return 2026-11-18 — the IME is deleted wholesale)**: the floating bubble is owned by `DictationAccessibilityService`, the ONLY user-visible surface — minimal-declared via `res/xml/dictation_accessibility.xml` (`typeWindowsChanged|typeViewFocused` since 2.0.6 + `canRetrieveWindowContent` + `flagRetrieveInteractiveWindows` since 2.0.7 (shipped as 2.1.2 on the renamed app id), the window list, so the bubble can tell whether a keyboard is up; no `setServiceInfo` anywhere; `typeAllMask` was the screen-reader signature banks reacted to). Every windows-changed event, view-focus event, pref change and capture push re-runs `evalBubble`: focused-node facts → `FieldFocusPolicy.dictatable` + `BubbleDenylist` + `A11yBubblePolicy.decide` (show iff toggle && !denied/self && (field || in-flight)). Tap stamps `DictationService.requestedTargetApp` from the focused node's package, then FGS-starts the engine; a tap during the processing window (`captureInFlight && !captureActive`) is a no-op (device-proven: a tap mid-transcription opened a second empty capture). `DictationService` is lazy and capture-only (stopSelf ~4 s after terminal, no idle notification) and pushes `captureActive`/`captureInFlight` via `updateCaptureVisual`; the view masks `recording` under `processing` (`recording && !processing`) so a stale flag can never leave the core red under the amber arc. Palette (1.5.3, operator feedback 2026-11-20; idle rework 2026-12-01, shipped as 2.0.9): idle and processing share no look — processing fills the core amber (dark mic), not just the arc; the idle core is a faint glass tint following `UI_MODE_NIGHT_MASK` (light glass in night mode, dark glass in day mode — the opaque slate discs were retired as ugly) with a green mic (`COLOR_MIC_IDLE`); recording stays red both modes. Pins: `A11yBubbleWiringTest` (`COLOR_PROC_*`, `UI_MODE_NIGHT_MASK`, `COLOR_IDLE_NIGHT_*`, `COLOR_MIC_IDLE`). `insertText` refuses denylisted + own packages before routing `InsertPlan.decide` (SET_TEXT append → PASTE → clipboard+toast). The `dictation_bubble_enabled` PWA toggle is live again: `setDictationBubbleEnabled` persists the pref only — there is nothing to start. Web permissions persist in `MainActivity.PREFS` under `webperm.<origin>|<resource>` (`WebPermissionPolicy`); source-pin gates: `A11yManifestPinTest`, `A11yBubbleWiringTest`. Gotcha: `android.webkit.PermissionRequest` has NO `getResource()` — only `getResources()`; key off `getResources()[0]`.
- **Dictation bubble: hears focus + finds the box (written as 2.0.6, ships as 2.1.1 on the renamed app id com.personalagentos.voiceinbox; operator sign-off 2026-11-30 — voice task vi-22d66dbe846f):** `dictation_accessibility.xml` declares `typeWindowsChanged|typeViewFocused` — exactly these two (pin: `A11yManifestPinTest`). Device evidence (Nothing A063, Android 15, 2.0.5): on a post's page, X's inline reply bar put input focus on a plain `android.view.View` (editable=false) while the keyboard served `post-detail-reply-text-field` beside it; a focused-only check never offered the bubble there, and a windows-only listener never looked again. Two fixes: (1) every view-focus event re-evals, and an event-driven eval that stays hidden arms two re-checks (300 ms, 1000 ms — `scheduleRechecks`; a re-check never arms another); (2) when the focused node is not editable the bubble takes the box `findEditableDfs` finds — the one insertion would use — and never when nothing holds focus (`A11yBubblePolicy.fieldCounts`, unit-tested). Diagnostics: one `bubbleEval trigger=… window=… focus=… field=… id=… editable=… inputType=…` line per eval and `dictation insert method=… ok=… pkg=…` per insertion — facts only, never field text. **Gotcha: this phone (Nothing, user build, `log.tag=E`) drops every log line below ERROR — `adb shell setprop log.tag.VoiceInbox D` (non-persistent, gone after a reboot) is required to read them.** Pins: `A11yBubbleWiringTest` (events, `RECHECK_DELAYS_MS = {300, 1000}`, token guard, arm flags, log lines, `findEditableDfs` x4, `via=search`). The D2 residual (a box GAINING focus inside one window) is closed by the focus event; a box GOING AWAY with no window change still produces no event, so the bubble can linger until the next window change (operator report 2026-11-30; the keyboard-closed half of that case is closed by the 2026-12-01 bullet two below). Android has no input-focus-cleared event: neither the `accessibilityEventTypes` flags nor `AccessibilityEvent` offer one (checked against android-34 and android-36 on 2026-11-30), so that case would need a timer or `typeWindowContentChanged` - an operator decision. Live check after the 2.0.6 install (old package id): the bubble appeared on the first focus event in the failing flow (`via=search`, `show=true`).
- **Dictation bubble: searches for the box only while a keyboard is up (written as 2.0.7, ships as 2.1.2 on the renamed app id; operator regression report 2026-11-30 17:43 - voice task vi-6722fc00957a):** the 2.0.6 search was ungated: whenever input focus sat on a non-editable view, the bubble took ANY editable node in the window. On the home screen, in Instagram and on Chrome pages focus sits on a plain container and an unused text box exists somewhere, so the bubble floated there with nothing being typed (187 of 431 `show=true` looks in the 17:31-17:45 phone log; on the launcher 96 of 96). Fix: `A11yBubblePolicy.searchAllowed(focusPresent, focusEditable, keyboardUp)` - the search runs only when something holds focus, it is not an editable box, AND a keyboard window is on screen (unit-tested). The service reads the keyboard once per eval (`isKeyboardUp` over `getWindows()`, `TYPE_INPUT_METHOD`), which needs one declaration flag: `accessibilityFlags="flagRetrieveInteractiveWindows"`, exactly that one (pin: `A11yManifestPinTest`). The eval log gains `keyboard=true|false`. Device check with the gating build (17:55-18:08): home screen 0 of 85 keyboard-down looks showed the bubble, LinkedIn and X's feed stayed hidden; web text boxes in Chrome are still found through the search with the keyboard up. Not changed, by sign-off: a box that goes away with no window change still produces no event while the keyboard stays up (see the 2.0.6/2.1.1 bullet); the keyboard-closed half of that case is closed by the next bullet.
- **Dictation bubble: goes when the keyboard closes (operator report 2026-12-01 07:13 - voice task vi-a94d659fc1cc; built as 2.0.8 for the operator's old-id app from the retired line's last commit `ddda420` plus this same change, and lands here for the renamed app id):** on 2.0.7 a box that kept input focus after the keyboard closed kept the bubble on until the user left the app (5 of 20 show-runs in the 06:04-07:15 phone log, up to 31 s). `A11yBubblePolicy.decide(toggleOn, captureInFlight, fieldEligible, deniedOrSelfPackage, keyboardUp)` now shows the bubble only while a dictatable box AND a keyboard window are on screen, or while a capture is in flight (unit-tested, 32 rows). No new event type, flag or timer: every keyboard close arrives as a windows-changed event (27 of 27 in that log). By sign-off, the cost: with the keyboard closed there is no bubble - tap the box first to dictate; a physical keyboard never shows it. Pins: `A11yBubbleWiringTest` (the decide call as whole lines, every input of the show decision a closed set with its producing lines exact text; 95 checks).
- **Mirrored Android constants in JVM-pure helpers (`FieldFocusPolicy`-pattern) must be verified against `javap -constants -cp <sdk>/platforms/android-<N>/android.jar android.text.InputType` — never trusted from memory (2026-11-14 WP-13 verify).** The JVM tests compile against the SAME mirror, so a drifted constant is invisible to a green suite. The web-password variation shipped as `0xe2` (real `0xe0`; real `TYPE_MASK_VARIATION` is `0xff0`, not `0xfff0`) — the mirrored constant was unmatchable on-device AND its test case vacuous (`CLASS_TEXT|0xe2` reads as a NUMBER-class field; it passed even with the whole variation check deleted). Re-anchor mirror tests to REAL-encoded composites.

- **Debugging stays reachable (2.0.2, 2026-11-23)**: `DevAccess` writes `Settings.Global` `adb_enabled=1` + `adb_wifi_enabled=1` at boot (`BootReceiver`), at `NotificationService.onCreate`, and on every Wi-Fi join (a `TRANSPORT_WIFI` NetworkCallback, unregistered in `onDestroy`; needs `ACCESS_NETWORK_STATE`). Writes only, never reads (restricted-read crash class); without the one-time `pm grant … WRITE_SECURE_SETTINGS` every write is a silent no-op. Device facts (Nothing A063, Android 15): Android reverts `adb_wifi_enabled` to 0 at once while the phone is not a Wi-Fi client (its own hotspot included); the fixed `tcpip 5555` port dies with every reboot and only USB/shell can re-pin it; the PC reaches 5555 over Tailscale only if the Tailscale app's split tunneling includes **Shell** (`com.android.shell`, uid 2000 = adbd) — otherwise adbd's replies leave over mobile data and the connect times out. PC side: `android/adb-keepalive.ps1` (Tailscale IP first, then mDNS). Pin: `DevAccessWiringTest`. Unproven: that the Wi-Fi-join re-arm sticks on a router network (needs an on-device check).
- **Build inputs:** `-GatewayUrl` REQUIRED (must be `https://<host>`, no path) + `-LegacyInboxUrl` optional — there is no `-InboxUrl` and no deployment value in `build.ps1`; the app-links filter claims ONLY `<gateway-host>/app/` (C-7).
- **Per-profile services:** `NotificationService` is per-profile under the shared HandlerThread/OkHttp client. There is one `Watcher` per session-holding profile; `tokenChanged(Context)` is the reconcile signal (not a token-only nudge). Notification ids/groups are namespaced by profile key (`NotificationPlanner.childId/updatesId/signinId/group`). The 401 clear sits inside `ProfileStore.LOCK` and clears only the token that failed (13.6a). `DictationApiClient` resolves the dictation profile ONCE per request (`dictation.profile`, default first) — the torn profile read closed in fix round 1.
- **Origin binding:** `MainActivity.originOf` strips fragment/query before every origin match — the PWA deep-links by `#c=` and `normalizeOrigin` refuses fragments; the strip is load-bearing. Profiles store RAW directory-entry strings: page binding (`originMatches`) relies on the gateway emitting `normalizeOrigin`-canonical origins (contract 4). JS-bridge-thread reads of `profiles`/`currentKey` are unsynchronized by design and fail CLOSED (empty) — never add a cross-thread read whose stale value would grant something. `ProfileStore.normalizeOrigin`/`GatewayHandoff.gatewayHost` are JS-parity mirrors EXCEPT they keep scheme-default ports (`:443`/`:80`) and refuse space-padded/bare-`#`/bare-`?` URLs — fix or constrain `-LegacyInboxUrl` before baking one.
- **Set-arithmetic rule:** keep set-arithmetic in the JVM-pure layer (`NotificationPlanner.idsAfterDismiss`); an Android-class set computation is what hid the auto-dismiss keep-set inversion from every per-WP verifier. Name `DictationService`'s 2001 slot in any notification-id band list.
- **Test gate (WP-13)**: `android/test.ps1` runs every JVM suite with cwd pinned to `android/` and `-Dvoiceinbox.pkg=<vi package root>`; `GatewayContractPinTest` FAILS (never skips) when the property or `relay/gateway-protocol.js` is missing. The IME-era suites are replaced by `FieldFocusPolicyTest`/`A11yBubblePolicyTest`/`BubbleDenylistTest`/`A11yManifestPinTest`/`A11yBubbleWiringTest`, and `InsertPlanTest` carries real cases — the only compile-only stubs (empty `main`) left are `BubblePositionMathTest` and `DictationStateMachineTest` — the gate prints 18 success lines for 20 classes and exit 0. `NotificationService`/`DictationApiClient` are compile-checked by `build.ps1`'s javac, not the JVM suite — service-level behaviour is device-only until RUNBOOK R5. `public/app.js` never contains the literal `/api/v1/auth/pass` — it composes `API + '/auth/pass'` with `const API = '/api/v1'`; textual contract pins must pin that composition, not the literal.
- **Upgrade/rename checklist (2026-12-01):** a package-id or signing change must update pa-gateway `APP_PACKAGE`/`APP_CERT_SHA256` (`wrangler.gateway.toml`), redeploy, and verify `/.well-known/assetlinks.json` in the same wave. After installing a new package id, run `adb shell pm grant <pkg> android.permission.WRITE_SECURE_SETTINGS`, re-enable the accessibility service (Allow restricted settings first), and sign in again. Before building on one machine, pass the other machine's newest android commit via `build.ps1 -MustContain <sha>`; `build.ps1` also refuses a dirty `android/` tree (override `-AllowDirty`) and writes `android/build/apk/VoiceInbox-<ver>.json` (commit, dirty, builtAt, gatewayUrl) beside the built APK. `-MustContain` takes shas, short or full, comma-separated or repeated.
- **Session shim + setup card (2026-12-01):** `SESSION_SHIM` must set `pending[ticket].origin = origin` on each resolver — `__viSessionReply` compares `location.origin === r.origin`, and without the assignment every reply was rejected, so nothing was ever adopted (pre-fix, verified by running the extracted shim in node with stubs). After adopting a token that differs from `getToken()` the shim reloads ONCE (sessionStorage `__viNativeSessionReload`, set before the reload, cleared at shim start when a token already exists, so a silently failing `saveSession` cannot loop; a throwing sessionStorage just skips the reload). The dictation setup card defers 2 s / 6 s when only the accessibility service reads not-enabled (the manager lists bound services only, so a cold start or update lags); every `onResume` restarts the schedule and `onDestroy` cancels it. A pin that quotes a string (`location.origin===r.origin`) proves nothing about the code around it — `SessionReloadAndSetupDeferPinTest` now also pins the assignment.
- **Auto-return to the direct path (2026-12-01, operator decision vi-6836d97998e9; amends contract 13.5 correction C-5; built as 2.1.6):** C-5 said a working path is never switched, so once the wrapper landed on the backup relay it stayed there until it was closed and opened again (1 Dec: three hours after one failed direct probe; the notification watcher the same, for hours). Amended: the relay is the one working path that IS left. While a surface is on the relay — the app screen (`MainActivity`) or a notification watcher (`NotificationService.Watcher`, own instance) — it probes the direct origin on `ReturnPolicy`'s cadence and returns once that origin answered twice in a row, at least 3 s apart. Waits: 30 s → 60 s → 120 s → 300 s → 600 s after failed probes; a fall-back to the relay within 10 min of a return is a flip and each flip holds the next attempt 10 min longer (cap 60 min), so a flapping tunnel cannot reload the page back and forth; only a real fall-back counts — landing on the relay again with no return in between (a failed relay poll makes the watcher re-choose) leaves the flip count and the hold as they were; every `onResume` on the relay kicks a probe (the cadence still holds); the ticker is never armed while the screen is away. The direct path is never left while it works — C-5's resume probe is unchanged. A return reloads the screen, so the page is asked first (`SwitchSafetyShim`): busy = text in a visible enabled field, `.mic-btn-rec`, `.mic-btn-inline[disabled]`, a live microphone track (wrapped `getUserMedia`), a non-GET/HEAD/OPTIONS `fetch` in flight (wrapped `window.fetch`); safe = not busy, 15 s without input, and view `""`/`list`/`conversation`/`login`; natively also `!DictationService.captureInFlight`; an unreadable answer is never safe. When the page answers, everything is checked again before the switch — the screen still up, no capture in flight, and the confirmation still valid (a re-choose in between resets it); a not-safe answer or a failed re-check re-arms the ticker. The open conversation reopens through `applyPath(p, DIRECT, conversationId)` and only a return shows the `direct_back_toast` toast. A watcher moves its poll and socket without a reload. Pins: `ReturnPolicyTest`, `SwitchSafetyShimTest`, `ReturnWiringTest`, and the node probe `test/probes/probe-switch-shim.mjs`, which runs both snippets out of the Java source against a stub page (not part of `test.ps1`). Limit: a send started before the page finished loading is not counted; a download in progress is not treated as busy; a page answer that never arrives (dead renderer) waits for the next `onResume` kick. `HealthProbeTest` gained an untimed warm-up call before its unchanged timed check — a fresh JVM's first socket can outrun the 2.5 s budget on a loaded PC.

## slow-open-and-profile-chip (2026-11-23, shell v247)

- **Why Settings/About opened slowly (measured, requests.log)**: `/system/status` median 1 ms but p90 5.9 s / max 29 s and `/system/attention` max 39 s — both are COLD reads right after a server restart (collector spawn; lane-registry read that lazily loads pa/dist); `/settings/models` ~1 s every call, ~all of it `readObservedModels` statting thousands of run-meta files. Client side: `showSystem` awaited `Promise.all` of the three feeds (Settings rows live in that body), the 3 s poll stacked requests behind a slow feed (browser connection pool), and `loadSettings` replaced EVERY settings pane (About too) with "Loading…" until the models arrived.
- **Fix rules**: `refreshSystemStatus` = per-feed single-flight (`systemFeedBusy`) + progressive paint from `systemFeeds`; `renderSystemBody(status, attention, activity)` takes `null` for a feed not landed (quiet "Loading…", never a false all-clear) and its slice-harness dependency list is UNCHANGED (new loading blocks are inline closures — suites slicing it stub only the old names). `loadSettings` shows/re-renders only for `index`/`models`. Server: boot prewarm (`prewarmSystemStatus` + `prewarmLaneRows` in server.ts listen), `MIN_RETRY_AFTER_FAILURE_MS` backoff, `cachedLaneRows` (5 s fresh / 120 s stale-while-revalidate / 3 s cold budget, fail-open), 60 s per-logs-dir cache of the run-history scan ONLY (prefs, cooldowns, quota, catalog stay read fresh; a prefs change shows on the very next call, pinned). **A budget-expired cold lane read is NOT an all-clear**: `GET /system/attention` then carries `partial: true` (key absent otherwise); the client keeps that feed null (quiet "Loading…"), never paints "Nothing needs you" and never zeroes the badge from it (`maybeRefreshSystemBadge` returns early). `GET /system/failure` never takes the capped path (`mode: 'full'` awaits the real read) so a real lane failure never 404s. Sign-out clears `systemFeeds`, `state.settingsModels` and `state.meInstanceLabel` so a re-login without a reload never flashes the previous account's data. Pin: `slow-open-first-paint.test.ts`.
- **One-tap profile chip**: `profileChip()` (app.js, before `topNavActions`) shows only with `VoiceInboxNative.openProfileSwitcher` AND `state.authOptions.gatewayUrl`; label = bridge `currentProfileLabel()` > the authenticated `/me` `instance_label` (stored by boot as `state.meInstanceLabel`; = `voice_inbox.gateway.label`, key omitted when no gateway; NEVER on the pre-auth `/auth/options`) > 'Profile'; exact label "Work" gets `.profile-chip-work` (tokens `--accent-work*`, declared in both scheme blocks AND in theme-tokens' `COLOUR_TOKENS`/contrast `PAIRS`). Tap: `switchToNextProfile` when count===2, else `openProfileSwitcher` when >1, else `signIn()` (also learns the gateway directory — the upgraded-install defect). About gains "Add a profile" for count===1 + `signIn`. The chip rides `topNavActions` AND every settings view's right slot (`settingsRightSlot`, next to refresh, models cached or not) — always visible. Suites slicing `topNavActions` must pass a `profileChip` stub (system-view does). Pin: `profile-chip-ui.test.ts`.
- **Final-round fixes (2026-11-23, still v247)**: every feed request carries a per-feed token (`systemFeedSeq`) and is abandoned after `SYSTEM_FEED_TIMEOUT_MS` (20 s: busy flag cleared, next tick retries); a response whose token is no longer current is dropped (no overwrite of a newer answer, no busy-flag release of a newer request), and `doSignOut` bumps every token + clears the busy flags so a post-sign-out response cannot refill `systemFeeds`. `readLaneRowsUncached` now THROWS on a failed read (pa/dist load error, missing/non-array reader); `cachedLaneRows` caches nothing for it and answers the last good rows (any age) or `partial: true`. About's "Add a profile" needs `state.authOptions.gatewayUrl` like the chip, and its `profileCount()` read is try/catch-guarded.
- **Documented design gaps (no code)**: `/system/activity` carries no `partial` flag (an empty-looking list during a cold read is not an alarm, unlike attention); the About pane's right slot does not re-render to show Refresh after the models load; a member session's `/me` also carries `instance_label` (the instance's display name only).

## todos-server (2026-11-25, schema v27, shell v254)

- **Server-backed storage**: moved the main-page horizontal to-do strip from `localStorage['vi.todos']` to the tenant-scoped `todos` table (`src/todos.ts`, `LEDGER_SCHEMA_VERSION = 27`) behind `/api/v1/todos*` routes (`src/routes.ts`). Every query scopes by `tenant_id`; `createTodo` enforces `TODO_MAX = 200` (oldest evicted) and `TODO_TEXT_MAX = 500`.
- **Client optimistic layer + WS sync**: `public/app.js` replaces `readTodos`/`writeTodos` with `todoState` + optimistic `addTodo`/`toggleTodo`/`deleteTodo`/`clearCompletedTodos` that roll back and call `showNotice` on error, and re-render `.todo-section` in place (`renderTodoStripIntoDom`) without rebuilding conversation rows. `pollTick()` calls `fetchTodos()` so existing WS `'changed'` nudges (from SQLite `data_version` bumps) keep all devices synced without a manual reload; `doSignOut()` clears `todoState` so account switches never flash stale items.
- **Boot & import migration**: `showList()` runs `migrateLocalTodos()` once after the first `fetchTodos()` succeeds: posts non-duplicate trimmed items from `localStorage['vi.todos']` (and patches `done: true` where set), removing `vi.todos` only when every request succeeds and keeping it on any error. `public/todos-import.*` stays unchanged — its `localStorage` writes flow up via the same migration on next load.
- **Half-bump repair**: the prior compact-strip wave bumped `sw.js` to `v253` while `app.js` stayed at `v252`; shipping both at `v254` repairs `sync-twins` shell parity cleanly.
- **Assistant-side writer**: `scripts/todos.py` gives workers direct operator-tenant CLI access (`add`, `list`, `done`, `reopen`, `delete`, `clear-done`) over the WAL ledger without touching live `tasks` state.

## covered-followup (2026-12-01; shell v293, v297)

- **Operator-visible behaviour**: a message sent while a turn runs waits as a follow-up ("Send after"). If the running reply's `--covers` answers it, the message closes `done` with that reply — the follow-ups row ends `covered`, the task's newest `task.completed` carries `{"answered_in": <the answering task>, "covered_while_parked": true}`, and it is never sent again as a turn of its own. On screen it is not a separate turn: `attachCoveredFollowups` (app.js, after `groupCombinedTurns`) folds it into the answering turn's `turn_requests`, so it shows as one more request line in that turn — several covered messages join in send order, and a batch anchor keeps its members first. A covered message whose answering turn is not on screen keeps its own place and shows the text, the audio button when it is a voice message, and ONE status line — `✓ Answered with the reply above` (`followupStatusNodes` case `covered`) — never a work log or a second copy of the answer. It is not dimmed, carries no "Queued" tag, and opens no options sheet. A message the reply does NOT answer still waits and runs as its own turn, unchanged. Since shell v297 a voice message listed inside a joined turn — covered or batched — keeps its play button: `renderTurnContent` gives every voice request its own audio row.

## turn-timing (2026-12-06/07; shell v308)

- **The timing line (v308)**: every FINISHED turn renders one `.turn-timing` line where the bare reply-time stamp sat — `Asked 9:04 pm · replied 9:06 pm · 2 min`, plus ` (N of it waiting to start)` only when the queue gap (ask → first real work step) reached 60 s; a cancelled turn reads `· stopped after <span>`, a failed one `· failed after <span>`. Both stamps read in `replyTimeLabel`'s own words — ONE clock style (unpadded hour), and a stamp not from today carries its date (`Asked Sat 6 Dec, 11:28 pm · stopped after 15s`), never a bare time that reads as today. Running turns render NO line (their counting work block speaks) — never a fourth line on a live turn; `transcribe_failed` gets none either. Machine turns get the same line; their "asked" is the trigger time (earliest `turn_requests[].created_at`, else `created_at`). Batched turns ask at the EARLIEST `turn_requests[].created_at`, never the anchor's. Helpers (`turnTiming`/`turnTimingLabel`/`partTimingLabel`/`turnTimingTitle`) sit beside `replyTimestamp` and are pure; unparsable/missing stamps omit the line quietly — NaN/Invalid Date is unreachable (pinned). The work block's span shares ONE progress filter (`isWorkProgressEvent`, live_input + steer markers excluded) with `turnTiming` so the two spans cannot diverge; the line never repeats "Worked for" phrasing.
- **The part line (v308)**: each `answer_parts` card gains a faint `.part-timing` line directly under its lead-in/title — `Shared 9:05 pm · N into the turn` (measured from askedMs), or `· N after the answer` when the part landed at/after the reply stamp. Its stamp goes through `timingStamp` — the same unpadded clock words as the timing line, no date (a one-turn timeline needs no date per row). An Ask part keeps its `ask-card-foot` line below it, untouched. No `answer_parts` on the payload → no part lines.
- **The timeline sheet (v308)**: the timing line is a real `<button>` (`font: inherit` + the `--text-xs` re-pin, so the line renders at the faint meta size, not answer size); tap opens `openTimingSheet` (same bottom-sheet chrome as `openFollowupSheet`: scrim close, Escape via `armSheetKeyboard`, focus return via `sheetTrigger`, `suppressClickOnce` honoured). Rows, from the pure `timingSheetRows(task, timing)`: Asked → Queued (only ≥ 60 s) → Routed (only when a `task.routed`/`task.rerouted` event exists) → Work started → one row per answer part in publication order (ask rows lead with the question; part rows always carry `+gap`, other rows only at ≥ 60 s) → Replied (`Stopped`/`Failed` on an unanswered terminal turn). Row stamps go through `timingStamp` — the same unpadded clock words as the line, no date per row. The part-row text shares ONE derivation (`partRowText`, beside `plainGlanceText`) with the work-log marker, so the two can never drift. Rows only for phases the turn has; an unparsable part stamp omits that row alone; a turn with no parsable ask stamp gets NO line and NO sheet (builder returns null, openTimingSheet refuses).
- **Pins**: `turn-timing.test.ts` (helper slices + source pins), `timing-sheet.test.ts` (builder slices + sheet chrome pins), `reply-time-label.test.ts` (render-site pin moved: `replyTimeLabel(rts)` remains only at the earlier-turn recap header), `turn-parts-ui.test.ts` TPU11/TPU12. Suites that slice `renderTurnContent` must stub `turnTiming`/`turnTimingLineNode` (steer-queue-ui UQ12, signin-card) — the null readout is the faithful empty answer for fixtures without parsable stamps.

## shell-auto-reload (2026-12-08; shell v314–v316)

- **Operator-visible behaviour**: on a plain browser (no `VoiceInboxApp/` user agent) the app reloads itself onto a new shell once that shell is live and nothing is in flight; the "A new version of the app is ready — Refresh" bar appears only in the Android wrapper. Nothing in flight means no recording, no open composer (typed or not), no `.sheet` or `.formset` on screen, no input widget (a `.widget` that can hold an answer) and no typed text in any other field on screen — a note in the dock, a search, a to-do being added, a pairing code (`shellUpdateInFlight`, which answers true when the check itself cannot run). The out-of-date card ("… this app version can’t show yet") and the "Could not load" notices are `.widget` blocks with no answer in them and do not count: until v316 they held every update back, and the card's own "Refresh the app" button with it. A detection that arrives while work IS in flight arms ONE 5 s deferral (`shellArmUpdateDeferral`) and burns no attempt, so the reload lands within about 5 s of the work ending. A first-ever open no longer shows the bar: the worker's first activation (skipWaiting + claim) fires `controllerchange` too, so `boot()` seeds `shellControllerHadControl` from `navigator.serviceWorker.controller` BEFORE registering `sw.js`, `updateAndReload(version, fromControllerChange)` refuses the first activation, and since v315 that refusal sets the flag, so the NEXT controllerchange in the same page lands as the real update it is.
- **Why**: the ask-first rule (operator directive 2026-10-27, after an automatic reload looped in the Android wrapper) left a desktop tab that stays open for days on old code — the operator's Mac browser ran a shell from 30 November until 6 December, and its log carried repeated `shell update attempts exhausted` lines. The operator chose the automatic reload for plain browsers on 2026-12-07 (conversation vi-849d6f3b3b00, backlog WK-6 and WK-7); the wrapper keeps ask-first because the loop happened there.
- **Loop protection**: the WP-13 ceiling still bounds every path. `shellUpdateAttempt(target)` counts attempts per target in sessionStorage and goes quiet on the third (`shell update attempts exhausted at <target>`, logged once); the `api()` header path counts per real version, the push-frame and controllerchange paths under the target `unknown`. `reloadForNewShell()` (the 3 s fallback) keeps its recording deferral and the same ceiling.
- **Pins**: `settings-ui.test.ts` — `shell-update attempt ceiling (WP-13)` (its prompt cases run as the wrapper user-agent) and `shell update: automatic reload and first activation (WK-6/WK-7)` (plain reload, wrapper prompt, composer and blocking-node deferral, first activation refused, genuine controllerchange lands, first activation arms the next, ceiling bounds automatic reloads), `shell update: what counts as work in flight (WK-7, v316)` (an input widget counts; the out-of-date card and the "Could not load" notices do not; typed text in any field is a draft) and `shell update: boot wires the first-activation refusal (WK-6)` (the flag is seeded from the page's controller BEFORE `sw.js` is registered; the handler is marked as a controllerchange). Real-browser run of the whole flow in a Chrome on this Mac: `plans/2026-12-07-side-findings-briefs/e2e/` (Mac-local, not in git).

## Conversation forks, rename and the self-updating summary line (2026-12-07)

- **The ask** (operator, 2026-12-06, voice task vi-80f23b842643): “add option to fork existing conversations, currently we are misusing feedback feature for it... also add options to change title and auto-update summary (if required) according to that.”
- **Why “Give feedback” was the wrong tool**: opening a new conversation by sending feedback into an old one made the new thread ride `feedback_about` — briefed as a PROBLEM REPORT with a diagnose-only work order, titled “Feedback: …”, routed on its text alone, and attached to the old conversation. A fork wanted none of that: it is a fresh line of work descended from an old one.
- **What replaced it**: `POST /tasks` with `fork_of` + `fork_title` (schema v32) opens a NEW self-rooted conversation seeded from the parent — the `conversation_meta.forked_from` lineage column, the operator's title, a copy of the parent's recap, a pinned locked lineage note carrying the parent's full-record lookup line, and the parent's active notes, all written after `createTask` and before the route entry. Renames move through `POST /api/v1/conversations/:id/title`, the only writer of an operator title.
- **Design decisions**:
  - **Same-lane placement, no join** — a fork ROOT routes to the parent's `routed_to` (a folded lane falls back to the chat bucket) and NEVER carries `--continues`: a join would merge the fork back into its parent, the exact misuse being replaced.
  - **A lineage note instead of a second briefing slot** — the fork's first turn is briefed from the PARENT with the fork framing (`FORK_TURN_CONTRACT`, byte-twins in `route_task.py` + `bridge-writer.ts`); later turns are ordinary and reach the lineage through the notes digest.
  - **The summary refresh is a third notes-engine job** — a rename (or a differently-named fork) sets `recap_refresh_at`; the job rewrites the recap to fit the new title with one cheap tool-less call, keeps the current recap on `{"keep": true}`, defers failures 60 s × attempt and gives up after 3 attempts with the old recap intact.
  - **`conversation_meta.updated_at` never moves** on any of these writers — it is the needs-you freshness of `next_action`; forks, renames and recap refreshes are not needs-you signals.
- **Tests**: `src/tests/ledger.test.ts` (V30-*), pa `tests/voice-inbox-typed-route-action.test.ts` (FK1–FK6), `src/tests/sync-twins.test.ts` (FORK_TURN_CONTRACT twin), `src/tests/bridge-writer.test.ts` (fork framing), `tests/test_worker_scripts.py` (fork route tests), `src/tests/summary-refresh.test.ts`, `src/tests/thread-notes-store.test.ts` (seedForkNotes), `src/tests/conversation-fork.test.ts` (FE*/RN*), `src/tests/conversation-fork-ui.test.ts` (FU*). Contract: CONTRACTS.md § Conversation forks / § Title rename.
