# Glossary

One meaning per term, as implemented. Every entry names where it lives in the code — verify there before building on a definition. Terms are settled; a definition here is not an invitation to re-derive it.

## Turn

A task row in a conversation. What distinguishes turns is `origin`, which records who wrote the request text and whether the bubble is shown. Origins are stamped by `projects/voice-inbox/scripts/create_conversation_task.py` (`--origin`) and read via `turnOriginsByTaskId` in `projects/voice-inbox/src/ledger.ts`.

## Turn origins

- `operator` — the user's own message; the bubble is shown as theirs.
- `system` — machine-authored, the reminder-resume handoff; the bubble is HIDDEN.
- `orchestration` — RETIRED 2026-10-28. It stamped the dedicated ledger turn a free stack waterfall run was launched with; the run is now an internal construct of the operator turn it serves (its progress posts into that turn's task id, `LANE_TASK_ID`), so no writer mints the origin. Historic rows remain ordinary data; the archive migration still skips them.

The rule: `system` hides because nothing human asked for it. `MACHINE_TURN_ORIGINS` treats only `system` as a machine turn.

## Free stack waterfall

The detached execution waterfall for code-change work on free models: one self-contained brief per job, processed by `pa/scripts/free-stack/lane.sh` (the runner; `lane-v2.sh` is its current revision). Launched detached by `launch-lane.ps1`; serves an operator turn by posting plain progress into that turn's task id via `LANE_TASK_ID`.

## The word "lane" (three meanings)

1. **free-stack lane → free stack waterfall** — the ONLY renamed construct: the detached free-model execution waterfall (`lane.sh`/`lane-v2.sh`/`launch-lane.ps1`; identifiers, filenames and `LANE_TASK_ID` keep the old spelling).
2. **per-topic lane** — the bot's `topicPending` chain (`main.ts`) and its `lane-watchdog.ts` supervisor.
3. **lane engine** — `pa/src/lib/lane-engine/` (module path unchanged), the unified executor for both channels.

Identifiers, file names, env vars and store names keep `lane` everywhere.

## Escalation router

`pa/src/lib/maintenance/jobs/async-escalation-router.ts`. A once-a-minute job that reads the async-work registry, selects escalated rows, and dedups one delivery per escalation. It hands each delivery to `deliverOperatorOutput`.

## Registry (async work)

`readLiveAsyncWork` in `pa/src/lib/observations.ts`. Rows live in `~/.pa/observations/dispatch-lane-*.jsonl`, written by `lane.sh`'s `async_emit` on state transitions. Each row names the operator turn its run serves via `LANE_TASK_ID` — that is how a conversation learns it has a live background run (`orchestration_active`).

## Orchestrating session (RETIRED)

The CLI session that watched for free-stack escalations. The escalation router replaced it. Root `CLAUDE.md` still carries the stale phrase "the orchestrating session owns every fallback"; read it as retired.

## Orchestrator-mode topic

Unrelated to all of the above. A topic dispatch mode where every in-place turn becomes its own execution thread.

## Closing rule

If a term in this glossary does not match what you are building, stop and ask rather than picking the nearest meaning.
