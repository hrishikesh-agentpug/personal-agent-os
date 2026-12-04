> **Post-WP-12 note (2026-11-15): the Telegram bot tree (`projects/telegram-bot/`) was removed. Sections describing bot setup, the bot process, the Task Scheduler task, `pa bot` verbs, TELEGRAM_* envs and the bot log describe FROZEN HISTORY only — the live operator surface is the voice-inbox pwa card + the `pa notify` outbox floor.

# Voice-inbox operations (launch & supervision)

Auto-load pointer: `projects/voice-inbox/CLAUDE.md` links here. Extracted under the
brain-file size budget doctrine (`docs/CONVENTIONS.md`, "Brain-file organization") on
2026-09-10. This file covers how the app and its edge relay are launched and kept
running; the scoped brain keeps the request/response contracts.

## Server lifecycle: watchdog, stop, build-staleness self-heal

Server lifecycle — the `server.lock` watchdog, stopping the process, and
build-staleness self-heal — moved to `docs/voice-inbox-server-lifecycle.md`
(split 2026-09-17 under the brain-file size budget doctrine). It covers how
`server.lock` is written and read, the 120-second bind-confirm window
(`VOICE_INBOX_BIND_CONFIRM_SECONDS` overrides), and the single-flight mutex
behind it. It also covers how to stop the process
without getting stuck on a non-forceful `taskkill`, and how the watchdog
detects and self-heals a stale build.

## Relay poller overlap (fixed 2026-09-10, commit `6f9208f`)

The edge relay's poller could run more than one live instance at once under load. This
section records the diagnosed mechanism and the fix.

Root cause: `relay_start.ps1` launched the poller with `Start-Process` and did not wait
for it or register any lock itself, so a new Task Scheduler tick could fire before the
previous tick's node process had reached its own `acquireLock` call. Task Scheduler's
`MultipleInstancesPolicy` (`IgnoreNew`, confirmed on the build machine) only governs the
instantly-exiting `wscript.exe` wrapper — it never sees the detached `powershell`/`node`
chain that wrapper launches, so it gave no real protection against two pollers
overlapping. Under measured disk-starvation cold-start latency (33+ seconds as of
2026-09-10), a tick could find no valid lock entry yet and start a second poller — the
verified mechanism behind an observed ten-poller pile-up. `lockIsLive`'s
`process.kill(pid, 0)` check was independently confirmed correct against a real
detached child on the same machine — the defect was never there.

The fix closes the window at its source instead of racing to detect it afterward.
`relay_start.ps1` now writes `{pid,ts}` to `relay-poller.lock` itself, synchronously,
right after `Start-Process -PassThru` returns the child's PID — before that process has
run a single line — the same shape `run_server.ps1` uses for `server.lock`.
`relay_poller.mjs`'s `acquireLock` recognizes a lock that already names its own PID as
this launcher placeholder, not a foreign holder to contest, and takes ownership instead.

Its lock acquisition (read, then write) is still not atomic, so it now re-reads the file
immediately after writing to catch a concurrent writer that landed after it. Finding its
own PID gone, it correctly reports losing the race rather than believing it holds a lock
it does not. Live proof is one poller process matching
the lock file, plus a 200 from the public health endpoint.

## Cloud gateway (2026-11-17)

What it owns: the gateway Worker fronts Google sign-in and mints and verifies
short-lived sign-in passes for every enrolled instance — an instance is one
machine's voice-inbox home (Personal = the operator's PC; Work = the employer
machine; each fronts its own relay: the Personal relay on the PC, the Work relay
on the Mac). The gateway directory is DERIVED from the instances' published
descriptors — never hand-edited. Each home publishes its descriptor at vi start
when `voice_inbox.gateway` is configured. Contract home: `CONTRACTS.md`
"Gateway door" in the voice-inbox project.

Lifecycle via `scripts/gateway_setup.mjs` (runs in the personal home):

