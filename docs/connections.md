> **Post-WP-12 note (2026-11-15): the Telegram bot tree (`projects/telegram-bot/`) was removed. Sections describing bot setup, the bot process, the Task Scheduler task, `pa bot` verbs, TELEGRAM_* envs and the bot log describe FROZEN HISTORY only — the live operator surface is the voice-inbox pwa card + the `pa notify` outbox floor.

# Dependency Graph — System Connections

This reference catalog captures how pa's components connect and interact. For MAJOR rules embedded in these connections, see root CLAUDE.md's Connections section.

## Core Data Flows

### CLI → Workers
`pa run` (`workers.ts`) dispatches in priority order: agy(1) → agyc(2)/codex(2) → zclaude(3) → claude(4) → devin(5). That static order applies when no `model_router` block exists; with one, the router's chain replaces it for LLM skill runs (`docs/model-router.md` § Skill dispatch). Agyc rejoined automatic failover 2026-09-22 (operator directive, voice task vi-11363a367e61) — un-demoted from `manual_only`, priority restored 9→2. It also has `standard`/`quick_lookup` rows in the model router's `table:` now, capped the same as agy. Still reachable manually via bot `/agent agyc`, skill `worker: agyc`, or `worker_pin` regardless.

agy and agyc are the same agy.exe binary (same stream-json dialect); parsing is gated on `isAgyStreamWorker()` (`pa/src/worker-exec.ts`) — a future agy-shim worker must be added there or its replies are silently discarded (the 2026-08-21 silent no-ops). Skills declaring `operator_output: true` set `requireNonEmptyOutput`, so an exit-0-empty worker fails over instead of a fake success.

### Per-model governor; CLI fleet manifests (2026-10-30)
`executeWorker` takes a model slot: `docs/pa-model-governor.md`. `pa cli add` readers: `docs/cli-onboarding.md`.

### CLI config → Coexistence engine
Any pa surface editing an existing CLI's user config (MCP registration, hook wiring — per-CLI surfaces: `docs/cli-onboarding.md` § D2) routes through `pa/src/lib/coexistence.ts`: snapshot → additive-only apply (`KeyCollisionError` on any existing key) → row in `~/.pa/coexistence-registry.json`. Consumers: `pa coexistence list|restore`, `pa doctor`'s `coexistence` block, `pa init --provision` (collisions → ask flow).

### Scheduler → Catchup
`pa catchup --loop` holds `catchup:loop` and drives three lanes (`default`, `reminders`, `maintenance`) off one timer, each with its own in-flight flag — a slow lane must never block another (a stuck 20-min skill once froze the voice fallback). Task Scheduler keeps the loop alive via a PID-liveness launcher, not fresh nodes each minute. Launcher, lane progress and the legacy reminders task: `docs/catchup-watchdog.md`.

That cadence amplifies retries — dedupe by occurrence, not raw failure counts, when diagnosing logs.

**Failure backoff (AI-098)**: `partitionOverdueByFailureBackoff` (scheduler.ts) paces retries per consecutive failure 0/30m/2h/8h, then parks at 5 until the next natural cron occurrence + a deduped pa-alerts page; a fresh occurrence always grants one attempt. `pa run <skill>` bypasses backoff; a success resets the counter.

**Multi-instance task naming**: `scheduledTaskName()` suffixes the Task Scheduler/crontab entry name only when RESOLVED `PA_HOME` differs from the default `~/.pa`. Never regress to a fixed name — a disposable test clone once overwrote this deployment's real scheduled tasks. Second Windows account: `profile.task_suffix`.

### Catchup → Maintenance Runner → Declared Jobs (AI-100)
The loop's `maintenance` lane, or one-shot `pa catchup`, drives all declared jobs (46: 37 `pa`-host via `registry.ts`, 9 bot-host) against `~/.pa/maintenance-state.json` — built after an undeclared timer deleted 248 transcripts (CI-enforced: `timer-inventory.test.ts`); catalog: `docs/maintenance-jobs.md`. Every `pa`-host job resolves repo root via `repoRootFromModule(__filename)`, never `process.cwd()` (Task Scheduler cwd is `C:\Windows\System32`). Failed runs back off 0/30m/2h/8h/24h; `pa maintenance run <job>` bypasses.

### Agent bus → delivery arms
Near-sync: `pa bus watch` wakes waiting orchestrators; the `bus-deliver` job injects into inject-capable opencode sessions via `prompt_async`; the drain skips inject rows. The same job's pipe arm wakes live Claude-family `inject-claude-pipe` rows over the messaging pipe (peerProtocol-gated); the drain skips them too. Detail: `bus.md` in `pa/docs/`.

### update-brain Nightly Sweep
The `update-brain` skill git-commits ANY pending working-tree/staged changes as `pre-update snapshot` / `commit pending brain-file changes` before refreshing (swept a 48-file staged change 2026-07-27). Never promise "staged, uncommitted until you approve" across 21:30 local.

### Bot → Task Scheduler
PA-Telegram-Bot task ensures the bot is always running (1m repeat).

### Skills → Triggers
LLM output can trigger other skills via PA_META run_skill action. PA_META `watch_job` (AI-170) writes `~/.pa/watch-jobs.json`; the 60s `watch-jobs-runner` job reports back into the registering topic. Also `pa watch add`.

