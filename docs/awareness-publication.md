# Automatic Edit Publication (Awareness)

Awareness is not locking. Every agent's edits publish themselves automatically for other
agents to see — there is nothing to claim first, and nothing is ever blocked. `pa claim` stays
the only exclusivity mechanism in the project; this document covers the parallel, non-blocking
observation layer that answers "who else is touching this path right now?"

## The store

Directory: `~/.pa/observations/`. One append-only file per writer, `<writer>.jsonl`, `\n`-terminated
JSON lines, no lock. Writer name encodes the identity:

| writer kind | filename |
|---|---|
| hook / plugin | the session's bus address with every `:` replaced by `+` |
| dispatch window | `dispatch-<dispatchId>` (a 12-hex dispatch id) |
| free stack waterfall | `dispatch-lane-<laneId>` (`<laneId>` is the lane log dir's basename; the `dispatch-` prefix means `observations-prune`'s existing dead-dispatch arm reaps the file for free) |

Each line is one record:

```json
{"ts":"2026-09-25T10:15:03.123Z","kind":"observed","source":"hook","provider":"claude",
 "session":"claude@demo-repo#123456","repo":"demo-repo",
 "bus":"claude@demo-repo#123456","pid":31580,"paths":["pa/src/lib/observations.ts"]}
```

| field | meaning |
|---|---|
| `ts` | write time, ISO-8601 UTC ms |
| `kind` | always `observed` |
| `source` | `hook`, `plugin` (opencode only), or `window` (a dispatch/`cmd:` run) |
| `provider` | the CLI family, or `shell` for a `cmd:` skill |
| `session` | the bus address (hooks), or `dispatch:<resource>` (windows) |
| `repo` | the writer's checkout slug — a reader ignores lines from other repos |
| `bus` / `pid` / `dispatchId` | liveness evidence, present where applicable |
| `paths` | repo-relative, forward slashes; a window's own identity line is `["@dispatch:<resource>"]` |
| `note` | lane writers only — the state token `state[:<taskId>][:<brief>]` (`§` the async-work registry below); `failed` carries a sub-token: `failed:escalate:<brief>` or `failed:halt:<brief>` |

Malformed or truncated lines are skipped, with one warn-once per process. Writers keep each line
within 4 KB by chunking a long path list across several lines, never splitting or dropping a path.
Readers still accept a longer line.

## Who writes