| Subcommand | Effect |
|---|---|
| `deploy` | Deploys the Worker and sets the enrol secret |
| `enrol --origin <url> ...` | Records an instance's origins and pins them; `--origins-only` changes origins without minting a new token |
| `enrol --owner <email>` | Records the owner link — the ONLY place it lives |
| `unenrol` | Revokes an instance's token and removes it from every directory WITHOUT ending its sessions (CONTRACTS.md "Gateway door") |
| `rotate-key` | Mints a new pass key; add-then-remove on both homes' `pass_keys` |

The OAuth Console row for the gateway callback is
`https://<gateway-host>/callback` — add it to the client once, at deploy. Relay
provisioning for a second machine is § Relay for another machine, below.

Failure matrix (the gateway and direct paths differ where shown; CONTRACTS.md
"Gateway door" is the contract home):

| Condition | Effect |
|---|---|
| Gateway down, session valid | Nothing changes — sessions live on the origin |
| Gateway down, session expired | Browser: direct Google sign-in on the machine origin still works; APK: sign-in waits for the gateway (the operator keeps the on-box `pa pair` code path) |
| Pass refused at the machine | Shell shows "That sign-in link did not work or has expired"; a fresh sign-in re-mints; existing sessions unaffected |
| Cloudflare free cap exhausted | DO-duration cap stops the RELAY paths of both machines until 00:00 UTC; the requests cap stops every Worker including the gateway; the direct path and existing sessions are unaffected |
| Descriptor republished | The gateway directory may lag up to ~60 s (KV propagation); a session-holding APK profile is never dropped by a merge |
| Instance unenrolled | Gone from the next directory merge; an APK profile holding a session keeps it until the session's own 401 |
| Machine asleep/off | APK shows the unreachable screen with Retry; notifications for that profile pause |
| Cloudflare / Google down | Direct path + sessions unaffected; new gateway sign-ins wait |

## Edge trust (2026-11-17)

The poller stamps `x-pa-relay-origin` on every home request (owner
`relay/protocol.js`), overwriting any inbound copy. `src/edge-trust.ts`
`edgeFactsOf` is the ONE reader; the request log's trailing `via` field and the
private-network gates read it. Settings passwords and login-code surfaces answer
`403 {"ok":false,"error":"private network required"}` when the request carries
the relay stamp — role gate first, stamp gate second.

The client copy says passwords and login codes open only over the private
connection; a stamp a direct client adds restricts only that client. Through the
relay, the sign-in
start's authority is the relay host, so relay sign-in additionally needs the
relay origin in `voice_inbox.sso.redirect_origins` and its callback URI on the
OAuth client. Until the 2026-12-01 trial verdict, the Personal relay callback
row stays unadded — relay sign-in on the Personal relay stays non-functional
for the whole trial, exactly as today; the Work relay row is added during the
Mac rollout.

## Relay for another machine (2026-11-17)

Provisioning runs ONLY in the personal home, so deploy credentials never leave
it: `node scripts/relay_setup.mjs --provision-only --name <worker> --home-port
<port>`. It deploys an independent Worker (own bucket, secret), checks
`/healthz`, and writes only
`~/.pa/voice-inbox/relay-provision/<worker>/` — `relay.json` (short-poll,
5 s) and `secrets.env.fragment`. Copy both to the serving machine's
`~/.pa/voice-inbox/`, merge the fragment line into its `secrets.env`, then
delete the folder. On macOS the poller is supervised by `pa svc start relay`
(LaunchAgent `com.pa.voice-inbox-relay[-<hash>]`); start refuses until
`relay.json` exists (copy it from the provisioning bundle first). The worker
name refuses the Personal relay's and the gateway's names, so a typo cannot
overwrite either deployment.

## Updating a deployed relay Worker

Never redeploy with full setup or provisioning: they rewrite `relay.json` or the relay
secret and can lock the poller out. Use the code-only mode:

```powershell
node scripts/relay_setup.mjs --update-code --name <worker-name>
```

Run it in the tree holding that Worker's live config, after checking that
`relay/worker.js`, `relay/protocol.js` and `scripts/relay_setup.mjs` match the
verified versions byte for byte. Its refusals are listed in
`relay/README.md` ("Updating a deployed relay Worker"). It prints `relay answers — live`
and then `[update] Done.`.

