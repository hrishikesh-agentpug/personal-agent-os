# pa worker availability + cooldown (extracted from pa/CLAUDE.md 2026-11-27)

Full wording of the cooldown-retirement and worker-close-logging bullets whose rule
headlines stay in `pa/CLAUDE.md`. Read the named section before touching cooldown,
probe, quota-retirement or worker-close seams.

## § cooldown-recovery — retire on EVIDENCE through ONE authority (2026-11-13/14)

- **Cooldown auto-recovery (2026-11-13 stale-zclaude-bench; re-anchored 2026-11-14)**: cooldown entries retire on EVIDENCE, not only expiry — and every retirement funnels through ONE authority, `lib/worker-availability.ts`'s `retireNegative` (kinds `success`/`probe`/`measured`/`expiry`/`operator`). Every successful dispatch retires the worker's own records untargeted at worker-exec's success close (incl. the `<cli>::<model>` bench via the claimed cap tag — kind `success`), the `cooldown-recovery-probe` maintenance job hourly probes still-cooling probe-safe entries (never auth/terminal/unknown classes, never a zai worker inside the peak window, max 2/run, 60-min re-probe throttle in its ledger detail) with one tiny real dispatch, retiring candidate keys on exit 0 + non-empty output (kind `probe`), and BOTH the probe's pass-1 and `quota-poll`'s post-write consult the measured rung — a fresh quota measurement with recovered headroom retires stale SELF_HEALING records with no probe spent. Do not assume a recorded rate-limit-state entry outlives a success, a probe or a fresh measurement; `rate-limits.ts`'s reader exports (incl. `clearWorkerCooldown`) are compat delegations to the module. Pins: `tests/worker-exec-cooldown-clear-success.test.ts` (CC-1–4), `tests/cooldown-recovery-probe.test.ts` (PROBE-C1–C11), `tests/worker-availability.test.ts`.

## § worker-close-context — exit context on every close row (AI-472, 2026-10-17)

- **Every worker close logs its exit context (2026-10-17, AI-472, `e4c5c2e`)**: both close rows (`spawn-failed` warn, `spawn-exited` debug) carry `exitSignal` + `lastActivityAgeMs`, and every runner-side kill (`killWithMessage`/`killWithSummary`/`killWithSuccess`) stamps `runnerKillNote` (a self-exited crash leaves it undefined). Clean exits also carry `stderrBytes` + a bounded `stderrTail`; crash rows keep the full 8KB `stderr` (D9 `stderr_excerpt` contract untouched).

## § worker-close-context-and-ceilings — close context + ceilings follow signs of life (2026-10-17 to 2026-11-26)

Moved verbatim from pa/CLAUDE.md, 2026-12-01.

- **Every worker close logs its exit context (2026-10-17, AI-472, `e4c5c2e`)**: close rows carry `exitSignal` + `lastActivityAgeMs`, kills stamp `runnerKillNote`, crash rows keep the full 8KB `stderr` (D9 `stderr_excerpt` untouched); fields: `docs/pa-worker-availability.md` § worker-close-context. **Worker-run ceiling (2026-10-18)**: the lane watchdog's worker-run exemption has a finite ceiling; breach tree-kills — not an agy fault prefix, no cooldown; mechanics: `docs/bot-reliability-internals.md` § Topic lane watchdog. **Ceilings follow SIGNS OF LIFE, never the clock (operator 2026-11-24/25 + 2026-11-26; `8ad429c`/`05751d0`)**: the lane-worker idle ceiling (`PA_PWA_LANE_WORKER_CEILING_MS`, def 45 min) counts SILENCE since the last heartbeat — tee output or a progress event touches `PA_LANE_HEARTBEAT_FILE` (`task_telemetry.py`), so non-streaming CLIs heartbeat; alive ⇒ defer + re-arm; never-heartbeated dies at first fire. worker-exec's hard max re-arms INDEFINITELY on signs of life — NO cap (the built 12-h cap was dropped on operator order); only dual-channel silence reaches the evaluator/2-extension ladder; verdicts are logged; relocated Claude config dir followed (INT-4 `03d3f33`). NEVER restore wall-clock ceilings or a fixed cap; mechanics: `lane-engine/executor.ts` header.

## § pa-admit-reader — pa admit reads persisted state (2026-10-28)

Moved verbatim from pa/CLAUDE.md, 2026-12-01.

- **`pa admit` is a READER of persisted state, never a sampler (2026-10-28, ga-05)**: a one-shot CLI cannot measure, so the no-`over` caller (worker-exec's dispatch admission) of `memoryAdmission` throttled-persists `{savedAtMs, episodeActive, commitFreeMb, commitSampledAtMs}` to `PA_HOME/pressure-admission-state.json` (15 s heartbeat/on change, tmp+rename, skipped when PA_HOME unset), and `runAdmitCommand` feeds it back via the `over` overrides. Invariants: passing `over` NEVER persists; missing/stale/corrupt state fails OPEN (admit, exit 0) — the deny path is only real with fresh persisted state. `dynamic-slots.test.ts` suppresses the real writer/reader in `beforeEach` (new tests inherit the no-op seams — inject your own capturer to assert persistence; `_resetForTest()` restores).
