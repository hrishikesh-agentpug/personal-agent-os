# pa root-brain extracts

Mechanics/evidence detail relocated OUT of `pa/CLAUDE.md` by the 2026-10-19 shorten pass.
Each `## §` heading below is the prefix-match target of a pointer in `pa/CLAUDE.md`; rules
still live (and must still fire) in `pa/CLAUDE.md` — this file holds the surrounding
mechanics, per-CLI specifics and evidence, not the rules.

## § bus-opencode-listener — why bus-deliver's opencode injection needs a real HTTP listener

A bare `opencode --auto` TUI (no `--port`) never binds an HTTP listener anywhere in its
process tree, so `bus-deliver`'s opencode injection has nothing to deliver to — launch
opencode with `--port 0`. The bound endpoint is resolved via the registry `endpoint` field
plus the pid→netstat probe. (2026-09-27.)

## § router-orchestrator-extension — question list, chain-order and availability-cache mechanics (2026-09-19)

The ask carries up to 10 questions: tier, score, placement+targets, steer_wait, chain,
resume_mode + resume_health — the resume pair rides only when `resumeAsk` is supplied; an
absent/invalid resume_mode answer leaves `needs.resume` undefined and the deterministic
table decides. `orderCandidateChain` orders the failover chain by the classifier answer's per-question
`probabilities` map entries (never pre-filtered). `availability.ts` is a TTL cache (default 5000, env
`PA_MODEL_ROUTER_AVAILABILITY_TTL_MS`, `0` off) consumed ONLY by the router's resolve path;
the ladder's per-attempt checks stay uncached. The orchestrator extension's ONE ask (≤10
questions) is parsed through the LENIENT typesafe-client variant with per-question fail-open
AT THE PARSE BOUNDARY — only tier/score failure fails; an absent/invalid resume answer leaves
`needs.resume` undefined and the deterministic table decides.

## § router-decline-writepath — router-decline logging write-path mechanics (2026-10-16)

The closed cause (`timeout | schema-reject | below-confidence | unavailable`) is produced by
`classifyNeedsDetailed`, carried on `RouteTurnResult.decline`/`routeWorkItemDetailed`, and
written by route_task.py `--router-decline` onto `tasks.router_decline` (vi ledger v21) in
the SAME transition as routing_reason. The python twin `ROUTER_DECLINE_CAUSES` lives in
route_task.py — byte-identical, pinned both ways.

## § lane-capture-spawn — capture-at-spawn per-CLI ids, bot-twin deletion, parity evidence

Per-CLI session-id event names: claude `session_id`, codex `thread.started`, agy
`conversation_id`. The bot's duplicate decider twin was deleted by AI-425 — the bot consumes
the DECIDER via `pa/dist` (RSK-BOT pins witness the wiring) but NOT the capture; the
bot-side capture hook landed in `thread-executor.ts` dispatch options (`onSessionId`,
832cc39). Telegram parity verified 2026-10-18. `onSessionId` fires value-deduped from the
LIVE stream; `decideLaneContinuation`'s incumbent-not-done arm WAKES a not-done incumbent
with a captured session through the same runSeq guard chain. Wire at every call site: capture
lives in pa-core's `executeLaneThreadLifecycle` AND the bot's `thread-executor.ts` dispatch
options — a crash/idle-kill mid-work on either channel leaves a resumable session.
`RunOptions.onSessionId` lands `record.session` mid-run (runSeq-guarded, never on a
cancelled record). Operator-cancelled and sessionless records spawn fresh; the operator
doctrine behind resume-all is always resume the existing conversation thread if the CLI
is unchanged.

## § lane-thread-store — withBoundedQueue stall record + test seam

The wedge-detach lands a stall record. `_clearThreadsForTest` resets the bounded queues for
tests. Persists stay atomic renames. `pwa-lanes.ts` stays a pure lane-row→record mapping —
it is shared by the migration and the shadow comparator.

## § ci-posix-traps — POSIX CI-runner traps (2026-10-05 CI-clean pass)

Backslashes are literal filename chars (not separators). The checkout is UNDER homedir, so
homedir-prefix "not user-home" checks false-positive. tmpfs writes land in ~1 ms — seed
timestamps from the COMPARED ts, never append-time `new Date()`.

Windows traps (relocated from `pa/CLAUDE.md` 2026-10-28): WMI/cscript cold-start >60 s —
never fixture-tune launch-a-real-process timeouts. The checkout flips LF→CRLF —
line-normalize file-vs-constant compares. No global npm — tests use a fake prefix + temp
node_modules with a real bin map. Tick-count asserts need ≥1 s worker life.