Proof steps, in order:

1. Before: note the poller's last start line and lock pid, hash (never read)
   `relay.json` and `secrets.env`, and confirm the poller log is idle for 30 s.
2. Run the command and expect both proof lines.
3. `GET https://<relay>/api/v1/me` answers 401 `unauthorized` from the home app.
4. The operator opens the app through the relay and sees their data.
5. The poller log shows both requests; lock pid, start line and hashes are unchanged.
6. `node scripts/relay_smoke.mjs --live https://<relay>` ends with
   `RELAY SMOKE OK (mode=live)`.

If every claim then answers 401, the secret was dropped: save `relay.json`, rerun
full setup, restore `relay.json`. Rollback: `relay/README.md`.

## Moving a work profile to a new company account

A company change is not an in-place re-bind (no re-bind path exists). The
recipe: deploy a new Work instance, enrol it under the SAME
owner (`enrol --owner <email>`), sign in with the new company identity, then
`unenrol` the old instance. Unenrol removes the old instance from the directory
without ending its sessions; they end at their own expiry. Values shown here
are placeholders only — deployment values live in the operator's homes, never
in the repo docs.

## Change fan-out: WebSocket push + the poller nudge loop (2026-11-05 cutover)

The client change channel is `GET /api/v1/ws` — one WebSocket upgrade path served by
BOTH the home server (direct clients) and the relay worker (remote clients, same
`Mailbox` DO class, hibernating sockets). SSE was deleted in the same commit pair;
there is no `/api/v1/stream` to restart or debug.

The poller carries a second, auxiliary loop beside the claim lanes: every 3 s it GETs
`127.0.0.1/api/v1/nudge-token` (unauthenticated by design — a counter and the public
shell version only). A changed `n`/`shell` waits out a 1500 ms debounce, is re-read once,
then `POST /publish` to the worker (`x-relay-secret`), which fans `{"event":"changed"}`
or `{"event":"reload"}` to the DO's live sockets. `reload` outranks `changed` inside a
debounce window. Publish makes ZERO `ctx.storage` writes — the whole point of the
design; a rising publish count costs almost nothing.

