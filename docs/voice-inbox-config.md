# Voice inbox app

> Configuration reference for `projects/voice-inbox` — split out of
> `docs/CONFIGURATION.md` on 2026-09-14 (knobs-catalog budget doctrine: the
> project-scoped block lives beside the app, not inside the framework catalog).

The voice inbox PWA + API reads one `voice_inbox:` block; omit it and only
the app is unconfigured. Startup is refused until `inbox_topic`
names the new-task topic.

| Key | Default | Meaning |
|---|---|---|
| `inbox_topic` | — (required) | `<chatId>_<threadId>` topic key that receives new tasks |
| `port` | `8787` | API port; binds `127.0.0.1` only — a tunnel dials it locally (1..65535) |
| `idle_restart` | `false` | Enable automatic server restart when built dist is newer than server start (requires `pa` host maintenance job `inbox-idle-restart`). Restarts wait only for running builds and tests (the `@build` reservation, or a tracked background run executing a build, test or gate); conversations do not block and resume on their own. After two idle one-minute checks, or at the first idle check once 15 minutes pending. A running build or test is never cut. |
| `max_upload_mb` | unset (no limit) | Opt-in upload cap for voice notes and `file` widgets; unset/0 = no limit (default), explicit N (1..1024) enforced with 413 |
| `max_text_chars` | unset (no limit) | Opt-in cap on the `text` part of `POST /tasks` (JSON and multipart); unset/0 = no limit (default), explicit N (1..1000000) enforced with 400 |
| `session_ttl_hours` | `168` | Session JWT lifetime after pairing — sets the token's `exp` claim (1..8760) |
| `pairing_ttl_minutes` | `10` | One-time code lifetime (1..1440) |
| `min_audio_bytes` | `8192` (8 KB) | AI-223: a voice upload's audio part under this size is rejected at `POST /tasks` with `400 {error:"recording too short"}` — no task row, no event (0..100000000) |
| `max_task_attachments` | unset (no limit) | Opt-in max attachment files per task at `POST /tasks`; unset/0 = no limit (default), explicit N (1..100) enforced with 400, no task row |
| `max_attachment_total_mb` | unset (no limit) | Opt-in max TOTAL attachment bytes per task, MB; unset/0 = no limit (default), explicit N (1..1024) enforced with 413, no task row. `server.ts` request body cap = 1 MB slack + `max_upload_mb` MB + this MB when each is set; when NEITHER upload knob is set the transport cap is unlimited (Infinity) |
| `needs_you_stale_ms` | `86400000` (24 h) | WP-8 (2026-09-22): a needs-you signal (pending input request, parked `awaiting_input` member, stored `next_action`) whose freshest datable signal is older than this reads **Waiting** (dimmed, sorted after live work and ready answers) instead of Needs You; a member parked that long also stops holding the thread live. Env override `VOICE_INBOX_NEEDS_YOU_STALE_MS` (60000..2592000000) |
| `filing_placement` | unset (off) | A skill deliverable with no home (no origin task, no home topic) asks the routing brain where it belongs before its card is written: `shadow` records the answer only; `live` joins it to a conversation or homes it to an area. |
| `steer_resume` | `true` (absent key) | 2026-10-08: an explicit Redirect of a running task on the SAME CLI stops-and-resumes the worker's captured session instead of cancelling with amnesia; different CLI downgrades to queue; model/effort changes never block a resume. `false` = the old cancel-and-start-over behaviour (opt out explicitly); durability evidence per CLI: `plans/continuation-steer-resume/DURABILITY.md`. Only the non-follow-up steer path reads it (`pa/src/lib/voice-inbox-routing-config.ts`); a follow-up Redirect never reads it and always continues the conversation's sessions. Takes effect within ~5 s of the config change (cached reader) plus a server restart to load the wired dist |
| `followups_decide_seconds` | `30` | Follow-ups v2: the whole time the routing brain gets to decide what a message is (TypeSafe, then the cheapest tool-less model, then Groq) before it waits as After this (10..180). Generous on purpose — the message reads "Reading…" meanwhile |
| `followups_answer_seconds` | `60` | Follow-ups v2: the time an Ask answer gets to be written (the cheapest model, then Groq) before a plain answer from the progress log (15..300) |
| `followups_undo_seconds` | `10` | Follow-ups v2: how long an AUTOMATIC Redirect waits (with Undo on the message) before it stops the run (1..120). An explicit Redirect pick acts at once |
| `thread_notes_*` | see `CONTRACTS.md` | Conversation Notes + Ask thread tuning (six keys: quiet period, daily call cap, answer budget, history ceiling, Groq fallback, spoken save). The feature itself is always on: voice-inbox `CONTRACTS.md` |
| `conditional_get` | `true` (absent key) | 2026-10-21 relay speed: every 200 JSON `GET /api/v1/*` response carries a weak `ETag`; a request whose `If-None-Match` matches gets an empty `304`. The app re-validates the Recent list and the open conversation this way, so an unchanged poll moves no body over the relay. `false` = no ETag and never 304 (the rollback). Server restart to apply |

