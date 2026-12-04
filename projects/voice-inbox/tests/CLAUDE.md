# Python suite harness

Gotchas for the python suite under `tests/` (auto-loads on `tests/` reads; parent: `projects/voice-inbox/CLAUDE.md`).

- **`tests/test_cross_channel_join.py` (J-suite) is 7-red at HEAD — foreign, not glue (2026-11-16)**: its `make_case` seeds `conversation_id` ("vi-…00b") DIFFERENT from the root task's id ("vi-…00a"), but the 2026-11-14 root-lineage rewrite of `create_conversation_task.py` resolves the armed row by `WHERE task_id = <passed id>` — a bare conversation id that is no task's id now answers `no task found`. Repro proven with the glue fixes reverted (byte-identical failure at HEAD). Fixing it needs a wave decision (re-seed the fixture world to the v3 invariant vs widen the lookup), not a builder patch.
- Schema-v24 test gotchas (2026-11-13): rewind fixtures (V21-1/V22-1) must DROP columns NEWER than the rewound version too. A rewind that leaves a later column before the re-added ones fails the tail-order assert spuriously.
- A written-date counter pin ("counted at HEAD <date>") can be stale AT HEAD itself (2026-11-13: the transition_task counter sat at 15 pinned, 16 real). AST-count `git show HEAD:` copies of the scripts before trusting the pinned number.
