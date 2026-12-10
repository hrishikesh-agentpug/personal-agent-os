# Contracts — voice-inbox (`projects/voice-inbox/`)

This file holds the cross-boundary data contracts of the voice-inbox app: the surfaces
that two or more processes share, and the exact shapes every writer and reader must
agree on. `CLAUDE.md` summarizes the project and points here for contract detail; the
sections below are normative. Runtime state lives under `~/.pa/voice-inbox/`.

## Route-queue contract (two writers, two channel files)

`~/.pa/voice-inbox/route-queue.jsonl`, one JSON object per line. The **first eight keys
are the frozen prefix and their order never changes**: `q_id, ts, task_id, tenant_id,
chat_id, thread_id, text, ref_id`. Optional keys are **appended after `ref_id`** in this
fixed order and are **omitted entirely** (never `null`) when not applicable:

| key | type | written by | meaning |
|---|---|---|---|
| `kind` | `"cancel"` \| `"steer"` | `bridge-writer.ts` (cancel; steer via `answer-resume.ts`), `route_task.py` (steer); the demux picks the FILE, never the verb | verb entry: the drain acts on it |
| `worker_resource` | string | `bridge-writer.ts` only | exact worker-pids `skill` key to act on (cancel only) |
| `worker_dispatch_id` | string (12 hex) | `bridge-writer.ts` only | the dispatch that must still be registered under that key for a kill to be allowed (cancel only) |
| `steer_mode` | `"queue"` \| `"interrupt"` \| `"answer"` | `route_task.py`, `bridge-writer.ts` (`answer-resume.ts` for `"queue"`, always) | how the steer is delivered. `"answer"` (phase B, V15) is the ANSWER resume mode: the operator's reply answers the running question instead of steering it, so it is never subject to the serial-conversation hold |
| `steer_conversation` | string (`vi-<12 hex>`) | `route_task.py`, `bridge-writer.ts` (`answer-resume.ts`) | the conversation the steer targets; the bot resolves everything else from it |
| `decision` | object (the brain carry) | `route_task.py` ONLY — the TS writer `bridge-writer.ts` `appendRouteEntry` NEVER writes it | contract v6: the validated `BrainCarry` (`v, tier, score, chain, hops, confidence?, effort_proj?` in that key order, absent optionals omitted, ≤2000 chars, worker names `^[A-Za-z0-9._-]{1,64}$`, unknown keys reject). The destination CONSUMES this and never asks a second time. Placed after `steer_conversation` and before the v7/v8 tail keys (`steer_by`, `resume`, `lean_text`), so `fallback_from` stays last. An optional "rung": 2 (serialized last) marks a decision the backup judge made; the destination stamps rung2. A rung-3 decision writes no carry. |
| `lean_text` | string | `route_task.py`: every steer entry, and a plain route entry only when another task of the same conversation already has `routed_to` equal to this entry's topic key (a topic has ONE session across conversations). `bridge-writer.ts` `appendRouteEntry` builds it only when the caller passes BOTH `requestText` and `repoRoot` (no production caller does). Never on reroute entries (operator reroute, self-reroute) | contract v8 (2026-10-21): the resumed-turn payload — `[Voice task <id>] <request>. {framing}{attachments}{device}` + `LEAN_PROTOCOL_SUFFIX` (telemetry `start` and `task_complete.py` for THIS id), built by the twins `build_lean_entry_text` / `buildLeanEntryText` (golden- and structure-pinned). Every entry, plain or steer, carries the UNCLAMPED request (the briefing clamp applies to `text` only; a steer entry used to carry its clamped request, which in the degenerate zone was EMPTY - the 2026-11-09 vi-2f3e4d5c6b7a woken-session-with-no-words incident, pinned by `test_route_steer_budget.py` S6). A lean longer than the 1..4000 consumer band is ignored by `steerLeanText`/`pwaLeanText` and the cold `text` rides. A live worker session resumed on this conversation receives it instead of `text`; fresh, failover and `resume: "fresh"` spawns use `text`. The pwa engine uses `text` when `lean_text` is outside its 1..4000-char lane input band (`pwaLeanText`). Every drain arm that rewrites `text` (fold, deadline release, serial batch) deletes it, and the lane engine's serial claim fold deletes the record's `leanGoal`; the bot refuses it once the dispatched turn differs from the injected `text` (`leanTextForDispatch`). Placed immediately BEFORE `fallback_from`. |
| `fallback_from` | string (`<chatId>_<threadId>`) | demux only — `bridge-writer.ts` `resolveQueueTarget`, `route_task.py` `resolve_append_target`; NEVER a caller-set field | contract v5: present only when the writer demoted the entry across channels; value = the ORIGINAL key before `chat_id`/`thread_id` were rewritten to the fallback conversation. Always the LAST key on the line. |

A line with no `kind` is a route entry, injected exactly as today. `kind:"cancel"` is acted
on and NEVER injected. `kind:"steer"` is acted on, folded into a sibling route line, held
for the next tick, or — only past the D10 deadline — injected. A steer entry carries NO
`worker_resource` and NO `worker_dispatch_id`: the bot re-reads the ledger every tick,
because a verdict frozen at routing time goes stale (K7).

Cancel entry, authoritative example:

```json
{"q_id":"rq-…","ts":"…","task_id":"vi-…","tenant_id":"t-…","chat_id":-100…,"thread_id":29,"text":"[Voice inbox task vi-… cancelled by the operator]","ref_id":"s-…","kind":"cancel","worker_resource":"topic--100…_29","worker_dispatch_id":"a1b2c3d4e5f6"}
```

Steer entry, authoritative example:

```json
{"q_id":"rq-…","ts":"…","task_id":"vi-…","tenant_id":"t-…","chat_id":-100…,"thread_id":29,"text":"[Voice task vi-… routed from inbox — reason: …] …","ref_id":"s-…","kind":"steer","steer_mode":"interrupt","steer_conversation":"vi-…"}
```

The steer entry's `text` is byte-identical to the plain target injection text and carries no
steer framing (K6).

Inbox entry (unified routing brain phase E, 2026-09-29): a plain route line whose `text` is exactly
`[Voice inbox task <task_id>] awaiting placement` (`buildInboxRouteMarkerText`;
`INBOX_ROUTE_MARKER_SUFFIX = 'awaiting placement'`). It is a placement marker, never a worker
prompt. The route drain's gate places the task through pa's placement action and consumes the
line without injecting it: hold while an attempt runs, drop once placed or past the hold cap. The
prefix is pa's `VOICE_INBOX_ENTRY_PREFIX`, pinned by `inbox-route-marker.test.ts`.

Writers: `bridge-writer.ts` (task creation and thread retry → inbox topic; API reroute →
target topic; task or thread cancel → `kind:"cancel"` verb entry) and `route_task.py` (worker decisions, including
`--continues` merges). BOTH guard appends with the same proper-lockfile mutex — the
python side is a mkdir-compatible replica: `<queue>.lock` dir, 5 s stale, fail-loud past
~1.25 s of retries, and a live holder is never stolen. Consumer: the bot drain. A `kind:"cancel"` line is
acted on (stop the worker, flip the thread, purge pending dispatches) and never injected; a
route line is injected as a `__synthetic: 'route'` turn — unless its task is still `transcribing` (held: neither injected nor consumed) or `transcribe_failed` (consumed, never injected), § Voice transcription and the cleaned request — then the file is rewritten without
consumed lines (a crash between inject/act and rewrite re-injects/re-acts — accepted). The
§-build-spec injection texts exist in TWO codebases (`buildTargetInjectionText` +
`TARGET_INJECTION_TEMPLATE`); `sync-twins.test.ts` pins them byte-equal, so edit both or
fail a gate.

### Channel demux (channel wave W2 WP-3, 2026-09-26)

The queue is **two files, one owner-drain per file** — exactly-one-claim is structural
(one file = one draining process; a multi-writer file is the standing design):

| file | draining owner | when a writer's line lands here |
|---|---|---|
| `route-queue.jsonl` | the bot's route drain (telegram channel) | resolved channel is `telegram`, or a demoted entry whose fallback conversation resolves telegram |
| `route-queue-pwa.jsonl` | the channel engine's drain (`channel-engine.ts`, gate `channels.pwa.enabled` truthy + `PA_VOICE_INBOX_ENGINE !== '0'`) | resolved channel is `pwa`, or a demoted entry whose fallback conversation resolves pwa |

Same line format, same `<file>.lock` discipline, same consume-after-inject crash window
on both files. `route-queue-pwa.jsonl` is created on the first pwa-targeted append.

**Writer demux.** Every append — `bridge-writer.ts` `appendRouteEntry` /
`resolveQueueTarget` and `route_task.py` `append_route_entry` /
`append_route_entry_once` via `resolve_append_target` — resolves the entry's
`<chat_id>_<thread_id>` key BEFORE taking the file's lock: the registry's `channel`
field wins; absent ⇒ chat `0` ⇒ `pwa`, else `telegram` (the
`resolveConversationChannel` / `resolve_conversation_channel` classifier — a
classifier, never a validator). Channel-resolution failure falls toward the incumbent:
`telegram` + `route-queue.jsonl`.