Follow-ups v2 (2026-11-15) has no config key and is always on. A message sent into a conversation whose work is running is one of **After this** (queued for the next turn), **Redirect** (stop and continue the same session with the correction), **Ask** (answered from the running session's history, the run untouched) or **Answer** (answers the worker's waiting question).

The operator picks from the split Send button, else the routing brain forces a choice; with no model reachable the message waits as After this. If the engine cannot start (or an older pa/dist lacks the unified modules), the server logs the failure, pages the operator with an infra alert and keeps serving, and undecided follow-ups go out as ordinary messages. Contract: `projects/voice-inbox/CONTRACTS.md` "Follow-ups v2".

The command palette (`GET`/`POST /api/v1/commands`, channel wave W4, 2026-09-27)
adds NO knobs — its allowlist, dedup TTL, rate limit and audit path are code
constants in `src/command-palette.ts` / `config.ts` `commandAuditLogPath()`.
The absence is deliberate (the inert-config lesson): there is no
`voice_inbox.commands` block and nothing to tune.

## Google SSO sign-in (`voice_inbox.sso`, 2026-11-14)

Browser sign-in for the PWA, beside the pairing-code flow. The `sso` block is
optional: absent (or empty), every SSO surface is disabled and the server
behaves exactly as before — zero upgrade change.

| Key | Default | Meaning |
|---|---|---|
| `sso.redirect_origins` | unset (SSO off) | Exact-match allowlist of full origins (`scheme://host:port`) a sign-in may start from. The request's `Host` header must match one; the match builds the OAuth `redirect_uri` (`<origin>/api/v1/auth/callback`). |
| `sso.allowlist` | unset (no logins) | Rows of `email` + `role` (`operator` or `member`). Emails match case-insensitively and are stored lowercased. An EMPTY list is valid config: the server starts and refuses every login at callback time. |

Only allowlisted, email-verified Google accounts sign in. An `operator` role
binds the existing paired tenant (the ledger history keeps its tenant id); a
`member` role mints a new tenant. Member-role tenants get `403 operator role
required` on the operator surfaces: Settings→Models writes, Settings→Passwords,
Settings→TOTP, and command runs. Read paths stay tenant-scoped as before.

Origins are CONFIG-DRIVEN: adding a tailscale or custom-domain origin later is
one list edit plus one redirect-URI row on the Google Console OAuth client —
never a code change. Each configured origin must be registered on that Console
client as an authorized redirect URI for `<origin>/api/v1/auth/callback`
before sign-ins from it succeed.

Secrets live in `~/.pa/secrets.env`, read through the `readSecretKey` seam —
the server process itself loads no secrets:

| Secret | Purpose |
|---|---|
| `GOOGLE_SSO_CLIENT_ID` | The OAuth client id; sent in the authorize URL and checked against the id_token's `aud` claim. |
| `GOOGLE_SSO_CLIENT_SECRET` | The OAuth client secret; sent only in the server-side token exchange. |

The start endpoint is rate-limited (5/min per IP) and answers a cloaked 404
while unconfigured. Sign-in sessions are the same HS256 session JWTs the
pairing flow mints; the Google tokens themselves are never written to disk.

## Cloud gateway (`voice_inbox.gateway`, 2026-11-17)

The gateway block is optional: absent or null, every gateway surface is disabled and
the server behaves exactly as before — zero upgrade change.

| Key | Default | Meaning |
|---|---|---|
| `gateway.url` | — (required with the block) | The gateway's own origin; must equal the pass `iss` |
| `gateway.instance_id` | — (required) | `/^[a-z0-9][a-z0-9-]{2,31}$/` |
| `gateway.label` | — (required) | 1..40 chars, no control characters |
| `gateway.direct_origin` | — (required) | This machine's direct origin |
| `gateway.relay_origin` | unset (none) | Optional backup origin |
| `gateway.pass_keys` | — (required) | 1..4 EC P-256 public JWKs: exactly five string fields (`kid` `/^[A-Za-z0-9_-]{1,64}$/`, `kty: EC`, `crv: P-256`, 43-char base64url `x`/`y`), kids unique |
| `gateway.publish` | `true` | Publish the instance descriptor to the gateway at vi start |