CI-triage lessons (2026-11-01, run 41283135188 — first real POSIX suite run since
2026-10-26; all three legs were fixed test-side): (1) never hardcode machine paths
(`D:/...`) in `pa/tests` — use `__dirname`-relative like the source does (the
dynamic-slots lane-script test ENOENT'd on ubuntu+macos); (2) an UNREF'd production
timer in a test (e.g. the start-deadline timer) does not hold the POSIX event loop —
the suite process DRAINS and exits while tests are still "running"; ref a keep-alive
in the suite when a test depends on a timer firing (lane-start-deadline-e2e); (3) a
hardcoded `REPO_ROOT` computes wrong on CI checkouts — derive it from the live
checkout path (quota-contract-drift-wiring).

## § verify-install-contract — full probe list, `--json` schema, injection, verifier gotchas

Machine-observable probes: health FAIL-count; one example skill end-to-end through loadSkill
with a fresh non-empty outbox (D4 floor); one worker reply (≥16 chars) or the verbatim
`DEGRADED_FLOOR_MESSAGE`; coexistence key-diffed against snapshots minus `addedKeys`
(`unregisteredChanges` — the only check that sees an unregistered edit); a real
applyAdditive→restore byte-identical round-trip; the user-facing report linted by the J1
jargon arm. `--json` emits the pinned schema {verdict PASS|DEGRADED|FAIL, degradedFloor,
checks[]} — PASS rides with `degradedFloor: true`; DEGRADED is reserved for a non-floor
WARN. All branches injectable (`VerifyInstallIo`); probes run the real engine over fixture
skills in a temp `PA_HOME`. Verifier gotchas: `--json` stdout must stay parseable —
in-process worker progress reroutes to stderr during collection; Telegram-absence FAILs
(bot-process, secrets) reclassify to WARN per D4, so `pa health` FAIL-count is NOT the raw
count; the reminders probe seeds a due reminder when absent (removed after) or the store has
no due entries (appended, then filtered out). Since 2026-09-20 the workers row is WARN (not
FAIL) when all workers are unavailable — the degraded floor. Verifier pass 2026-09-18.

## § drain-routed-marker-discriminator — topology and producer-hole mechanics (2026-10-20)

route_task.py commits `routed` BEFORE appending the carrier entry (its own comment names the strand
class; the F1 briefing refusal fails after the commit too), so `routed` is also the NORMAL state of a
queued task awaiting dispatch. Cross-file topology: marker lands in the INBOX TOPIC channel file, carrier
in the DESTINATION channel file — they can differ, so the drain's per-instance `injectedTaskIds` set never
sees another process's injection and the same-instance signal alone cannot authorize the drop. The drop
releases a stranded task into the fallback's stale-routed arm's ROUTED-ONLY ledger scan
(`queuedDestinationCoversTask` reads destination stores, routed rows only — it is NOT the hold's bound),
and the hold merely bounds the marker's lifetime in the file. A marker whose task is `running` or
`awaiting_input` is CONSUMED, never injected (verifier F1: without it, a held marker whose task starts running
falls through to the injection loop and fires the retired placement marker verbatim — the f5d8e28 stale-refire class).
The typed-route gate is consulted with `received` ONLY; its non-received arm drops only on
its own placed record (stale-refire protection preserved at both layers). Hold mechanics in
code: `routedMarkerHoldMaxMs` (default 120 s) bounds the marker's life before a
`typed-route-gave-up` drop. Incident + producer holes:
`plans/2026-10-20-drain-drop-rootcause-REPORT.md`.


## § worker-console-shape — why worker chains inherit one hidden console (2026-10-19)

Source: `plans/2026-10-19-worker-console-flash-FIX.md` (WP-5 final shape). `worker-exec.ts`
spawns `detached: process.platform !== 'win32' && !useStdin`. On Windows a
DETACHED root forces a fresh console at every console-app layer (the tee node process,
agy's MCP servers) and Windows shows them, so a detached chain can never be window-free;
every worker therefore spawns non-detached + windowsHide and cmd -> tee -> CLI -> MCP
children inherit ONE hidden console. A console-less tee re-created the windows one layer
down, so the tee spawns agy `detached: false, windowsHide: true`. Windows kill-survival is
ceded to capture-at-spawn + resume-all + the agy tee's orphan-reaper (a partial tee
survives). The close-row exit context (AI-472) was filed for silent ~3-min lane deaths:
the next one names its own cause from `exitSignal`/`lastActivityAgeMs`/`runnerKillNote`
and the bounded `stderrTail` (last 1000 chars) on clean exits. Evidence matrix: the
incident spec. A console app with no console to inherit allocates a FRESH one, which Windows
11 delegates (Windows Terminal: intermittently visible; conhost: deterministically visible).
On POSIX argv workers keep group-leader detached; stdin workers never detach (stdin-json ×
DETACHED_PROCESS = silent exit-1). Pins: `tests/worker-tee-console.test.ts` +
`tests/worker-detached-stdin.test.ts`.

## § effort-ratchet — effort-stickiness mechanics (2026-09-22)

The score ratchets per thread — up freely, down only after
`effort_ratchet.down_after_consecutive_lows` (default 2) consecutive lows, held otherwise.
It feeds ONLY `projectEffort`, never `satisfies()`/`resolveFromTable`. The nothing-available
fail-open line carries `effortScore` or the `?? score` fallback silently re-anchors the held
level.

## § process-tree-membership — snapshot contract + tracked-pid verification (2026-08-31, AI-328)

`getProcessSnapshot()` (`pa/src/process-tree.ts`) is the single source: ONE full-process OS
query, 300 ms TTL cache, in-memory walks. Injected-`execFn` callers bypass the cache by
design (test call-count semantics). Every `exec`/`spawn` in that file carries
`windowsHide:true`. History + the 2026-09-12 storm-variant fix:
`inventory/coordination-internals.md`. Windows `ParentProcessId` is immutable, so pid reuse
puts foreign/system processes in `bgTaskMap` (observed: svchost/services in a 211-pid
tree). Before any taskkill or orphan alert, candidates must verify via
`partitionVerifiedTreeMembers` — `createdMs` ≥ run-start AND no live ancestor outside the
tracked family. The post-exit sweep REAPS verified orphans; killing is never by image name.
Snapshot-failure asymmetry: `killWorkerTree` kills anyway, the sweep kills nothing. Contract
detail: `inventory/coordination-internals.md`.

## § scheduler-cjs-build — VBS launcher cwd + CommonJS/`noEmitOnError` (2026-08-23)

Task Scheduler's `Start In: N/A` otherwise runs `pa catchup` from `C:\Windows\System32`, so
every generated VBS launcher sets `WshShell.CurrentDirectory` (`buildLauncherVbs`,
`pa/src/scheduler.ts`). Never trust `process.cwd()` for a repo path — `resolveRepoRoot()`'s
default IS `process.cwd()`, the bug itself; use `repoRootFromModule(__filename)`
(`pa/src/lib/git-root.ts`). `pa/` compiles to CommonJS (`tsconfig` `module: Node16`, no
`"type":"module"`): `import.meta` is a TS1470 error — use `__filename`/`__dirname`.
`noEmitOnError` turns any type error into a build failure instead of a broken live `dist/`
(a single ESM-emit once killed the CLI at startup). Task Scheduler command quotation
(`scheduler.ts`): `schtasks /create /tr "..."` must use doubled inner quotes `""`, never
escaped `\"` — `cmd.exe` passes a literal `\"` into the action, and WScript then fails
Win32 path validation with `ERROR_NOT_ENOUGH_MEMORY` (`0x80070008`).

## resume-on-close

A settled record's open voice tasks are never closed with the reply; `close-resume.ts` queues one nudge (`ThreadRecord.closeResumes`, bound `CLOSE_RESUME_MAX`) into the core's resumed-turn drain; worker turn-completion rules single-source in `turn-completion-rules.ts`.

## worker-provenance-served-model — onServedModel + honest pins (2026-10-30, failover attribution D12)

- **`RunOptions.onServedModel` (WP-7)**: advisory hook fired from `worker-exec.ts`'s stream loop when the run's claude-family init line reports its model (`{"type":"system","subtype":"init","model":…}`), once per DISTINCT raw model per attempt. Provenance consumers record it raw (no normalisation); display never strips it. All three realizers (thread-executor, dispatch's human lane, the PWA lane-executor) wire it into the SAME stamp-hook instance as `onDispatchPhase` — a second instance would race the running flip.
- **Honest-pin resolvers (`lib/tunables.ts`)**: `resolveWorkerPinnedLlm`/`resolveWorkerPinnedEffort` filter `resolveTunable` results to tiers `session`/`topic` only — `resolveTunable`'s `worker` tier IS `spec.default`, which D12 forbids feeding provenance. A configured static `args` pin counts as passed; catalog/config defaults and `spec.values[0]` never do.
