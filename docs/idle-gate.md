# Idle gate

The idle gate lets scheduled work wait for an idle operator. It is idle-preferred and deadline-normal: a gated item runs as soon as the operator goes quiet, and runs anyway once its deadline passes. Manual runs (`pa run`, the Run-now button, `pa maintenance run`) always bypass the gate.

Two modules implement it: `pa/src/lib/operator-activity.ts` produces one activity verdict, and `pa/src/lib/idle-gate.ts` holds the gate core, the deferral records and the start envelopes. Thresholds live in the `idle:` config block (`docs/CONFIGURATION.md` § IdleConfig).

## What counts as idle

The operator is idle when nothing happened recently across six activity sources. The default quiet window is 30 minutes (`idle_after_minutes`, 5–720). Sources are read in a fixed order; the first active reading stops the evaluation, so costlier sources are usually never read. The verdict is cached for 50 seconds and shared across the catchup lanes.

| # | Source | What it reads | Status rules |
|---|---|---|---|
| 1 | `dispatch` | Blackboard locks on `topic-` / `task-` resources (operator dispatches). | A live operator dispatch is active. |
| 2 | `archive` | The newest user turn in the conversation archive. | Absent file means no activity recorded. |
| 3 | `ledger` | Voice/text task creation and answered input requests in the voice-inbox ledger. | Absent file means no activity recorded. |
| 4 | `bus` | The freshest bus cursor among live-pid sessions with `hooks` / `acp` capabilities. | An empty registry means no sessions. |
| 5 | `observed` | File-edit observations by interactive agent sessions (hook, plugin and Codex owners). | Window owners are dispatches, not operator activity. |
| 6 | `input` | Windows keyboard/mouse idle time. | Windows only; `off` or another OS reads unavailable. |

Unknown does not mean idle. A store that does not exist reads as "no activity recorded" — a fresh install without the bot or the app is knowably quiet. A source that fails to read (IO, parse, SQLite or probe error) makes the verdict **active**, and so does zero usable readings. Such a reason starts with `unknown:`, and `pa status` shows it.

## Gated skills

A skill opts in through three frontmatter fields:

| Field | Type | Default | Effect |
|---|---|---|---|
| `run_when` | `'idle' \| 'always'` | `'always'` | `'idle'` defers an overdue run while the operator is active. |
| `idle_deadline_hours` | number | `idle.deadline_hours` (6) | Deadline, above 0 and at most 24. Only read when `run_when: idle`. |
| `holds` | string[] | `[cwd]` | What the skill writes; named in the start envelope. |

`pa catchup` partitions overdue skills in the order cost_tier → idle → failure backoff. A gated skill is due at the first cron occurrence after its last success; a never-run skill anchors on the due time its first deferral recorded, so a frequent cron cannot push the deadline away. Each pass records one deferral in `~/.pa/logs/<skill>/idle-gate.json` — `version`, `skill`, `lastSuccessAt`, `dueAt`, `deadlineAt`, `firstDeferredAt`, `lastDeferredAt`, `deferrals`, `lastReason`, `lastRelease` — and a skill already released for a due time is not re-gated.

Two protections bound deferral. The starvation backstop releases a skill whose first deferral is older than its deadline plus 1 h, with one warn page. `staleness-check` widens both of its thresholds by the idle deadline, so a healthy gated skill never reads stale on a normal deferral.

## Gated maintenance jobs

A pa-host job opts in with `runWhen: 'idle'` in its registry declaration; `idleDeadlineMs` overrides the deadline (above 0, at most 24 h) and `holds` names what the job writes (default: its targets' resolved paths). A job may instead anchor its due time and idle deadline on wall-clock times (`dueAtClock`/`deadlineClock`, machine-local `'HH:MM'`) instead of a duration; the shipped `end-of-day-commit` job uses 22:30/06:00. While the operator is active, each pass skips the job with `skip: operator-active` and stamps `idleDeferredSince` in the ledger. The `Maintenance job suppressed` page fires only past `everyMs` plus the deadline plus 1 h. A gated run records `lastRunGate` and clears `idleDeferredSince`.

## The start envelope

Every gated start bus-messages the operator's recently active agent sessions. A recipient is a session whose registry row carries `hooks` or `acp`, whose pid is alive, and whose bus cursor is fresher than 5 minutes — the bus's own live-arm definition, so the drain never spawns a worker to read an envelope that needs no reply. The message comes from `pa-idle-gate@<repo slug>`, starts `[pa idle gate]`, names what started and why, lists its `holds`, and ends "no reply is needed". Gated edits still reach other sessions through the awareness publication (`pa claims`); the self-improver's code-fixer keeps its target-scoped gates, and memory consolidation takes the topic-names registry lock for merges.

## Surfaces

- `pa list` appends an `[idle-gated; ...]` note to gated skills' rows (deferred since, last release, or gate off).
- `pa status` prints an `idle gate:` line counting gated skills and jobs and naming what is deferred now.
- `pa maintenance status` prints `idle-deferred since` and `last run gate` per job, plus an `idle-gated skills` section.
- `pa maintenance list` prints `runWhen: idle (deadline ...)` for gated jobs.

## Knobs and the kill switch

| Knob | Default | Effect |
|---|---|---|
| `idle.idle_after_minutes` | `30` | Quiet minutes that count as idle (5–720). |
| `idle.deadline_hours` | `6` | A gated run waits at most this long after it falls due (up to 24). |
| `idle.input_source` | `'auto'` | Read OS keyboard/mouse idle, Windows only; `off` never reads it. |
| `PA_IDLE_GATE` | unset (on) | `0` switches the gate off: gated work runs on its normal schedule. |

`PA_IDLE_GATE` is read at call time from the calling process's own environment — never from `secrets.env`. The `pa catchup` loop reads it from the catchup process environment (a user environment variable on Windows), so changing it needs a loop restart. `pa list` and `pa status` read it from their own shell: after changing it, restart the loop and open a new shell before trusting their `gate off` rendering.

## Limitations

The input source is Windows-only and assumes an interactive-logon catchup task; on other platforms idle is judged from the other five sources, and the deadline still guarantees every run. Open but quiet agent sessions read idle — only recent activity counts. A deadline run re-anchors an `everyMs` job's next due time, so a gated daily job can drift later by up to its deadline; time-of-day deadlines are not yet expressible. The archive rotates before appending, so a rotation can briefly hide the operator's last chat turn and the `archive` source reads quiet for up to `idle_after_minutes`; the bus and input sources usually still read active, and the deadline guarantees the run.

## Gated-start announces and test hermeticity (AI-363, 2026-10-10)

Every `runWhen: 'idle'` registry job and every gated skill announces a gated-start bus envelope when it releases, so ANY newly added idle registry job breaks `pa/tests/catchup-idle-integration.test.ts`'s exactly-one-envelope pin: the job releases in the test's tick (a fresh temp ledger makes it due immediately) and announces a second `[pa idle gate]` envelope to the test's seeded recipient — through either wording arm (a controlled 2026-10-10 rerun saw promo-catalog-refresh release via the deadline arm; `idle: { input_source: 'off' }` makes the idle arm the deterministic pre-deadline path). Rule: a new idle registry job MUST be added to that test's `beforeEach` disable list in the same wave. This recurred twice (end-of-day-commit 2026-09-27, promo-catalog-refresh 2026-10-10); the wording ternary and the release records were never at fault — both announce sites pass the real decision gate.