Log lines in `~/.pa/voice-inbox/logs/relay-poller.log`: `{"event":"publish",
"kind":"changed"|"reload","clients":<n>}` on success (clients = sockets fanned to —
0 is normal when nobody's app is open) and `{"event":"poll_failed"|"publish_failed",
"attempt","backoff_ms"}` on failure (1/2/5/10/30 s backoff). The nudge loop never
blocks a claim lane and is `unref`'d — it cannot hold the process open.

Restarts: server = `docs/voice-inbox-server-lifecycle.md` (the watchdog relaunches
dead/stale-build pids; never bare-kill). Poller = the README recipe —
`scripts/relay_start.ps1` (or just kill it; the ensure-running scheduled task
relaunches within a tick; the launcher-written lock is first-class, per the overlap
section above). A poller restart loses nothing — lanes reclaim on the next `/work`
poll and the nudge loop resyncs `n` on its next tick.

Client expectations: a CONNECTED client shows nudge-to-refetch ≤10 s through the
relay and runs NO poll interval. A dead/disconnected socket drops the client to a
30 s degraded poll, with a 1/2/5/10/30 s
reconnect ladder plus a 10-min visible-silence watchdog probe. Hibernated DO sockets
answer `ping`/`pong` without waking the DO; the 32-socket cap returns 429.

## What a thread's status word means (background-work taxonomy, 2026-11-04)

The list chip is server-derived (`src/thread-status.ts`, lowest rank wins). The
in-thread card is computed in the app from the same events. Four states cover
background work: RUNNING (a task live now), QUEUED (a follow-up parked behind the
current task — the chip renders a `task.progress` waiting marker when one
exists; the unified engine writes none), SCHEDULED (a reminder arm exists for the
thread — see below), and DELAYED (something looks stuck).

DELAYED fires when a member task sits in a pre-running state (`received`,
`transcribing`, `routed`) or carries a waiting marker AND its `updated_at` is
older than `DELAYED_WINDOW_MS` (15 minutes) AND no sibling in the same thread is
`running`, `transcribing` or `awaiting_input`. Fresh pre-running members and
members legitimately behind live work never alarm — delayed means the expected
mover (claim, transcribe, route) probably didn't move.

SCHEDULED rides two sources joined per conversation: `scheduled_callback`
markers — `task.progress` events `condition_resume.py arm --conversation-id`
writes on the conversation root at arm time and `scheduled_resolved` at fire —
plus live arms the server reads straight from `~/.pa/reminders.json`
(`src/scheduled-arms.ts`, 5 s TTL, fail-open — a missing file hides the chip,
never breaks the listing). A marker-armed arm is deduped by its `crId` so it
counts once. An arm still armed but past `next_check + DELAYED_WINDOW_MS` counts
as DELAYED instead — the reminders chain missed its fire. To arm a check that
shows up this way: `python projects/reminders/condition_resume.py arm
--conversation-id vi-<thread> --title … --short … --skill <area> --label <l>
--condition "<what>" --action "<what then>"`; `condition_resume.py --resolve`
clears it.

## Reading what a worker was actually handed

A conversation briefing is prose the server hands a worker so a bare follow-up like
"make it shorter" does not need to ask what "it" refers to. Whether one actually reached
a worker has to be checked against what was archived, not assumed from the code.

Find the task id for the follow-up first: the ledger's `tasks` table, or the tail of
`~/.pa/voice-inbox/route-queue.jsonl` (the cross-process queue the server writes and the
bot's drain consumes) while the entry is still queued. Then look up that task id in the
permanent conversation archive, `~/.pa/conversation-history.jsonl`, or run `pa recall
"Conversation so far" --json` to search the same archive by content instead of by id.

Read the archived synthetic turn for that task and confirm it opens with a line shaped
`Conversation so far (<conversation id>): <N> earlier turn(s), oldest first.` and
includes at least one `You asked:` line quoting a prior turn, not the follow-up itself.
A turn missing that opening line, or one quoting only the follow-up, means the briefing
never reached the worker — treat that as a routing or budget defect, not a worker
mistake.

## The --summary formatting instruction

The `--summary` guidance inside that same text (2026-09-09 formatting wave) now asks
the worker for plain sentences, a blank line between distinct points, and numbered or
dashed lines for options/steps, with no markdown headings or asterisks. The change
exists because workers complied with the old keep-everything wording literally —
one unbroken 2,249-char answer, raw `**bold**` rendered as-is.

This is the producer-side half; the PWA's deterministic renderer is the other.
Either alone is partial — older queued answers and non-PWA consumers still need the
sentence/list shape.

The 2026-09-11 wave (operator steer vi-ecb325779906) added a content exclusion:
internal housekeeping (brain upkeep, claims, gate runs, telemetry, coordination
between running sessions) never appears in the operator-facing summary. It is handled
silently in the working session, or raised through the attention channel (`pa ping`)
only when the operator must act. The work log is plain language too (the operator
revoked its exemption 2026-11-03): producers must not emit internals, and the
renderer masks stragglers.

The 2026-09-13 wave (vi-6ff65d97f391) added a second operator-facing output to the
same instruction: alongside `--summary`, workers now pass `--short "<one or two plain
sentences>"` to `task_complete.py`. The short version is a complete standalone summary
of the answer, never a truncated start of the long one.

Funding the new sentence inside the injection template meant compressing the
enumerations already there — the summary, housekeeping and title/recap sentences lost
their example lists. The template must stay under the bot's steer limit; the compressed
text's stress render measures 3942 characters against the 3950 `ROUTE_TEXT_MAX`
ceiling, verified before the edit landed.

`--short` is never capped or trimmed: no stage of the pipeline applies a character
limit to it. The PWA shows the stored value as the IN SHORT lead (markers stripped),
and falls back to its own uncapped deterministic lead for answers completed before
the column existed.

## 2026-09-13 refinement: plain-words short, rich markdown answers

