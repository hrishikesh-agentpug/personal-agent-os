# Brain topic — glance (voice-inbox)

Detail for `projects/voice-inbox/CLAUDE.md`; relocated 2026-11-27 (brain modularization, operator 2026-11-27). Read the § named in the parent pointer before touching the matching seams.

## § Glance lines

- **Glance lines (2026-11-10)**: a Glance-answered task is NOT a turn — `hiddenTurnSql` (ledger.ts) hides it from every render/summarize reader except RECENT_CANDIDATES_SQL; the detail attaches it to its target turn as `glance_lines` (`glance_for`, else the turn live at answer time), rendered as ONE work-log line. Rule: docs/model-router.md § Glance placement; mechanics: FEATURE-NOTES § glance-status-section.

## § Glance pre-check semantics

- **Glance pre-check semantics (2026-10-31/11-10)**: `task_complete.py --glance` (a BOOLEAN argparse flag — never add it to `VALUE_FLAGS`) does three things at once: (1) opens the `glance` conditional edge `received -> done` in `transition_task` (`allow_received_with_glance` — a glance ping completes WITHOUT ever routing; without the flag a received task still cannot complete), (2) stamps `glance: true` on the `task.completed` payload (both `--task` and `--create` paths), (3) nothing else. The briefing twins skip glance-completed turns EXCEPT the conversation's TRAILING glance run — the only "direct reply to a quick-check" shape the ledger can express (`conversation_id` ALWAYS names the conversation's ROOT task (schema v3); zero real rows point at a non-root task, so any `conversation_id == <glance task id>` predicate is dead code). Pins: `tests/test_glance_briefing_ephemerality.py` + `sync-twins.test.ts` three-way chase-vocab pin (route_task.py tuple == status-chase.ts == pa glance.ts — edit ALL THREE in one commit). **Chase filler-drop (WP-G8)**: twins drop filler words before matching (`CHASE_FILLER_RE` byte-identical ×3; bare `update`/`updates` exact-only); ONE case set: `tests/fixtures/status-chase-cases.json` (27 rows), iterated by every twin test; python PT1–PT5 drive route_task via `GLANCE_G8_ROUTE_TASK`, task_steer via `GLANCE_G8_SCRIPTS_DIR`. Mechanics: FEATURE-NOTES § glance-status-section.