| writer | fires on | notes |
|---|---|---|
| Claude Code hook | `PostToolUse` (edit tools) | same fire that injects the pending bus count; once `pa bus hooks install` has run, it is reached through the user-level `pa-hook.sh` launcher, otherwise through the checkout's project-level wiring |
| Devin hook | `PreToolUse` (edit tools) | one tool call early, same as the pending-count injection |
| opencode plugin | `tool.execute.after` | forwards `tool_name`/`tool_input` to the shared hook writer |
| agy hook | `PostToolUse` (edit tools) | wired but inert today — agy 1.2.4 loads hooks.json but has never been observed dispatching a command hook live |
| dispatch window | worker-exec funnel, every real dispatch (evaluators excluded) | opened at dispatch start, ticked, closed at settle |
| `cmd:` skill window | `pa/src/commands/run.ts` | a fresh dispatch window around the shell child, same close semantics |
| free stack waterfall (`async_emit` in `pa/scripts/free-stack/lane.sh` and `lane-v2.sh`) | one line per run STATE TRANSITION — `started`/`running`/`blocked`/`done`/`failed`/`escalated`, never per candidate | provider `lane`, session `lane:<laneId>`, `dispatchId` `lane-<laneId>`; the pid is the real Windows pid read from `/proc/$$/winpid` (an MSYS pid never resolves for the reader's liveness check); `escalated` is the lane-terminal token written at QUEUE DONE when any brief escalated |
| interactive Codex | read, not written | no hook surface exists; a reader scans session rollout transcripts directly (`~/.codex/sessions` by default) for `patch_apply_end` and `apply_patch` records, the only two verified record shapes; any other shape (including the newest CLI versions' `exec` tool calls) is not parsed, so such an edit goes unattributed rather than misattributed |

Unlike a real worker dispatch window, a `cmd:` skill window is never ticked. It publishes only at open and at close.

## Readers and windows

One TypeScript reader, `readLiveOwners`, answers "who is live on this path right now" (a second
reader over the same store, `readLiveAsyncWork` — § The async-work registry — answers "what is
live lane work doing?"). It serves
`pa claims`, `pa claim`'s also-working note, the bot's prompt awareness block, code-fixer's
target-scoped gate, `orphan-watch` and `daily-recon`. The `reservation-guard.py` hook is the
exception: it reads the raw observation lines of the last 2 h itself and applies no liveness rule.

| window | length | used by |
|---|---|---|
| awareness | 2 h | `pa claims`, `pa claim`, prompts, the guard hook (raw lines) |
| nightly lookback | 24 h | code-fixer, orphan-watch, daily-recon |

An owner is judged live by the first matching rule below (any thrown error reads as live —
ambiguity favors awareness, not silence):

1. An owner with a dispatch id is live only while its dispatch observation file exists and was
   touched within the last 6 h, and — when it carries a pid — that pid is alive. This rule is final.
2. A Codex rollout's activity timestamp is within the last 15 minutes.
3. A recorded pid is alive.
4. A bus address has a cursor fresher than 5 minutes; or, for an owner with no recorded pid, its
   registry pid is alive.
5. No liveness evidence at all (no dispatch id, pid, bus or activity time) — treated as live.
6. Otherwise, not live.

## The async-work registry

`readLiveAsyncWork` (`pa/src/lib/observations.ts`) is the second reader over the same store, and
the ONE queryable view of live detached free stack waterfall work: one `AsyncWorkRow` per run, in
`~/.pa/observations/dispatch-lane-*.jsonl`. Each row carries the run id, the `LANE_TASK_ID` task
id and brief parsed from the newest `note` state token (an unparseable tail never hides an earlier
valid transition), `startedAt`/`lastTransitionAt`, the pid, and a `live` flag — rule 1 above over
the synthetic lane owner: the dispatch file fresh (<6 h) and its pid alive. A killed or stale run
reads `live: false`; that flag, never the run's own say-so, is the close trigger for the
close job below. `LANE_TASK_ID` names the OPERATOR turn the run serves (the run is an internal
construct of that turn — the dedicated orchestration turn retired 2026-10-28), so it is also how
the voice-inbox server computes a conversation's `orchestration_active` listing flag. Discovery
rides `readObserved`'s existing repo/window filtering; the run's line history comes from its own
dispatch file.

Every progress line the run posts into that turn carries `payload.sub_worker`: the run id, plus the candidate `cli`/`model` when the line is about one. The writer ignores the launcher's inherited `PA_WORKER_*` env on those calls, so a run never re-stamps the turn's worker identity. The app nests these lines under a `free stack` subheading beneath the worker heading open above them.

An UNBOUND run (no `tt-`/`vi-` id anywhere in its note) is RECORDED, never killed, and — since 2026-11-11 — never delivered to the operator. The router's unbound arm is a silent bookkeeper (the card-era inbox line into `0_0` was operator-rejected machine-speak, and the System surface's Activity feed already lists every lane run, Attention the failures). It appends one `~/.pa/lane-adoption.jsonl` line per run (append-only JSONL, `laneId` first, latest line per laneId wins) with an EMPTY `taskId`. A `''` entry supersedes any stale card-era `vi-` binding, so the lane-progress enrichment site (which still reads the store) routes progress only for legacy entries that carry a real turn id.

Each row also carries `lastStartedAt`, the newest `started`-token ts, which is the relaunch witness. A strictly newer one is a NEW run, and it is recorded once.

**Binding grace (2026-11-08):** a lane's task binding rides its first `running:<id>:<brief>` line, which can land minutes after the binding-less `started` token, so a row whose newest token is `started` is recorded only after `PA_ADOPTION_BINDING_GRACE_MS` (default 10 min) with no binding. A `running` row with no binding is unbound at once. The row's `boundTaskId` (first `vi-`/`tt-` id any token of the run named) overrides the newest token. A bound run is never recorded, and its escalation joins its OWN turn ahead of any stored adoption. A terminal row (`done`/`failed`/`escalated`) is recorded only when `boundTaskId` is positively null.

A run is also REGISTERED for relaunch, separately from its observation rows: `lane.sh` and `lane-v2.sh` upsert a record into `~/.pa/lane-launches.json` at start (`lane-register.sh` + `lane-registry.mjs`, under the `filelock.sh` named lock). The write is fail-open: a corrupt registry is left untouched and the run proceeds. It applies whether the run was started by `launch-lane.ps1` (the preferred entry: detached, survives the calling session) or directly (`BRIEFS_DIR=<dir> bash lane.sh <queue>`).

The record uses the launcher's schema (label, briefs, queue, laneTaskId, conversationId, pid, statusFile, initialLines, launchedAt, relaunchCount, state); `statusFile` is the file the run itself writes (`$LANE_LOG_DIR/lane.status`). `pid` is the Windows pid (`/proc/<pid>/winpid`).

The key is `$LANE_LABEL` (the launcher exports its `-Label`, so a launched run upserts the launcher's row instead of duplicating it; `relaunchCount` and `laneTaskId` survive the upsert) or, when unset, `<briefs-dir-basename>-<queue-basename>` lowercased. A self-registered run is `healthy` from the start. At `QUEUE DONE`, or when it HALTs on a FAIL verdict (`outcome: halted`), it marks itself `done` (terminal).

Each brief that ends without a FAIL verdict is appended to `~/.pa/lane-resume/<label>.txt`. A run started with `LANE_RESUME=1` (the watchdog's relaunch passes `launch-lane.ps1 -Resume`) skips those briefs, so a reboot relaunch never redoes landed work. A start without it begins a fresh list.

`lane-silence-watchdog` relaunches any `pending`/`healthy` record whose pid is dead before `QUEUE DONE` (the reboot case), through `launch-lane.ps1 -Label … -LaneTaskId … [-LogDir …]`, so the relaunched run keeps the same operator turn and status directory. The exception is a record whose `laneTaskId` is a `vi-` task in a TERMINAL ledger state (2026-11-11 operator ruling: the operator ended the task, and the router-cost lane was resurrected 3× after its task was cancelled). Terminal records are marked `done`, never relaunched. `tt-` ids keep the relaunch, and a ledger read failure fails open.

Relaunch, exhaustion and stopped notices are System-surface attention records in `~/.pa/infra-alerts.json` — the watchdog never mints an inbox thread (2026-11-11 ruling, second recurrence of the infra junk-thread class). `LANE_REGISTER=0` opts a run out.

## Lifecycle

Observation lines are transient. The `observations-prune` job (declared, every 5 min) folds any
line older than the 2 h awareness window — and every line of a dispatch window that is settled or
dead — into an `attribution` record on the shared orphan ledger, then removes the folded lines
from `~/.pa/observations/`. The fold is rename-first so a writer appending mid-prune never loses a
line.

The orphan ledger (`~/.pa/orphan-ledger.jsonl`) is the durable half: readers use a 30-day window
by default, and the `orphan-ledger-prune` job (declared, daily) drops rows older than 90 days.
An `attribution` record is awareness history only — in phase 1 it never authorizes a commit; only
`dispatch-close` records do that (brain-sweep's rule).

`~/.pa/sweep-deferrals.json` is a separate, small store: it counts consecutive per-path,
per-reason-class deferrals for brain-sweep's severity ladder (`info` until 3 in a row, then
`warn`). It has nothing to do with the observation store or the orphan ledger.

## Consumers

| consumer | what it does with `readLiveOwners` |
|---|---|
| `pa claims` | lists live owners under "Observed edits", and live dispatches under "Dispatches in flight" |
| `pa_claims` / `pa_claim` (MCP) | the same two CLI surfaces, spawned over MCP |
| `pa claim` | attaches an "also working" note to the claim result — awareness, never a conflict |
| bot prompts (`## Live reservations`) | appends an "Also working right now" block when live owners exist |
| `reservation-guard.py` (Claude Code hook) | warns once per owner+path when an edit lands on a path another owner edited in the last 2 h (raw lines, no liveness check) |
| code-fixer | defers a target-scoped fix when a live owner overlaps the fix target |
| `orphan-watch` | drops a dirty-path candidate whose owner is still live |
| `daily-recon` | skips filing a still-dirty survivor whose owner is still live |
| brain-sweep | reads only `dispatch-close` ledger records — `attribution` never authorizes a commit |
| `async-escalation-router` (declared job, 1 min) | reads `readLiveAsyncWork`, not `readLiveOwners` — routes an escalated lane to the operator through `deliverOperatorOutput` (skill `pa-async-escalation`): `failed:escalate` rows plus the lane-terminal `escalated` row (the copy that survives the run, since the registry keeps one row per lane with the NEWEST token); `halt` is never routed, unknown/absent sub-token fails open; dedup `~/.pa/async-escalation-router-state.json`, one entry per delivery ATTEMPT, pruned past 24 h. WP-I (2026-11-05; silent since 2026-11-11) adds the unbound-run arm: a `started`/`running` row whose note carries no `tt-`/`vi-` id is recorded ONCE per run (dedup `~/.pa/lane-adoption.jsonl`, keyed laneId + newest started-token witness) with an EMPTY task id and NO operator delivery — the System surface's Activity/Attention feeds observe lane runs; a legacy entry carrying a real turn id still binds that lane's escalation via `originTask` — observability only, the run is never killed |
| `orchestration-turn-close` (declared job, 5 min) | reads `readLiveAsyncWork`, not `readLiveOwners` — closes the OPERATOR turn a run serves when the run's row reads `live: false` on two passes at least 5 min apart (`~/.pa/orchestration-turn-close-state.json`; reattached 2026-10-28 when the dedicated orchestration turn retired — `row.taskId` IS the served operator turn). The grace covers a `lane-silence-watchdog` relaunch, which writes a new pid. A turn already `cancelled` is the app's stop control: the job kills the run's pid first, gated on `live` so a stale row's recycled pid is never killed |

## Knobs

| env var | default | effect |
|---|---|---|
| `PA_WORKER_EDIT_AUDIT` | unset (attribute) | `0` disables dispatch windows entirely (no attribution, no worker awareness publication); unset/`1` attributes silently; `alert` also pages `Unreserved worker edits` |
| `PA_CODEX_SESSIONS_DIR` | unset (`~/.codex/sessions`) | Codex rollout root read for interactive-Codex attribution |
| `PA_ADOPTION_BINDING_GRACE_MS` | `600000` | How long a `started`-only lane run may stay binding-less before the unbound-run adoption arm adopts it (positive integer ms; junk falls back) |

## Limitations

- **Diff-based window attribution, with a foreign-owner carve-out (resolved OQ1, 2026-09-25).** A
  dispatch window attributes whatever tracked paths changed during its lifetime — it cannot tell
  which of several concurrent editors made a given change. One case is fixed: a tick or close
  never publishes a path that a different, non-window observer (a hook or plugin) observed at or
  after the window's own open time, so that path stays with its real owner. A path published
  before that foreign edit is still folded, and the close's `dispatch-close` records stay
  diff-based. A read failure fails open (publishes everything, as before).
- **Bash-tool edits are unobserved.** Only edit-tool calls (Edit/Write/MultiEdit/NotebookEdit and
  each CLI's equivalents) publish an observation; a file changed via a raw shell command inside a
  headed session is invisible to the hook writer (though still covered by a dispatch window, if
  one is open).
- **Worktree sessions are filtered by repo slug.** A reader only accepts lines whose `repo` field
  matches its own checkout's slug (or is absent), so a session in a different worktree of the same
  project does not see, or get seen by, this one.


## Moved verbatim from pa/CLAUDE.md 2026-11-04 (budget)

- **Async-work registry (`readLiveAsyncWork`, `lib/observations.ts`)**: the ONE registry of live detached free-stack waterfall runs (file `dispatch-lane-<runId>.jsonl`, riding the dispatch-file prune arm); the declared jobs `async-escalation-router` (1 min) and `orchestration-turn-close` (5 min) consume it; writer: `lane.sh`/`lane-v2.sh`'s `async_emit`. The dedicated orchestration turn retired 2026-10-28 — the run is internal to the operator turn; `orchestration-turn-close` closes the OPERATOR turn behind a dead run. Read `docs/awareness-publication.md` § The async-work registry first.