The operator refined the two-version contract by voice (vi-ecbf5d33801a): the short
version is not a one-or-two-sentence summary and carries no word or character target —
it is however many simple sentences it takes to actually explain the answer to an
average non-technical user, written in the product's own terms. The injection sentence
now teaches `--short "<the answer in plain words>"`, and `task_complete.py --short`'s
help text matches.

Answers meanwhile actively use rich markup. The old "no markdown" sentence became
"Format richly for the answer card (it renders markdown)" listing the shapes the card
supports: ### headings, **bold**, - or 1) lists, pipe tables with a |---| separator
row, code fences, [text](url) or bare links. The renderer draws all of these as real
HTML elements, with markdown links restricted to http(s) so `javascript:` URLs stay
literal text. The 2026-09-09 "no markdown" instruction above is superseded from this
wave on.

The answer card follows the device's light or dark setting (2026-09-16). A custom-HTML
answer that fixes its own colours stays readable in only one of the two schemes. Custom HTML
answers should therefore never hard-code colours.

## 2026-09-13 wave: routing fix, renderer inline shapes, re-measured budget

The injection twins (`route_task.py`, `bridge-writer.ts`, and the golden copy in `test_worker_scripts.py`, pinned byte-identical) now list confirm/yes-no among the operator-input kinds. Workers learn a yes/no question can be a typed widget, not a chat stall. The fallback re-dispatch note matches: a worker re-injected by the deterministic fallback (AI-221) is told that if a prior pass left a yes/no confirmation pending in chat, it should claim the task and raise the app card via `task_input.py` (kind confirm), never gate the decision in chat.

The renderer draws markdown links, inline code, and table cells inline as real elements rather than leaving the markup literal.

## 2026-09-15 wave: verdict-short, structured answers, steer budget re-funded

The `--short` contract tightened (P0 of the answer-presentation plan): one or two
plain sentences carrying the verdict, not the reasoning. The 2026-09-13
"complete standalone explanation" wording above is superseded, and the
`task_complete.py --short` help text matches the new shape.

`task_complete.py` gained `--structured <json>`: a machine-readable companion to
`--summary` written to `tasks.result_structured` (schema v12). The PWA renders a
labeled-block fallback for it and falls back to markdown when it is NULL or
unparseable. Worker guidance for the flag is a compact pointer to
`task_complete.py --help`, kept short on purpose: the stress render's headroom
under `ROUTE_TEXT_MAX` is back to roughly 20 characters, so future template
growth needs a re-funding pass before it lands.

## Transcription drain: deploy order and a stuck `transcribing` task (2026-09-16)

Voice recordings are transcribed by the vi server's engine tick (the surviving transcription owner), and the route drain holds a voice task's routing entry until the transcript lands. The server's watchdog restarts it onto a newer build within a minute or two. The long-lived `pa catchup --loop` keeps its code until it is restarted.

With the bot retired, running the vi engine off (`PA_VOICE_INBOX_ENGINE=0` or `channels.pwa.enabled: false`) also suspends voice-note transcription pickup — only the pa `voice-inbox-fallback` backstop remains — re-enable the engine to restore it.

For a task sitting in `transcribing` for more than a couple of minutes, first confirm the serving process is on a fresh build (`docs/voice-inbox-server-lifecycle.md`), then search `~/.pa/app.log.jsonl` for module `voice-inbox-transcribe-drain` lines naming the task. A `task.failed` event with `code: 'infra'` means an attempt failed, and the next attempt waits 2, 5, 10, 15 or 20 minutes after it. Eight such events, or one plus 3 hours of age, end the task as `transcribe_failed` with a page.

Each cloud transcription provider also has a ceiling on its share of the cloud budget: the larger of `PA_TRANSCRIBE_PROVIDER_MAX_S` (default 90 s) and the note's size-derived HTTP timeout. The last provider may use whatever budget is left, and the shared budget bounds the whole chain. A provider that hangs past its ceiling is recorded as `timeout` in the task's `transcribe-attempts.jsonl`, and the chain moves on to the next provider instead of starving it.

## status_detail — honest dispatch status (2026-10-22, dispatch-durability)