**Dead-target refusal** (telegram-residue sweep, 2026-11-17): a telegram target whose
registry row carries a re-home marker — an explicit `channel: 'telegram'` stamp or
`hidden: true` — has escaped the upstream remap seams, and `route-queue.jsonl` is a dead
write target post-excision. Both writers refuse the append loud (the TS side throws; the
python side emits the structured `{"ok": false}` failure): the caller's existing failure
handling takes over and the task rides the never-injected fallback sweep. Neither queue
file is written. An absent-channel legacy row (no marker) keeps the plain passthrough, and
a demotion INTO a marker-dead key is refused the same way (the entry is written unchanged
to the resolved channel's own file).

**Channel-off demotion.** When the resolved channel's `channels:` block literally says
`enabled: false` (literal-false doctrine — absent means enabled), the writer demotes
the entry to the OTHER channel's `default_conversation`, ONLY when that key parses
`<chatId>_<threadId>`, resolves to the other channel, and the other channel is not
itself disabled. A demoted entry's `chat_id`/`thread_id` are rewritten to the fallback
conversation and `fallback_from` is stamped with the original key — contract v5, always
the last serialized key. **Any demotion failure writes the entry UNCHANGED to the
resolved channel's own file and warns** (`[bridge-writer]` / `[WARN]`) — never a
silent drop, never an invented destination. `append_route_entry_once` dedups the
`(task_id, ref_id)` pair against the RESOLVED file only.

**Drain own-channel guard.** Each drain classifies every line it reads before acting:
a `chat_id 0`/registry-pwa line in the telegram file is **healed** — appended
byte-identical (raw text, never re-serialized, `fallback_from` and field order
preserved) to `route-queue-pwa.jsonl` then consumed; a heal-append failure keeps the
line for the next tick. A telegram-channel line in the pwa file is **dropped** —
consumed + warn (the pwa drain owns no telegram handoff path; its foreign lines are
already wrong). A foreign line is never injected into either channel's worker surface.

**Lane records (engine side, audit — not part of this contract's line shape):**
`~/.pa/voice-inbox/lane-threads/<key>.json`, one thread store per pwa conversation lane
(`<key>` = `<chatId>_<threadId>`, real lanes `0_<seq>`); the engine is the single
writer. Engine surface, drain and steer/cancel contract: § Channel engine below.

A `route_task.py --self-reroute` move (2026-09-25) appends a PLAIN target entry — no `kind` — for a
still-`running` task. The drain needs no change: plain entries inject, and a terminal task's entry is
dropped by the terminal pass. The entry's `ref_id` is the paired `task.rerouted` event's ref_id. The
python writer appends through `append_route_entry_once`, which skips a line already carrying the same
`task_id` and `ref_id`; the TS `appendRouteEntry` has no dedup.

### Channel engine (channel wave W2 WP-4, 2026-09-26)

The engine (`src/channel-engine.ts`) lives in the voice-inbox server process — it is not a
separate service. It is ON only when three checks pass, in this order:

1. `PA_VOICE_INBOX_ENGINE !== '0'` — checked before any pa resolution, so a rollback
   touches no file.
2. `loadEnginePa()` resolves — the single dynamic-import surface into `pa/dist`; module
   top-levels stay pa-free so `server --check` works on a tree without a pa build.
3. `resolveChannels(loadConfig().channels).pwa.enabled` is truthy.

Any failure leaves the engine inert: `enabled()` returns `false`, `kick()` is a no-op,
and `route-queue-pwa.jsonl` is never consumed or appended. The drain then leaves every
pwa line in place. Writers may keep demoting entries there, and re-enabling the engine
delivers them. That is the rollback row: `PA_VOICE_INBOX_ENGINE=0` or
`pwa.enabled: false` parks the pwa channel with no data loss.

The drain is three bound drain instances created at start — `createRouteQueueDrain` for
`route-queue-pwa.jsonl`, a typed-route drain, and a transcribe drain (`kick()` calls its
`.kick()`). The `sweepMs` interval (default 5 s) is the core loop — allowlisted, not a
declared maintenance job. `kick()` also fires from `registerRouteQueueKick` after a
same-process append, and from the change-watch callback on `data_version`, which covers
cross-process appends. `kickMinIntervalMs` (default 1 s) caps the cadence.

**Lane records.** `~/.pa/voice-inbox/lane-threads/<key>.json`, one thread store per pwa
conversation lane; the engine is the single writer. A queued turn's `pwa.steer` marks
which steer arm wrote it (`'queue'` or `'interrupt'` from the steer handler, `'deadline'`
from a route entry's `steer_mode`). Plain route turns and fold texts never carry the key,
the tolerant loader drops unknown values, and a `'wait'` steer_mode collapses to `'queue'`
(the wait-ness is unrecoverable past that point).

A dispatch runs on the worker resource `pwa-<key>-th<n>`, `n` = the lane's highest record
number + 1 (monotonic per key while its records persist), matching `PWA_LANE_RESOURCE_RE`
(`pa/src/lib/voice-inbox-entries.ts`). `pwa-<key>` alone is bookkeeping, never a dispatch
resource.

Concurrency is thread-shaped: `laneConcurrency()` = `PA_VOICE_INBOX_PWA_LANE_MAX_RUNNING`
else `PA_MAX_RUNNING_THREADS_PER_TOPIC` else 10. `stop()` clears the sweep without awaiting
in-flight dispatches, so a hung worker cannot hold shutdown.

**Restart adoption.** On start, `restart-adoption.ts` drops each lane's `running` records as
`cancelled` (`restart-dropped: ...`) except the three adoption arms (alive, resumable, drop)
named in § Channel engine; queued records are kept. A corrupt or unreadable thread file loads
as empty (the thread store logs a warning).

**Steer and cancel on lanes.** `src/pwa-thread-steer.ts` steers and cancels against the
unified thread store. A steer reads the ledger's worker resource and `workerDispatchId` for
its conversation; a resource outside the pwa lane grammar is dropped, never reached across
channels. An interrupt targets the running record the resource names, else the newest running
record of the same conversation. It kills through `stopWorkerByResource(resource, undefined,
dispatchId)` only when the dispatch id is provable (the ledger's id for the named record, the
record's own `runState.dispatchId` for the fallback).

After a kill the SAME record restarts: its run sequence is bumped, queued records of the
conversation fold into its goal behind `{STEER_PREFIX_INTERRUPT}{text}`, and it is fired
again. With no provable id, or a kill that matches nothing, the steer takes the queue arm.
Queue mode wakes the finished record of an idle conversation, or appends the raw text to the
running record's pending input. Only when neither arm accepts the text does it create a queued
record whose goal is `{steer prefix}{text}`.

Cancel kills only when the entry carries a `worker_dispatch_id`, and `stopWorkerByResource`
skips any registry entry whose dispatch id differs. It then cancels every queued or running
record of the lane whose `voiceTaskIds` hold the entry's `task_id`.

**PA_META on lanes.** Lane replies are harvested for `question` (a real
`task_input.py create` subprocess), `watch_job`, `kb_note` and a gated `run_skill`
(name regex plus `!PA_META_PROTECTED_SKILLS`). Every other action type is rejected into
the lane's `~/.pa/topic-brains/<key>/turns.log` as
`_(action '<type>' is not available on this lane)_`.

**`0_0`.** The reserved pwa inbox lane; telegram mints refuse chat id `0`. A deployment
inbox lane is stamped `kind:'ops'` at mint so `isRouteCandidateEntry` excludes it — its
turns drain without competing with ordinary mints for candidates.

**Unified lane engine (phase D, 2026-09-29).** The unified engine is the only engine. A lane turn is a pa-core thread record
(`~/.pa/voice-inbox/lane-threads/<key>.json`, `channel: 'pwa'`, `pwa: {qId, queuedTs, steer, decision}`,
`conversationId`), dispatched on `pwa-<key>-th<n>` with `n` monotonic per key. Claim: lowest `n`, the lane cap, and
serial conversations folded at the claim under `batchHeader(k)`.

An interrupt restarts the SAME record (signal, dispatch-id kill, runSeq bump, composed goal). At start-up, running
records become `cancelled` (`restart-dropped: …`).

**Resume-on-close at settle (2026-10-30, answer-completeness WP-D).** When a record settles DONE, its
still-open ledger task rows are NEVER closed with the reply. The adapter (`pwa-thread-adapter.ts` onDone)
selects the resumable rows — `selectResumableTaskIds` (non-terminal minus `awaiting_input`,
`lane-ledger-sync.ts`) minus the live async-work tracked ids (a tracked run owns its own turn) — and arms
pa-core's close-resume primitive through the engine module: ONE nudge bound per record
(`ThreadRecord.closeResumes`, pa `CLOSE_RESUME_MAX`) queued into `pendingInput`, which the executor core
drains as a RESUMED turn carrying the captured session (a sessionless record re-runs its goal fresh, nudge
dropped). One `task_telemetry.py --event task.progress` post per resumed task (child env scrubbed of every
`PA_WORKER_*`/`PA_ROUTING_*` key, 30 s kill timer). On the spent bound the arm asks each resumable task via
`task_input.py create --kind choice` (prompt and options are pa's `CLOSE_RESUME_EXHAUSTED_*` constants); the
operator's answer resumes through the existing steer. Outcomes that are neither `queued` nor `exhausted` are
logged and left to the next settle pass. The WP-4 completion arm (`armCompletionCards` + first-sentence
`--short`) is retired — the worker's own `task_complete.py` inside the turn is the only close.

### Delivery demux + delivery DLQ (channel wave W3, 2026-09-27)

The pwa card is a DELIVERY TRANSPORT, not only a skill surface. Through
`deliverOperatorOutput` (`pa/src/lib/operator-output.ts`) every operator-facing send —
`notifyUser`, `pa notify`, `telegram_output` skill deliveries and the attention
`pwaCard` leg — routes to the telegram `sendToTelegram` seam or to the pwa card, picked
by the destination key's resolved channel (`0_<seq>` ⇒ pwa). The card transport is
`task_complete.py --create` with this contract's flags verbatim (`--skill`, `--title`,
`--short`, `--long`/`--long-file` >3500 chars, `--home-topic` = the destination key,
`--quiet` default). It carries an ADOPTION SEAM: once
`projects/voice-inbox/dist/work-result-card.js` lands a `createWorkResultCard` export,
the transport adopts it (the subprocess is the default until then). A resolved channel
literally `enabled: false` demotes to the other channel's `default_conversation`
(`demotedFrom` recorded; the body never mutates).

`~/.pa/voice-inbox/delivery-dlq.jsonl` is the dead-letter store for
plausibly-transient delivery failures (`send-failed`, `card-failed` only — never
`no-conversation`, `missing-token`, `disabled`, `duplicate-deliverable`,
`dedup-suppressed`, `breaker-open`, `timeout`). Writes are redacted
(`redactSecrets`) and serialized cross-process by a proper-lockfile dir lock
(`delivery-dlq.jsonl.lock`, 5 s stale); a `<file>.flush` sentinel serializes flush
passes so siblings can never double-replay. Semantics: 24 h TTL-at-read and corrupt
lines drop out of the next rewrite; consume-after-redeliver; `attempts ≥ 5` ⇒
`quarantined: true` + one `pwa-dlq-quarantined:<ref_id>` page on the alert path;
empty remaining ⇒ the file is unlinked. Replay is full re-resolution through
`deliverOperatorOutput` with `destination.conversation` = the stored (pre-demotion)
key — a still-disabled channel re-demotes; the stored key is intent, never a bypass.
Flush surfaces: the bot `queue-drain` job's `pwa-dlq` source, plus the pa-host
`voice-inbox-fallback` coverage arm when `channels.telegram.enabled === false`
(bot-absent installs; mutual exclusion by config literal, not liveness).

## Command palette — `/api/v1/commands` (channel wave W4, 2026-09-27)

The server half of the PWA "Commands" sheet. Mounted below the session gate —
paired-device Bearer only, so the screencast ingest token can never reach it.
The handler is `src/command-palette.ts`; the allowlist is a frozen constant map
`COMMAND_ALLOWLIST` mirroring `command-router.ts`'s fixed regex → skill mapping
1:1 (in map order: `commit`, `push`, `push-public`, `investigate-flagged`). A
name outside the map is 404 — the map is the whole surface, never a 400-with-echo.

| request | response |
|---|---|
| `GET /api/v1/commands` | `200 {ok:true, commands:[{name,label}…]}` in map order |
| `GET /api/v1/commands/<anything>` | `404 not found` |
| `POST` non-object body | `400 {ok:false,error:'invalid json'}` |
| `POST` `name` not an own allowlist key (incl. missing/non-string) | `404 {ok:false,error:'unknown command'}` |
| `POST` `client_id` missing/non-string/empty/>128 chars | `400 {ok:false,error:'client_id required'}` |
| `POST` dedup hit | `409 {ok:false,error:'command already in flight'}` |
| `POST` >6 accepted in 60 s | `429 {ok:false,error:'rate limited'}` |
| `POST` spawn settles `'spawn'` or 3 s | `200 {ok:true, command:<name>, ref_id:'s-<12hex>', status:'started'}` |
| `POST` spawn settles `'error'` | `500 {ok:false,error:'could not start command'}` |
| any other method | `405 {ok:false,error:'method not allowed'}` |

Execution is the lane-executor's verbatim detached spawn: `pa run <skill>`,
`cwd` repo root, `detached:true, stdio:'ignore', shell:true, windowsHide:true`.
The handler awaits the first of `spawn`/`error`/`COMMAND_SPAWN_SETTLE_MS` (3 s)
before answering — `'started'` is the only success shape; `pa run`'s lock-busy
resolution is a wait that outlasts any ack, so it is reported through the
skill's own delivery, never by this endpoint. A spawn error deletes the dedup
entry, so the same `client_id` may retry a never-started run.

Dedup keys `${tenant_id}\x00${client_id}` (NUL-separated) into an in-memory Map, `COMMAND_DEDUP_TTL_MS`
= 600 s, lazy-swept per POST — it covers the relay's at-most-once → client-retry
window; a restart forgets it (accepted: the `pa run` git-workflow lock is the
second moat). The rate limit is a per-tenant sliding window of `COMMAND_RATE_LIMIT`
= 6 accepted POSTs / 60 s, evaluated AFTER dedup so a suppressed retry never
spends budget; a request rejected earlier never enters the window. All constants
are code constants — no knobs (§ Env surface).

**Command audit.** `~/.pa/voice-inbox/logs/command-audit.jsonl` — one line per
POST that passed auth and parsed as an object:

```ts
{ ts: string;                       // ISO at decision time
  tenant: string;
  command: string | null;           // the requested name verbatim; null when not a string
  client_id: string | null;
  ref_id: string;                   // s-<12hex>, minted per audited event — always present
  outcome: 'started' | 'dedup-suppressed' | 'rate-limited' |
           'unknown-command' | 'spawn-failed';
  detail?: string;                  // spawn-failed only: err.message, clamped
}
```

`lock-busy` is deliberately absent — unreachable over HTTP by construction. A
`client_id` wire-400 is not a command decision and is never audited (WP-1
deviation ruling). Audited `command`/`client_id`/`detail` fields are clamped at
the writer to `AUDIT_FIELD_MAX` = 200 chars (the wire response is never clamped)
so an authenticated client cannot grow the log unboundedly outside the rate
budget. Writes are never-throw; the file is unbounded append-only v1.

**Lane claims.** `~/.pa/voice-inbox/logs/lane-claims.jsonl` — one line per lane
turn claimed, appended by `appendLaneClaim` (lane-executor.ts) when the turn is claimed:

```ts
{ ts: string;                       // ISO claim time
  key: string;                      // lane key e.g. '0_5'
  th: number;                       // minted thread ordinal
  q_id: string;
  queued_ts?: string;               // the route-queue line's append ts when known
  queue_delay_ms?: number;          // max(0, claimMs − Date.parse(queued_ts));
}                                   // absent when queued_ts missing/unparseable
```

The durable create→dispatch latency record; `queued_ts` rides the claim object
only and is never persisted onto the running row.

**Provenance stamps on PWA lanes.** A lane asks the routing brain once per
dispatch (`decideLaneDispatch`, pa core) and stamps the word that answer
earned through the single pa-core producer `buildRoutingProvenanceEnv`.
The word is `router` when the brain's order and per-hop tunables were applied,
`rule` when a `topic_defaults` worker decided, and `floor` for today's static
order. The pre-phase-A `'ladder'` literal is retired: read it as a legacy word
on rows written before 2026-09-29, never write it. A lane with no decision
seam on its pa surface stamps no `PA_ROUTING_*` key at all — a fabricated word
is worse than none.

A `steer`-marked dispatch additionally stamps `PA_ROUTING_STEER='steer'` +
`PA_ROUTING_STEER_BY='operator'` (together-or-absent), and the effort projection
rides `PA_ROUTING_EFFORT_PROJ` when the decision carries one. Placement and
target are never stamped — the lane does not place turns;
`PA_ROUTING_FAILOVERS`/`_HOP_FROM`/`_HOP_REASON` come from pa's per-cascade
failover-hop tracker (2026-10-30).

## Worker provenance payloads (failover attribution, 2026-10-30)

Written only by `task_telemetry.py`; callers pass env/flags, never JSON:

- `payload.worker {cli, model?, effort?}` rides every attributed
  `task.progress`/`task.failed` — present only when `PA_WORKER_RESOURCE` +
  `PA_WORKER_CLI` are both set; model/effort only as declared (D12: served >
  pin > NULL, never a default). The row's `worker_*` columns stay the hop
  serving now.
- An attributed call on a running task whose stored `worker_cli` differs first
  writes ONE `worker_switch` line: `{from, to, failover?, reason?,
  from_model?, from_effort?}`. `failover` present only when
  `PA_ROUTING_HOP_FROM == from`; `reason` only then, and only a closed word
  (`limit|signin|credit|busy` via `hopReasonFor`; unknown ⇒ absent, never
  guessed); `from_model`/`from_effort` snapshot the closing hop's best-known
  identity when the row had them.
- `served-model`: the run's claude-family init model, recorded raw. Row-only
  (never an event), stamped by the served hook; the same-hop completion gate
  (dispatch id match) keeps a stored non-NULL `worker_model` over the env
  pin-or-NULL.
- A call carrying `--sub-worker-run` (`payload.sub_worker {run, cli?,
  model?}`) ignores every inherited `PA_WORKER_*`/`PA_ROUTING_*` env value: no
  `worker` key, no `worker_switch`, no identity UPDATE. It is a
  `task.progress` step only and is accepted only on a `running` task — a
  background run never moves a task.

## Topic-names registry — lock, channel field, mint paths (channel wave W1, 2026-09-25)

`~/.pa/telegram-topic-names.json` is the shared topic registry. Every WRITER serializes on
`telegram-topic-names.json.lock` — a proper-lockfile-compatible directory lock beside the file
(5 s stale steal, bounded retries, fail-loud on a live holder). Writers holding it:
`route_task.py`'s `register_new_topic`/`ensure_topic_description`/`mint_pwa_lane`,
`rename_topics.py`'s `rewrite_registry_entry`, `pa/scripts/topic_consolidation.py`'s registry writes,
the bot's `saveTopicNames` funnel, and pa's `mintConversation`/`setup-topics`. Readers
(`resolve_topic`, `load_topic_registry`, `resolve_conversation_channel`, `readTopics`, the bot's
`loadTopicNames`) never take the lock.

Every locked write re-loads the file inside the lock and patches it — a stale whole-file
snapshot must never resurrect a concurrent writer's delta. Inside a mint/allocation path a
file that fails strict parse REFUSES; the tolerant `{}`-on-corrupt read is for reader
paths only.

Entries are `"<name>"` (legacy) or `{"name", "description"?, "guide_message_id"?, "channel"?,
"kind"?, "seed_id"?, "lineage"?, "tokens"?, "hidden"?}`. `channel` is `'telegram'|'pwa'`; absent ⇒
derived — chat `'0'` ⇒ `'pwa'`, else `'telegram'` — resolved by `resolve_conversation_channel`
(python twin of pa's `resolveConversationChannel`, both classifiers, never validators). Writers
stamp `channel` on every NEW entry they create.

Mint paths (telegram-elimination wave, 2026-11-14): `route_task.py --create-topic` mints `0_<seq>` pwa lanes via
`mint_pwa_lane` (one lock section: strict-parse → case-insensitive same-name → `seq = max(int keys)+1`, empty ⇒ 0 —
no Telegram call, no token); `pa conversation mint --channel pwa` mints the same lanes through pa's
`mintConversation`. `resolve_mint_channel` (the python twin of pa's `channels.ts resolveMintChannel`) resolves
ONLY `'pwa'`. An explicit `--channel telegram`, a configured `default_mint_channel: 'telegram'` (or any other
non-`'pwa'` value), or a literally-disabled pwa block (`enabled: false` — literal-false only) REFUSES the mint to
the `--topic` bucket with the standard reason note — never a demotion, since there is no second mint channel to
demote to.

An absent default resolves `'pwa'`. Write `enabled: false` exactly — PyYAML's YAML 1.1 aliases (`no`, `off`)
read as `False` here but warn-and-drop as non-booleans on the pa side (the `yaml` npm parser is
YAML 1.2), so an alias disables the mint on one side only. The `createForumTopic` placement arm is deleted;
frozen registry rows (`channel: 'telegram'`) still resolve READ-ONLY through `resolve_conversation_channel` and
the route-queue demux.

**Mint policy (2026-09-26, fixed-taxonomy wave; pwa-only mint since 2026-11-14):** `topics.mint_policy` in `~/.pa/config.yaml` defaults to `fixed`. A `--create-topic` mint on a genuinely NEW name refuses BEFORE any mint with the exact reason `mint policy fixed: filed to bucket (proposed area: <name>)`, and files the task into the `--topic` bucket like any other failed formation. The refusal emits a best-effort `area_proposed` event on the bucket's topic-events log (`pa topic-events add`, never the key `0_0`); a failed emission only warns. A name matching an existing lane still reuses it — the reuse check runs BEFORE the policy check. (pa's `mintConversation` still gates every runtime-class caller before either arm.) `resolve_topic` and every non-mint path are untouched; `open` restores the mint path.

### Answer resume (2026-09-10)

`answerAndResume` (`src/answer-resume.ts`, auth broker Phase A, AI-220) is the ONE function
that records an answer to an input request AND resumes the worker waiting on it. This is
the fix for the AI-221 bug, where the old direct `answerInputRequest` call answered a
request silently and left the worker parked. Every caller that resolves an input request (the JSON
answer handler, `pollOauthResolutions`, the `/api/v1/auth/callback` endpoint, and `pa auth
answer`) goes through it; there is no second copy of the resume logic.

It writes the value (or accepts an already-written pointer, e.g. an oauth token marker
file), calls `answerInputRequest`, then queues **at most one** `kind:"steer"` route-queue
entry — only when `task.routed_to` is a parseable topic key (a standing auth task with no
dispatch has none, and queues nothing; `pa auth wait` is its consumer instead). The steer
itself needs no `worker_resource` — `steerIntoWork` re-resolves the lane from the ledger
and injects queue-mode immediately, so the queue line is the only re-dispatch path once
the resource is cleared (WP-2, 2026-09-22). `steer_mode` is always `"queue"` — an answer never
interrupts. The queued line's `text` wraps the answer-pointer sentence:

```json
{"q_id":"rq-…","ts":"…","task_id":"vi-…","tenant_id":"t-…","chat_id":-100…,"thread_id":29,"text":"[Voice inbox task vi-…] Answer for ir-… is at <path> — read it; never repeat its value in chat. Continue the task from where it paused, then finish with task_complete.py.","ref_id":"s-…","kind":"steer","steer_mode":"queue","steer_conversation":"vi-…"}
```

An `appendRouteEntry` failure never loses the answer: it degrades to
`steer_skipped_reason: 'append-failed'` and the request stays `answered` regardless — the
value must land even when the resume signal cannot. The answer-pointer sentence itself is a
cross-language twin: `buildAnswerPointerText` (TS) and `task_input.py`'s `cmd_check` pointer
line (python, unchanged) are pinned byte-equal by `sync-twins.test.ts`.

A steer append that fails because another process holds the route-queue lock (`ELOCKED`) is
retried once after `ANSWER_RESUME_RETRY_DELAY_MS` (2 s); that lock was never taken, so the retry
cannot duplicate the steer. A failure that remains still degrades to `append-failed`, and the
server prints one error line naming the task and the request (audit-fix wave, 2026-11-10).

## Frozen telegram history stores (telegram-elimination WP-11, 2026-11-14)

The telegram-era raw-history stores are FROZEN read-only as of 2026-11-14. Nothing frozen
is deleted, rewritten, or moved; every store stays readable in place, so history lookups
need no export or migration step. The retired Telegram bot was the last writer; its removal
is wave package WP-12.

- Frozen: `~/.pa/conversation-history.jsonl` + its permanent `~/.pa/archive/` shards,
  `~/.pa/telegram-bot-topic-*.json`, and the `chatId_threadId` dirs under
  `~/.pa/topic-brains/`. Also frozen: the telegram-keyed `~/.pa/topic-threads/` records,
  `~/.pa/telegram-dlq.jsonl`, and `~/.pa/telegram-delivered.jsonl`.
- The registry's telegram rows (79) freeze as read-only data. They keep RESOLVING under the
  registry contract above, and no new telegram row is ever minted.
- Still live: the `0_<seq>` lane dirs under `topic-brains/`, the registry's pwa rows, and
  `decisions.sqlite` (new rows keep landing; its 812 old thread-referencing rows stay
  byte-untouched).
- The one-time inventory — what froze, when, snapshot counts, and provenance — lives at
  `~/.pa/archive/telegram-freeze-MANIFEST.md`. Counts there were taken 2026-11-14T10:04Z
  while the bot was still live, so small same-day deltas before WP-12 are expected.

## Routing retry (2026-09-16)

A voice task whose routing run settles without routing it is returned for routing once. The repair
is one legal transition through `transitionTask`: `received`/`running` → `routed`, `routed_to` = the
settling thread's topic key, `routing_reason` = pa's `VOICE_ROUTE_RETRY_REASON`
(`pa/src/lib/voice-inbox-route-retry.ts`, exact string), event `task.routed` with payload
`{routed_to, reason}`. Entering `routed` clears the failed run's worker identity, and `route_task.py`
accepts the task again. The retry message forbids a progress post first: `task_telemetry.py` moves a
`received` or `routed` task to `running`, and `route_task.py` refuses a `running` task once
`routed_to` is set (it accepts `running` only while `routed_to` IS NULL, 2026-09-17).

| side | rule |
|---|---|
| writer: pa `returnVoiceTaskForRouting`, called from the bot | only when `routed_to` IS NULL, re-read inside an IMMEDIATE transaction; at most once per task because `routed_to` is never cleared |
| reader: bot late closure sweep | a task in the retry shape routed to the record's own key defers; the record's reply is never its answer |
| reader: pa `voice-inbox-fallback` (stale `routed`, dead-dispatch `running`) | the retry shape is placed like a never-routed task (`task.rerouted` from the retry key), never replayed into that topic |
| reader: the PWA settle arm (2026-10-30, resume-on-close) | a settled unified lane record never closes its still-open rows with the reply — the adapter resumes over them instead (`selectResumableTaskIds` minus live tracked runs; § Channel engine); the WP-4 completion-arm twin of the sweep's close is retired |

Any real routing overwrites `routing_reason`, which ends the retry shape.

Since unified routing brain phase E no routing run can settle unrouted (the LLM routing turn is
retired), so this repair only meets rows from before the phase. It stays until its own retirement.

## Typed input widgets — the form kind (schema v9, 2026-09-14)

The typed-input vocabulary is seven kinds: `secret | text | choice | oauth | file |
confirm | form` (contracts.ts INPUT_KINDS = the SQL CHECK = the five worker scripts'
copies, pinned by tests/test_worker_scripts.py::test_input_kinds_sync). The `oauth`
widget's `provider` param accepts `google` and `codex` (`OAUTH_PROVIDERS`, contracts.ts =
`task_input.py`, pinned by `test_oauth_providers_sync`). `codex` is a device-flow
provider: its card is display-only — it shows the `auth_url` and `user_code` the auth
broker merged in post-create, and the codex CLI owns the exchange, so no callback fires
and no token file is written here. `form` is the
one-sheet questionnaire: `params.steps` is an array of 1..8 steps — non-locked steps
`{id, title, decide, options:[{label, note}], preselected?}` (id
`^[a-z0-9][a-z0-9-]{0,39}$` unique; title ≤60; decide ≤200; 1..6 options, label ≤60,
note ≤200; preselected must equal exactly one label), locked steps exactly
`{id, title, decide, locked: true, answer}` (answer 1..200, no options). Unknown
fields reject at every level. The serialized steps array caps at 20 000 chars.

Answers: the client sends `{kind:"form", answers:{<stepId>:"<label or free text>"}}`
— non-locked steps only. Each entry is a 1..10000-char string; free text is always
valid, even when it matches no option. The server composes locked steps' recorded
answers itself at validation time — a client entry for a locked id is IGNORED, never
stored. It stores ONE canonical JSON object mapping EVERY step id to its answer,
through the unchanged value path (answer file + pointer + resume steer, § Answer
resume).

Missing or empty non-locked step → 400 naming the step id. The ack stays the fixed
`{"ok":true,"status":"answered"}`; the value is never echoed. Workers create forms
with `task_input.py create --kind form --steps-file <path>` (never JSON on the
command line). The public share view strips pending-request params, so a form never
renders there.

### Feedback framing + surface line (schema v7, 2026-09-13)

Schema: `tasks.feedback_about TEXT` — v7, additive and nullable (NULL for every normal
task, migration-free, `user_version` never demoted):

```
  steer_mode      TEXT,                     -- v4: 'queue' | 'interrupt' when this task was recorded as a steer
  feedback_about  TEXT,                     -- v7: 'vi-<12 hex>' conversation or task this feedback is about; set only via POST /tasks, NULL otherwise
  result_short    TEXT                      -- v8: worker-written standalone short summary (the card's IN SHORT lead); NEVER capped or trimmed
```

POST wire contract (the cross-package contract — the PWA and the API build both ends
independently against this text):

- Field name: `feedback_about` — JSON body key on text creates, multipart part name on voice creates.
- Value: a `vi-<12 hex>` id. Conversation-level feedback sends the conversation id; turn-level feedback sends that task's id.
- Optional; ABSENT for every normal task. Client-supplied, never model-writable (no worker script writes it; only POST /tasks accepts it) — EXCEPT for inheritance (t-3, 2026-09-18) described next.
- Who may send it (2026-12-05, vi-9f4273f7a5b4): only the operator's explicit "Give feedback" capture — the feedback sheet and the composer's Feedback mode; these are its only two senders in `public/app.js`. A work order that starts from an answer card — a structured `task` action button or a form-set Submit (`create-task` and `update-conversation` alike) — is a continuation (`continues`) of the answer's conversation and never carries the marker: since 2026-10-25 every turn that carries it is briefed as a problem report with a diagnose-only work order.
- Inheritance across continuation turns (t-3, 2026-09-18): `feedback_about` is client-writable only at conversation creation (the 400 above rejects it combined with `continues`), so without this rule a turn 2+ task in a feedback conversation would carry NULL and drop the "this thread is feedback about X" marker the root turn set. `createTaskHandler` (routes.ts) reads the conversation ROOT task's `feedback_about` and passes it to `createTask` whenever `continues` is set and the client supplied no `feedback_about` of its own. Every task in a feedback conversation therefore carries the same value the root did, not just the root.

`ConversationSummaryRow.feedback_about` (ledger.ts `summarizeConversation`) is the conversation ROOT task's `feedback_about` — the same value every task in the conversation now carries per the inheritance rule above, so reading it off the root is equivalent to reading it off any task and cheaper. `GET /conversations` (`publicConversationSummary`) and `GET /conversations/:id` (`conversationDetailHandler`) both add a `feedback` field alongside it: `FeedbackRef | undefined` (bridge-writer.ts), omitted entirely when `feedback_about` is null.

`FeedbackRef` carries `conversationId` (t-3: the conversation `about` actually lives in — equal to `about` at 'conversation' level, the containing conversation's root id at 'task' level). This keeps the PWA's origin banner (public/app.js `feedbackOriginBanner`, at the top of the conversation view) navigable even when the feedback is about a single mid-conversation task rather than a conversation root. The public share view (`publicShareHandler`) is unaffected: `feedback_about` was already exposed per-task there via `publicShareTask` before this change (see below), so the new conversation-level field adds no new exposure and is left in the spread.
- Validation (WP-A): non-string / not matching `^vi-[0-9a-f]{12}$` → `400 {"ok":false,"error":"feedback_about must be a \"vi-<12 hex>\" task or conversation id"}`; combined with `continues` → `400 {"ok":false,"error":"feedback_about cannot be combined with continues"}`; id not found in this tenant → `404 {"ok":false,"error":"not found"}` (same convention as `continues`). `steer` needs `continues`, so steer+feedback is rejected transitively.

Framing (the parenthetical renders only when `feedback_about` is set, taken from the
stored marker, never from request text; since 2026-10-25 the framing segment ALSO carries
`FEEDBACK_TURN_CONTRACT` on every feedback turn — stored marker, or the unmarked
`is_feedback_shaped_text` shape on `request_text` — and the `{work_contract}` template
slot swaps to the same contract. Priority: stored `feedback_about` → parenthetical +
contract; unmarked shape → bare contract; else the status-chase check, exactly as
before):

2026-11-24: the feedback framing applies only to the turn that carried feedback_about (task_id == conversation_id); inherited follow-ups route as normal turns with their own conversation's briefing.

| Form | Exact string (`<about>` = stored `feedback_about` value) |
|---|---|
| conversation-level, with title | `(operator feedback about voice-inbox conversation <about>, "<title>")` |
| task-level, with title | `(operator feedback about voice-inbox task <about>, "<title>")` |
| no title (meta row absent or title null/empty) | `(operator feedback about voice-inbox conversation <about>)` / `(operator feedback about voice-inbox task <about>)` |

- Title sanitize (both languages): collapse whitespace (`\s+` → single space), trim, `"` → `'`, clamp 60 chars; empty after sanitize → use the no-title form.
- When rendered, the framing is one segment followed by a **single space**, placed per template (placement table below).
- Never render the framing in any `[Voice …]` bracketed form.

Level resolution (pinned, identical in TS and python). Given `F` = the stored
`feedback_about` of the task being injected:

1. Look up the task with `task_id = F` (TS: `getTask(db, tenantId, F)` — tenant-scoped; python: `SELECT conversation_id FROM tasks WHERE task_id = ?` with `F`).
2. If that row exists AND `row.conversation_id !== F` → **task-level** framing about `F`; title = `conversation_meta.title` for `row.conversation_id` (TS: `getConversationMeta(db, tenantId, row.conversation_id)`; python: `SELECT title FROM conversation_meta WHERE conversation_id = ? AND tenant_id = ?`).
3. Else (no such row, or the row is its own conversation root) → **conversation-level** framing about `F`; title from `conversation_meta` for `F`.

(Tie-break on the root is deliberate: a root task's id IS the conversation id; the two readings coincide.)

Placement per template:

| Template | Placement |
|---|---|
| `buildTargetInjectionText` (src/bridge-writer.ts), `TARGET_INJECTION_TEMPLATE` (scripts/route_task.py), `EXPECTED_TARGET_TEXT` (tests/test_worker_scripts.py) — three byte-synced copies of one text | the briefing and framing slots sit between the request and the surface sentence: `[Voice task {TASK} routed from inbox — reason: {REASON}] {REQUEST}. {BRIEFING}{FRAMING}{ATTACHMENTS}{DEVICE}This task arrives from … {WORK_CONTRACT}Run first: …`; `{WORK_CONTRACT}` is the standing execution order on ordinary turns and `FEEDBACK_TURN_CONTRACT` on feedback turns |
| device segment (schema v19, 2026-09-30) | renders immediately BEFORE the pinned "This task arrives …" sentence in all four texts — in buildTargetInjectionText/TARGET_INJECTION_TEMPLATE as the {device_segment}/${deviceSegment} slot right after {attachments}; absent metadata renders '' |

Device metadata wire contract (schema v19, 2026-09-30). `POST /tasks` accepts four optional
`device_*` fields on both body shapes — `device_os`, `device_install`, `device_timezone`,
`device_locale` — under identical JSON keys and multipart part names. Each field is validated
and degraded independently: trim, then match the field's pattern in `src/ledger.ts`
(`DEVICE_*_PATTERN`); invalid, wrong-typed or absent values store NULL and never return a 400.
Storage is four additive nullable TEXT columns on `tasks` (`device_os`, `device_install`,
`device_timezone`, `device_locale`), appended after `skill` by `migrateAddV19DeviceMeta`.

The segment wording and rendering live in ONE place per language — `buildDeviceSegment` in
`src/bridge-writer.ts` and its python twin `build_device_segment` in `scripts/route_task.py` —
with the §2.4 golden vectors pinned by tests on both sides. All-absent metadata renders `''`,
so every pre-v19 task keeps its queue text byte-identical. `enqueueInboxEntry` and
`rerouteHandler` thread the segment from the task row; retry creates tasks without device
fields, which renders `''` — correct by construction.

Create idempotency (schema v23, 2026-11-10). `POST /tasks` accepts an optional
`client_request_id` under the same JSON key and multipart part name, matching
`CLIENT_REQUEST_ID_PATTERN` (`^[A-Za-z0-9-]{16,64}$`); any other value is ignored and never
returns a 400. The PWA mints one per send and repeats it on that send's status-0 retry. When the
tenant already has a task created with that key, the response is that task's `ok`, `task_id`,
`state` and `conversation_id` (plus the steer fields when `steer` was sent), and nothing is
written.

The state is the task's current one. A key never expires, so a repeat after the task
finished or was cancelled returns that task. The key lives in `task_client_requests`, unique per
tenant and key, written in the same transaction as the task. A repeat always answers with the
FIRST task. Only a cross-process create race can lose; that loser answers 500 and the client
converges on retry — hardening it is explicitly out of scope unless the operator asks.

The surface line — `This task arrives from the voice-inbox app (our own PWA — its UI is
fully ours; long-press menus, custom sheets and inline widgets are all possible); design
any UI answer for that surface, not for Telegram's Bot-API constraints.` — renders
UNCONDITIONALLY in both target injection texts (`buildTargetInjectionText` and its
`route_task.py` twin), with no surface field and no condition: both only ever carry
voice-inbox-originated tasks. It
is inline literal text in every copy — never a shared const, never an interpolation — so
it must not appear in `sync-twins.test.ts`'s interpolation map.

**The `{work_contract}` slot (feedback-turn contract, 2026-10-25).** The standing order
`Execute exactly the operator's request text — it is the task. …` is a slot, not a fixed
sentence. `TARGET_INJECTION_TEMPLATE` spells it `{work_contract}`;
`buildTargetInjectionText` interpolates `${workContract}`. Ordinary turns render
`ORIGINAL_WORK_CONTRACT`/`WORK_CONTRACT` byte-identically. Feedback turns —
`feedback_about` set, or the unmarked shape (`is_feedback_shaped_text`:
`\bfeedback\b` + any system word) — render `FEEDBACK_TURN_CONTRACT` in the slot AND inside
the `{framing}` segment (parenthetical + ' ' + contract when the marker is set, bare
contract otherwise), so `lean_text` carries it via the framing seam. The contract's two
copies earn their own bytes back in the briefing budget (`route_text_max_for_framing` /
the `textMax` lift in `buildTargetInjectionTextWithBriefing`) — without the lift the
bigger base would drop the briefing under the floor and the F1 gate would refuse every
feedback route.

The sync pins move together. `sync-twins.test.ts`'s `INTERP_MAP` `framing` and
`workContract` entries, `normalizePython`'s `{framing}` and `{work_contract}` rewrites,
the `FEEDBACK_TURN_CONTRACT`/`FEEDBACK_SHAPE_SYSTEM_WORDS`/`WORK_CONTRACT` twin pins, and
`EXPECTED_TARGET_TEXT` in `tests/test_worker_scripts.py` pin the framing and
work-contract slots plus the surface sentence across the byte-synced copies — edit all of
them at once or fail a gate.

Since unified routing brain phase E the inbox entry is a placement marker with no text of its
own, so a feedback task's framing rides only the destination entry.

`publicTask`/`publicShareTask` expose `feedback_about` deliberately — it is operator-set
metadata the PWA renders, the same class as `steer_mode` (`worker_resource` /
`worker_dispatch_id` remain the only dropped internal fields).

Since 2026-12-07 a fork (`POST /tasks` with `fork_of`) is the sanctioned way to open a new conversation from an existing one — see § Conversation forks below; `feedback_about` stays the “Give feedback” capture only.

## Conversations (schema v5, 2026-09-08 redesign)

`conversation_id` is `NOT NULL DEFAULT ''` on `tasks` and is **always written explicitly**
by `createTask` (and by `task_complete.py --create`, § Skill deliverables) — self-rooted
(equal to the task's own id) unless an explicit `conversationId` is passed (the `continues`
create path). A conversation's `state` and `latest_task_id` anchor to its
**highest-precedence live member task** (WP-6, 2026-09-22): the newest member at
`received`/`transcribing`/`routed`, else the newest at `awaiting_input`, else the newest
at `running` — the same order `deriveThreadStatus` ranks its candidates. Only when NO
member is non-terminal does the newest task by `(created_at DESC, task_id DESC)` anchor —
an all-terminal thread is byte-identical to the old rule. A cancelled or done newest task
can therefore never paint a conversation whose other members are still live. Its `status`
is the thread status (§ Thread status, view time, retry and cancel), and its `updated_at`
is the newest `updated_at` across all its tasks (schema v14).

The v14 routing offer (`listOpenConversations`) is retired (unified routing brain phase E):
continuation candidates reach the routing brain through pa's `conversationCandidatesFromLedger`.

Merging into an
already-terminal conversation is **allowed for the operator**: the explicit `continues`
create path exists because replying into a finished answer is the common case. It is
**refused for the model** only when the target conversation's newest task is `cancelled`
(`route_task.py --continues`) — an explicit operator stop must never be undone by a
model's guess.

**One live question per conversation (2026-09-22).** Only the NEWEST task may hold a
pending ask. The LANDING (`task_steer.py land`/`outcome`) enforces it: every
`awaiting_input` sibling outside the landed batch is superseded unconditionally —
transitioned to `cancelled` with a `task.cancelled` event whose payload is
`{superseded_by: <new task_id>}` (summary "Superseded by a newer request in this
conversation."). The sibling's pending `input_requests` flip to `cancelled` via the
existing awaiting→cancelled cleanup above — the whole task is cancelled, not merely its
ask, because an ask-less `awaiting_input` row on a dead dispatch would otherwise be
resurrected by the fallback sweep. Joining a conversation (`createTask` with
`conversationId`, `route_task.py --continues`, `create_conversation_task.py`) cancels
nothing: a joiner leaves an `awaiting_input` sibling parked.

A batch member parked at `awaiting_input` supersedes too when its
newest pending ask predates the claim stamp — the `--claimed-at` instant the worker
recorded when it picked the batch up (AI-475, 2026-10-18). An ask created at or after
the claim is the fresh dispatch's own question, so that member is kept. One gate
comes first: a landing whose every task is a status chase ("status?", "any update")
supersedes nothing at all — a chase joins the conversation, it never cancels the
parked run it is asking about.

GET /api/v1/conversations (vi-19787afc4b2e): the response ALWAYS carries `total` =
COUNT(DISTINCT conversation_id) for the tenant. A new `offset` query param pages depth
history: absent or `0` keeps the existing listConversations path (the 500-task grouping
window); `offset >= 1` walks `listConversationsPage`, which pages conversation
identities by `GROUP BY conversation_id ORDER BY MAX(updated_at) DESC,
conversation_id DESC` and summarizes each page entry from its FULL task list — correct
at any depth, where the window path silently truncates. Invalid `offset` (negative,
non-integer) is 400 `offset must be a non-negative integer`, the limit-validation
convention. The PWA renders depth history as the "Older conversations" view
(`?limit=20&offset=N`, show-more while `offset < total`); its Recent list reads
`?view=recent` (§ Thread status, view time, retry and cancel).

A new `q` query param filters the list server-side: whitespace-
tokenized terms, AND across terms, each term a case-insensitive
`LIKE` (ESCAPE `'!'`) against any of `tasks.request_text`,
`tasks.transcript` (a voice task's raw words once its request was cleaned),
`tasks.result_summary`, `conversation_meta.title`,
`conversation_meta.recap`. A conversation surfaces when ANY task or
meta row in it matches EVERY term. Validation: trim; empty →
unfiltered (200); length > 200 → 400 `q must be a string of at most
200 characters`. When `q` is present the handler routes through
`listConversationsPage` with the filter at the grouped-query level
(not post-filter), and `total` is the filtered count. No FTS, no
ranking — contains-match at this corpus size.

## Thread status, view time, retry and cancel (schema v14, 2026-09-17)

A thread's status is derived on the server by ONE pure function, `deriveThreadStatus` in
`src/thread-status.ts`. `summarizeConversation` calls it for every list, detail and offer
row, and nothing else derives a status — the PWA only maps the token to its word
(`THREAD_STATUS_TEXT`, pinned to `THREAD_STATUS_WORDS` by `sync-twins.test.ts`). Every task
contributes at most one rank, and the thread shows the lowest rank present:

| rank | token | word | band | contributed by |
|---|---|---|---|---|
| 1 | `needs_you` | Needs You | live | a task in `awaiting_input`, or a pending input request, or a stored `next_action` that would otherwise have read ready/viewed/concluded/done — while the freshest needs-you signal is inside `needs_you_stale_ms` (WP-8) |
| 2 | `recorded` / `transcribing` / `routed` | Recorded / Transcribing / Routed | live | a task in `received` / `transcribing` / `routed`; the newest such task names the token |
| 3 | `failed` | Failed | live | a task in `failed` / `transcribe_failed` with `retried_by` NULL and no `too_short` code |
| 4 | `running` | Running | live | a task in `running` |
| 5 | `ready` | Ready | live | a done task exists and the thread is not viewed for the newest done task's answer, at any age — **only when no member is live** |
| 6 | `waiting` | Waiting | live | a needs-you signal (pending ask, parked awaiting_input member, stored `next_action`) whose freshest datable signal is older than `needs_you_stale_ms` — a parked decision, kept visible below ready |
| 7 | `viewed` | Viewed | history | viewed less than 1 hour ago (`VIEWED_WINDOW_MS`) — only when no member is live |
| 8 | `concluded` | Concluded | history | viewed 1 hour or more ago, thread updated within 24 hours (`RECENT_WINDOW_MS`) — only when no member is live |
| 9 | `cancelled` | Cancelled | history | a task in `cancelled`, thread updated within 24 hours — only when no member is live |
| 10 | `done` | Done | older | viewed 1 hour or more ago, or a cancelled task, with the thread last updated over 24 hours ago — only when no member is live |

**Member liveness wins the thread (WP-6, 2026-09-22).** While ANY member task sits in a
non-terminal state (`received`, `transcribing`, `routed`, `running`, `awaiting_input` —
the same five the Recent-candidate `live_n` counts), the answer lifecycle
(ready → viewed → concluded → done) and the cancelled candidate contribute NOTHING: the
live member owns the chip. The two needs-you sources are exempt — a pending ask or a
pending `next_action` still beats a running member (rank 1 < 4), exactly where the
suppressed clock branches would have decided. A cancelled member therefore never paints
a still-working conversation Cancelled (the vi-45aa7cf610c5 defect), and a member's own
cancelled/done state renders on its line items only.

**Waiting outranks the history band (dead-air wave, 2026-11-12).** The chip's queued
fallback is `queuedCount > 0 && candidates.every((c) => rank >= 8)`: when every candidate
is history-band (`concluded`/`cancelled`/`done`, rank 8+) and a member still waits on a
queued/queued-instead marker, a `routed` candidate is pushed (rank 2, live band) — a
cancelled elder never paints a conversation whose member waits for a worker. `queuedCount`
counts `isWaitingTaskState` members: state `received` or `routed` (`WAITING_TASK_STATES`,
contracts.ts — `transcribing` is NOT in the set) plus the waiting-marker verdict. A
genuinely all-cancelled thread has `queuedCount === 0`, the gate cannot fire, and the chip
still reads Cancelled. Live candidates (rank ≤ 7) keep their precedence.

**Needs-you decays to Waiting (WP-8, 2026-09-22).** Every needs-you signal carries a
datable freshness — a pending input request's `created_at`, a parked member's
`updated_at`, the stored `next_action`'s last meta write (`meta.updated_at` is the only
proxy; the schema has no per-field timestamp). When the freshest signal is older than
`needs_you_stale_ms` (config default 24 h, `NEEDS_YOU_STALE_MS`), the family token is
`waiting` (rank 6, live band) instead of `needs_you` — a parked decision must never
outrank fresh work, but stays findable above finished threads.

A stale-parked `awaiting_input` member also stops counting as live, so an unviewed
answer behind it reads Ready instead of being suppressed. Undatable signals count as
fresh. The window is `voice_inbox.needs_you_stale_ms` in `~/.pa/config.yaml` (env
`VOICE_INBOX_NEEDS_YOU_STALE_MS`), clamped to 1 min – 30 d.

**Dead threads carry no instruction (WP-7, 2026-09-22).** `transitionTask` clears
`conversation_meta.next_action` when a member dies (`cancelled` / `failed` /
`transcribe_failed`), no member remains live, and no pending ask survives — the residue
shape that painted Needs You ~40 min after vi-45aa7cf610c5's session was killed.
`summarizeConversation` independently suppresses a stored `next_action` on read when no
member is live, no ask is pending and the anchor is not `done` (pre-existing residue
written before the clear). `done` is exempt on both paths: completing is when
`task_complete.py --next` legitimately writes the next step, and a done-newest thread's
stored action is the t-3 ask it still owes.

**None-leading and agent-ask next_action values never paint Needs You (waiting-band
cleanup, 2026-09-23).** `isNextActionSuppressed` (`ledger.ts`) names two suppressed
families, applied in `summarizeConversation` before a stored value can count as a
needs-you signal. The none-leading family ("None.", "Nothing outstanding.", "N/A")
is suppressed on read AND normalized to NULL on write by `setConversationMeta` and
the shared python helper. The agent-ask family ("say go ahead to commit", "review
the diff", "run the commit skill") is suppressed on READ ONLY — the stored record
stays honest and still renders inside the answer body, the worker-facing briefing
(`conversation-briefing.ts`, `route_task.py`) and the public share's raw meta.
`Nothing urgent — <real action>` is carved out of both families: the leading hedge
is sloppy drafting, but the trailing clause is a real dated action that must keep
its chip.

**The answer and its view.** The answer lifecycle follows the thread's NEWEST done task by
`created_at`. Its landed time, `answer_landed_at`, is that task's newest `task.completed`
event time, or its `updated_at` only when it has no such event. Event rows are never
rewritten, so the time never moves: a later write that bumps `updated_at` (the Telegram
message-id capture) cannot make a viewed answer Ready again. A thread is viewed when
`conversation_meta.viewed_at` is set and not earlier than `answer_landed_at`.

Clock-only moves (Viewed → Concluded → Done) write nothing; every read recomputes. A thread
with no contribution — only a `too_short` failure, or only retried failures — has `status`,
`status_rank` and `band` all `null` and is hidden from the Recent list and the offer.
`ConversationSummaryRow` and `GET /conversations/:id` carry `status`, `status_rank`, `band`,
`viewed_at`, `answer_landed_at` and `failed_unresolved` (the rank-4 count), and each task
carries `retried_by`. The share view drops all six, because they encode the operator's
viewing.

**Status detail.** `GET /conversations` (list and `?view=recent`), `GET /conversations/:id`
and each task entry in the detail response carry `status_detail: {kind, text, since} | null`.
It is computed server-side by `deriveStatusDetail` in `lane-status.ts` from the task's
ledger state and the lane status cache (`laneStatusFor`). The `kind` is one of the
`StatusDetailKind` values (see `STATUS_DETAIL_TEXT` in `lane-status.ts`), `text` is the
human-readable string, and `since` is an ISO timestamp. For terminal task states
(`done`, `failed`, `cancelled`, `transcribe_failed`) the value is `null`. The public share
view (`GET /api/v1/share/:token`) does NOT include `status_detail` on the conversation
summary or any task entry. The chip tokens/words (`THREAD_STATUS_TEXT` /
`THREAD_STATUS_WORDS`) are unchanged — `status_detail` is an additional line the client
renders verbatim.

**Glance lines.** The `task.completed` payload carries `glance_for` (string task id,
only with `glance: true`) — the turn the answer describes. `GET /api/v1/conversations/:id`
attaches each Glance answer to its target turn as
`glance_lines: Array<{task_id, question, answer, at}>`: always present on every task
entry, `[]` when the turn has none, and absent from the public share payload. A
Glance-answered task itself is not a turn — `hiddenTurnSql` (ledger.ts) keeps it out of
the detail's task list.

**Recent list.** `GET /api/v1/conversations?view=recent` returns every live- and
history-band thread, sorted `status_rank ASC, updated_at DESC, conversation_id DESC`, and
ignores `limit`; `total` stays the tenant's whole count. `q` or `offset` alongside it is 400
`view=recent takes no q or offset`; any other `view` value is 400
`view must be "recent" when present`. A pinned thread is included whatever its band
(§ Pinned conversations).

**View time.** `POST /api/v1/conversations/:id/viewed` takes `{}` or `{"at": "<ISO-8601>"}`
and replies `{ok: true, changed, viewed_at}`. It writes only while the thread is unviewed for
its current answer, so re-opening never restarts the Viewed hour. `at` is normalized, clamped
to now, and honoured only when the thread has no view time at all: it exists for the PWA's
one-time upload of a device's old read marks (`vi.read`, removed after the upload), and
nothing else backdates. A malformed `at` is 400 `at must be an ISO-8601 timestamp`; a
conversation with no task under the tenant is 404 `not found`; another method is 405.

The v14 migration stamps `viewed_at` once, only while `user_version < 14` and never over an
existing value, on every thread that has a done task and whose newest update is over 24 hours
old; the stamp is that thread's answer landed time. Old answers therefore do not resurface
as Ready.

**Retry.** `POST /api/v1/conversations/:id/retry` creates one NEW task in the same
conversation per unresolved failure, oldest failure first, and stamps the failed row's
`retried_by` in the same transaction; the new task's `task.received` payload carries
`retry_of`. The retry copies the request, transcript, feedback link, surface, the recording
(`audio.*`) and the operator's attachments (the listing minus `blocker-*` and `result-*`),
never `steer_mode`. It queues through the create path's inbox entry (the placement marker),
and the placement action places it as a continuation.

A `transcribe_failed` recording re-enters `transcribing` for the bot's transcription drain;
one with no recording on file is `skipped` and not stamped. A storage failure moves the new
task visibly to `transcribe_failed` or `failed`, as the create path does. The reply is
`{ok: true, retried: [...]}`, each element `{task_id, outcome: 'retried', new_task_id, state,
queued}` or `{task_id, outcome: 'skipped' | 'refused', reason}`; no task is 404
`not found`, and nothing to retry is 409 `nothing to retry`. A failed `source='skill'`
task is refused with `skill deliverables are not retryable — re-run the skill`
(§ Skill deliverables).

**Cancel.** `POST /api/v1/conversations/:id/cancel` moves every task in `received`,
`transcribing`, `routed`, `running` or `awaiting_input`, and every unresolved failure, to
`cancelled` through `transitionTask` (`task.cancelled` `{by: 'operator'}`). The
`failed → cancelled` and `transcribe_failed → cancelled` transitions exist for this operator
path. A `kind:"cancel"` route entry is appended only for a task that was `running` or
`awaiting_input`, because a failed row's worker identity is history and must never aim a kill.

The reply is `{ok: true, tasks: [...]}`, each element `{task_id, outcome: 'cancelled',
stop_requested}` or `{task_id, outcome: 'refused', stop_requested: false, reason}`; a repeat
call returns `tasks: []`, and no task is 404 `not found`. Cancelling a Failed follow-up
leaves an unviewed earlier answer Ready, with no special case. Bulk Retry and Cancel are the
client calling these endpoints once per thread; there is no bulk endpoint.

**Acknowledge.** `POST /api/v1/conversations/:id/acknowledge` (2026-09-23 waiting-band
cleanup) is the operator's closure for a stored `next_action` the system can never
observe completing — a real-world to-do like a call or a form. It clears
`conversation_meta.next_action` and stamps `viewed_at` to now, unconditionally, inside
one transaction; a body is accepted and ignored. The reply is
`{ok: true, changed, viewed_at}`; `changed` means something material flipped (a stored
action existed, or no view time was recorded yet), not that the write ran — a repeat
call re-stamps and answers `changed: false` (idempotent).

Only the meta row moves: no input request, task state or event is touched, so a thread
whose chip comes from a pending ask keeps it — the ask owns its own affordance. No task
under the tenant is
404; another method is 405.

**Worker-side transitions.** Every python state write goes through the SHARED LEDGER
HELPER's `transition_task` after `begin_immediate`: one
`UPDATE … WHERE task_id = ? AND state IN (<legal sources>)`, a rowcount check, and the
paired event in the same transaction, so no writer slips between a read and a write.
Leaving `awaiting_input` for any state but `running` expires that task's OWN pending input
requests (`cancelled` when the task is cancelled).

`awaiting_input → done` is illegal. `task_complete.py` refuses it with
`task <id> is awaiting_input; it is waiting on the operator's answer, and completing it would drop that question — withdraw the question first (task_input.py cancel --task <id>) or wait for the answer, then run task_complete.py again`.
`route_task.py` accepts `received`, `routed`, and `running` while `routed_to` IS NULL; it
refuses anything else with
`task <id> is <state>; routing is valid from received or routed, or from running before any route`.

## Knowledge-base view (GET /api/v1/kb, 2026-09-13)

`GET /api/v1/kb` (Bearer-gated, NOT tenant-scoped — same precedent as
`/system/status`: machine-global knowledge, not tenant data) returns
`{ok: true, kb: {topics: KbDoc[], domains: KbDoc[]}}` where KbDoc =
`{id, title, summary, consolidated, sections: [{heading, lines}]}`. Sources are fixed
server-side; no request input reaches a path. They are
`~/.pa/topic-brains/<id>/BRAIN.md` and the Ecosystem KB directory, resolved by
kb.ts's `defaultKbRoots()`. Topics ride `paHome()`; domains ride recall.ts's
`PA_KB_SOURCES_PATH` knob when set (that value is a FILE and its directory is the KB)
else the same key read from `<PA_HOME>/secrets.env` (pa's `kbSourcesPath`, lazy `pa/dist` require, the same resolution operator `kb_note` writes use; the server process does not load secrets.env); no domain docs (empty list, no error) when neither has it.

The parser drops agent-facing chrome
(HTML comments, blockquote lines, `Other topics:` / `Central brain:` footers) so the
view is human by construction. Caps: 256 KB per file (larger skipped), 200 lines per
section, 60 topic docs (consolidated DESC, missing last), 20 domain docs (title ASC).
A missing root directory yields an empty list, never an error; an unexpected read
failure is 500 `knowledge base unavailable`. Tests use the `RouteDeps.kbRoots` seam —
they never read the operator's real directories.

## Steering (schema v5)

`steer_mode` (`"queue" | "interrupt" | null`) is recorded on the task at **create time** and
is `NULL` for every non-steer task. `route_task.py` only WRITES the route-queue verb entry
at routing time (see above) — it never resolves the steer target and never picks a branch,
because a verdict frozen at routing time goes stale before the bot's drain reads it.

The steer target is resolved from the ledger, in ONE place, every drain tick: the
`worker_resource` AND `worker_dispatch_id` AND `task_id` of the newest task in the same
conversation that carries a non-empty `worker_resource`, ordered by `updated_at DESC,
task_id DESC`, regardless of that task's state (D4). The **operative** copy of this rule is
`voiceInboxConversationState` in `pa/src/lib/voice-inbox-ledger.ts`, read read-only by the
bot on every drain tick. A second, **non-operative** copy lives here in `ledger.ts`'s
`conversationWorkerResource`, used only to label the create response's snapshot; drift
between the two is cosmetic because the snapshot decides nothing.

Steering fires on **first routing only**: `route_task.py` accepts `received → routed` and
`routed → routed`, but a steer entry is written only from `received` — a re-route records
`steer_outcome: "none"` with reason `re-route: steering fires only on first routing`. Firing
twice would deliver the same follow-up twice.

`worker_dispatch_id` identifies a DISPATCH, where `worker_resource` identifies only a LANE.
A bare topic resource (`topic-<chatId>_<threadId>`, no `-thN`) is reused by every message in
that topic, so no kill may act on a bare topic resource without a matching dispatch id — a
kill on the resource alone can land on a stranger's worker that started after the intended
one ended.

The bot steers the thread lane (a spawned thread's resource, `-thN` shape) or the topic lane
(a bare topic resource — the dominant case in practice). It folds the steer into a sibling
route-queue line before the target starts, or holds the entry and retries on the next drain
tick, bounded by a ten-minute deadline past which it is injected as an ordinary turn. A
steer **never** degrades to an unrelated follow-up message: if a steer needs to be done, it
needs to be steered.

The bot logs exactly one `steer_outcome` per steer entry it settles, one of:

| `steer_outcome` | meaning |
|---|---|
| `interrupted-thread` | thread lane, running record, interrupt — the process tree was killed and refired |
| `queued-into-thread` | thread lane, running record, queue — delivered after the current run |
| `folded-before-start` | a queued thread record, or the route-queue fold — the run BEGINS with both |
| `woke-terminal-thread` | thread lane, terminal record — the finished thread was woken with the message |
| `interrupted-dispatch` | topic lane — the identified dispatch was killed and origin+steer re-injected as one turn |
| `queued-into-topic` | topic lane — injected as a session-resuming turn, behind or after the running dispatch |

plus, only past the ten-minute deadline, `injected-after-deadline`.

## Serial conversations (unified-routing-brain phase B, 2026-10-01)

Conversations are serial: the engine admits ONE running dispatch per conversation. Admission is claimed in the shared drain, so the telegram drain and the pwa `channel-engine.ts` cannot both start work in one conversation; a follow-up whose conversation is busy is held with NO age cap (a held follow-up never expires), and released follow-ups go out as ONE batch whose header is `[Batched: <n> messages, in the order they were sent]`. `steer_mode: "answer"` is exempt from the hold — answering the operator's question is not new work.

A held steer is honest on the board (dead-air wave, 2026-11-12). The drain stamps a `queued` waiting marker on a steer's FIRST generic hold, so the task shows the waiting card between routing and the deadline instead of a hollow bare `routed` row. When a serial hold outlives its deadline behind busy work, the hold-expiry degrade records `queued-instead` for an interrupt steer — the "Couldn't interrupt — queued instead" label is written at hold expiry, never only on the landing path. A steer-kind entry is NEVER fallback-eligible (no fallback-reroute backstop), but it IS release-eligible: the drain's steer pass releases it on a realizer verdict or at the deadline — those two arms are its only recovery.

Realizer release (same wave): a realizer that proves a steer can NEVER land returns `{settled: false, release: true}`, and the drain releases it immediately through the deadline arm — bypassing the busy hold, which is advisory only. Permanent classes only: a dead or absent target with no live registered worker, an oversize steer, an unaddressable identity. `released` is a realizer-side settled word — the drain never maps it into the `steer_outcome` payload vocabulary below; the `queued` marker written on hold IS a recorded outcome.

A reply to running work never rewrites the run. `scripts/task_steer.py` performs the LANDING, and the realized outcome reaches the ledger as `task.progress` MARKER rows — markers, never work steps, so a steered conversation never inflates a task's step list:

| key on the marker payload | type | meaning |
|---|---|---|
| `steer_outcome` | `"redirected"` \| `"queued"` \| `"queued-instead"` \| `"started"` \| `"folded-before-start"` | what the landing did. `redirected` also appears as `redirected_by` (the NEW task id) on the old task's `task.cancelled`; the "Start now instead" promotion appears as `started_instead_as` (the NEW task id) there instead. `folded-before-start` (WP-FOLD, 2026-11-10) is written ONLY by `task_steer.py fold-note` after the drain folds a pre-start steer into a sibling: the marker's `step` carries the operator fold line, it is never coverage and never WAITING, and it is the signal `markVoiceTasksRunningInLedger` uses to skip the folded task's dispatch stamp |
| `landed` | `true` | this marker says the work actually started (vs a hold) |
| `batch_head` | task id | the task that heads the batch this marker belongs to |
| `batch` | task id array | every task in that batch, in send order |

`steer_outcome` rides the CREATE response too (create-response-only word for a not-yet-settled steer: `pending`), and `POST /tasks/:id/redirect` is the "Start now instead" endpoint that promotes a WAITING task — it purges the queued turns, cancels only the marker rows, and never re-runs completed work. `queued_count` on the conversation read is the number of WAITING members, and never anchors the thread chip.

Interrupt delivery words (dead-air wave, 2026-11-12; ONE mapper, `steerOutcomeFor` in pa `conversation-events.ts`): a kill that lands settles the realizer word `interrupted-dispatch`, mapped to payload `redirected`; a no-op kill — registration vanished between probe and kill — settles `queued-into-topic`, mapped to `queued-instead` on telegram-interrupt and `started` on pwa; a THROWING kill stays a transient hold, whose later hold/deadline arms carry the label. Queue modes map to `queued`. A realizer `release` result never reaches the mapper — outcome rows are recorded only for settled verdicts, so the release path needs no payload word.

The WAITING rule (ONE definition, read by `thread-status.ts`, `ledger.ts` and `app.js`): a task is WAITING when its state is `received` or `routed` AND its newest marker — the newest `task.progress` whose payload carries a `steer_outcome` key OR a `landed` key — has `steer_outcome` equal to `queued` or `queued-instead`. A cross-channel join stamps `origin_topic` (the `<chatId>_<threadId>` an operator message came from) on the received payload, so the answer posts back to that topic too.

Auto-start of a stuck WAITING task (`src/waiting-sweep.ts`, 2026-10-13): a WAITING task normally starts when the running worker process exits, but a lingering process can outlive finished work. Every 10 s the server finds WAITING tasks whose conversation blockers (every member other than the task itself and other WAITING members) are all terminal in the ledger (`done`, `failed`, `transcribe_failed`, `cancelled`), with the newest blocker `updated_at` and the task's newest waiting marker both at least 45 s old, and performs "Start now instead" (`startWaitingNow`, the same handler as `POST /tasks/:id/redirect`). Only the oldest WAITING task per conversation starts; later ones stay queued behind it. A start that does not return 200 is retried at most once per 5 minutes. `PA_VOICE_INBOX_WAITING_AUTO_START_SECONDS` (positive integer) overrides the 45 s grace.

## Follow-ups v2 — After this / Redirect / Ask (schema v26, 2026-11-15)

Always on. Telegram lanes
never take this path. Design + rationale: `docs/followups-v2-design.md`.

**Which messages.** `POST /tasks` with `continues` into a conversation that is (a) on a pwa
lane (`routed_to` `0_<n>`, or not placed yet while `inbox_topic` is a pwa lane) and (b) busy
— some task that is not an undecided follow-up is still live — creates the task with
`supersede_at_join` OFF and NO `steer_mode`, writes NO route-queue entry, and registers a
`followups` row. Everything else takes the ordinary path. Every pwa conversation is
serial.

**`intent`** (JSON field or multipart part): `auto | queue | redirect | ask | answer`;
anything else is `400`, and `intent` without `continues` is `400`. Absent: a legacy `steer`
field maps `queue → queue`, `interrupt → redirect`, else `auto`.

**Tables (ONE writer, `src/followups.ts`).** `followups` — one row per follow-up task
(`task_id` PK): `seq` (send order in the conversation), `requested` (the pick), `kind`
(`queue | redirect | ask | answer`), `decided_by` (`operator | brain | fallback`), `rung`,
`confidence` (recorded, never thresholded), `reason` (≤ 4 plain words), `state`, `version`,
`lease_until`, `target_key/record/run_seq/dispatch/task`, `undo_until`, `continued_on`
(JSON `{from,to}`), `answer_json`, `attempts`, `last_error`. Every write is a
compare-and-set `UPDATE … WHERE state IN (…)` that bumps `version`: two actors (an Undo tap
and the undo timer) can never both win. Acting on a decision also requires the row's
`version` as read: a tap that re-decides the message meanwhile (Ask instead, Redirect now,
Remove) wins, and the item placed for the old decision is taken back off or re-framed. `followup_actions` — the idempotency log: one row per
tenant + client `action_id` (`/^[A-Za-z0-9_-]{8,64}$/`), holding the JSON result returned to a repeat.

**States.** `new → deciding → decided →` one of:
`queued` (After this: an item on the lane record) → `picked_up`;
`redirect_waiting` (automatic redirect inside its undo window) / `redirecting` →
`redirected` → `picked_up`; `answering → answered` (Ask); `answered_input` (Answer);
`released` (no longer busy when looked at: ordinary placement); `removed`; `failed`;
`covered` (the running reply's `--covers` answered it while it waited — see "One
completion closes the turn", "Answered while parked").
Terminal: `picked_up, answered, answered_input, released, removed, failed, covered`.

**Deciding.** The operator's pick wins. `auto` asks the routing brain ONE forced-choice
question (pa `model-router/followup-classify.ts`; the tie-break "torn between redirect and
queue ⇒ queue" is inside the instructions) through pa `quick-ask` (TypeSafe → the cheapest
tool-less model → Groq; 30 s budget by default, `followups_decide_seconds` — TypeSafe gets at most
a third of it and 10 s, a cheap-model call at least 5 s, Groq 6 s kept back). No model reachable ⇒ `queue`, `decided_by: fallback`,
reason `assistant unavailable`; a fallback decision is never re-decided. `answer` is only
offered while the worker waits on a free-text `input_requests` question. A voice follow-up
is decided only once its transcript exists. With the reading agent on, the engine sends `widened: true`: ask covers any question this conversation or the work so far answers (no confidence gate; an Ask that needs new work comes back as needs_work and waits as After this, with a Do it now action), and redirect also covers additions that belong in the running work's result; otherwise the earlier criteria and the 0.75 ask gate apply. A widened, brain-routed Ask whose reader fell back to the legacy answerer (no needs_work) re-queues as After this when that answerer cannot answer it.

**Delivery (pa thread store, additive).** After this / Redirect become `PendingItem`s on the
conversation's lane record (`pendingItems`, idempotent by the follow-up's task id, 50 max).
A dispatch takes the redirects first (up to 10) and then queued items in send order (up to
5 per turn, with or without a redirect — the rest wait for the next turn); the taken items'
task ids join `voiceTaskIds` only then. The turn
text is `composeFollowupItems` — a framed `[From the operator, about the work in progress …]` block (a change or an addition; "Change or addition:"), then the numbered
queued list. A turn carrying items on a record with NO captured session (a CLI that never
reports one, or a record whose first run has not happened) has no thread to resume: the
pwa adapter sends `## Goal / ## Prior result / ## New message` (`composeSessionlessTurn`) —
never the goal alone, which would drop the messages. Items are settled (dropped) when the
run that took them settles (done or failed); a run that dies before settling re-delivers its taken items at the next start while
their tasks are still live (two-phase take).

**Redirect.** Automatic = `redirect_waiting` for `followups_undo_seconds` (default 10,
clamp 1..120); an explicit pick acts at once. Acting = signal the record's runSeq (an
interrupted run that did not succeed writes nothing and never retries; one that finished
before the stop landed is recorded as usual), stop ONLY the dispatch whose id the
record carries (`stopWorkerByResource` with the dispatch id — never a bare-resource kill),
wait for its executor to exit, bump + refire the record with the items. A run that reports
no identity yet, or that already finished, gets the correction as its next turn; a record
minted with the correction as its goal is never stopped. ONE redirect per record at a time
(an in-process guard): a second one waits for the next tick, so a tap and the engine tick
can never withdraw each other's interrupt signal. An operator tap (`redirect_now`, `make`,
`retry`) returns at once with the new state; the engine finishes the stop / the answer.
A run adopted after a server restart (restart-adoption's watcher) is stopped but not
refired — the watcher re-dispatches the record, carrying its items. Orphaned `running`
records (crash between stop and refire) belong to the lane reconciler's A3 re-dispatch
(it carries `pendingItems` + `lineage` to the new record); only when the reconciler is
not wired does the engine refire one itself, after 15 s with no executor. A dispatch that delivers a redirect item is ONE turn with the work it changes: it stamps the item tasks running and writes one turn marker for the stopped turn's live tasks plus the taken items (pwa-thread-adapter prepareDispatch), so the steps share one log and the one close covers the message (--covers).

**Continuation (lane-executor).** Each CLI resumes its OWN newest session (per-CLI
`lineage` on the record); a CLI with no session of its own starts fresh. Both prompts carry
one session list — every session, newest first, with a history path hint (claude JSONL,
codex rollout, else pa's copy) and, when it is a different file, pa's copy too. With the `sessionDigest` seam (pa
`digestSessionSince`), a resumed turn adds `## What the other sessions did since your last
turn` (events after the resuming CLI's own `last_run_at`, when the history is dated) and a
fresh turn adds `## What happened in those sessions` (newest activity): newest first, ≤ 1,400
chars per session, 2,400 total, pa prompt boilerplate stripped to the `## Your turn` text.
Sessions the operator NAMES in the turn's text (`findSessionReferences`: a UUID or `ses_…`
id, with the CLI named just before it) and that are not the conversation's own are read by
`readReferencedSession` and added as `## Sessions named in the message` (≤ 3 sessions, 3,000
chars each, 6,000 total). "Not found" is stated only when a CLI was named beside the id; a
bare id found nowhere (an order number) is left out. Every history read uses ONE source
priority: the CLI's own file (claude: any project folder; codex rollout; agy `.pb` only
when pa holds no copy) → pa's copy (its session copy `~/.pa/session-copies/<cli>--<id>.jsonl`
— every run's prompt + output, written by pa `worker-exec` at run end, deleted 2 days after
the session's last activity — plus the in-progress run's worker tee) → pa's run summaries
(`turn-traces.jsonl`, by session id). The session list names pa's copy beside each session
(`paCopyPath`).

**Ask.** Written within 60 s by default (`followups_answer_seconds`; the cheapest model, then
Groq, then a plain progress-log answer). Answered from the running session's history (pa `session-history.ts`, by session
id — never "newest file in the folder") plus ledger progress, via pa `followup-answer.ts`;
the run is untouched; it completes through `task_complete.py --glance --glance-for <running
turn>`. "thanks"/"ok" ⇒ `ack: true`, no text. Sessions the question names are read in too.
The follow-up row's `answer_json` is `{ack, source, by, channel}` with `channel` one of `ack | line | part | not_found`.
`askChannel` (followup-engine.ts; interim until slice B, where the reading agent returns its own outcome) picks it:
`ack` when acknowledged; `not_found` when the answer says it cannot find it; `line` when the Ask was routed by the brain
(or matches the shared chase vocabulary) and the answer is one line of at most 300 characters and two sentences;
everything else is a `part` (a long status answer is promoted, never cut). Rows answered before 2026-11-30 carry no
`channel` and read as parts unless `ack`.

**Answer — replying to a question the worker is waiting on.** When a worker stops to ask the
operator something through a typed free-text question (`task_input.py create --kind text`,
task `awaiting_input`), a message sent into the conversation is no longer a reason to cancel
that question (legacy D2: it was supersede-cancelled at create). Instead the message can BE
the answer: `kind: answer` runs `answerAndResume` on the pending request with the message
text — the same path as typing into the question's own card — and the follow-up task is
cancelled with `answered_request`/`answered_task` on its event (its text became the answer;
state `answered_input`, status line `✓ Sent as your answer`). Offered ONLY while a pending
`kind: text` request exists in the conversation: the composer's `▾` menu shows Answer in
place of Send after (`waitingOnTypedAnswer`), and the brain's question includes the `answer`
option only then (`waitingQuestion.answerable`). Choice/form/sign-in cards are answered on
the card. If the question closed before the follow-up is handled, it becomes `queue`.

**HTTP.**

| endpoint | body | notes |
|---|---|---|
| `POST /api/v1/followups/:taskId/actions` | `{action_id, action, to?, text?}` | `action`: `undo \| redirect_now \| remove \| make \| edit \| retry`; `make` needs `to: queue \| redirect \| ask`; `edit` needs `text` (1..3000). 200 `{ok, followup}`; refusals 409 `{ok:false, error, followup}`; a repeated `action_id` returns the stored result. `make to:queue` on an `answered` Ask clones the question as a new After-this follow-up (`task_id` in the reply). 404 when v2 is off. |
| `POST /api/v1/tasks/:id/cancel` | — | on a waiting follow-up: its `remove` action (only its own item goes; the run it waits behind is untouched). |
| `GET /api/v1/conversations/:id` | — | each follow-up task carries `followup` (`state, requested, kind, decided_by, reason, version, undo_until, target_task, continued_on, answer{ack,source,channel}, last_error`); a turn a redirect stopped carries `redirect_marks`; glance lines of a follow-up carry `followup` + `source`; `followups_v2: true` when the engine runs; every turn carries `answer_parts` (Turn parts below). |

Live updates ride the existing `changed` ping (any ledger write, including `followups`).

**Turn parts (2026-11-30).** A turn's answer is an ordered list of parts, then the final (`result_summary`). Each task entry of
`GET /api/v1/conversations/:id` carries `answer_parts[]` iff follow-ups v2 runs;
otherwise the key is absent (never null) and the PWA renders the earlier layout. Never on the share payload.
Each part: `id` (`ask-<ask task id>` or `w-<turn task id>-<key>`), `origin` (`ask`|`worker`), `order` (event_id of the event
that first published it), `at`, `rev`, `text` (full markdown; travels only here), `folded`, `after_final`, plus `title`,
`for_task` (worker) or `question`, `source_line`, `ask_task_id` (ask). Sorted by `order`, ties by `id`.
Sources: an Ask part is an answered Ask's glance line whose follow-up is not an ack or a `line` (historic rows without
`channel` read as parts). A worker part is a `task.result_ready` event whose payload carries `part {key, rev?, text, title?,
for_task?}` (key matches `TURN_PART_KEY_RE`, text non-blank; invalid ones are skipped); parts group by `key`, the highest
`rev` wins (tie: higher event_id) and the part keeps the order of its first publication. Publishing a part never closes the turn and changes no task column; the close stays the complete answer. The writer is task_complete.py --task <turn> --part <key> [--title] [--for <task>] with the text on --long/--long-file: same text guards as a completion; refused on a terminal task or from a run other than the dispatch stamped on the task (a row with no dispatch accepts; a stamped row refuses a caller with no PA_WORKER_DISPATCH_ID); at most 12 keys and 40 revisions per task, 20,000 characters per text; an unchanged republish writes nothing. Workers learn it from the fifth TURN_COMPLETION_RULES bullet.
`folded` = a worker part on a `done` turn published before the final; `after_final` = published after the turn's newest
`task.completed`. A failed or cancelled turn has no final, so its worker parts stay open. Part text is stripped from every
`task.result_ready` event payload by the event mapper (detail, `/tasks/:id/events`, share). `glance_lines` keep their wire
shape (a v279 shell renders as before).

**Without the engine.** A server run whose follow-up engine failed to start (the infra alert `followups-start-failed` names the error) releases every undecided follow-up (`new`,
`deciding`, `decided`, `answering`) once: state `released` + its ordinary placement entry.
Follow-ups already on a lane record are delivered by the record (the store hooks stay
configured, so an answered item is never re-delivered). The detail read then carries no
`followup` fields (nothing would advance them). The pa fallback job never PLACES a
`received` task an open follow-up holds, but its transcribing arm still recovers a stuck
voice follow-up (transcription only; the engine decides it from `received`).

## Conversation summary lines (schema v5, 2026-09-10)

Three worker-set fields — `title`, `recap`, `next_action` — stored in `conversation_meta`
(`conversation_id` PRIMARY KEY, one row per conversation), clamped to 60 / 400 / 200 chars
(`value.strip()[:CAP]` python, `value.trim().slice(0, CAP)` TS — a hard slice, no ellipsis).
**The server stores and returns these values; it NEVER derives them.** `ConversationSummaryRow`
carries all three as `meta?.field ?? null`, and the PWA (`conversationLines` in `public/app.js`)
owns the whole client-side fallback for a `null` field. A written back-fill was rejected
because it would be byte-indistinguishable from a worker-set value and could clobber one —
the fallback is read-time and client-side instead, which costs no migration and cannot clobber.

Three writers, one shared python helper (`set_conversation_meta`, the SHARED LEDGER HELPER
block below) and one TS twin (`setConversationMeta` in `ledger.ts`):

| writer | title | recap | next_action |
|---|---|---|---|
| `route_task.py --title` | writes **only when no title is stored** (`title_if_absent=True`) | — | — |
| `task_complete.py --title/--recap/--next` | overwrites unconditionally | overwrites unconditionally | writes `--next`'s value **or clears to NULL when `--next` is absent** — the one exception to "omitted leaves alone": a completed conversation has no pending action item. Only the conversation's NEWEST task (`created_at DESC, task_id DESC`) touches it: an older task completing leaves `next_action` alone whatever `--next` says (schema v14) |
| `task_input.py create --title/--recap/--next` | overwrites unconditionally | overwrites unconditionally | `"__keep__"` sentinel when `--next` is not supplied — a question leaves a standing action item alone unless it names a new one |
| `task_input.py cancel` | — | — | — |

The initial-only rule on `route_task.py --title` is the mechanism behind "a worker-set title
never regresses to ASR (speech-to-text) text". `route_task.py` accepts both `received → routed` and a
`routed → routed` re-route, and an unconditional write on the re-route path would silently
overwrite a title a working worker already chose — the exact regression this wave exists to
remove, arriving by a second door. `--title` and `--recap` reject an empty or whitespace-only
value (an argparse error); `--next ""` is accepted and clears.

**Semantics (2026-09-25, operator report vi-1a2b3c4d5e6f): the three lines describe the
CONVERSATION as a whole, never just the newest turn.** `title` names the conversation's
overall subject and changes only when that subject genuinely changed — a turn about one
incident inside the conversation never renames it; `recap` covers the whole conversation and
where it stands. The completion-time guidance in every injection-text copy (and the bot's
closure bullet) states this. The overwrite semantics in the table above are unchanged: the
latest completing worker still owns the values.

Incident: a four-turn home-repair
conversation (a contractor-quote question → a mis-routed "pick the cheapest" reply → the correction →
a why-did-it-happen question) ended titled "Why the 'pick the cheapest' mix-up happened" and recapped
only the routing mistake. Each completing worker wrote its own turn's topic — the
conversation's subject was no longer visible in the list.

`next_action` writes pass one more normalization on BOTH helpers (waiting-band cleanup,
2026-09-23): a none-leading value ("None.", "Nothing outstanding.", "N/A",
"no action needed —…") stores NULL instead of its text — commentary dressed as an
action never becomes a stored action. `Nothing urgent — <real action>` is carved out
and stores verbatim; the agent-ask family also stores verbatim (the read side
suppresses it — § Thread status).

`conversation_meta` rows orphaned by a `--continues` merge (keyed to a conversation id that no
longer has tasks) are accepted and unread — `summarizeConversation` is only reached for
conversations that have tasks. They are bounded at a few hundred bytes each, with no reaper
and no declared maintenance job.

`ConversationSummaryRow.latest_step` is a fourth, separately-sourced field: the newest task's
newest `task.progress` event payload's `step` text, or `null` when there is none. It is not
stored in `conversation_meta` and not worker-written — `listConversations` overlays it onto
each row from the `events` table after summarizing. The server passes it through raw and never
derives a display word from it.

`TaskProgressPayload.step` (2026-10-18): a progress step is the FULL plain-language
operator update — 1–3 sentences, phase word (`Planning`/`Building`/`Verifying`) first when
one applies; `task_telemetry.py` keeps a 2000-char runaway backstop real updates never hit,
and the PWA work log clamps a long step to one line with tap-to-expand.

**The `# BEGIN SHARED LEDGER HELPER` block is a FIVE-copy byte-identical block**, not the
three-copy target-injection text the rest of this file and `CLAUDE.md` name — it is pinned by
`test_shared_helper_blocks_byte_identical` across `route_task.py`, `task_telemetry.py`,
`task_input.py`, `task_complete.py` and `task_transcribe.py`. Any new shared constant or
function (including a `VALUE_FLAGS` entry) moves in all five scripts at once, never one.
Since schema v14 the block also holds `begin_immediate`, `source_states_for` and
`transition_task`, the only path a script takes to change a task's state (§ Thread status,
view time, retry and cancel).

## Duplicate-close guard (`task_complete.py --covered-by`, 2026-09-12)

Incident vi-499aac51e800: a worker closed the operator's request with "already transcribed
and routed … closes out a duplicate/stale ledger entry" — no covering task existed, and the
request silently vanished until the operator asked where it had gone. Since then, a
completion whose summary matches a close-out phrasing (regex `DUPLICATE_CLAIM_RE`), or that
passes `--covered-by`, is accepted only after the LEDGER itself confirms the claim.
The regex was tuned against all 259 real completion summaries in the ledger, so ordinary
prose that merely mentions duplicates, "the same task system" or things "already sent"
never trips it:

1. the covering task exists in the same tenant;
2. it has actually progressed (`running`/`awaiting_input`/`done` — a `received` cover has
   done nothing yet);
3. it carries the SAME request — content-word Jaccard overlap ≥ 0.15, calibrated on the
   incident pair (0.071) against paraphrased true duplicates (0.20+), pinned from both
   sides by `test_covered_by_overlap_calibration_pins_the_incident_gap`;
4. it is a DIFFERENT task — a self-cover would pass every other check (100% overlap with
   its own running state), so it gets its own refusal.

A refused completion writes nothing (the task stays in its current state); the worker
either names a real covering task or does the work and completes with a plain outcome
summary. The guard lives in `task_complete.py` only — the sole completion writer (the API
never transitions a task to `done`) — outside the SHARED LEDGER HELPER block, so the
five-copy byte pin is untouched. Its `--create` mode never runs the guard: it mints a
new row rather than completing an existing one, so nothing pre-exists to cover and
`--covered-by` is a parse error (§ Skill deliverables).

`task_complete.py --short` (schema v8, 2026-09-13, vi-6ff65d97f391; semantics tightened
2026-09-15, answer-presentation P0) writes `tasks.result_short` — the ANSWER'S VERDICT:
one or two plain sentences an average non-technical reader understands, in the
product's own terms, carrying the conclusion and not the reasoning. The full answer
keeps every substantive detail; the short never restates it and never truncates it —
a verdict, not a compressed copy. The value is OPTIONAL and NEVER clamped in code: it
stores byte-exact, with no length limit applied anywhere in the pipeline (the
one-or-two-sentence rule is GUIDANCE to the worker, never a code cap). A
blank/whitespace `--short` is an argparse error and writes nothing (the task stays in
its prior state); omitting it leaves any existing value (and NULL on pre-v8 rows)
untouched via COALESCE. NULL means the PWA renders its uncapped deterministic
`answerLead` fallback; a stored short renders as-is (markers stripped).

## Structured answer data (`--structured`, schema v12, 2026-09-15)

`task_complete.py --structured <path>` stores a JSON object in
`tasks.result_structured` — the machine-readable companion to the markdown
`--summary`. The summary stays the FULL answer; structured data is ADDITIONAL,
never a replacement. Written by `task_complete.py` ONLY (the sole completion
writer); `transitionTask` never touches the column. NULL means the PWA renders
the markdown path; unparseable JSON at render time falls back the same way.

Shape (documented in `task_complete.py --help` — the injection text points
there, because the full shape does not fit the steer-limit budget):

```
{ "type": "comparison"|"listing"|"guide"|"form-set"|"summary",
  "title": "...", "recommendation": "...",
  "items": [ { "name": "...", "attributes": { "<label>": "<value>" },
               "actions": [ { "label": "...",
                              "kind": "call"|"link"|"task"|"save"|"share" } ] } ] }
```

`form-set` carries `steps` instead of `items`. Validation (client-permissive,
server-strict): `type` required and one of the five; non-form-set requires
`items` ≤20, each with a non-empty `name`, optional `attributes` object, optional
`actions` array whose entries carry a non-empty `label` and a known `kind`;
`form-set` requires a `steps` array; 64 KB encoded cap; unknown fields allowed
(forward-compatible). Malformed input is an argparse error — nothing is written.

Render dispatch (`public/app.js`): `safeParseStructured` → `renderStructuredAnswer`
per-type (P1 ships the fallback renderer for every type; dedicated renderers land
in later phases) → markdown fallback. `SHELL_VERSION`/`SHELL_CACHE` move together
on any `public/*` change.

## Skill deliverables (`task_complete.py --create`, schema v17, 2026-09-21)

A scheduled skill delivers its report into the inbox as a born-done (or born-failed)
conversation card: one task with `source='skill'`, self-rooted
(`conversation_id = task_id`), minted by `task_complete.py --create`. This script is
the ONLY writer of `'skill'` rows — `POST /tasks` and `createTask` keep
`source ∈ {'voice','text'}` — and create mode writes the row plus its event pair
(`task.received` then `task.completed`/`task.failed`) plus `conversation_meta` in ONE
IMMEDIATE transaction, never through `createTask` or `transition_task`. Schema v17 is
what makes the row legal: `tasks.source` CHECK gains `'skill'` and `tasks.skill TEXT`
is appended as the last column (the rebuild is marker-gated on `'skill'` in
`sqlite_master.sql`; NULL on every pre-v17 row). `ConversationSummaryRow` and
`summarizeConversation` carry `source` and `skill`; `TaskReceivedPayload`,
`TaskCompletedPayload` and `TaskFailedPayload` carry `skill` for audit parity. The PWA
renders a bolt mark for `source='skill'` (`skillMark` via `sourceMark`, shell v95);
cards with no `worker_*` provenance show `Delivered by the <name> skill` in the
how-asked rows.

| Flag | Rule |
|---|---|
| `--create` | mints a new task id; never takes `--task` |
| `--skill NAME` | required; `^[a-z0-9][a-z0-9-]{0,63}$` |
| `--title TEXT` | required; stored verbatim as `request_text` (unclamped) and the card title |
| `--long TEXT` / `--long-file P` | the card's full answer body → `result_summary`; one required on success, mutually exclusive, file must exist and be non-empty |
| `--short TEXT` | required on success — the card's IN SHORT lead → `result_short` |
| `--home-topic K` | `^-?\d+_\d+$` → `routed_to`; absent = unhomed card |
| `--attach P`, `--suggest L`, `--recap T`, `--next T` | success path only; same copy/sanitize rules as completion mode |
| `--failed` + `--reason T` | failed deliverable (`state='failed'` + `task.failed`); reason ≤300 chars; takes ONLY `--skill/--title/--reason/--home-topic/--force/--worker-*/--occurrence-key/--origin-task` |
| `--worker-cli`, `--worker-model`, `--worker-effort` | provenance stamps for env-less producers; `--worker-cli` required by the other two; atomic over env; legal with `--failed` |
| `--quiet` | success delivery pages nothing; **parse error with `--failed` — failures always page** |
| `--force` | bypasses the 24h duplicate guard (or the occurrence-key guard, when `--occurrence-key` is set) |
| `--occurrence-key KEY` | dedup key for the scheduled occurrence this delivery answers (e.g. `daily-digest:2026-09-28`); REPLACES the 24h title/body guard for this call — no time window, state-scoped (`failed` vs `done`) so a failed occurrence never blocks its own later success; legal with `--failed`/`--force` |
| `--origin-task TASK_ID` | attach this delivery to an existing task's conversation (`vi-<12 hex>`); the first `vi-<12 hex>` id embedded in `--title` counts the same when the flag is absent; `--create`-only, unknown ids warn on stderr and mint a new conversation instead |

Refusals (each `parser.error`, exit 2): `--task`, `--summary` (create takes
`--long`/`--long-file`), `--covered-by` (nothing pre-exists to cover), `--structured`
(deferred to v2). Legality order: attachments copy BEFORE the transaction (missing
file fails side-effect-free), then the dup guard inside it, then the INSERT.

Tenant is RESOLVED, never assumed: `PA_VOICE_INBOX_TENANT` env → `PA_OPERATOR_USER_ID`
env → `~/.pa/secrets.env` `PA_OPERATOR_USER_ID` → `t-<id>` → the single
OPERATOR-role `tenants` row (never a member; a role-less ledger resolves nothing),
then verified against `tenants` — fail loud otherwise (a mistyped override can never
write to the wrong tenant; an unset var on a one-operator install still delivers). A
member worker (`PA_WORKER_TENANT_ROLE=member`) resolves ONLY its own
`PA_VOICE_INBOX_TENANT`, which must have a `tenants` row; anything else is the plain
member refusal (account isolation C32/C33, 2026-11-23). Stale schema: `PRAGMA user_version < 17` fails with the restart
instruction — the server migrates on open.

**Worker provenance.** The `worker_cli`/`worker_model`/`worker_effort` columns
reach a card two ways. Env: `PA_WORKER_CLI`/`PA_WORKER_MODEL`/`PA_WORKER_EFFORT`
stamp at create — the bot's `buildWorkerProvenanceEnv` and `pa run`'s
`buildSkillProvenanceEnv` are the two env writers; `task_telemetry.py` stamps the
same triple on `task.progress` and `task.failed` events, and completion mode stamps
it in `transition_task`'s `sets`, so a task that never emitted progress still
records its worker. Flags: the `--worker-cli`/`--worker-model`/`--worker-effort`
rows in the flag table above carry env-less producers such as a cmd skill's
inner LLM —
`run_brief.py` records its composing CLI in `LAST_LLM_PROVENANCE` and appends the
flags to its `--create` argv.

Precedence is atomic: `--worker-cli` present means ALL THREE values come from the
flags and the env is ignored — a flag-cli + env-model mix can never record.
`--worker-model`/`--worker-effort` without `--worker-cli`, any of the three without
`--create`, and an empty or >128-char value are parse errors. Recorded values must
be verifiable — a caller pin or an operator declaration — so `worker_model` and
`worker_effort` stay NULL rather than mirror a wrapper's own default. The operator
declaration is `binary=model` in `DAILY_MAIL_BRIEF_FALLBACK_CMDS`: the binary part
drives the command, `model` lands in `worker_model`, undeclared means NULL.

A 24h duplicate guard keys on `(skill, request_text)` — success also on
`COALESCE(result_summary,'')`, failure on `state='failed'` — so a re-fired cron run
cannot double-deliver the same card; `--force` records anyway. A skill card never
enters the route queue and never transitions state: it is born terminal.

**Origin attach (unified-routing-brain WP-0A, 2026-09-28).** `--origin-task <vi-id>`
— or the first `vi-<12 hex>` id embedded in `--title` when the flag is absent —
joins the delivery to the origin task's conversation: `conversation_id` becomes the
origin's, `routed_to` becomes the origin's (or `--home-topic` when the origin has
none). An attached delivery backfills the origin conversation's title only when it
has none, and never writes recap or next onto it. The ack gains `"conversation_id"`
plus `"origin": "attached"` (or `"not-found"` with a stderr warn when the id is
unknown). An attached born-done row is a join, never a live claim: it does not
supersede sibling `awaiting_input` tasks in that conversation.

Same-day repeat skill deliveries are accepted as separate cards (operator decision,
2026-09-28): a different body is a new row. `--occurrence-key` dedup applies to
scheduled runs only — callers pass it only when catchup set `PA_SKILL_OCCURRENCE`.
A manual run falls back to the 24 h title+body guard above, which refuses only an
exact duplicate.

**Occurrence-key dedup (unified-routing-brain WP-0G, 2026-09-28).** When
`--occurrence-key` is set, it REPLACES the 24h title/body guard above for that call
(a stronger identity — a caller-composed calendar slot such as an ISO date or ISO
week — never both). No column: the key lives in the `task.received` event's
`payload_json.occurrence_key`, not a `tasks` column (the live schema already claims
v18 for an unrelated column at the time this landed) — the guard is a JOIN query:
`tasks t JOIN events e ON e.task_id = t.task_id AND e.kind = 'task.received'`,
matching `t.source = 'skill' AND t.skill = ? AND t.state = ?` (bound to `'failed'`
under `--failed`, `'done'` otherwise) `AND json_extract(e.payload_json,
'$.occurrence_key') = ?`. No time window — an occurrence key never recurs. A failed
occurrence never blocks its own later success (state-scoped).

`PA_SKILL_OCCURRENCE` (pa core, `pa/src/commands/run.ts`/`catchup.ts`) threads
catchup's own `missedAt` into the dispatch env. A late retry therefore keys its
occurrence on the slot it was DUE for, not the instant it happens to run.

**Home lane.** `--home-topic` homes the conversation to a topic via `routed_to`. A
`route_task.py --continues` reply into a conversation whose ROOT task has
`source='skill'` AND non-NULL `routed_to` must target that same topic — a different
`--topic` fails naming the home lane unless `--reroute` is passed. The check runs on
the open ledger BEFORE any `--create-topic` formation, so a refusal never orphans a
topic; non-skill roots keep the old re-placement behaviour.

A delivery with no home (no --origin-task, no title-embedded task id, no --home-topic) asks the routing brain once through pa route-filing when voice_inbox.filing_placement is shadow or live. live realizes a join (the card joins that conversation; its title is backfilled only when absent) or a place (the card's routed_to is the area). A new-area answer records an area proposal and keeps a new conversation. The ack gains "placement": {"kind","rung"} and, on a join, "conversation_id"; shadow and off leave the ack unchanged.

### Mid-task self-reroute (2026-09-25)

`route_task.py --self-reroute --topic <key>` moves a RUNNING task to another existing topic without
restarting the work. The task must be `running` with a non-NULL `routed_to`; `awaiting_input`
refuses, naming the `task_input.py cancel` way out. The target must resolve in the registry — a
mid-task move never mints (`--create-topic`/`--topic-name` are parse errors). A `running` task with
no topic routes normally instead; `--continues`, `--title` and `--reroute` are parse errors too, and
the move is itself the override.

The move is a CAS UPDATE inside `BEGIN IMMEDIATE`, never `transition_task`: `state` stays `running`
and the `worker_*` identity columns stay untouched. One `task.rerouted` event rides the same
transaction, payload `{from, to, reason, conversation_id}`. The conversation ROOT task's `routed_to`
moves with it when the root is a different row with a non-NULL value. That keeps the skill home-lane
rule matching future intake calls at the new topic; the move itself is that rule's override, and the
home-lane check does not apply to it.

A moved task leaves pa `voice-inbox-fallback`'s `routed_to IS NULL` dead-dispatch retry lane by
design; destination recovery is the ordinary pending-dispatch/orphan-reaper machinery. The hand-off
entry and the same-topic no-op redelivery are contract'd in § Route-queue contract.

**Retry.** `POST /conversations/:id/retry` refuses failed `source='skill'` tasks
(`skill deliverables are not retryable — re-run the skill`): the deliverable is
re-run by re-running the skill, not by retrying its card.

## Turn marker (2026-10-21, annotation-comments WP-B1/B3)

`scripts/task_steer.py turn --task <id> [--task <id> ...] --turn-id <opaque>` writes
one `task.progress` row per live member (`state IN ('routed','running')`) whose newest
turn marker does not already carry this `turn_group`.

Payload:
```json
{"turn_group": "<opaque ≤120 chars>", "turn_tasks": ["<live ids in send order>"]}
```

Summary: `Answered together with your other messages in one reply` (module constant
`TURN_GROUP_SUMMARY` in `src/contracts.ts`, pinned by `test_task_steer.py` TS9 twin).

The marker is NOT a work step — `isSteerMarker` / `isSteerMarkerEvent` treat it as a
marker (never inflates step counts). A re-run with the same `turn_id` writes nothing.

## One completion closes the turn (2026-10-21, annotation-comments WP-B3)

A batched dispatch prompt (two or more ids) ends with `oneTurnContract(ids)` from pa's `lib/steer-compose.ts`. It tells the worker to write ONE answer covering every message and to call `task_complete.py` once on the first id, with `--covers <id>` for every other message the answer addresses (or `--covers-all`) and `--uncovered <id>` for any it does not.

This applies only in the `--task` completion path (not `--create`, not `--replace-routing-receipt`,
not with `--covered-by`), inside the existing transaction after the caller's own
`done` transition. Read the caller's newest `task.progress` event whose payload has a
string `turn_group`. When `turn_tasks` has >=2 ids including the caller, every OTHER id is
classified BEFORE any member write:

- **covered** = declared (`--covers <id>` / `--covers-all`; the close first writes a
  worker-authored `task.progress` marker `{"step": "Answered together with your other messages in one reply", "coverage_declared_by": <caller>}`
  on the member, inside the same transaction - no `turn_group`/system key, so `member_covered` counts it)
  OR the member already carries a worker `task.progress` step newer than its turn marker
  (system rows never count - `SYSTEM_PROGRESS_STEPS`/`SYSTEM_PROGRESS_KEYS`).
- **declared uncovered** = `--uncovered <id>`: left exactly as it is (no event, no transition) for its own answer; it is listed in the caller's `turn_uncovered`. An explicit `--uncovered` beats any coverage.
- A `routed|running` member that is neither covered nor declared uncovered REFUSES the whole close
  (2026-11-09, "it should fail during the reply itself"): `fail()` inside the transaction, so the caller stays
  live and nothing is written (not even the markers). The message names each such id with an
  excerpt of its request and the two exits. A member is NEVER moved to `failed` by the closure any more
  (the old `task.failed {"uncovered": true}` row shape is retired; historic rows are repaired below).
- A covered `routed|running` member: `transition_task(conn, m, 'done', 'task.completed',
  {"answered_in": <caller>, "turn_group": <g>})`. A refused transition (state moved,
  raced) skips that member with one stderr line and never fails the caller's completion.
- `--covers`/`--uncovered` ids must be OTHER members of the batch (else `fail`, exit 1); the same id in both,
  or any of the three flags with `--create`/`--replace-routing-receipt`/`--covered-by`, is a parse error (exit 2).
  On a task with no turn marker the flags are ignored with a stderr note. No payload vocabulary changes:
  `turn_uncovered` now means "members this reply did not close and left as they were".
- `--uncovered-all` (exclusive with the three above): the WORKER-LESS runtime close - e.g. `orchestration-turn-close`
  closing a dead run's turn through `completeVoiceTask({leaveBatchOpen: true})` - closes only `--task`; every other
  member is declared uncovered. Without it a runtime closer could never close a batch anchor (it cannot declare
  coverage) and would retry the refusal forever.

Since 2026-11-02 (fulfillment audit): a member already in state `failed` - its own
dispatch died before the anchor's completion - is closed `done` the same way, through
the `allow_failed_turn_member` conditional edge, and ONLY when the member's own newest
turn marker carries the SAME `turn_group` AND it is covered (declared or natural). A new
`task.completed` event is written; no history is rewritten. A failed member with no coverage
(a real dispatch failure) never blocks the close and stays `failed`. A failed member marked
under a different group, and any failed task outside the marker's `turn_tasks`, is skipped.

**Repair of falsely failed members (2026-11-09).** `task_complete.py --task <done anchor>
--repair-covers <member> [--repair-covers ...] --reason "<why the reply covered it>"` (operator-invoked,
no `--summary`) re-closes members the retired behaviour failed as uncovered. Each member must be
`failed` with its newest `task.failed` carrying `uncovered: true` and the anchor's `turn_group`,
be in the anchor's newest `turn_tasks`, and carry that same group as its own newest marker; the anchor must be
`done`. Any violation refuses the whole call with nothing written. It writes the coverage marker (step =
`Coverage declared after the fact: <reason>`), then `failed -> done` through `allow_failed_turn_member`
with the anchor's answer copied, and moves the ids from `turn_uncovered` to `turn_tasks` on the anchor's
newest `task.completed` payload. A real dispatch failure (no `uncovered: true`) is never repaired this way.

OD-4 (a) copy: `result_summary`, `result_short`, `result_structured`,
`suggested_items` set to the caller's values.

The caller's own `task.completed` payload gains `"turn_tasks": [<ids closed here, send order>]`.

A later completion on a member already closed this way writes nothing: if the task is `done` and its newest
`task.completed` payload has `answered_in`, emit `{"task_id": …, "state": "done",
"answered_in": …, "written": false}` and exit 0.

**Answered while parked (2026-12-01).** A message sent while a turn runs is a follow-up the engine parks ("Send after"). It is never a member of that turn's batch. While it still waits, `--covers <id>` also accepts it: same tenant and conversation as the closing task, `received` or `routed`, no `worker_dispatch_id`, and a `followups` row in `new`, `deciding`, `decided`, `queued` or `redirect_waiting`. The close writes the coverage marker and moves it to `done` through the conditional edge `allow_parked_followup`, with `{"answered_in": <caller>, "covered_while_parked": true}` and the caller's answer copied.

The caller's payload names these ids under `parked_covered`, never under `turn_tasks`; the printed result carries `parked_covered` too. `--covers-all` does not cover them. The follow-up engine then moves the row to the terminal state `covered` (`target_task` is the answering task) and takes the waiting item off the lane record. That happens on its next tick and at the record's settle: `PwaThreadDeps.settleFollowups` runs first in `onDone` and `onFailed`, so the message never becomes a turn of its own.

Rows in `redirecting` or `redirected` are not retired, because a stop is in flight. A task whose newest `task.completed` payload carries `answered_in` is not the conversation's newest message: the reply that answered it stays the newest, and that reply's `--next` is stored.

## Supersede pointers (2026-11-02, fulfillment audit)

Supersede pointers are NOT a tasks column: they live in `task.cancelled` events'
`payload_json` under `superseded_by` / `started_instead_as` / `redirected_by`, each
naming the task that took over. A pointer naming the CANCELLED task itself is repaired
at write time inside the shared `transition_task` (all five python copies): the
self-naming key is dropped and a named `supersede_self_reference_stripped` warning
(names the task id and key) goes to stderr. Repair, not refuse — the cancel itself is
legitimate (the landing's supersede must land); only the pointer is corrupt. Live instance
that motivated this: vi-c41422d7f746 (2026-10-19) was cancelled with
`{superseded_by: <itself>}`, dead-ending every chain-following consumer. Historic rows
are NOT migrated; only new cancels are protected. The TS writers (ledger.ts createTask,
routes.ts) already exclude the self case structurally (their sibling SELECTs filter out
the joining task's own id).

## --segments-file (2026-10-21, annotation-comments WP-A3)

`task_transcribe.py --segments-file PATH` (optional; valid only with `--transcript`;
`parser.error` otherwise). Read + validate BEFORE opening the ledger: a JSON list of
strings, ≤64 items; unreadable/invalid → one stderr warning line and legacy behaviour
(never a failure).

In the write transaction, when segments are present: `caption = prior_text.replace('\r\n', '\n')`; slot line indexes = lines matching `ANN_SLOT_LINE_RE` (`^🎙 your (first|second|...|twelfth|\d+th) recording$`); if their count equals `len(segments)` and > 0: replace the k-th slot line with `'🎙 ' + ' '.join(segments[k].split())` or `'🎙 (nothing audible)'` when blank; `merged_request_text = '\n'.join(lines)`. Otherwise today's merge (`caption + '\n\n' + transcript`) plus a stderr warning `segment count mismatch`. `transcript` column = `--transcript` unchanged.

## WAV `cue ` contract (2026-10-21, annotation-comments WP-A1/A2)

The client writes a RIFF `cue ` chunk after the `data` chunk of the stitched WAV, one
cue point per voice segment (sample offset of each segment start, first = 0).
`annotate-core.js` `encodeWavPcm(samples, sampleRate, cueOffsets)` appends the `cue `
chunk with the standard RIFF layout: `'cue '`, uint32 `4 + 24*N`, uint32 `N`, then per
point i: uint32 `i+1` (dwName), uint32 offset (dwPosition), `'data'`, uint32 0,
uint32 0, uint32 offset (dwSampleOffset); RIFF size at byte 4 = `36 + dataLen + 12 +
24*N`. Without the optional `cueOffsets` arg the bytes are identical to today.

pa's transcription step (`voice-inbox-transcribe.ts`), when the audio is a 16-bit PCM
mono WAV with ≥1 cue point, slices it at the cue offsets, transcribes each slice with
the unchanged provider call, and hands `task_transcribe.py` a JSON array of per-slot
texts via `--segments-file`. No cue chunk → today's path byte-for-byte (mixed-compose
voice, main capture).

## Task attachments (2026-09-13)

`POST /api/v1/tasks` multipart gains strict part naming: `audio` = the
recording, `files` (with filename, repeatable) = attachments, `text` = typed
text; any OTHER file part is a 400 (`unexpected file part "<name>"`). The
file-kind ANSWER handler keeps its own loose first-file-part rule — the
strictness is create-path only. Files-only creates are legal: source `text`,
`request_text` = `ATTACHMENTS_PLACEHOLDER` (`'(attachments)'`, ledger.ts,
beside `VOICE_TRANSCRIBING_PLACEHOLDER`).

Storage: `files/<task_id>/` alongside the audio (same directory is the truth
for what a task carries). Names pass the existing `sanitizeUploadName`, never
match `/^audio\./i` (prefix `file-` when they would), and de-conflict with
`-2`, `-3`, … before the extension. Caps are all pre-row (no task, no event)
and OPT-IN (vi-39ab14f84f14, 2026-09-13): count ≤ `max_task_attachments`
(400), per file ≤ `max_upload_mb` (413), total ≤ `max_attachment_total_mb`
(413), typed `text` ≤ `max_text_chars` (400, JSON and multipart) — each
enforced ONLY when its knob is set; unset/0 = no limit (the default), so
nothing is rejected or trimmed for size by default. Post-row
storage failure is VISIBLE (§1.9): voice → `transcribe_failed`, text →
`failed` + `task.failed` event, and the create response reports that state.

Caps are config: `voice_inbox.max_upload_mb` / `max_task_attachments` /
`max_attachment_total_mb` / `max_text_chars` in `~/.pa/config.yaml`; unset,
null, empty, or 0 all mean NO LIMIT — an explicit positive integer enforces
(the `min_audio_bytes` pattern without its default). `server.ts`'s request
body cap = 1 MB slack + `max_upload_mb` MB + `max_attachment_total_mb` MB
when each is set; when NEITHER upload knob is set the transport cap is
unlimited (Infinity).

Payloads: task detail and conversation detail tasks carry
`attachments: [{name, bytes}]` (excludes `audio.*`/`tmp-*`, name-sorted). The
public share view never carries it. Serving:
`GET /api/v1/tasks/:id/attachments/:name` (Bearer, tenant-scoped) streams a
file ONLY when the name equals an entry of the task's listing — the listing
check IS the traversal guard; anything else is 404 `not found`.

Injection texts carry ONE canonical attachments segment —
`Attachments (<n>): <p1>; <p2>. Open them from disk when the task needs them;
audio or video attachments can be transcribed with transcribe_voice.py. `
(trailing space; `''` when none). It is rendered by `buildAttachmentsSegment`
(src/bridge-writer.ts) and `build_attachments_segment`
(scripts/route_task.py), pinned byte-equal by `src/tests/sync-twins.test.ts`
(shared `ATTACHMENTS_SEGMENT_SUFFIX` literal + golden render) with
golden/dir-listing/overflow tests in `tests/test_worker_scripts.py`. The
segment sits in the `{attachments}` slot of `TARGET_INJECTION_TEMPLATE` /
`EXPECTED_TARGET_TEXT` (after `{request_text}. `, before the surface
sentence). The slot's value is threaded through
`buildTargetInjectionTextWithBriefing` (API reroute) and counts into the
briefing budget base in both languages. route_task.py lists the task's files
dir (excluding `audio.*`/`tmp-*`, name-sorted), capped at 10 paths with a
trailing `… and <k> more in <dir>` display element (defensive only).

Worker-side attaches (AI-244, 2026-09-14): two scripts write straight into
`files/<task_id>/` — the dir listing IS the registration, no API call and no
ledger column. `task_blocker_ask.py --screenshot` stores `blocker-<name>`;
`task_complete.py --attach <path>` (repeatable) stores `result-<name>`. Both
apply the backend's copy semantics verbatim: `sanitizeUploadName` basename, a
distinguishing prefix so the stored name can never match the excluded
`^audio\.`/`^tmp-` patterns, `-2`/`-3` de-conflict before the extension, and
`tmp-*` staging-then-rename so a partial copy never registers. A missing
`--attach` path fails side-effect-free (all paths checked before the first
copy); a ledger-stage refusal keeps the copies as evidence and a corrected
re-run de-conflicts. When `--attach` lands, the `task.completed` event's
`payload_json` carries `"attachments": [<stored names>]` — an optional key,
omitted entirely when there are none; the script's JSON ack adds
`attachments` + `attachment_paths` under the same rule.

**Voice with caption (2026-10-17).** A `text` part riding WITH the `audio` part of one
create is the operator's caption for that recording, never a discarded field. The create
stores the caption as `request_text`; only an absent or blank text part falls back to
`VOICE_TRANSCRIBING_PLACEHOLDER`. `task_transcribe.py` then appends the spoken words after
the caption on a blank line, and `tasks.transcript` stays the immutable raw ASR. A
voice-only task — placeholder or empty `request_text` — still becomes the transcript
alone. The placeholder is a twin pair: `VOICE_PLACEHOLDER` in `task_transcribe.py`
equals `VOICE_TRANSCRIBING_PLACEHOLDER` in `src/ledger.ts`, pinned by
`src/tests/sync-twins.test.ts`.

## Transcribe failure classes — the `task.failed` `code` field (AI-223, AI-239)

`task_transcribe.py --fail --reason <r> [--code <c>]` appends an optional
machine-readable `code` LAST in the `task.failed` payload; the reason text is
unchanged either way. Two code values are defined:

- `too_short` — audio-unusable (sub-floor/empty/near-silence artefact).
  Terminal `transcribe_failed`. It contributes no thread status, so a thread
  holding only it is hidden from the Recent list, and Retry
  and Cancel skip it; the list row still carries the `too_short` flag
  (`isTooShortFailure` — newest `task.failed` event on a `transcribe_failed` row
  carrying `code: 'too_short'`).
- `infra` — transcription INFRASTRUCTURE failure (envelope `error_code`
  `no-engine`/`cloud-auth`/`ffmpeg-missing`/`other`, including an exec timeout), the
  2026-09-13 stranding class where good audio sits on disk. TWO shapes share the code:
  a `task.failed` event with `code: 'infra'` on a task STILL in `transcribing` is a
  NON-TERMINAL attempt marker — written only by the shared transcription action
  (`pa/src/lib/voice-inbox-transcribe.ts`, called by the vi channel-engine tick's
  transcribe drain and the pa `voice-inbox-fallback` job) and the create path's
  queue-write-failure catch,
  via the ledger's own `appendEvent`, never a hand-built write. It changes no state. It
  paces the next attempt: 2 min after the first marker, 5 min after the second, 10 min
  after the third or later, measured from the newest marker's `ts`.

  It counts toward the
  retry bound (`PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_ATTEMPTS`, default 4; plus, with
  at least one recorded marker, the `PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_WINDOW_MS`
  age bound — default 45 min by `created_at`; a never-attempted over-age task still gets
  its first real try, while an over-age attempt the marker channel cannot record
  terminates directly). The bound is checked before the pacing, so a give-up is never
  delayed. Past the bound the task goes terminal `transcribe_failed` with
  `code: 'infra'` on the terminal event — visible in the list/triage count and paged to
  pa-alerts. Workers never transcribe and never run `task_transcribe.py`.
- absent — generic terminal failure (unchanged; surfaces).

A `task.failed` event on a non-terminal task is therefore legal and expected;
readers must key "is it dead" off `tasks.state`, never off event presence.

## Voice transcription and the cleaned request (2026-09-16)

The API server stores the recording and creates the task in `transcribing`; it never
transcribes. The vi server's channel-engine tick owns the drain (2026-11-14 surviving-owner
contract, telegram-elimination SPEC correction 1) through ONE implementation shared with the
pa fallback job — the bot's former per-poll kick was a redundant second driver, retired
with the bot.

**Where it runs.** `pa/src/lib/voice-inbox-transcribe-drain.ts`
(`createVoiceInboxTranscribeDrain().kick()`) is created by the vi server's channel engine
and kicked synchronously, never awaited: once per engine sweep tick (an unconditional 5 s
interval) and again — with `bypassScanThrottle` — on every fresh tick a route-queue append
schedules (pin: DK1, `src/tests/channel-engine-fresh-kick.test.ts`). Both the task arm and
the dictation arm ride the same `kick`. A kick scans the ledger at most once per 5 s for
`transcribing` tasks with no `worker_resource`, oldest first, and starts at most 3
concurrent attempts, fire-and-forget. The pa `voice-inbox-fallback` job is the backstop;
with the engine off (`PA_VOICE_INBOX_ENGINE=0` or `channels.pwa.enabled: false`) it is the
ONLY transcription driver.

Every attempt calls `transcribeVoiceInboxTask`
(`pa/src/lib/voice-inbox-transcribe.ts`). The pa `voice-inbox-fallback` job calls the same
function for `transcribing` tasks older than 2 min, as a backstop. That job runs on the pa
catchup maintenance lane, which can stall silently, so nothing in this contract depends on
it for correctness.

**Claim.** Every attempt, from either caller, first takes the blackboard lock
`voice-inbox-transcribe:<task_id>` (agent `voice-inbox-transcribe`, try-once, a fresh
contextId per attempt) and releases it when the attempt ends. A busy claim skips the task;
the drain retries it 30 s later.

A dead holder's claim is evicted at once, and a hung live
holder's claim expires after the blackboard's stale window plus grace. After taking the
claim, the attempt re-reads the task and does nothing unless it is still `transcribing`.
The ledger transition table, enforced again by `task_transcribe.py`, is the final guard:
a second write-back is refused.

**Bounds.** The drain kills the `transcribe_voice.py` exec — its whole process tree, by
the PID it spawned — after `PA_VOICE_INBOX_TRANSCRIBE_DRAIN_TIMEOUT_MS` (default 300 000 ms);
the fallback allows 600 000 ms. `task_transcribe.py` calls are killed the same way after
30 s. A timeout is an infra failure (`error_code: other`). A drain attempt still unsettled
at the exec timeout plus 120 s frees its slot regardless, and its task becomes eligible
again after its retry backoff.

**The route-entry hold.** The bot's route drain looks up the task state of every plain
route line (no `kind`). A line whose task is still `transcribing` is held — neither
injected nor consumed — and injects on the first drain after the task leaves
`transcribing`.

A line whose task is `transcribe_failed` is consumed without injection.
An unknown task, or an absent or unreadable ledger,
injects as before. The route gate therefore places a voice task only after the
transcript exists.

**Cleaned request.** `tasks.transcript` holds the raw transcript and is never rewritten
after `task_transcribe.py --transcript` writes it. That write also sets `request_text` to
the same text. `task_request.py clean --task <id> --text "<cleaned request>"` rewrites
`request_text` only; since unified routing brain phase E no pipeline step calls it (the
LLM routing turn that did is retired). `clean` refuses unless the task is a `voice` task in
`received` with a non-empty transcript; it refuses a blank value and a value longer than
twice the transcript plus 200 characters.

It writes no event, bumps `updated_at`, and
writes nothing when the value equals the current `request_text`. Cleanup, never
authorship: drop disfluencies, fix mis-hearings, resolve pronouns against the
conversation; never add intent, answer, or change scope. The step is best-effort — a
refused or skipped `clean` leaves the raw text, and routing proceeds either way. Every
downstream reader of `request_text` (the target injection text, conversation briefings,
open-conversation snippets, the share view) sees the cleaned text.

**Display and search.** The PWA renders `request_text` as the operator's turn. When it
differs from `transcript` on a voice task, the raw words sit behind a "Your exact words"
disclosure. The rewrite reaches the PWA through the WS `changed` nudge and the degraded
poll, and both render signatures include `request_text`. Search (`GET /conversations?q=`)
matches `tasks.transcript` as well as `tasks.request_text`.

## Live updates (WebSocket — ws-push cutover 2026-11-05; SSE deleted)

`GET /api/v1/ws` (Upgrade: websocket) — auth via `?token=<session JWT>` (the one
query-token exception to "Auth is `Authorization: Bearer` on everything except
`/health`, `/pair/exchange`, `/share/:token`, `/auth/callback` and the ingest-token
routes"). A browser socket client cannot set headers, so the query-string token is
the accepted mechanism. `/frames/raw` takes no session at all — it refuses any
request naming `token` (§ Raw-html frames). Two named events, both a bare ping with no payload — the
client always re-fetches via its existing tenant-scoped GETs rather than trusting an
inline payload:

- `{"event":"changed"}` — ledger data moved (a task/conversation/event row
  changed). Detection: `src/event-stream.ts`'s `startChangeWatcher`, `PRAGMA data_version`
  polling on a dedicated connection, 1 s interval.
- `{"event":"reload"}` — the PWA shell itself changed on disk. Detection:
  `startShellWatcher`, `public/sw.js` mtime polling, 5 s interval.

Client→server: only the text `ping`; the server answers text `pong` (liveness) —
no server-initiated heartbeat. While the socket is connected the client runs NO
poll interval; `POLL_MS 30000` is the degraded-mode backstop for a dead or
reconnecting socket (and the only polling that replaces the retired 4 s
interval). Reconnect backoff: 1 s → 2 s → 5 s → 10 s → 30 s cap.

`?shell=<version>` (optional query param, vi-7790f35108f8): the connecting client
declares the `SHELL_VERSION` its page runs (`public/app.js`; equals `sw.js`'s
`SHELL_CACHE` version, pinned by `src/tests/sync-twins.test.ts`). When it differs from
the on-disk `SHELL_CACHE` — or is absent, meaning a shell older than the handshake —
the server sends one `{"event":"reload"}` frame immediately after the upgrade
completes, once per (session token hash, on-disk version). The mtime-watch broadcast
only reaches clients connected at the moment `sw.js` changed. A page booted later
from a stale service-worker cache would otherwise run old code indefinitely and
render newly shipped input-request kinds as the unsupported-type card. An
unreadable `sw.js` declares no version and never nudges.

`GET /api/v1/nudge-token` — loopback-only by design (the server binds 127.0.0.1):
unauthenticated JSON `{ok, n, shell}` where `n` is the event hub's monotonic
broadcast counter and `shell` is the on-disk `SHELL_CACHE` version. The home
relay poller polls it every 3 s to detect changes; it carries no data, only the
counter + a public version string.

**Relay worker endpoints** (same worker, same `Mailbox` DO class — `relay/worker.js`):

| request | response |
|---|---|
| `GET /api/v1/ws` (Upgrade) | `101` hibernating WebSocket into the `Mailbox` DO — path parity with the home server so the client URL algorithm has zero origin special-casing. Edge does NOT verify the bearer (park catch-all threat model: the app's bearer gates every data fetch; a nudge frame carries no data). Soft cap: 32 concurrent sockets per DO → `429` beyond. |
| `POST /publish` `{"event":"changed"|"reload"}` with `x-relay-secret` | `200 {"ok":true,"clients":<n>}` — fans the frame to `ctx.getWebSockets()`; unknown event `400`; bad secret `401`. **Zero `ctx.storage` writes on this path.** |
| socket `ping` | `pong` answered by `ctx.setWebSocketAutoResponse` — hibernated sockets reply WITHOUT waking the DO. |

Nudge chain (relay path): ledger write → server change-watcher (≤1 s) bumps the
hub → `nudgeSeq` increments → poller `nudge-token` poll (3 s, localhost) → 1500 ms
debounce (`reload` outranks `changed` in a window) → `POST /publish` → DO fans to
sockets. End-to-end ≤10 s.

## Raw-html frames — `/frames/raw` and frame tickets (2026-11-23)

A `:::raw-html` answer block renders in a sandboxed iframe whose address is
`/frames/raw?d=<base64url document>&ft=<frame ticket>`. The route takes no
session. The address and the document carry nothing secret: a frame's own
script can read its address, and a content-security policy blocks subresource
loads only, not a document sending data out.

Verdicts, evaluated in this order (`decideRawFrame`, pure):

| # | Condition | Status |
|---|---|---|
| 1 | method is not `GET` | 405 |
| 2 | the query names `token` (any value, empty included) | 401 |
| 3 | `Sec-Fetch-Dest` is present and is not `iframe` | 403 |
| 4 | `d` is missing or not valid base64url / over budget | 400 / 413 |
| 5 | `ft` is missing, malformed, expired, or not minted for this exact `d` | 401 |
| 6 | otherwise | 200, the decoded document verbatim |

Every non-200 outcome returns the same fixed notice document, never JSON:
`This custom view will appear after the app refreshes.` A 200 carries
`content-security-policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; sandbox allow-scripts; frame-ancestors 'self'`,
`x-content-type-options: nosniff`, `referrer-policy: no-referrer` and
`cache-control: no-store`. A refusal carries `default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'self'`
with the same other three headers. The response sandboxes itself, so opening
the address as a top-level page gains no origin privileges.

`POST /api/v1/frames/tickets` (below the session gate, Bearer like every API
route, open to every tenant role and to relay-stamped requests) mints tickets.

| Request | Response |
|---|---|
| `{"frames": ["<d1>", "<d2>", …]}`, each item the exact `d` the shell will send | `200 {"ok":true,"ttl_s":120,"tickets":["ft1~…", "", …]}` aligned to request order; an item that is not a string or fails `d` validation gets `""` |
| body not JSON | `400 {"ok":false,"error":"invalid json"}` |
| `frames` missing, not an array, or empty | `400 {"ok":false,"error":"frames must be a non-empty list"}` |
| more than 16 items | `400 {"ok":false,"error":"too many frames"}` |
| method is not POST | `405 {"ok":false,"error":"method not allowed"}` |
| any other `/api/v1/frames/*` path | `404 {"ok":false,"error":"not found"}` |
| no or invalid Bearer (a ticket included) | the router's `401 {"ok":false,"error":"unauthorized"}` |

Ticket rules. A ticket is opaque to clients. Its lifetime is owned by the
server and returned as `ttl_s` (about two minutes). It is bound to the exact
`d` and to a keyed tenant tag, never the tenant id itself.

The signing key is derived one-way from the session secret, so the session key
never signs a ticket. A replay inside the lifetime is accepted, and the server keeps no
ticket state. A ticket is never a Bearer and a session is never a ticket.

Client rules. The frame node mounts at once with no `src` and no `srcdoc`, and
the ticket fills `src` exactly once. All tickets for one render pass ride one
POST, at most 16 per request. The client caches tickets by `d` in memory only
and reuses one only during the first half of `ttl_s`. With no ticket (mint
failed, offline, older server) the frame is replaced by the inert static copy
behind the notice `This custom view could not load live, so it is shown as a
static copy.` The session token never appears in a frame address.

## pairing-codes.json shape

Bare JSON array of `{code, telegram_user_id, telegram_chat_id, first_name, created_at,
expires_at}` — the raw 8-char code sits in the file (the operator types it); only its
sha256 lands in the ledger's `pairing_codes` row on consume. Every writer rides the ONE
locked shared lib `pa/src/lib/pairing-codes.ts` (`appendPairingCode` /
`removePairingCode` under `<file>.lock`, strict-parse inside the lock — channel wave W5):
the bot's `/pair` handler, `pa pair` and `POST /api/v1/pair` mint through it, and
`exchangePairingCode`'s consume removes through it. `telegram_user_id` stores the
operator PRINCIPAL (`PA_OPERATOR_USER_ID`, any stable id — the `t-<id>` tenant derivation
is string-agnostic); `telegram_chat_id` is `0` on telegram-less installs (the consumer
checks only code validity + expiry). `scripts/mint_pairing.mjs` delegates to the same lib
via `pa/dist`.

## POST /api/v1/pair — telegram-free pairing mint (channel wave W5, 2026-09-27)

Unauthenticated mint for the PWA on this box — registered ABOVE the session gate (like
`/live/*`; pairing creates the very first session, so it cannot demand one). Gated on
ALL of, per request:

| Gate | Miss answer |
|---|---|
| Loopback remote (`127.0.0.1`/`::1`/`::ffff:127.0.0.1`) | `404 {"ok":false,"error":"not found"}` |
| Loopback `Host` literal (DNS-rebinding guard) | `404 not found` |
| `pairGateFn` truthy — prod: `pairGateOpen(config)` (`src/pair-gate.ts`): false whenever `ssoAllowlist` is non-empty, because the loopback gates do not hold behind the relay poller or `tailscale serve` | `404 not found` |
| `pairMintHits` sliding window — 5 POSTs/min/IP | `429 {"ok":false,"error":"rate limited"}` |

Every gate miss answers the EXACT 404 fall-through body — indistinguishable from an
unmounted route, so the endpoint is never observable on an SSO-configured deployment
(which onboards via Google or the on-box `pa pair` CLI; a fresh install without SSO
also has `pa pair`). Registration is unconditional; the gate decides per request, but
`config` loads once at startup, so a config edit needs a server restart.
Body: none required. Success: `200 {"ok":true,"code":"<8-char>","expires_at":"<ISO>"}`
minted via `mintPairFn` (prod: the shared pairing lib — `resolveOperatorPrincipal()` +
`appendPairingCode` with `telegram_chat_id: 0`); a null/throwing mint ⇒
`503 {"ok":false,"error":"pairing unavailable"}` so a broken mint backend is
distinguishable from a disabled gate.

## Session auth (JWT, 2026-09-22)

Paired-device session tokens are HS256 JWTs minted at `/pair/exchange`
(`identity.ts` → `src/jwt.ts`, zero-dep). Header `{alg:'HS256',typ:'JWT'}`;
claims `iss='voice-inbox'`, `sub=<tenant_id>`, `iat`, `exp` (iat +
`session_ttl_hours`, verified with 60 s leeway), `jti` (audit-only, never
consulted).

`authenticateSession` verifies every Bearer as JWT — signature + claims, then
`SELECT tenants` on `sub`; it never reads or writes `sessions`. A token
failing verification is a 401 even when a matching audit row exists — the hash
lookup would authenticate any minted JWT under a rotated secret and silently
defeat the kill-switch. The legacy opaque path was retired 2026-09-26 after
all pre-JWT rows expired.

The `sessions` table is mint-time audit storage: `createSession` INSERTs
`token_hash = sha256(jwt)` and nothing reads it on the auth path.
`last_seen_at` is stamped at mint and never updated afterward.

Secret: get-or-create `~/.pa/voice-inbox/jwt-secret` (`randomBytes(32)`
base64url, mode 0600); `VOICE_INBOX_JWT_SECRET` overrides it. Rotation =
delete the file and restart — every session is invalidated and devices
re-pair. A set `VOICE_INBOX_JWT_SECRET` must be changed instead of the file; the
secret is cached per process, so any rotation takes effect on restart. There is no per-device sign-out: a leaked token is valid until
`exp` (≤ `session_ttl_hours`, default 168 h); the audit row's `token_hash` is
the hook a future revocation check would use.

## Google SSO login (telegram-elimination WP-01, 2026-11-14)

Browser sign-in beside the pairing flow, gated on the `voice_inbox.sso`
config block (fields + secrets: `docs/voice-inbox-config.md`). When the block
is absent the ONLY traces are the unmounted endpoint's cloaked 404 and the
unused schema columns — zero upgrade change.

- `GET /api/v1/auth/sso/google/start` — pre-auth, NOT loopback-gated (remote
  and relay sign-ins are the point), 5/min/IP. Answers the exact 404
  fall-through body while unconfigured. The Host header must exactly match
  one configured `redirect_origins` authority (403 `origin not allowed`
  otherwise); the match builds `redirect_uri = <origin>/api/v1/auth/callback`.
  Mints the authorize URL (PKCE S256, `prompt=select_account`) and a broker
  row: `request_id: 'sso-<12hex>'`, `kind:'login'`, `shape:'login'`,
  `provider:'google-login'`, `task_id:''`, `tenant_id:''`, 30-minute expiry.
- `GET /api/v1/auth/callback` login branch (`src/sso-login.ts`, injected
  deps): token exchange → id_token CLAIM validation only (aud == client id;
  iss exactly Google's two spellings; exp/iat time-sane; email present and
  `email_verified` true) → case-insensitive allowlist match (an empty or
  absent allowlist refuses EVERY login — fail closed) → `resolveSsoTenant` →
  `createSession` → a same-origin HTML page storing `vi.session_token` +
  `vi.tenant_id` in localStorage then redirecting to `/`. NO RS256 local
  verify — the token arrived over a direct TLS exchange this server made.
  Every refusal marks the row `cancelled` and answers `AUTH_PAGE_FAIL`.
- The row shape: `kind:'login'` rows NEVER write a token file, marker file,
  or `answer_pointer`, and never fire `answerFn` — no worker waits on a
  sign-in and the ledger must never see Google tokens.
- Tenancy (schema v25, additive — `google_sub` NULLable under the partial
  UNIQUE index `tenants_google_sub`, `google_email` NULLable, `role`
  NOT NULL DEFAULT 'operator'): `resolveSsoTenant` (one BEGIN IMMEDIATE
  transaction) matches by `google_sub` first (refreshing the email). Arm
  (b) — continuity for a pre-SSO install: while no operator tenant is bound
  to a Google identity, an operator sign-in adopts the OLDEST operator
  tenant with no `google_sub`. Once any operator identity is bound, arm (b)
  never fires; an unbound operator row is then inert (see `pa health` §
  operator tenants). Anyone else mints `t-<1e12 + sha256(sub) mod 1e12>`
  with `telegram_user_id` = that integer (frozen vocabulary — synthetic ids
  satisfy it), `telegram_chat_id = 0`, and the allowlist row's role. The
  UNIQUE index is the concurrent-mint backstop.
- Operator-surface gate: a member-role tenant gets `403 {"ok":false,
  "error":"operator role required"}` on Settings→Models PATCH,
  Settings→Passwords (all methods), Settings→TOTP, and `POST /api/v1/commands`.
  Read paths stay tenant-scoped as before; `authenticateSession` is untouched
  (the role rides the tenant row it already returns).

## Conversation briefing (2026-09-10)

Amended (t-3, 2026-09-18): the per-turn dump described below was replaced with a
single runnable ledger-lookup reference line. See "Rendered format" and "Selection
rule" below for the current behavior.

The target-topic worker (`buildTargetInjectionText`) carries a bounded prose recap of the
conversation's prior turns. This lets a bare follow-up like "make it shorter" get answered without the
worker asking what "it" refers to. `answer-resume.ts`'s steer text carries no briefing:
it resumes a worker that is mid-task and already holds the conversation in its live
context, so its whole point is a pointer to one answer, not a recap.

Attachment listing (`task_attachment_paths` / `taskAttachmentPaths`) excludes the system-written `transcribe-attempts.jsonl` diagnostic so the injection-text budget leaves room for the briefing (2026-10-14).

### Constants

Declared once per language: `src/conversation-briefing.ts` (the golden implementation)
and `scripts/route_task.py`, after the `# END SHARED LEDGER HELPER` marker — the
five-copy shared block itself is untouched.

| Name | Value | Meaning |
|---|---|---|
| `CONVERSATION_BRIEFING_MAX` | `1200` | Hard cap on the whole briefing string. |
| `CONVERSATION_BRIEFING_MIN` | `200` | Below this budget no briefing is built at all. |
| `CONVERSATION_BRIEFING_FIELD_MAX` | `400` | Per-field clamp for a request or an answer. |
| `ROUTE_TEXT_MAX` | `8000` | Whole-injection-text ceiling for a plain route entry — a worker prompt via the route queue, never a Telegram message; decoupled from `STEER_MESSAGE_LIMIT` by the 2026-11-04 route-clamp incident (vi-7a1b2c3d4e5f). Only steer entries stay Telegram-bound, via `STEER_ROUTE_TEXT_MAX` = `STEER_MESSAGE_LIMIT - 200` = `3800`. Python reads `PA_ROUTE_TEXT_MAX` (default 8000); the TS twin `conversation-briefing.ts` pins 8000. |
| `STEER_MESSAGE_LIMIT` | `4000` | Hand-copy of the bot's `STEER_MESSAGE_MAX`, pinned by a test that reads `voice-inbox-steer.ts` at run time. |
| `BRIEFING_TRIM_MARKER` | `" [trimmed]"` | Appended to a clamped field. |

### Rendered format

Every line is `\n`-terminated, so a non-empty briefing always ends with `\n`. An empty
briefing is the empty string `''` — never a stub, never whitespace.

```
Conversation so far ({conversation_id}): {N} earlier turn(s), oldest first.
Title: {title}
Where it stands: {recap}
Next: {next_action}
Full turn-by-turn record: sqlite3 "{ledger_path}" "SELECT created_at, request_text, result_summary FROM tasks WHERE conversation_id = '{conversation_id}' ORDER BY created_at ASC".
End of the conversation record. Do not restate what is already recorded above — state only what is new or changed.
```

Line 1 is always present, and `{N}` is the TOTAL number of prior turns. `Title:` /
`Where it stands:` / `Next:` are each omitted when the `conversation_meta` value is NULL
or empty after trimming. The lookup line is a single unconditional line: rather than
inlining every prior turn's `request_text`/`result_summary`, it hands the worker a
runnable `sqlite3` command against the ledger — workers already run direct `sqlite3`
queries against this exact ledger file in production, so this is a proven retrieval path,
not a dead-end bare id. `{ledger_path}` renders forward-slashed. No line ever carries the
literal `[Voice task ` or `[Voice inbox task ` shape: the field renderer rewrites it to
`(voice task ` / `(voice inbox task ` before clamping, so a briefing can never inject a
spurious id into `taskIdsInText`'s scan.

Field rendering, identical in both languages: collapse every whitespace run to one
space, trim, then clamp at `CONVERSATION_BRIEFING_FIELD_MAX` characters with
`BRIEFING_TRIM_MARKER` appended when the trimmed result is still longer.

### Selection rule

Prior turns are every task of the conversation except the one being written now, read in
`listConversationTasks`'s order (`created_at` ascending, then `task_id` ascending), for
the COUNT only (`{N}` in line 1) — there is no more turn content to select or drop. A
conversation with no prior turns yields `''`. Otherwise the header (line 1 plus any
present Title/Where it stands/Next lines), the lookup line, and the footer (`End of the
conversation record. Do not restate what is already recorded above — state only what is new or changed.`)
are assembled.

If the assembled result exceeds the caller's `maxChars`, optional metadata
fields (`Where it stands:`, `Next:`, `Title:`) are progressively dropped longest-first
(tie-break order: recap > next > title) and re-checked until the briefing fits in `maxChars`.
Surviving optional fields retain canonical order. If even the minimal briefing (line 1 + lookup line + footer)
exceeds `maxChars`, the function returns `''` (the terminating guard — never overflow `maxChars`).

### Budget formula

Both languages compute the per-call budget by rendering the injection text once with an
empty briefing, then filling in the real one:

```
base       = render(briefing = '')
budget     = min(CONVERSATION_BRIEFING_MAX, ROUTE_TEXT_MAX - len(base))
briefing   = budget >= CONVERSATION_BRIEFING_MIN ? build(..., max_chars = budget) : ''
final_text = render(briefing)
```

This two-pass shape is unchanged. The briefing it now guards is fixed-ish size
(head + one lookup line + foot) rather than a variable turn-fill, so in practice the
`budget >= CONVERSATION_BRIEFING_MIN` gate is what decides whether a briefing is built at
all — the built briefing itself rarely comes close to `CONVERSATION_BRIEFING_MAX`.

### Which text carries what

| Text | Carries | Cap | Cross-language pin |
|---|---|---|---|
| `buildTargetInjectionText` (worker that does the work) | the full briefing | `CONVERSATION_BRIEFING_MAX`, then the budget formula | YES — `sync-twins.test.ts` and `test_worker_scripts.py`'s `EXPECTED_TARGET_TEXT`/`GOLDEN_BRIEFING` |
| `answer-resume.ts`'s steer text | nothing — deliberately unchanged | — | none |

### Two rules a future editor will otherwise break

The briefing slot is a `${}` interpolation INSIDE the pinned backtick literal in
`buildTargetInjectionText`, never a `+`-joined segment placed outside it.
`sync-twins.test.ts` extracts shared text by walking backtick and `${}` tokens with a
regex, so a bare `briefingSegment(x) +` next to a template literal matches neither
alternative and is silently skipped — the two languages could then diverge with a green
pin. The test's interpolation map must list every interpolation used inside the pinned
backtick; an unlisted one throws. Concretely, before `briefing` was added to the map the
test threw `unknown interpolation in buildTargetInjectionText: "briefing" — extend the
sync-twins interpolation map` — proof the parser actually walks the construct rather than
passing by coincidence.

The pinned literals carry no backslash escapes. The Python side unescapes with
`.replace(/\\(.)/g, '$1')`, turning a literal `\n` into the letter `n`; the TypeScript
side unescapes only `` \` ``, `\$` and `\\`, so a real newline inside a backtick stays a
newline. A `\n` written into the pinned text would make the two languages compare the
letter `n` against a real newline forever. The briefing's own newlines live in the
runtime value the interpolation substitutes, never in the pinned literal itself.

## Live screencast (AI-246, 2026-09-14)

A worker can stream the headed Chrome it is driving to the voice-inbox PWA as live
JPEG frames, so the operator can watch a page the worker is on (payment, login,
OTP). Expanded to fullscreen, the live pane is also a remote control (v2): the
operator's taps, typing, scrolls, and navigation flow back into the same page
through the input routes below. Outside fullscreen the pane stays watch-only.

**The frame store is in-memory only** (`src/screencast-store.ts`): a
`Map<taskId, {buf, ts, width, height}>` holding only the NEWEST frame per task —
`putFrame` replaces, never appends, and rejects frames over
`screencast_max_frame_bytes` (default 512 KiB). Entries TTL-evict on read and via
a 10 s sweeper (`screencast_frame_ttl_seconds`, default 30). The live stream itself
NEVER lands on disk — the ONLY disk copies are WP-5's deliberate step snapshots
(`files/<task_id>/snaps/`, § Step snapshots below), written by a separate watcher
at ask/answer/step boundaries; the ingest→pull cycle still writes nothing, and a
test asserts no file appears under `files/<task_id>/` from it.

**Two tokens, two sides of the wire.** The ingest side authenticates with the
shared ingest token, the pull side with the operator's paired-device session
token — they are different credentials on purpose, because the worker carries no
paired-device token:

| Route | Auth | Behavior |
|---|---|---|
| `POST /api/v1/live/:taskId/frame` | `Authorization: Bearer` == `screencast_ingest_token` (constant-time compare; NOT a session — mounted above `authenticateSession`; task existence checked cross-tenant by id — the token is the authority) | 503 disabled → 401 → 404 → 413 over cap → 200 `{ok:true}` |
| `GET /api/v1/live/:taskId/frame` | paired-device Bearer, tenant-scoped | 401 → 404 → 204 no/stale frame → 200 `image/jpeg` (`no-store`) |
| `GET /api/v1/live/:taskId` | paired-device Bearer, tenant-scoped | `{ok:true, live, ts, width, height, operator_input_at?}` — `operator_input_at` is a ms epoch present only after the operator's first accepted input command on that task (omitted while none exists) |
| `DELETE /api/v1/live/:taskId` | ingest token | `clear`; 200 `{ok:true}` (idempotent — unknown task still 200), 503 disabled |
| `POST /api/v1/live/:taskId/input` | paired-device Bearer, tenant-scoped (the operator's enqueue — the ingest token is refused here) | 503 disabled → 401 → 404 → 400 bad shape → 413 rate-limit → 200 `{ok:true, seq}` |
| `GET /api/v1/live/:taskId/input?since=<seq>&wait_ms=<ms>` | `Authorization: Bearer` == `screencast_ingest_token` (the bridge's long-poll — a paired-device token is refused here; task existence checked cross-tenant by id) | 503 disabled → 401 → 404 → 400 bad `since`/`wait_ms` → 200 `{ok:true, cmds, maxSeq}` as soon as a command with seq>`since` exists, else 204 after ≤25 s (`wait_ms` only shortens; `since` defaults to 0) |

The single source of the ingest token is `~/.pa/config.yaml`
`voice_inbox.screencast_ingest_token` (env override
`VOICE_INBOX_SCREENCAST_INGEST_TOKEN`); PA reads the same key and injects it into
the worker env as `PA_SCREENCAST_INGEST_TOKEN`. When unset the ingest and DELETE
routes answer 503 and `live` is always false.

**The producer is the worker, not PA** — it spawns the bridge in the background
when the operator should watch, exactly like `task_blocker_ask.py`:

```
node <repo>/projects/voice-inbox/scripts/screencast_bridge.mjs --task <task_id>
```

The bridge reads `PA_BROWSER_CDP_PORT`, `VOICE_INBOX_PORT` and
`PA_SCREENCAST_INGEST_TOKEN` from env (all injected by PA for browser-session
dispatches; the token is required — absent, it fails fast). It picks the first
`type:"page"` CDP target, runs `Page.startScreencast` (jpeg), acks every frame,
throttles by dropping, and POSTs each frame to the ingest route. Stop = kill the
process: on SIGINT/SIGTERM it sends `Page.stopScreencast` and best-effort
`DELETE`s the live entry before exiting.

**Operator input (v2) is fullscreen-gated.** The PWA captures input only while
the live pane is fullscreen (Fullscreen API, with a CSS `position:fixed`
fallback where the API is unavailable or denied) — outside fullscreen the pane
is watch-only and sends nothing, the v1 behavior. `POST .../input` carries ONE
JSON command per call: `tap`, `doubletap`, `longpress`, `scroll`, `pinch`,
`type`, `key`, `navigate`, `back`, `forward`, `reload`. **`pinch` and
`doubletap` remain in the contract (bridge and server still accept them) but
the default PWA gesture map no longer emits them (v3, 2026-09-15): two-finger
and double-tap gestures drive LOCAL view-zoom/pan on the frame image — the
remote page is never scaled.**

Coordinates are PAGE pixels (`0..pageWidth`/`0..pageHeight`, a generous
4096×4096 bound when the live dims are unknown); `navigate` `url` allows
http/https/data only. Field bounds: `text` ≤ `screencast_input_max_text`
(4096), `url` ≤ `screencast_input_max_url` (2048), `durationMs` 1..60000,
`key`/`code` ≤64 chars, `modifiers` ≤8 strings. A per-task sliding-second
budget (`screencast_input_rate_per_sec`, 20) is the 413.

**The input queue is in-memory only** (`src/screencast-input-store.ts`): a
bounded per-task queue (`screencast_input_max_queue`, 64) with per-task
monotonic `seq` that survives drains and clears. Overflow drops the OLDEST
queued command — enqueue never fails for fullness; commands are consumed by the
bridge's drain, not aged out (no TTL — the cap is the only bound a dead bridge
needs). Commands NEVER touch `files/<task_id>/` or any other disk surface — the
same never-on-disk invariant the frame store carries, with the same failable
test. The bridge long-polls `GET .../input?since=` and injects each command into
the page over its existing CDP WebSocket (`Input.*`/`Page.*`/`Runtime.*`); a
server without the input routes answers 404/503 and the bridge quietly runs
screencast-only. `screencast_input_enabled` (default true) gates both input
routes, and the auth split is deliberate — a paired-device token cannot drain
input and the ingest token cannot enqueue it.

**`taskDetail` gains `live: <bool>`** — `screencastStore.has(task_id)`, a
routes-derived field (no ledger column; on `taskDetail` only, not on
conversationDetail's embedded tasks). The PWA polls `GET .../frame` at ~5 fps
while the live pane is visible and uses `GET /api/v1/live/:taskId` as the cheap
liveness check.

**`operator_input_at` (WP-J) rides both surfaces** — `taskDetail`'s task JSON
and `GET /api/v1/live/:taskId` carry it identically. It is a ms epoch recording the
task's most recent ACCEPTED operator input, present only after the operator's
first accepted input command on that task (the key is omitted entirely while
none exists). It lives in the input store alongside the seq counter, so it
survives a queue clear / bridge restart. `answerAndResume` reads the same
record and appends a takeover line to the steer text, so a resuming worker
re-checks real page state instead of acting on stale blocker assumptions.

**Every accepted operator input writes a work-log event** (WP-4, 2026-09-22).
Each accepted `POST .../input` appends one `task.progress` event:
`payload.live_input = {type, chars}`, summary `Operator live input: <type>
(<chars> chars)`. `chars` counts the one content field the type carries
(`text` for type, `url` for navigate, `key` for key; 0 for gestures). Content
itself — typed text, URL, coordinates — is never logged, only the shape. The
write degrades to a `console.warn` on failure: input delivery is load-bearing,
logging is not.

The pane head says what the pane IS: "Remote control — this drives the page,
not the agent". Beside Take over, a "Message the agent" button opens the reply
sheet (`openTextSheet` continuing the live conversation). The type field's
placeholder reads "Type into the page — not a message to the agent".

## Step snapshots + work-log step details (WP-5, 2026-09-22)

The frame store's write-once-read-now rule means the screen at a past step is
otherwise lost — `startStepSnapshots` (`src/step-snapshots.ts`, wired in
`server.ts` beside `changeWatcher`) persists it. It polls the ledger on its own
readonly connection (same `data_version` cadence as `startChangeWatcher`) with
a cursor starting at `MAX(event_id)` — only FUTURE events snapshot, never a
history replay. Snap-worthy: `task.input_needed`, `task.input_received`, and
`task.progress` rows whose payload carries a non-empty `step` or `live_input`.
Each writes `files/<task_id>/snaps/snap-<event_id>.jpg` from the in-memory
frame; a frame older than `SNAP_MAX_FRAME_AGE_MS` (90 s) or absent is a soft
skip that still advances the cursor. Cap `SNAP_MAX_PER_TASK` (20) per task,
oldest pruned by filename sort.

`GET /api/v1/tasks/:id/snaps/:eventId` (Bearer, tenant-scoped) serves one snap.
The `/^\d+$/` eventId check IS the traversal guard, and the file must exist
under the task's own snaps dir. Anything else is 404 (`405` for non-GET).

Task detail AND conversation-detail task entries (both authenticated-only)
gain `snap_event_ids: number[]` (parsed from the snaps dir, ascending) and
shape `input_requests` through `detailInputRequest`: pending rows keep
`publicInputRequest`'s shape; resolved rows add `prompt`.

Conversation-detail task entries additionally gain
`system_turn: boolean` — true when the task's `task.received` event payload
carries `origin: "system"`, i.e. the request bubble was machine-written by the
reminder-resume writer. The PWA hides that bubble and keeps the work block and
the answer; `system_turn` is DETAIL-ONLY, the unauthenticated share payload is
unchanged.

Answered rows add `answer_text` — the answer file's contents (≤ 4 KB) for
`text`/`choice`/`confirm` kinds, the literal `'answered'` for
`secret`/`oauth`/`file`/`form` and for unreadable or outside-`answersDir`
pointers (resolve + sep guard).
`publicShareInputRequest`/`publicShareTask`/`publicShareEvent` are UNCHANGED —
`answer_text`, `snap_event_ids`, and the answer value never reach the
unauthenticated share surface (the same rule that already strips `routed_to`).

In the PWA work log, `task.input_needed`/`task.input_received` lines fold the
ask in as indented card children (`ask-card` / `answer-card`, ~90% width,
hairline border, quieter than the live ask widget).

The ask card carries a kind chip worded for the operator (`asks for a code` /
`asks you to choose` / `asks a question` / `needs a private answer`). The
prompt is clamped to two lines with a show-more toggle, and `choice` asks
render option chips from `params_json.options`.

The answer card reads `You answered` with a quote for `text`/`choice`/`confirm`
(the `ANSWER_TEXT_KINDS` set — never widened) and `You answered (kept private)`
for everything else (WP-8b). Snap-carrying events get a `.work-snap` thumbnail
fetched through the bearer `attachSnap` (401 → session-expired login, any other
failure drops the img). `task.progress` events carrying `payload.live_input`
render their summary line but are excluded from the "N updates" count.

## Operator model select (schema v24, 2026-11-13)

A conversation can carry ONE operator pick of worker/model/effort. The envelope
is prefix-only — `{cli}` plus optional `{model, effort}`, `effort` requiring
`model` — stored RAW (JSON-TEXT) in `conversation_meta.manual_select`
(`tasks.manual_select` carries the per-turn snapshot; NULL = Auto). The ledger
never parses a pick; only pa's `parseManualSelect` does, and the closed
vocabulary `['operator', 'overridden']` (`ROUTING_OPERATOR_SELECT_WORDS`) is
pa-owned (`pa/src/lib/routing-provenance.ts`).

### PUT /api/v1/conversations/:id/model-select — the ONLY writer

Bearer, tenant-scoped like the siblings; unknown conversation in THIS tenant
answers the same 404 a cross-tenant id does, checked before any body work. PUT
only (other methods 405). Body `{"manual_select": {...} | null}`: an empty
body, a missing `manual_select` key and an explicit null all clear to Auto.
Response `{ok: true, manual_select: <validated envelope | null>}`. Validation,
in order, all plain-language 400s:

1. The envelope, when present, is a JSON object (arrays reject).
2. Keys exactly `{cli}` + optional `{model, effort}` — unknown keys reject;
   non-string or empty values reject; `effort` without `model` rejects (the
   prefix rule).
3. `cli` is on the roster AND prefs-enabled. An EMPTY roster (no readable
   config) accepts the id — the settings-PATCH precedent: nothing to validate
   against, never make the store unwritable.
4. `model`, when present, is a LIVE, prefs-enabled catalog id under that cli.
   A worker WITH a catalog entry rejects retired rows. A worker WITHOUT one has
   nothing to check against and stays writable — pa's zero-guess rule, never
   deprecated from a guess.
5. `effort`, when present, is in that worker's effort vocabulary
   (`effortVocabularyFor`, fed by the roster's declared efforts and
   `readEffortProjection`); an empty vocabulary rejects — only Auto exists
   there.

No hardcoded id list anywhere: every check reads the same roster/catalog/prefs
reads the Settings→Models page uses. The title/recap sticky gates deliberately
do not apply (`setConversationMeta` gates them, not this patch field). The
channel rule: the endpoint is channel-agnostic — the PWA is only this wave's
writer; no channel gate exists in code.

### Snapshot rule (two creators)

`createTask` (inside its transaction) and `create_conversation_task.py` (inside
its `with conn:` block, before the INSERT, `--origin operator` and
`--origin system` alike) read `conversation_meta.manual_select` for the
conversation and write the RAW text into `tasks.manual_select` — NULL when no
meta row exists (self-rooted creates). No validation at the snapshot: the write
was validated at the endpoint. `task_complete.py --create` (skill deliverable
cards) does NOT snapshot — skill cards are not dispatched turns.

### First-seen carrier rule

A multi-task lane dispatch is governed by the FIRST task in `taskIds` first-seen
order carrying a non-NULL `tasks.manual_select` (`decideLaneDispatch`'s
`firstManualSelect`); the carrier governs a folded group. The lane executor only
supplies the raw per-task map (`readManualSelectsFromLedger` →
`manualSelectsForTasks`).

### Telemetry column + closed vocabulary

`tasks.router_operator_select` (schema v24) carries `PA_ROUTING_OPERATOR_SELECT`
(`operator` | `overridden`; NULL when absent or out-of-vocabulary — the
`router_resume` pattern). `task_telemetry.py` writes it in the SAME single
progress UPDATE as the other `router_*` columns (probe-gated, never
half-recorded; last event wins, so the SERVING hop's word lands — the executor
stamps per hop). The python vocabulary twin stays byte-identical with
pa's `ROUTING_OPERATOR_SELECT_WORDS`.

### Conversation detail + share

The detail conversation object gains `manual_select: <parsed envelope | null>`
(fail-open null via pa's lazy parser); per-task snapshot entries ride
`publicTask`'s spread with no extra work. The share mapping's explicit
destructure drop-list carries `manual_select` and `router_operator_select`
explicitly — an unlisted field LEAKS on this mapping, so the drop is named, not
inherited. `too_short` is a LIST-payload field only (`publicConversationSummary`);
the DETAIL conversation payload does not carry it.

## Edge trust — relay origin stamp (cloud-gateway, 2026-11-17)

Header name and owner: `x-pa-relay-origin`, owned by `relay/protocol.js`
(`RELAY_ORIGIN_HEADER`). The poller stamps every request it forwards to the
home app with the relay's public origin, OVERWRITING any inbound copy; when
the relay origin is absent or empty the header is deleted, so a forged
inbound copy never survives the poller.

The ONE reader is `edgeFactsOf` in `src/edge-trust.ts`: `via` is `'relay'`
iff the stamp is present and non-empty (parseable as an http(s) origin —
otherwise `via` is still `'relay'` with `authority: ''`), else `'direct'`;
`authority` is the stamp's lowercased `host[:port]` when relay, else the
trimmed lowercased `Host` header (`''` when absent). Array-valued headers
take element 0. Consumers must import the header name from
`relay/protocol.js` — never a literal.

The four consumers: (1) `GET /api/v1/auth/sso/google/start` matches
`edgeFactsOf(...).authority` against the configured origins, so through the
relay the OAuth `redirect_uri` signs the relay origin (F2); (2) `POST
/api/v1/pair` refuses a stamped request with the exact 404 fall-through body
BEFORE its loopback checks — pairing is on-box only; (3) the
`settings/passwords` and `settings/totp` blocks refuse a stamped request
with `403 {"ok":false,"error":"private network required"}` directly after
the operator role gate (D7 — passwords and login codes need the private
network); (4) the request log carries `via` (`'relay' | 'direct'`,
serialized LAST in each `requests.log` line) from both `logRequest` calls
in `src/server.ts`.

A Tailscale request cannot be told from a local one: Tailscale proxies from
loopback without the stamp, so it reads as `'direct'` — the D7 gate keys on
the relay stamp only.

Gate on `Sec-Fetch-Dest` only, never `Sec-Fetch-Mode`: the poller's Node fetch
rewrites the mode header to `cors` and keeps the destination.

## Gateway door — pass, options, descriptor (cloud-gateway, 2026-11-17)

`voice_inbox.gateway` (config contract 2): `url` (the gateway origin, the pass
`iss`), `instance_id` (the pass audience), `label` (1..40 chars), origins
normalized via `normalizeOrigin` and pairwise distinct, `pass_keys` = 1..4 EC
P-256 public JWKs, `publish` (default true). There is NO `owner` key (DP-5c):
the owner link lives only in the gateway's enrol index — a leftover `owner:`
line is an unknown key, inert. Absent block ⇒ `gateway` undefined ⇒ every
gateway surface disabled (zero upgrade change).

`GET /api/v1/auth/options` (pre-auth) answers exactly
`{"ok":true,"gateway_url":<url|null>,"instance_id":<id|null>,"via":"relay"|"direct","direct_sso":<true|false>}`
`direct_sso` is true only when the instance has its own Google sign-in (`sso.redirect_origins` non-empty).
— `via` from `edgeFactsOf`; any other method 405. The instance label is
deliberately NOT here (pre-auth, 2026-11-23): it rides the authenticated
`GET /api/v1/me` as `instance_label` (= `voice_inbox.gateway.label`, the
profile chip's fallback text), KEY OMITTED when there is no gateway label.
Unconfigured ⇒ both fields
null. `POST /api/v1/auth/pass` (pre-auth, body `{"pass": <token>}`) is the
third door into the allowlist → tenant → session seam. Gateway absent ⇒ the
exact 404 fall-through body. Rate limit 10/min keyed
`<via>:<remoteAddress>` (the via split is what keeps public relay traffic
from locking out tailnet sign-ins — every edge arrives from loopback);
over-limit answers `429 {"ok":false,"error":"rate limited"}`. Success
answers exactly `{"ok":true,"session_token":<jwt>,"tenant_id":<id>}` (the
pair-exchange shape); `/me` gains `role` (the tenant's role, `'operator' |
'member'`).

Verification is `redeemPass` (`src/pass-door.ts`), ten steps in EXACT order
(codec lives in `relay/gateway-protocol.js` — SPEC contract 6 binds it):
1 parse (`malformed` when not a string/unparsable), 2 pass signature against
`config.gateway.passKeys` (`signature`), 3 `checkPassClaims` pinned to this
gateway url + instance id (`claims-<code>`; the `boot` floor is
`PASS_BOOT_SEC` = module-load second, so a pass minted before the boot is
refused — replay across restarts is closed), 4 the per-router replay guard
RECORDS the jti BEFORE any network step (`replay` on the second sight), 5
Google signature via the cached JWKS source (`google-signature`; TTL from
`cache-control` max-age clamped 300..86400 s, unknown kid refetches at most
once per 60 s, 5 s timeout, failed fetch keeps the old cache; env
`VOICE_INBOX_GOOGLE_JWKS_URL` honoured ONLY when it matches
`http://127.0.0.1:<port>/`), 6 Google claims against the
`GOOGLE_SSO_CLIENT_ID` secret (`no-client-id` / `google-claims`), 7 the
Google token's `nonce` must equal `googleNonceFor(passAud, passJti)`
(`nonce` — a captured Google token cannot back another machine or jti), 8
Google `iat` older than 600 s refuses (`stale-google-token`), 9 this
machine's `ssoAllowlist` decides (`not-allowed`), 10 `resolveSsoTenant` +
`createSession`. EVERY refusal answers the route's identical
`401 {"ok":false,"error":"pass refused"}` and logs ONCE as
`voice-inbox: pass refused (<reason>)` — reason codes only, never token
content.

Descriptor publish (`src/gateway-publish.ts`): at vi start, after
`server.listen`, fire-and-forget ONLY when `config.gateway.publish` —
`POST <gateway.url>/api/instances/<instance_id>/descriptor`,
`authorization: Bearer <PA_GATEWAY_ENROL_TOKEN>` (from
`<PA_HOME>/secrets.env`), `content-type: application/json`, body = the
descriptor (`v`, `instance_id`, `label`, `direct_origin`, `relay_origin` or
null, `grants` = the `ssoAllowlist` in config order, `published_at`;
validated by `validateDescriptor`, NO `owner`). Retries after 5 s / 30 s /
120 s on a network error or 5xx; never on a 4xx. Exactly one result line on
stdout: `voice-inbox: gateway descriptor published (<instance_id>)` or
`voice-inbox: gateway descriptor not published (<reason>)` with reason
`no-enrol-token | invalid-descriptor:<code> | http-<status> | network`.
`startDescriptorPublish` never throws.

## To-dos (v27)

Tenant-scoped personal to-do list stored in the ledger `todos` table (`id` =
`'td-<12 hex>'`, `tenant_id`, `text` trimmed `1..500`, `done` integer `0|1`,
ISO-8601 Z `created_at` / `updated_at`), capped per tenant at `TODO_MAX = 200`
(oldest rows evicted on insert) with `TODO_TEXT_MAX = 500` — twin constants in
`src/todos.ts` and `scripts/todos.py` (`TODO_MAX = 200` also in
`public/todos-import.js`).

Authenticated below `authenticateSession` (NOT role-gated — member tenants see
and mutate only their own rows; foreign/unknown ids answer `404`):

| Method + path | Body | Success | Errors |
|---|---|---|---|
| `GET /api/v1/todos` | — | `{"ok":true,"todos":[…]}` (oldest first) | — |
| `POST /api/v1/todos` | `{"text":"…"}` | `{"ok":true,"todo":{…}}` | `400` empty after trim / `>500` / non-string |
| `POST /api/v1/todos/clear-done` | — | `{"ok":true,"removed":N}` | — |
| `PATCH /api/v1/todos/:id` | `{"done":bool}` and/or `{"text":"…"}` | `{"ok":true,"todo":{…}}` | `400` invalid; `404` unknown/foreign id |
| `DELETE /api/v1/todos/:id` | — | `{"ok":true}` | `404` unknown/foreign id |

Wrong method on a `/api/v1/todos*` path answers `405 {"ok":false,"error":"method not allowed"}`; deeper unknown subpaths answer `404`.
Response item shape: `{ id, text, done: boolean, createdAt, updatedAt }`.
Writes bump SQLite `data_version`, triggering the server's existing WS `changed` nudge for cross-device sync without extra events or ref-ids.

Assistant-side CLI: `scripts/todos.py` resolves the operator-role tenant (`PA_VOICE_INBOX_TENANT` → `PA_OPERATOR_USER_ID` → single `role = 'operator'` row, never a member; missing ledger prints `ledger missing: start the server first` exit 2) with subcommands `add --text`, `list`, `done (--id|--text)`, `reopen (--id|--text)`, `delete (--id|--text)`, `clear-done`.

## Conversation notes and Ask side thread (schema v28, 2026-11-30)

Always on; the `thread_notes_*` keys below only tune it. Spec and rulings: `plans/2026-11-30-threadnotes-briefs/SPEC.md`.

**Tables (ledger v28, created by the schema text; no migration function).** `conversation_notes` (`note_id` `cn-<12 hex>`, `source` auto/you/ask, `edited`, `pinned`, `status` active/dismissed, `version`), `conversation_asks` (`ask_id` `ca-<12 hex>`, `origin` thread/busy, `state` answering/answered/failed, per-conversation `seq`, `client_request_id` unique per tenant) and `conversation_notes_state` (one row per conversation: refresh state, lease, attempts, event cursor, `digest_text`). `src/thread-notes-store.ts` is the only TypeScript reader/writer; every statement filters on `tenant_id` AND `conversation_id`. Byte twins: `tests/test_worker_scripts.py` `SCHEMA_SQL`; structural copy in `pa/tests/voice-inbox-fallback.test.ts` (AI-405).

**Note ownership and the Ask thread.** A note with `locked = 1` is read-only context to the automatic refresh: it never appears among the notes the refresh may change, and its predicates all require `locked = 0` (the store enforces this in its SQL). Among unlocked notes the refresh may update any active one, but it removes only untouched automatic notes (source `auto`, not edited, not pinned). Its adds are deduplicated against every stored note, dismissed rows included, so a dismissed note's text is not added again while that row is kept (newest 100). An Ask is a side thread: it never becomes a turn and never reaches a lane worker, and its history is replayed with the stable prefix first so the provider cache hits.

**Engine bounds (`src/thread-notes-engine.ts`).** After a finished, non-hidden turn the conversation is due after a quiet period (default 45 s; a later turn pushes it out). At most 2 model calls in flight server-wide and one per conversation; asks start before refreshes. A refresh fails after 3 attempts; 5 refresh failures in a row pause updates for 15 minutes and write one infra alert (`thread-notes-paused`); asks keep working while paused. Daily refresh-call cap `thread_notes_daily_calls`. At most 20 asks per tenant per 10 minutes (429 after). Limits per conversation: 60 active notes, 40 automatic. The digest the worker sees is at most 1,500 characters. Asks read the full history up to `thread_notes_history_max_chars` and replay the side thread from ledger rows (no resumed CLI session).

**Config keys (`voice_inbox:`).**

| Key | Default | Range / meaning |
|---|---|---|
| `thread_notes_quiet_seconds` | `45` | 5..600 |
| `thread_notes_daily_calls` | `400` | 0..5000 refresh calls per UTC day |
| `thread_notes_answer_seconds` | `30` | 10..120 budget for one Ask answer |
| `thread_notes_history_max_chars` | `800000` | 20000..3000000 |
| `thread_notes_groq_fallback` | `false` | allow the Groq rung for notes and Asks |
| `thread_notes_spoken_save` | `true` | "save this to notes" said in a turn becomes an operator-owned note |

**Endpoints** (`/api/v1/conversations/:id/...`, session-authenticated, tenant from the session only). `503 notes not available` for every path when the engine is not running; unknown or another tenant's conversation id answers `404 not found` (identical body); a malformed or unknown note/ask id answers `404`; wrong method `405`; non-object body `400 invalid json`.

| Method + path | Body | Success |
|---|---|---|
| `GET /notes` | — | `200 {ok, notes, state, updated_at, auto: true}` |
| `POST /notes` | `{text, from?: typed/turn/ask, task_id?, ask_id?}` | `200 {ok, note}` |
| `PATCH /notes/:noteId` | `{version, text?, pinned?}` | `200 {ok, note}`; stale `409 {error:'stale', note}` |
| `DELETE /notes/:noteId` | — | `200 {ok, dismissed}` |
| `POST /notes/refresh` | — | `202 {ok, state:'updating'}` |
| `GET /asks` | — | `200 {ok, asks}` |
| `POST /asks` | `{question, source?: typed/spoken, client_request_id?}` | `202 {ok, ask}` created; `200` idempotent repeat |
| `GET /asks/:askId` | — | `200 {ok, ask}` |
| `POST /asks/:askId/retry` | — | `202 {ok, ask}` |

**Search (2026-12-02):** `GET /api/v1/notes?q=<text>[&limit=n]` (not under a conversation; session-authenticated, tenant from the session only) searches the tenant's ACTIVE notes across all its conversations. `q` is split on whitespace, every term must appear (AND, case-insensitive contains; `%` and `_` are literal). `200 {ok, q, results: [{conversation_id, conversation_title|null, note}]}`, pinned first then newest; `limit` default 50, clamped to 100. `400` for a missing/blank/over-200-character `q` or a non-positive-integer `limit`; `405` for any non-GET method; `503 notes not available` when the engine is not running. Another tenant's notes never appear.

The conversation detail payload gains `conversation.notes = {count, state, updated_at}` only while the engine runs; the public share payload never carries it.

**Prompt placement.** The digest (store text, `DIGEST_HEAD` + lines + `DIGEST_FOOT`) is carried after the briefing in the target injection text and after the device segment in the lean entry of a plain route entry (`route_task.py`) and in the TS operator reroute (`buildTargetInjectionTextWithBriefing`), whole or nothing under each text's size limit. Steer entries, follow-up items, fallback re-injection, retry, self-reroute and carrier self-heal carry none. A worker adds a fact with `task_complete.py --keep-note "<line>"` (up to 3, 300 characters each).

**Member-tenant fences.** Every endpoint resolves the tenant from the session and checks `conversationOwned` before any id lookup; the store filters on tenant and conversation; a member conversation's model calls are built from her own turns only; the running-session history comes from the conversation's own lane record (`FollowupEngine.sessionHistory`), never from sessions named in the question; the python digest read keys on the turn's own tenant and the conversation its briefing comes from (its own, or the feedback target on a feedback turn's first route); the share payload carries no notes.

**Go-live.** Going live needs `pa` and voice-inbox builds and one server restart; the log then carries `conversation notes on`. When the pa assistant modules are missing the log carries one warn and the notes routes answer 503. Scripts (`route_task.py`, `task_complete.py`) take effect on file save; `public/*` reaches devices with the new `sw.js` and stays hidden until the server sends `conversation.notes`. The engine's pa seams (`notesRefresher`, `followupAnswer.answerThreadQuestion`, `infraAlerts`) load through `loadEnginePa`; `channel-engine-pa-surface.test.ts` asserts all three.

## Pinned conversations (schema v29, 2026-11-30)

`conversation_meta.pinned_at` (TEXT, ISO-8601 Z) is the operator's pin of a conversation; NULL means not pinned. It is per tenant like every meta field. The v29 migration adds the column and backfills nothing.

**Writer.** `POST /api/v1/conversations/:id/pin` with body `{"pinned": true|false}` is the only writer (`setConversationPinned`). Pinning stamps the server clock once; pinning an already-pinned conversation keeps its first stamp. Unpinning stores NULL. The reply is `{ok: true, changed, pinned_at}`, where `changed` says whether the stored value moved; a no-op writes nothing.

The write never touches `conversation_meta.updated_at` on an existing row, because that stamp is the needs-you freshness of `next_action`. A row the pin creates gets `updated_at` = now, as `/viewed` and `/acknowledge` do. A conversation with no visible task under the tenant (another tenant's included) is 404 `not found`. A body that is not a JSON object is 400 `invalid json`; a missing or non-boolean `pinned` is 400 `pinned must be true or false`; another method is 405.

**Readers.** Every conversation summary carries `pinned_at`: `GET /conversations` (window, paged and `q` paths), `?view=recent` and `GET /conversations/:id`. The share view drops it, like `viewed_at`, because it records the operator's own handling.

**Recent list.** `?view=recent` returns every pinned thread whatever its band — `older`, or a hidden thread with no status — besides the live and history threads. The server order is unchanged (a null rank sorts last). The PWA owns the grouping: pinned rows leave their band and head the list under "Pinned", sorted `pinned_at DESC, conversation_id DESC`, and unpinned rows keep their bands.

**Sync.** A pin is a ledger write, so it rides the existing `changed` push and the list ETag; nothing new is added. The list re-render key `listSignature` carries `pinned_at`.

## Conversation forks (schema v30, 2026-12-07)

Schema: `conversation_meta.forked_from TEXT` — v30, additive and nullable (`migrateAddV30ForkColumns`, the v3/v24/v29 ALTER-guard pattern): the `'vi-<12 hex>'` id of the conversation this one was forked from; NULL = not a fork. Written ONCE, at fork creation — no code path rewrites or clears it. `conversation_meta.recap_refresh_at TEXT` (next section) is set alongside when the fork was named differently. Neither column is on `ConversationSummaryRow`; no list payload carries them.

**Open a fork.** `POST /tasks` gains `fork_of` (JSON body key on text creates, multipart part name on voice creates) and `fork_title`. A fork is a NEW, self-rooted conversation; `fork_of` names a conversation ROOT of this tenant with at least one visible turn; `fork_title` (1–60 chars after trim) is REQUIRED. Every refusal writes nothing:

| Case | Response (exact error text) |
|---|---|
| malformed `fork_of` | `400 {"ok":false,"error":"fork_of must be a \"vi-<12 hex>\" conversation id"}` |
| `fork_of` combined with `continues` or `feedback_about` | `400 {"ok":false,"error":"fork_of cannot be combined with continues or feedback_about"}` |
| `fork_title` without `fork_of` | `400 {"ok":false,"error":"fork_title requires fork_of"}` |
| title not text of 1–60 chars after trim | `400 {"ok":false,"error":"fork_title must be text of 1 to 60 characters"}` |
| parent unknown / not a ROOT / another tenant's / no visible turn | `404 {"ok":false,"error":"not found"}` |

**Seed.** After `createTask` and BEFORE the route entry exists (routes.ts — routing never sees a fork without its seed): `seedForkConversation` (ledger.ts) writes lineage, the operator's title, and a copy of the parent's recap. Stamps: a title equal to the parent's verbatim keeps `title_updated_at` NULL (the fork's first answer may still give it its own name) and sets no `recap_refresh_at`; a different title stamps `title_updated_at` = now (the sticky gates then protect it like any operator rename) and sets `recap_refresh_at` = now. `recap_updated_at` stays NULL either way — the copied recap carries no stamp, so the first answer may rewrite it freely. `seedForkNotes` (thread-notes-store.ts) writes a lineage note FIRST — automatic, pinned, locked, carrying the parent's full-record lookup line (`Forked from: "<parent title>"` + the `lookupLine` text) — then copies the parent's active notes; a member tenant's lineage note carries her tenant-filtered lookup line. No seed writer moves `conversation_meta.updated_at` on an existing row (the needs-you freshness of `next_action`).

**Routing.** pa `voice-inbox-typed-route-action.ts`: a fork ROOT takes its own arm BEFORE the keyword pin and the placement brain — it routes to the parent ROOT's `routed_to` (else the default place; a folded lane retargets to the chat bucket so the fork is placed, never failed), basis `fork` / `brain-fork` (the placement carry), and is NEVER given `--continues` — a join would merge the fork back into its parent. The lineage read is fail-open: only a ROOT consults `conversation_meta`, and a ledger older than v30 has no such column, so every task then reads "not a fork" and the pre-v30 path serves untouched.

**Framing.** `FORK_TURN_CONTRACT` (byte-twin in `scripts/route_task.py` and `src/bridge-writer.ts`, pinned byte-equal by `sync-twins.test.ts`): the fork's FIRST turn is briefed from the PARENT and carries the fork framing; the `{work_contract}` slot keeps the standing work order. `route_text_max_for_framing` earns back `len(FORK_TURN_CONTRACT)` (conversation-briefing.ts, the same `ROUTE_TEXT_MAX` ceiling). The self-reroute hand-off folds the parent's lookup line into the framing. Later turns of a fork are ordinary turns — the lineage reaches them through the notes digest.

**Detail payload.** `GET /conversations/:id` adds `fork: {conversationId, title}` (ledger.ts `forkRefOf`; `title` = the parent's CURRENT stored title, null when it has none) for a fork only, key absent otherwise; the public share never carries it.

## Title rename + summary-line refresh (schema v30, 2026-12-07)

**Rename.** `POST /api/v1/conversations/:id/title`, body `{"title"}` — the ONLY writer of an operator-given title (ledger.ts `renameConversation`). Tenant gate first: an unknown or another tenant's conversation answers `404 {"ok":false,"error":"not found"}` before any body work (the pin endpoint's order). Body: null or unparseable → `400 {"ok":false,"error":"invalid json"}`; title not text of 1–60 chars after trim → `400 {"ok":false,"error":"title must be text of 1 to 60 characters"}`; other methods → `405`. Success: `200 {ok, changed, title, summary_refresh: 'queued' | 'not-needed'}`. The title is written unconditionally and stamped `title_updated_at` = now — an explicit operator act, never worker churn to be damped; an unchanged title writes nothing; `summary_refresh: 'queued'` only when the conversation has a finished, visible turn (nothing finished = nothing to re-summarize), `'not-needed'` otherwise. `conversation_meta.updated_at` never moves on an existing row.

**Summary-line refresh.** The notes engine's THIRD job (src/thread-notes-engine.ts; the model call is pa `notes-refresher.ts` `refreshConversationSummary`): it picks `recap_refresh_at` markers (`listPendingRecapRefreshes`, oldest first), makes ONE cheap tool-less call carrying the title, the current recap, the notes and the finished turns (a fresh fork: the PARENT's turns), and writes the new recap with `writeRefreshedRecap` — which bypasses the sticky gates on purpose (the rename is what made the old recap stale) — or keeps the current recap when the model answers `{"keep": true}`. A failed attempt defers the marker (`deferRecapRefresh`: `SUMMARY_RETRY_BASE_MS` = 60 s × attempt) and the job gives up after `SUMMARY_MAX_ATTEMPTS` = 3, leaving the old recap in place. It shares the notes jobs' in-flight bound and daily cap.