Origins (`url`, `direct_origin`, `relay_origin`) are normalized (WHATWG,
default-port elision) and must stay non-empty and pairwise distinct. Every parse
failure throws `ConfigError` naming `voice_inbox.gateway.<key>`. Unknown keys inside
the block are ignored (the `sso` block precedent).

There is NO `owner` key. The owner link is recorded at the gateway, in the enrol
index, written only from the personal home (`gateway_setup.mjs enrol --owner`). A
leftover `owner:` line is ignored like any unknown key — never parsed, never
published, never an error.

Secrets live in `~/.pa/secrets.env`, read lazily via `readSecretKey` (never loaded at
boot): `PA_GATEWAY_ENROL_TOKEN` (descriptor publish) and the existing
`GOOGLE_SSO_CLIENT_ID` (accepted Google audience; a Work instance reuses the same
client). Long-session deployments set `voice_inbox.session_ttl_hours: 720`
(30-day sessions).

## Voice transcription drain (telegram bot process, 2026-09-16)

The telegram bot transcribes new voice-inbox recordings on its poll tick, through the same
transcription action the fallback job below uses. Both read their env from the process
environment (`~/.pa/secrets.env`):

| Variable | Default | Purpose |
|---|---|---|
| `PA_VOICE_INBOX_TRANSCRIBE_DRAIN_TIMEOUT_MS` | `300000` (5 min) | Hard timeout on one `transcribe_voice.py` run in the drain. Past it the process tree is killed and the attempt counts as an infra failure, retried after 2, 5 or 10 minutes. Local engines (Phonon-2, Whisper) can need several minutes on a laptop CPU; raise this if cloud engines are unavailable and local notes keep timing out. |

The fallback's `PA_VOICE_INBOX_FALLBACK_MIN_AUDIO_BYTES`, `…_TRANSCRIBE_INFRA_ATTEMPTS` and
`…_TRANSCRIBE_INFRA_WINDOW_MS` knobs below bound the drain too — one implementation, one
policy.

## Deterministic inbox fallback (pa host job `voice-inbox-fallback`, 2026-09-09)

A pa-host maintenance job — not the app process — that places a stuck task (transcribes,
routes, or re-routes) when no LLM worker did so in time. No LLM involved; full mechanism:
`docs/maintenance-jobs.md`'s `voiceInboxFallbackJob` entry. Thresholds are env vars
(`~/.pa/secrets.env`) — pa's `config.yaml` has no `voice_inbox` block, so these are
not `voice_inbox:` keys:

| Variable | Default | Purpose |
|---|---|---|
| `PA_VOICE_INBOX_FALLBACK_TRANSCRIBING_STALE_MS` | `120000` (2 min) | How long a `transcribing` task with no `worker_resource` sits (by `created_at`) before the fallback's backstop transcribes it. The bot's drain normally transcribes within one poll tick. |
| `PA_VOICE_INBOX_FALLBACK_RECEIVED_STALE_MS` | `360000` (6 min) | How long a transcribed (`received`) task with no `worker_resource` sits (by `created_at`) before the fallback routes it deterministically. |
| `PA_VOICE_INBOX_FALLBACK_ROUTED_STALE_MS` | `1200000` (20 min) | How long a `routed` task with no `worker_resource` sits (by `updated_at` — time since routing, not creation) before the fallback re-injects the route. |
| `PA_VOICE_INBOX_FALLBACK_MIN_AUDIO_BYTES` | `8192` (8 KB) | Audio files under this size fail honestly (`transcribe_failed`) instead of being sent to a transcription engine — the 2026-09-09 incident's sub-second-capture floor. |
| `PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_ATTEMPTS` | `8` | AI-239: recorded infra-failure markers (`task.failed` events with `code: 'infra'` on a still-`transcribing` task) at which the fallback stops retrying transcription and marks the task terminally `transcribe_failed` (code `infra`, paged to pa-alerts). Audio-side failures (`missing-file`, `oversize`, `too_short` shapes) are never retried. |
| `PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_WINDOW_MS` | `10800000` (3 h) | Backstop bound on the same retry: a `transcribing` task older than this (by `created_at`) goes terminal even when markers could not be recorded. |
| `PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC` | unset (derived) | Override for the deterministic routing target; unset uses `voice_inbox.default_topic`, else derives `<inboxChatId>_0` (the inbox chat's general topic) from `voice_inbox.inbox_topic`. |

One knob lives in `config.yaml` instead — `voice_inbox_fallback.keyword_topics`
(e.g. `{ "invoice": "CHATID_THREADID" }`): a lowercase substring match against
the transcript/request text, first match wins, empty (the default) falls through
to general-knowledge. Read by the job from the shared file, independent of pa's
typed config loader.

Env overrides win over the file: `VOICE_INBOX_PORT`, `VOICE_INBOX_INBOX_TOPIC`,
`VOICE_INBOX_MIN_AUDIO_BYTES`. `VOICE_INBOX_JWT_SECRET` overrides the
session-signing secret (the get-or-create file below — not a config key).
Transcription keys are not voice-inbox config: the
telegram bot process reads them from `~/.pa/secrets.env` when it transcribes —
the API server holds none.

Pairing: an 8-char code (unambiguous charset — no 0/O/1/I/L) minted by the
bot's `/pair` command in an allowed chat, or `node scripts/mint_pairing.mjs` for
dev/emergency. Single-use, expiring after `pairing_ttl_minutes`, and
sha256-hashed once exchanged for the session token.

Session tokens are HS256 JWTs (`iss=voice-inbox`, `sub=<tenant_id>`,
`iat`/`exp` from `session_ttl_hours`, `jti` audit-only); the ledger stores only
their sha256 as a mint-time audit row — verification is signature + claims
with no per-request session read or write. The signing secret is a
get-or-create file `~/.pa/voice-inbox/jwt-secret` (mode 0600);
`VOICE_INBOX_JWT_SECRET` overrides it for tests and multi-instance runs.
Rotation = delete the file and restart — every session is invalidated and
devices re-pair. There is no per-device logout; a leaked token lives until
`exp`.

Remote access runs through the edge relay; `node scripts/relay_setup.mjs` writes
`~/.pa/voice-inbox/relay.json`:

| Key | Default | Meaning |
|---|---|---|
| `worker_base_url` | — (set by setup) | Stable workers.dev URL of the deployed relay worker |
| `home_base_url` | `http://127.0.0.1:<voice_inbox.port>` | Localhost app the poller executes claimed requests against |
| `poll_wait_ms` | `25000` | Long-poll wait per `/work` claim (the worker clamps it to 25 s) |
| `request_deadline_ms` | `55000` | Parked-request lifetime; the browser sees a 504 past it |
| `localhost_timeout_ms` | `50000` | Home-leg timeout, 5 s under the request deadline |

The poller reads `VOICE_INBOX_RELAY_SECRET` from `~/.pa/secrets.env` — setup
generates and reuses it. Setup registers the `PA-VoiceInbox-RelayPoller`
scheduled task (every minute, ensure-running). The deploy credentials
`CF_RELAY_API_TOKEN` + `CF_RELAY_ACCOUNT_ID` live in the same
`secrets.env`. Detail: `projects/voice-inbox/relay/README.md`.

## Skill deliverables — `task_complete.py --create` (schema v17, 2026-09-21)

A skill mirrors its report into the inbox by invoking the worker script in
create mode; the card lands as a born-done (or born-failed) `source='skill'`
conversation.
Adoption is per-skill, beside that skill's existing send — the call is
fail-open by convention: a card failure warns and never fails the skill's
own delivery. Flag rules, the home-lane reroute refusal, the 24h duplicate
guard and the retry refusal: `projects/voice-inbox/CONTRACTS.md`
"Skill deliverables".

| Variable | Default | Purpose |
|---|---|---|
| `PA_VOICE_INBOX_TENANT` | unset (resolved) | Tenant id (`t-<digits>`) a `--create` card writes to. Resolution order: this env → `PA_OPERATOR_USER_ID` env → `secrets.env` `PA_OPERATOR_USER_ID` → `t-<id>` → the `tenants` table's single row; the resolved id must exist in `tenants` or the call fails loud. |
| `PA_WORKER_CLI` / `PA_WORKER_MODEL` / `PA_WORKER_EFFORT` | unset | Worker provenance stamped onto the card (the how-asked chip); absent = NULL, which renders the skill-provenance line instead. Writers: the bot's dispatch env and `pa run`'s `buildSkillProvenanceEnv` — stamped at create, on `task.progress`/`task.failed` telemetry, and at completion; the `--worker-cli`/`--worker-model`/`--worker-effort` flags on `task_complete.py --create` override env atomically for env-less producers (a cmd skill's inner LLM — see CONTRACTS.md "Worker provenance"). |

Tracked adopters today: `pa/scripts/daily_digest.py` (`daily-digest`),
`pa/scripts/weekly_digest.py` (`weekly-ops-digest`),
`projects/daily-mail-brief/scripts/run_brief.py` (`daily-mail-brief`),
`projects/reading-list-manager/scripts/reading_list_handler.py` (`reading-list-guide`)
and `projects/portfolio-reports/scripts/generate_report_assets.py`
(`portfolio-reports`).
Deployment-private skills adopt the same call inside their own skill files.
Home topics are composed from env/config at call time — tracked files never
carry chat-id literals.