The API now returns `status_detail` on every conversation summary and task entry
(`null` on terminal states, and absent from the public share payload). It is derived
server-side from `lane-status.ts` — a pure module with no runtime pa import.
Each `status_detail` carries `{kind, text, since}` where `text` is the plain-language
reason and `since` is the ISO timestamp when that phase began.

| kind | text | source / log line |
|------|------|-------------------|
| `received` | Received — deciding where it goes | `deriveStatusDetail` (no lane status) |
| `transcribing` | Turning your recording into text | `deriveStatusDetail` (no lane status) |
| `handed-off` | Handed off — waiting to start | `deriveStatusDetail` (routed, no lane status) |
| `queued-behind-conversation` | Waiting for your earlier message in this conversation to finish | `computeLaneTaskStatuses` (queued, RUNNING record with same conversationOf) |
| `queued-lane-full` | Waiting for a free spot — other requests are running | `computeLaneTaskStatuses` (running non-chat count ≥ maxRunning) |
| `parked-no-workers` | Waiting to start: no assistant is available right now | `computeLaneTaskStatuses` (queued, parkedUntil > now, unavailableParks > 0, `parkKind` `wall`; a legacy record without `parkKind` is `wall` unless its lastError starts with a busy-slot park reason) |
| `recovering` | Recovering after an interruption | `computeLaneTaskStatuses` (queued with restart-parked OR running with orphan verdict) |
| `waiting-memory` | Waiting to start: the computer is short on memory | `computeLaneTaskStatuses` (running, verdict waiting/memory) — log: `admission wait: commit headroom below floor` |
| `waiting-slot` | Waiting to start: other tasks are using every worker | `computeLaneTaskStatuses` (running, verdict waiting/slot; OR queued, parkedUntil > now, unavailableParks > 0, `parkKind` `cap`/`contention` — or a legacy record whose lastError starts with `CAP_BUSY_PARK_REASON`/`CONTENTION_PARK_REASON`) |
| `starting` | Starting | `computeLaneTaskStatuses` (running, verdict starting) |
| `starting-slow` | Starting is taking longer than usual | `computeLaneTaskStatuses` (running, verdict start-overdue) — log: `lane dispatch start overdue` |
| `retrying-after-failed-start` | Starting again after a failed start | `computeLaneTaskStatuses` (running, attempts ≥ 1, lastError starts with WORKER_START_DEADLINE_ERROR) |
| `redispatched` | Starting again after the earlier run stopped | `computeLaneTaskStatuses` (running, redispatchOf set) |
| `working` | Working on it | `computeLaneTaskStatuses` (running, verdict worker-live/working/unknown) |
| `finishing` | Finishing up | `computeLaneTaskStatuses` (running, verdict finishing) |
| `awaiting-answer` | Waiting for your answer | `deriveStatusDetail` (awaiting_input) |

The PWA renders `status_detail.text` with a compact age suffix (`· 3m`, `· 1h`, etc.) on
list rows and in the conversation detail. Terminal states render nothing.

## Frozen telegram history stores (2026-11-14, telegram elimination)

The telegram-era raw-history stores are frozen read-only as of 2026-11-14: the permanent
archive (`~/.pa/conversation-history.jsonl` + its `~/.pa/archive/` shards), the
`~/.pa/telegram-bot-topic-*.json` topic-history files, the `chatId_threadId` dirs under
`~/.pa/topic-brains/`, the telegram-keyed `~/.pa/topic-threads/` records, the telegram rows
of `~/.pa/telegram-topic-names.json`, and `~/.pa/telegram-dlq.jsonl` /
`~/.pa/telegram-delivered.jsonl`. Nothing frozen is deleted or rewritten; every store stays
readable in place, so the history needs no export step. The one-time inventory with
snapshot counts lives at `~/.pa/archive/telegram-freeze-MANIFEST.md`.

Two things stay deliberately live: the app's lane dirs under `topic-brains/` and
`topic-threads/` (the `0_<seq>` keys), and `decisions.sqlite`, which keeps taking new rows
while its 812 old thread-referencing rows stay untouched. When investigating a historic
telegram conversation, read the frozen stores directly; never write to them. The bot
process was the last writer of the frozen rows, and its removal is wave package WP-12.