### Skills → Voice inbox (skill deliverables, 2026-09-21)
A reporting skill mirrors its output into the voice-inbox ledger as a born-done (or born-failed) `source='skill'` conversation card — one `task_complete.py --create` subprocess beside the skill's existing send, fail-open (a card failure warns, never fails the send). `task_complete.py` is the only `'skill'` writer (the API keeps `voice|text`). `--home-topic` pins `routed_to`, and `route_task.py` refuses a different-topic `--continues` reply without `--reroute`; `--quiet` delivers silently, `--failed` always pages; a 24h duplicate guard keys on skill+title+body. Tenant resolves `PA_VOICE_INBOX_TENANT` env → `PA_OPERATOR_USER_ID` → single-row `tenants` fallback. Contract: `projects/voice-inbox/CONTRACTS.md` "Skill deliverables"; config: `docs/voice-inbox-config.md`.

**Follow-ups (2026-11-17; same-thread default 2026-12-06)**: `pa topic-task add <lane> --title --prompt [--origin-task | --new-conversation]` no longer writes the undrained topic-task store. The `pa/src/lib/operator-follow-up.ts` path mints an app card in the lane and resumes a turn in it that runs the prompt. Inside a voice task (env `PA_TASK_ID` matching `^vi-[0-9a-f]{12}$`) with neither flag it resumes THAT conversation as a new turn instead — no card, no new thread (operator ruling 2026-12-06); `--origin-task` names a conversation explicitly and `--new-conversation` opts back into a separate card for genuinely different work. Cron callers carry no `PA_TASK_ID`, so their behaviour is unchanged. daily-recon's land-or-discard is a quiet card.

### Reminders → resume_action → voice-inbox conversation turn
`add_reminder.py --resume-action-json '{"type":"voice_inbox_resume","conversation_id":"vi-…","prompt":...}'` mints a reminder that `reminder-resume-drain` fires as a new turn of that app conversation — "wait until T, run this prompt", distinct from `watch_job`'s fixed-action polling. `condition_resume.py` (`arm`/`check`/`rearm`/`resolve`) wraps it; `arm` takes `--conversation-id` or `--new-card`. The Telegram `topic_resume` type and `arm --chat-id` are retired (2026-11-17) and refuse loudly. Details: `docs/ARCHITECTURE.md` § "Condition-gated resume".

### Chains → Skills
`pa chain run <name>` executes sequential chains from `~/.pa/chains/*.yaml` (steps: skill, args, retry, on_failure; report: card/stdout — `card` is one app card via notifyUser; a legacy `telegram` value is read as `card` with a warning). Each step spawns `pa run <skill>` as a subprocess, inheriting git-workflow lock discipline. Validation is strict — unknown/invalid/missing fields reject on load.

## External Integrations

### MCP Server → CLI Exports
`pa mcp serve` runs a stdio MCP server exposing read-only tools (`pa_ref_lookup`, `pa_claims`, `pa_maintenance_status`, `pa_costs`, `pa_slo_report`, `pa_recall`) plus coordination tools (`pa_claim`, `pa_release`) plus agent-bus tools (`bus_send`, `bus_inbox`, `bus_wait`, `bus_list`, `bus_whoami`), wrapping pa exports. Manifest: `~/.pa/mcp.json`; registration is manual per-CLI (claude/codex/agy) — no auto-sync in v1. Register only via `pa mcp serve`, never `server.mjs` directly — it imports `./tools.js`, built only under `dist/`. See `docs/WORKERS_GUIDE.md` § "MCP integration".

### Worker run → Trace sidecar → `pa ref` / `recall-index`
`executeWorker` writes one JSONL line per run to `~/.pa/turn-traces.jsonl` (`pa/src/lib/turn-trace.ts`) — fire-and-forget, never fails a dispatch. `pa ref <refId>` resolves a bot turn's trace via the archive row's `(thread_id, update_id)`; `pa ref <run_id-uuid>` resolves directly. Rotated shards prune at 90 days. Details: `docs/ARCHITECTURE.md` § "Turn-trace sidecar".

### Recall index → `recall.sqlite` → `pa recall` / `pa_recall` / bot prompt hint
`recall-index` (pa host, 10 min) incrementally indexes conversation history, worker traces, topic brains, the Ecosystem KB and pending review-digest conflicts into `~/.pa/recall.sqlite` (FTS5, `better-sqlite3`). Consumed by `pa recall`, `pa_recall`, and a standing prompt bullet + per-thread pointer in the bot's system prompt. Details: `docs/ARCHITECTURE.md` § "Recall".

### Secrets → Workers
secrets.env is injected as env vars to all worker processes.

### Telegram → Logic → Dispatcher
Telegram bot filters worker outputs via `logic.ts` before sending.

