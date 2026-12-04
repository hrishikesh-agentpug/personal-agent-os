> **RETIRED (WP-12, 2026-11-15): the Telegram bot tree (`projects/telegram-bot/`) was removed. This document describes frozen history — nothing here describes a live surface any more. Live lane-engine detail lives in `docs/bot-orchestrator-threads.md`'s successor surfaces in the voice-inbox tree.

# Telegram bot launch cadence

Auto-load pointer: `projects/telegram-bot/CLAUDE.md` links here. Extracted under the
brain-file size budget doctrine (`docs/CONVENTIONS.md`, "Brain-file organization") on
2026-09-10. Audience: anyone debugging why the bot did not restart after a crash, or
changing how often Task Scheduler checks it.

## Task Scheduler cadence

Task Scheduler runs the bot's launcher on a repeating schedule with
`-MultipleInstances Ignore`, so an already-running instance blocks a new one from
starting. A persistent HTTP 409 from Telegram (another process already polling the same
bot token) is resolved by rotating the token through BotFather, not by restarting the
process.

## PID-liveness gate

`run-bot-hidden.vbs` checks whether the process recorded in `telegram-bot.lock` is still
alive before it does anything else. The check reads the lock's PID through a hidden
`tasklist` pipeline, filtered on both PID and image name and piped through `find`,
described fully in the 2026-09-10 launch-cadence wave's design record, section S1.

That check runs before the 409-rotation block and before spawning node. A healthy
per-minute tick therefore costs one `tasklist` call rather than a full cold node launch —
the voice-inbox app's own launcher uses the same pattern.

Gotcha when testing the launcher by hand (found 2026-09-13): the gate's `find` resolves
through the inherited PATH. From a Claude/git-bash session, Git's `/usr/bin` shadows
System32, so `find /I` is GNU find, the pipeline exits 1, and the gate reads the live bot
as dead. Task Scheduler's own environment has the system PATH and is unaffected. To drive
the launcher from a dev shell, prefix the invocation with a cleaned PATH (System32 +
nodejs first).

The gate is pinned by `src/tests/launcher-vbs.test.ts`. That file is excluded from the
public mirror and skips gracefully when it is absent.

## Deploy-staleness watchdog

A live bot still serves the code it started with — Node does not hot-reload — so when the
liveness gate finds the bot ALIVE, the tick now also checks deployment freshness before
quitting. `scripts/build.mjs` writes `dist/BUILD_INFO` (`{"commit":"<full sha>","dirty":<bool>}`,
compact, best-effort — a write error only warns) as the last step of every successful build,
beside the existing `.build-stamp` whose mtime the in-process self-restart job compares.
`dirty` comes from `git status --porcelain -- projects/telegram-bot` and fails closed
(defaults true, cleared only by a zero-exit git call), so a broken git never arms the
watchdog.

On each alive tick the launcher reads BUILD_INFO and, only when it says `"dirty":false`
(exact compact substring — the VBScript has no JSON parser), runs one hidden PowerShell
probe comparing `dist/main.js`'s mtime against the bot process's start time, both as UTC.
The probe writes its verdict to a temp file — 0 = stale deploy, 1 = fresh, 2 = probe
error — and the launcher polls for it, giving up after 20 seconds; a wedged probe is
additionally self-terminated by an in-process 15s timer so no orphan accumulates.
Verdict 0 = stale deploy: the launcher appends a timestamped decision line to
`~/.pa/logs/telegram-bot.log` and runs `pa bot restart` — the graceful sentinel path; the
bot finishes in-flight work, exits, and the next tick relaunches it on the new dist.
Verdict 1 = fresh (the normal tick). Verdict 2, a spawn failure, or no verdict within the
deadline = logged, no restart.

The pa-dist arm (2026-11-06): a fresh bot dist is not enough. The bot loads `pa/dist`
IN-PROCESS (model router, routing provenance, the lane engine), so a pa-only rebuild
left the running bot serving old router code — the 2026-11-05/06 incident, about a day
of model-less provenance stamps. When the bot arm reads the bot dist FRESH, the tick now
runs a second probe comparing the bot process start against `pa/dist` freshness.

The probe mirrors pa's own stamp convention. `pa/scripts/build.mjs` writes
`pa/dist/.build-stamp` (`{"builtAt",...}` JSON) as the last step of every successful
build — the same file pa's `assertDistFresh` reads, so there is no second stamp format.
The probe parses the stamp's `builtAt` and `pa/dist/src/lib/model-router/router.js`'s
mtime, both UTC, with the same verdict contract (0 stale / 1 fresh / 2 error). Bounds
are the same too: unawaited spawn, 20s poll deadline, 15s in-probe self-termination.

Stale requires BOTH router.js newer than the process start AND router.js not newer
than `builtAt`. A router.js newer than the stamp is a build still in flight, so rapid
rebuilds coalesce into ONE restart once the last build stamps (the settle check,
mirroring `assertDistFresh`'s src-newer arm). The launcher cannot run git at runtime
(pinned), so unlike the bot arm there is no cleanliness gate: the stamp's `builtAt` is
the gate.

Fail-safe direction is identical. A missing stamp skips the probe; an unreadable
stamp, a missing router, a spawn failure, or no verdict are logged and never restart.
The restart is the same graceful `pa bot restart` sentinel, logged as
`stale pa deploy detected ...`. Pinned by `src/tests/launcher-vbs.test.ts`: canonical
lines plus behavioral probes that run the extracted probe PowerShell against temp
fixtures.

Starvation incident (fixed 2026-09-13): the original launcher awaited the node it spawned
(`WshShell.Run …, 0, True`), so a launcher instance lived exactly as long as the bot it
had started. With the task's IgnoreNew policy, every later tick was then refused
(0x800710E0 — "instance refused/already running") and the liveness gate plus this
watchdog never executed at all in production, however correct the script on disk was.
The node launch is now unawaited — the launcher always terminates promptly (sub-second
on the launch path, at most ~40s on an alive tick when both staleness probes run) — and
awaiting a child is allowed only for the sub-second tasklist gate. Both properties are
pinned by the launcher tests.

Fail-safe direction, pinned by the tests: a dirty build (mid-wave tree), a missing or
unparsable stamp, or any probe failure (including a probe that never returns a verdict)
never restarts — worst case is the old launch-only behavior. This watchdog never
force-kills the bot (contrast the catchup watchdog, which may kill its own proven-wedged
loop).

The `dirty` flag covers `projects/telegram-bot` only, yet the bot imports `pa/dist` at
runtime. A clean bot tree beside a pa build from a dirty pa tree therefore restarts the bot
onto uncommitted pa code. Before any pa build that a bot restart may follow, check that
`git status --short pa/src` prints nothing.

What this watchdog deliberately does NOT cover: the catchup loop. `pa catchup --loop`
loads `pa/dist` in-process with the same staleness exposure. Its surfaces are minimal
and a surprise restart there is more disruptive than the exposure warrants, so the
pa-dist arm (2026-11-06) was scoped to the bot only. Catchup stays flag-only: after a
pa deploy, stop/start it by hand (the documented manual recipe), and check its code age
(pid start vs `pa/dist` mtime), as with the voice-inbox server.