### Telegram API Routing (DIRECT-FIRST)
ALL Telegram API calls (bot getUpdates + sends, pa CLI sender, setup-topics, Python notifier) go through `telegramFetch()` (`pa/src/lib/telegram-proxy.ts`). Direct first, falling back to a health-checked SOCKS5 pool (`~/.pa/telegram-proxies.json`, auto-refreshed from `TELEGRAM_PROXY_SOURCE_URL`) only when direct is blocked (dormant fallback; India's ban lifted 2026-06-23). A circuit breaker re-probes direct every 60s and reverts when the block lifts.

Guardrails (do NOT regress): TLS validation forced on (refuses `NODE_TLS_REJECT_UNAUTHORIZED=0`); SSRF filter on auto-fetched hosts; connect-stage-only reroute/failover; secrets kept out of logs/pool-file. Honors `PA_NOTIFY_DISABLED` (tests never hit real proxies).

### Lock → Process
Bot instances check `telegram-bot.lock` before starting, to avoid a duplicate PID.

### Projects → Shared Auth
Projects import the centralized `google_auth.py` from ~/.pa/.

### Auth Failure → Widget Reauth
`start_google_reauth.py` mints the OAuth consent URL mint-only — delivery is the PWA's job (pending state in `~/.pa/google-reauth-pending.json`, valid 12 hours).

Every Google-auth consumer routes through one choke point on failure, `pa/scripts/google_reauth_kick.py`: a marker (`~/.pa/google-auth-blocked.json`), a 6h rate-limit, then delegates to `start_google_reauth.py --reuse-pending --no-send` (reuses the pending session). `finish_google_reauth.py` clears the marker; `human-gated-blocker-watch` escalates at 3 and 7 days.

### Auth relogin auto-trigger (2026-09-28)
`worker-exec.ts`'s Rule-A exit path (agy Antigravity OAuth text) detached-spawns `pa auth relogin --provider agy --source auto` — zero operator initiation. `workerName` `agyc` resolves provider `agy` (one shared keyring sign-in). Singularity: one live run per provider via `~/.pa/auth/relogin-runs.json`; unattended bounds (quiet window, 30-min spacing, ≤2 unanswered/24h, `PA_AUTH_AUTO_RELOGIN=0`) in `docs/auth-broker.md` §Auto-trigger.

### Alert substrate rules (2026-08-23)
Three rules the notify/census pipeline (`notify.ts`, `alert-census.ts`) depends on:

- **One failure = one alert family.** A dedup key must identify the condition, not one occurrence — never a PID/counter/topic id. `censusFamilyKey()` normalizes older subjects (bg-leak PIDs, topic ids) into one family.
- **Dedup escalates on an unchanged body**: 1h → 2h → 4h → 8h → 16h → 24h (`ESCALATION_CAP_MS`), reset on any body change. `timeout-unknown-outcome` also writes a short 10-min dedup so a send racing Telegram's rate limit doesn't re-fire every tick.
- **`staleness-check` is THE dead-man's switch** for scheduled skills — `skill-cadence-audit` (retired) was a strictly-later duplicate. Skips parked skills, widens for `cost_tier: off_peak` (peak window: `cost_tier.peak_window_utc`), dedups on the stale SKILL SET.

## Data Pipelines

### Conversation → Archive → Memory
Every bot turn is appended to `conversation-history.jsonl`. `memory-consolidation` (replaced `ecosystem-kb` 2026-08-18, same 21:00 local slot) reads it nightly — add-only fact extraction with temporal metadata, supersede-by-key, conflicts surfaced to the weekly digest (never auto-applied). (private; public: `topic-brain-distill` + `update-brain`.) Person-aware consolidation resolves lane persons at run time via `pa/scripts/lane_persons.py`; member-class turns write shared stores only (`pa/docs/thread-brain-turn-contract.md` binds; person model: `plans/2026-11-12-profiles-plan.md` contract 5, `plans/2026-11-14-telegram-elimination-briefs/SPEC.md` §2.1).

### KB → Git Safety Net
memory-consolidation (private) commits a pre-update snapshot before modifying any KB file.

### Consolidation → Review Digest → Weekly Ops Digest
Conflicts flow into `~/.pa/review-digest-pending.jsonl` (added/superseded auto-applied; contradictions wait for manual resolution). Weekly-ops-digest surfaces unresolved conflicts; accepted ones apply on the next consolidation run, rejected ones skip.

**`review-conflict-buttons`** (pa-host job, 24h, 2026-08-24) also reads that file: one `notifyUser` per unresolved entry, `dedupKey: review-conflict-<id>` (posts once). The card body carries the manual command (`pa/scripts/review_digest_action.py --conflict-id <id> --action accept|reject|ignore`), which is the sole resolver of the pending file's resolution fields.

### Buttons → Callbacks → Synthetic messages
Eleven callback prefixes (grammar + gate table in `projects/telegram-bot/CLAUDE.md`) parse through one function, `parseCallbackData` (`callbacks.ts`). A press becomes a synthetic `TelegramUpdate` injected into the next poll batch, never handed to `processUpdate` directly. Button and typed behavior can never diverge.

### Decision traces (2026-08-27)
**Writers → decisions.sqlite → pa recall --source decisions:** daily-mail-brief (deterministic marker block), travel-butler (Python twin, `--jsonl`), and `rm:` buttons (TS helper) record judgment calls to `~/.pa/decisions.sqlite`, redacted before insert, served as precedent. **Outcomes:** 👍⇒approved, 👎⇒rejected, next in-thread user turn⇒weak "replied"; strong overwrites weak. Details: `docs/ARCHITECTURE.md` § Decision traces.

### SLO data flow (2026-08-27, AI-168)
**Skill→slo report:** fetch_headers→`~/.pa/daily-mail-brief/latest.json`. **decisions.sqlite→decisionStatsBySkill→slo/improvements/engagement-audit:** trailing-30d stats. **google_reauth_kick→reauth-kicks.jsonl→weekly digest.**

### Feedback rules (AI-165, 2026-08-27)
**conversation-history + decisions.sqlite reactions → feedback-analyzer → feedback-rules.yaml:** nightly compiles ≥2 👎 via `compileReactionCandidates` + LLM triage. The triage calls `addRule` (deterministic→active, semantic→pending). **feedback-rules.yaml → buildPrompt + main.ts critic → rules-violations.jsonl → weekly digest:** `activeRulesFor` injects per prompt; `runRulesCritic` logs violations; `pa rules weekly` grades them.

### Archive → Analyzer → Drafts → Autonomous Apply
`analyzer.ts`/`failure-analyzer.ts`/`feedback-analyzer.ts` produce `DraftProposal` objects (`drafts.ts`). **Read `docs/self-improver-pipeline.md` before touching this chain** — full gates, budgets, audit trail.

**Alert census as a third input (2026-08-23):** the nightly `main()` builds a 7-day `AlertCensus` (`pa/src/lib/alert-census.ts`) in-process — fresh, so the loop never waits on its schedule. Each family routes pre-LLM: `deterministic-defect` with a healthy-now owner → code-fix proposal; `human-gated` → never a code draft; `repeat-unchanged` → "alert hygiene" line. The report always prints the census headline, even at zero proposals.

Only `isProtected()` (`PROTECTED_SKILLS`, the git-workflow family — the loop must never rewrite skills gating its own commits) and the validation floor (a failing fix stays `pending`, never deploys broken) gate a proposal; the code-fixer commits locally to the PRIVATE origin and never pushes — the nightly push cadence carries the commits to origin — each fix one commit, `git revert`-rolled-back on regression. Terminal decisions log to `~/.pa/self-improver-audit.jsonl` (`pa improvements [--since N]` recomputes before/after eval). Full floors (F1–F6), thrash control and audit detail: `docs/self-improver-pipeline.md`.

**Consolidation audit trail** (2026-08-18): `~/.pa/consolidation-audit.jsonl` records all memory-consolidation decisions (added/superseded/conflict/skipped) alongside the self-improver audit trail.

### Learn → Profile
Two paths: (1) the manual `learn` skill invokes `pa/src/learn_agent.py` on `~/.pa/data/profile.json` (repo-external, `PA_PROFILE_PATH` override); (2) `memory-consolidation` (key-based, autonomous) extracts facts to a staging file a post-processor applies with `valid_from`/`valid_until`/`key`/`superseded_by`. NOT the `pa learn` CLI (unrelated). `learn_agent.py` archives evicted `history[]` to `profile-history-archive.jsonl` before FIFO-trimming. Oracle skill does newsletter analysis + daily briefing only.

### Rate Limits → Workers
`pa/src/rate-limits.ts` tracks per-worker rate-limit state (the bot consumes it via pa/dist re-exports). A zero-attempt `NO_WORKERS_AVAILABLE_ERROR` wall also seeds the live-chat requeue ladder via `noDispatchableWorker` when ≥1 auto-dispatchable candidate was transient-skipped; `manual_only`/`excluded` skips are policy and never seed (WP-1, 2026-09-22). `requeueSyntheticUpdate` drops a parked record when its text is a system voice-inbox injection (message_id 0, `[Voice (inbox) task vi-…]`) and every named task is terminal — a cancelled task's prompt never rides back. `drainVoiceInboxRoutes` drops route/steer entries for terminal tasks before the steer pass. A ledger-side cancel writes no route-queue cancel entry, so the purge in `handleRouteCancel` alone cannot cover this class.

### Bot turn → Model router (2026-09-18; surfaces live 2026-09-20)
`resolveTurnRouting` (gated on the `model_router` block) → `routeTurn` (`lib/model-router`) ← availability TTL cache (rate-limits); one ask: tier+score+placement+steer_wait+probability chain; chain → `runWithFailover` `candidateOrder`; routing decision → `PA_ROUTING_*` env → ledger v16 `router_*` columns → PWA "How this was answered"; shadow JSONL → `model-router-cooldown-normalize`. Pins never steer a router-decided turn; knobs: `docs/model-router.md`.

- **Routing fallback ladder** (unified routing brain phase C): `lib/model-router/ladder.ts` serves both channels — rung 1 TypeSafe, rung 2 a backup judge (`judge-ask.ts` + `judge-run.ts`, intake only), rung 3 the floor (`floor.ts`) as the dispatch chain. The Telegram routing-failure fallback lane is retired into it; `pa health` reports the serving rung.

### Dispatch seam — constraint rules + the router's bag (unified-routing-brain phase A, 2026-09-29)
`pa/src/lib/constraint-rules.ts` is the ONE resolution seam for `cost_tier.rules` (demote/ban, deterministic, never surface-gated, live from deploy). Four call sites consume it and nothing else may re-derive a rule: `runWithFailover` (skills, catchup, every cascade), `pa run`'s preferred-worker arm (a banned pin is refused with a logged fallback), the bot's explicit attempts, and the model router's chain filter — PWA lanes inherit bans via the same `runWithFailover`. A ban outranks `worker_pin`; a demote only reorders, so a pin applied after the partition still wins.

Above the seam, ONE brain answers per dispatch and hands both realizers the same bag. `decideLaneDispatch` (`lib/model-router/dispatch-decision.ts`) produces it for PWA app lanes, and the bot's thread path produces it for Telegram threads. The answer is `{candidateOrder, hops}` (`dispatch-hops.ts`), where `candidateOrder` reaches `RunOptions.candidateOrder` with `ignoreWorkerPin`, and each hop's model/effort rides `RunOptions.getExtraArgs` through `buildHopExtraArgs` — undefined for a hop-less call, so an untouched dispatch's command line stays byte-identical.

One stamp producer, `lib/routing-provenance.ts` (`buildRoutingProvenanceEnv` + `deriveRoutingDecision`), keeps a Telegram thread and a PWA lane on the SAME word for the same routing outcome. `ladder` is retired and appears only on rows written before phase A. Both realizers degrade to today's behavior when the seam is absent (PWA) or the block is missing (both), never to a dead dispatch. Knobs: `docs/model-router.md` § Dispatch surface and constraint rules.

### Voice-inbox detail payloads + step snapshots (WP-5/WP-6, 2026-09-22)
`step-snapshots.ts` (wired in `server.ts` beside `changeWatcher`) persists the in-memory screencast frame to `files/<task>/snaps/snap-<event_id>.jpg` at ask/answer/step events (20/task cap; >90 s frame = soft skip). `taskDetail` AND `conversationDetail` task entries carry `snap_event_ids` + `detailInputRequest`-shaped `input_requests` (`prompt` on resolved, `answer_text` ≤4 KB for text/choice/confirm, literal `answered` otherwise) — read by the work log and `.work-snap` thumbs; `GET /tasks/:id/snaps/:eventId` serves them (`/^\d+$/` = traversal guard). The public share keeps `publicShareInputRequest` — none of it reaches the unauthenticated surface. `summarizeConversation`'s `state`/`latest_task_id` anchor to the highest-precedence LIVE member (pre-running → awaiting_input → running → newest), and `deriveThreadStatus` suppresses the answer-lifecycle + cancelled candidates while any member is non-terminal — a cancelled newest task never paints a live conversation cancelled.

### Voice-inbox route queue — two channel files, two drains (channel wave W2, 2026-09-26)
`~/.pa/voice-inbox/route-queue.jsonl` is no longer the single queue. Writers (`bridge-writer.ts`, `route_task.py`) demux by the resolved channel of the entry's `<chatId>_<threadId>` key: `route-queue.jsonl` drains on the bot poll tick for telegram, `route-queue-pwa.jsonl` drains inside the voice-inbox server by `channel-engine.ts`. A channel that is literally `enabled: false` demotes its appends to the other channel's `default_conversation`, stamped `fallback_from` (contract v5; v7 adds the optional tail keys `steer_by` — who settled `steer_mode`, `router` or `operator` — and `resume`, the intake brain's resume/fresh answer on continuation lines; both sit before `fallback_from`, which stays last; v8 adds `lean_text`, also before `fallback_from`).

`lean_text` is the short resumed-turn payload: task header, the unclamped request, attachments, device segment and a closing protocol line naming this task id. Only `route_task.py` writes it: always on steer entries, and on a plain route entry only when another task of the same conversation was already routed to the same topic key. A live session resumed on that conversation gets `lean_text`; every fresh, failover or `resume: 'fresh'` spawn and every reroute gets the full `text`. The pwa engine also uses `text` when `lean_text` exceeds its 4000-char lane input band, and any drain arm or serial claim fold that rewrites the text drops the lean payload.

Each drain enforces its own file — a pwa line in the telegram file is healed over, a telegram line in the pwa file is dropped, and a foreign line never injects. A `steer_mode: 'auto'` entry (client did not pick) is resolved once by the drain's `steerResolveFn` (`resolveSteerAuto`); the router's steer and resume answers always apply (§ staging, `docs/model-router.md`).

The engine gate is layered: `PA_VOICE_INBOX_ENGINE` is checked before any pa import, `loadEnginePa()` lazily resolves the pa surface, then `channels.pwa.enabled` decides. Lane turns run per lane on `pwa-<key>-th<n>` resources minted per lane by the unified lane engine, whose thread records live at `~/.pa/voice-inbox/lane-threads/<key>.json`. Steer and cancel act on the lane's thread records; a PWA lane's PA_META accepts `question`, `watch_job`, `kb_note` and a gated `run_skill`, rejecting everything else. `0_0` is the reserved pwa inbox lane (deployment `kind:'ops'`), and rollback is `PA_VOICE_INBOX_ENGINE=0` or `pwa.enabled: false`. Normative contract: `projects/voice-inbox/CONTRACTS.md` § Channel demux + § Channel engine.

Unified lane engine (phase D): the channel engine runs app lanes on the pa-core lane engine (`pa/src/lib/lane-engine/`). Each lane turn is one record in `~/.pa/voice-inbox/lane-threads/<key>.json`, claimed with the Telegram threads' discipline (serial conversations fold at the claim), with the wall-park ladder and a 2-attempt retry. A failed or restart-dropped run still leaves its ledger task to the placement fallback, whose live-thread guard reads that root for `0_*` keys.

pwa-only posture (WP-06, telegram-elimination 2026-11-14): `pwa` is the ONLY channel. `default_mint_channel` and `enabled` are consumed end to end: mints refuse anything but 'pwa' (a `telegram` request or default refuses - the caller files to its bucket; frozen `channel:'telegram'` registry rows still resolve read-only), and `default_conversation` feeds the writer demux (demotion destination) and the delivery demux (fallback destination). The pre-wave `channels.telegram.default_conversation` tiers (delivery fallback, the voice-inbox default-place 'telegram-default' rung) are deleted; the tombstoned bot-mode row on `ResolvedChannels` survives only for the bot's WP-12 window.

### Serial conversations (unified-routing-brain phase B, 2026-10-01)
Conversations are serial: ONE dispatch per conversation runs at a time. Admission is claimed in the SHARED drain (`route-queue-drain.ts`), so the telegram drain and the pwa `channel-engine.ts` never both start work in one conversation — a claim already held makes the other side wait, and a follow-up that lands while its conversation runs is held with no age cap. Released turns go back out as ONE batch (`batchHeader` in `steer-compose.ts`), so held follow-ups start together rather than one at a time.

A reply to running work does not rewrite the run: `projects/voice-inbox/scripts/task_steer.py` performs the landing, and the realized outcome reaches the ledger as `task.progress` marker rows carrying `steer_outcome` / `landed` / `batch_head` / `batch` — markers, never work steps, so they never inflate a task's step list. Those markers are also what the WAITING rule reads (newest marker whose `steer_outcome` is `queued` or `queued-instead`), which is what `thread-status.ts`, `ledger.ts` and `app.js` share. Normative contract: `projects/voice-inbox/CONTRACTS.md`.

**Turn marker (2026-10-21)**: `task_steer.py turn` writes the `turn_group`/`turn_tasks` marker at dispatch; one completion closes every member with `answered_in`. Contract: `CONTRACTS.md`.

### Control plane + pairing + bot mode (channel wave W5, 2026-09-27/28)
`pa/src/lib/bot-mode.ts` (WP-06, pwa-only posture): `channelSecretRequirements()` is MODE-LESS. It carries exactly one row, `PA_OPERATOR_USER_ID` - the operator principal behind pairing exchange and `pa pair` mints. The bot gate, `pa health`'s `checkSecrets`, `pa doctor`'s posture and `verify-install` all read it. `resolveBotMode` and the legacy telegram row are WP-06 TOMBSTONES (WP-12-DELETE). They answer the pre-wave matrix verbatim for the bot tree and its remaining consumers until the bot is removed; deleting them earlier breaks unowned files and 404-cloaks vi's pair endpoint.

The 1:1 operator DM is a **control plane**, independent of the conversational channel (plan §18). Under `control-only` the poll loop admits ONLY `isControlPlaneUpdate(update, operatorId)` — operator-DM chat id AND no `message_thread_id`. `control-plane.ts::handleControlCommand` serves the verb set deterministically (zero LLM, zero worker dispatch): `/pair` (preferred mint), `/doctor`, `/status` (`pa health` + `pa maintenance status` digests), `/restart|/start|/stop <svc>` + `/svc` → `pa svc`, git verbs → `dispatchGitWorkflowSkill`; anything else renders CONTROL_MENU with the user-turn archive skipped.

Under `enabled` the same verbs win the operator DM on `/`-commands only — group/forum dispatch and DM free text stay bit-identical (except DM `/status`, now the health digest; topics keep the model card). `pa svc` (`pa/src/commands/svc.ts`) is the verb backend: frozen allowlist `bot|voice-inbox|relay|catchup` over `schtasks`/lifecycle scripts/`pa bot restart` — argv-array exec only, `windowsHide:true`; `stop bot` refuses (Task Scheduler re-raises what it owns). Bot-host maintenance rows are expected-quiet off `'full'` — `findStaleLedgerJobs(excludeHosts:['bot'])` never pages on a config-dead host; `pa maintenance status` prints "bot host inactive by channel config" under `'exit'`. `pa topic-task add` refuses `0_*` keys (no pwa drainer) and telegram keys while literally `enabled:false` — a stranded write is refused, never queued.

Pairing mints converge on ONE locked writer, `pa/src/lib/pairing-codes.ts` (`appendPairingCode` under `<file>.lock`, strict-parse inside; `removePairingCode` the consume twin): `pa pair [--ttl <min>]` (CLI, any mode), `POST /api/v1/pair` (loopback-only, above the session gate, `pairGateFn` = closed whenever an SSO allowlist is configured + 5/min/IP, gate-off = the exact 404 fall-through), and the DM `/pair`. Entries store `PA_OPERATOR_USER_ID` as `telegram_user_id` (any stable id; the tenant derives `t-<id>`) and `telegram_chat_id: 0` on telegram-less installs; `exchangePairingCode` checks only validity + expiry. `pa init` seeds `0_0` "Inbox" (`seedPwaInboxLane`, `kind:'ops'`, idempotent) and scaffolds the PWA-primary `channels:` + `inbox_topic:"0_0"` — fresh installs opt IN to telegram; absent `channels:` = upgrades byte-identical. Spec: `plans/2026-09-27-telegram-optional-channel-W5-SPEC.md`.

### Operator-facing delivery demux (channel wave W3, 2026-09-27)
`deliverOperatorOutput` (`pa/src/lib/operator-output.ts`) is the single door for every operator-facing output: `notifyUser`/`pa notify`, `operator_output` skill deliveries in `run.ts` (the pwa card leg), and the attention `pwaCard` leg all ride it. WP-06 (pwa-only posture): the ONLY transport is the pwa card door. Destination order: explicit `conversation` key -> caller `topic`/`topicKeys` (the `PA_SELF_IMPROVER_*` family resolves env->secrets before the generic pair) -> `PA_ALERTS_CONVERSATION` -> `channels.pwa.default_conversation` -> `no-conversation` (error-level, never dedup-suppressed). The pre-wave telegram tiers (`TELEGRAM_CHAT_ID` fallback, `channels.telegram.default_conversation`) are deleted; a literally-`enabled: false` resolved channel demotes only onto the pwa default (fail-open own-transport + warn when no valid target); `PA_NOTIFY_DISABLED=1` mutes every transport (the master kill switch).

A marker-dead conversation key (re-home stamp / `hidden`) resolves through `successorForDeadTopic` to its live successor before minting. The route-queue writers (`bridge-writer.ts` `resolveQueueTarget` / `route_task.py` `resolve_append_target`) refuse a marker-dead telegram target loud — the dead queue file is never written. Arm 0 of that lookup — the dead row's own `merged_into` naming a live chat-`0` lane — outranks the area_id/lineage/name arms. An arm-0 delivery appends a one-time body note naming the dead lane (marker in `~/.pa/voice-inbox/lane-merge-notes.json`, written only after a confirmed card); legacy-arm deliveries stay silent. Dedup, breaker, digest and the timeout mute stay above the seam in `notifyUser`, channel-free.

`~/.pa/voice-inbox/delivery-dlq.jsonl` (`pa/src/lib/delivery-dlq.ts`) stores plausibly-transient failures only (`send-failed`, `card-failed`): 24 h TTL-at-read, consume-after-redeliver, quarantine at 5 replays. Replays re-resolve the stored key through `deliverOperatorOutput`, so a still-disabled channel re-demotes. `voice-inbox-fallback` flushes it on every pass (unconditional since 2026-11-17); the `pa notify --topic-thread` key grammar: `docs/bot-drains-queue.md` § Delivery DLQ. Spec: `plans/2026-09-26-telegram-optional-channel-W3-SPEC.md`.

### Voice-inbox command palette + lane provenance (channel wave W4, 2026-09-27)
`POST`/`GET /api/v1/commands` (`src/command-palette.ts`, below the session gate) runs one of four fixed git-workflow skills — the `command-router.ts` regex→`dispatchGitWorkflowSkill` mapping 1:1 (`commit`, `push`, `push-public`, `investigate-flagged`). Execution = the lane-executor's verbatim detached `pa run <skill>` plus a bounded 3 s settle; `200 {status:'started'}` is the only success shape — `pa run`'s lock-busy wait outlasts any HTTP ack, so results arrive via the skill's own `operator_output` card delivery. `${tenant_id}\x00${client_id}` dedup (NUL-separated, in-memory, 600 s TTL) covers the relay's at-most-once → client-retry window; a per-tenant window of 6 accepted POSTs/60 s sits AFTER dedup so a suppressed retry never spends budget; the `pa run` git-workflow lock is the second moat past a restart. Every command decision appends `~/.pa/voice-inbox/logs/command-audit.jsonl` (`started`/`dedup-suppressed`/`rate-limited`/`unknown-command`/`spawn-failed`, fresh `s-<12hex>` ref_id); `client_id` wire-400s are never audited.

`appendLaneClaim` appends `~/.pa/voice-inbox/logs/lane-claims.jsonl` per claimed turn — `{ts,key,th,q_id,queued_ts?,queue_delay_ms?}`, the durable create→dispatch latency record; `queued_ts` rides the claim object only. The record's `pwa.steer` field marks which steer arm wrote it (`'queue'`/`'interrupt'` from the steer handler, `'deadline'` a `steer_mode`-carrying route entry); the tolerant loader drops unknown values. Every PWA lane dispatch stamps one provenance word from the shared pa-core producer — `PA_ROUTING_DECISION` is `router` when the router's answer was applied, `rule` for a lane pin and `floor` for today's static order (the `'ladder'` literal is retired; a lane with no decision seam stamps nothing). A `steer`-marked dispatch adds `PA_ROUTING_STEER='steer'` + `PA_ROUTING_STEER_BY='operator'` together-or-absent — `placement`/`target`/`failovers` stay unset (not-lane concepts or caller-owned). Contract: `projects/voice-inbox/CONTRACTS.md` § Command palette.

### Bot topic lane → lane watchdog → lane-health file → voice-inbox fallback (2026-09-27)
The bot's per-topic `topicPending` lane in `runPollLoop` runs every turn through `runGuardedLaneTurn` (`projects/telegram-bot/src/lane-watchdog.ts`). It enforces a per-stage no-progress deadline spanning both the lane body and `processUpdate`. Worker runs (`dispatchMessage`/`dispatchOrchestratorTurn`) and the restart-recovery wait (`waitForTopicRecovery`) ride `guard.exempt()` instead, so their own longer bounds apply.

Past the deadline, the lane is abandoned: the topic lock is released, the typing interval cleared, and a safe pre-dispatch plain-text turn is re-queued onto the existing requeue ladder. The operator is paged once (`notifyUser`, dedup key `topic-lane-stalled`, severity error). Any later-resolving hung await is fenced (`LaneTurnAbandonedError`), so it can never double-dispatch or clobber topic state.

The bot writes `~/.pa/topic-lane-health.json` on abandonment (mark) and on the lane's next completed turn (clear) — the ONLY reader/writer of that file is `pa/src/lib/topic-lane-health.ts`, which the bot imports from `pa/dist`. `voice-inbox-fallback`'s stale-routed and dead-dispatch replay arms read it through the same module and defer a replay into an actively stalled destination lane — no re-injection, no `task.rerouted` event, no reroute lap spent — while the mark is within `PA_VOICE_INBOX_FALLBACK_LANE_STALL_HOLD_MS` (default 30 min, `0` disables). This stops the fallback burning its five reroute laps re-injecting into a wedged lane before parking. Knob for the watchdog itself: `PA_TOPIC_LANE_STAGE_TIMEOUT_MS` (default 5 min, `0` disables all timers). Detail: `docs/bot-reliability-internals.md` § Topic lane watchdog; gate mechanics: `docs/maintenance-jobs.md`'s Lane-stall gate bullet.

### Topic Names
`topic-names.ts` loads ~/.pa/telegram-topic-names.json at startup.

Registry lock (2026-09-25, channel wave W1): `telegram-topic-names.json.lock` (proper-lockfile dir shape, 5 s stale) on ALL registry writers — pa `mintConversation`/`setup-topics`, `ensureMemberAreas` (member-area instantiation, one `withTopicRegistryLock` section), bot `saveTopicNames` (covers placement create, /branch, dashboard, forum_topic_created), `route_task.py` writers, `topic_consolidation.py`, `rename_topics.py` — the python half (2026-09-26): each script carries its own `topic_registry_lock` replica (5 s stale steal, bounded retries) and re-loads the file fresh INSIDE the lock before every write. Readers stay lock-free. Entries carry an optional `channel` field (`'telegram'|'pwa'`; absent ⇒ scope-0 ⇒ pwa else telegram) resolved by `resolveConversationChannel` (pa + route_task.py twins). `0_<seq>` lanes allocate under the lock; `pa conversation mint` is the ops mint path. `~/.pa/config.yaml` `channels:` is W2-live for mint resolution — `default_mint_channel` picks the lane for `pa conversation mint` and `route_task.py --create-topic`, and `enabled` literal-false gates mints, the writer demux and the channel engine; field table in `docs/CONFIGURATION.md` § ChannelsConfig.

Registry rows carrying `tenant` are member-owned (`registryRowOwner` / `registry_row_owner`): no `tenant` key ⇒ operator, a non-empty string ⇒ that tenant, anything else ⇒ `'!invalid'`, owned by nobody. Every `routed_to` writer plus consolidation enforces or preserves that rule (`docs/topics-taxonomy.md` § Member topic areas).

`saveTopicNames` is the bot's single registry-persist funnel — the cross-process lock lives inside it. Every bot writer (placement create, /branch, dashboard, forum_topic_created, name/description updates) is serialized, and the fresh-load inside the lock preserves foreign entries.

`rehome_telegram_topics.py` (`--apply`; one lock section; dead telegram-row re-home to `0_<seq>` pwa successors, old rows hidden; 2026-11-16). `--map <manifest>` / `--undo-map <manifest>` (2026-11-18) stamp and remove `merged_into` on successor-less dead rows from a version-1 manifest — names verified against the live registry (refusal on mismatch), one lock section, idempotent, undo backed by the applied record `~/.pa/lane-merge-manifest-applied.json`.

**Topic minting contract (2026-09-24 mint-guard wave):** `route_task.py --create-topic` is the ONLY mint path, and it mints only with a valid `--topic-name` (Title-Case noun phrase, ≤5 words/40 chars) plus the caller's `--reason`, recorded as `formed <name>: <reason> (<detail>)`. A bare or invalid-named `--create-topic` degrades to the `--topic` bucket — the placement action (both route drains and the fallback's received arm) never mints (unified routing brain phase E). A non-root task (`conversation_id != task_id`) can never mint: the mint is refused, and the task routes to the caller's `--topic` with a `mint refused` note. Mint granularity doctrine (operator standing rule): a new topic names a distinct category with expected future flow; a follow-up, incident, or one-off never qualifies.

**Fixed taxonomy (2026-09-26, phase 4):** `topics.mint_policy` defaults to `fixed` — the runtime never mints standing areas. `route_task.py --create-topic` on a genuinely new name refuses before any Telegram call with `mint policy fixed: filed to bucket (proposed area: <name>)`, files the task into the bucket, and emits a best-effort `area_proposed` topic event on the bucket key (never `0_0`); a same-name reuse still reuses — reuse is not a mint. The router's `new` placement demotes the same way (announce `→ Filed under Miscellaneous (proposed area: <name>)`). User (`pa conversation mint`, `/branch`), system (`setup-topics`) and consolidation mints pass; `open` restores the mint path above. Seed, engine and undo story: `docs/topics-taxonomy.md`.

## Git and Publishing

### Framework repo (publish target)
The framework repo (this checkout) is the publish target directly: substrate changes are ordinary framework commits on a branch + PR (`main` is hard-gated, below). The retired copy-and-filter mirror tooling remains in code (`pa-public/`, `pa public-sync` and its lock) but is not the publish path; the `git-public` wrappers live only in legacy deployment trees. Topology, private counterparts and guard layers: [`repo-topology.md`](repo-topology.md).

### Public CI
`.github/workflows/ci.yml` lives in the framework repo; edits are framework commits. Matrix: ubuntu + windows + macos, Node 22; the test job also runs the voice-inbox suite (after the pa suite).

**Build step order is load-bearing — never split into parallel jobs**: the bot imports pa's compiled `pa/dist` + resolves pa's deps from `pa/node_modules` at runtime, so pa must install+build first. Real-process timing tests need ≥1500ms child lifetimes.

Also runs the Python test suite (`pa/scripts/tests/test_*.py`) across all 3 platforms — zero CI coverage before, so a Windows-only bug once shipped silently. `verify_pii_guard_agy_e2e.py` excluded (needs a real agy binary, manual only). **`projects/daily-mail-brief/scripts/tests/` is NOT covered by CI** (the discover filter names only `pa/scripts/tests`) — a regression there ships silently between gates.

**`main` is a hard-gated branch on `pa-framework`**: `required_status_checks` (all 3 CI legs + PII scan) + `enforce_admins:true` — a direct `git push origin main` is REJECTED even for the repo owner; every change goes through a branch + PR. Private repo's default branch also renamed `master`→`main` to match (no branch protection there — private + free plan).
