# pa gate runner + run-tests wrappers — extracted brain detail

Detail for `pa/scripts/gate-push.mjs`, the cheap-push lane, the per-file gate
journal (`pa/scripts/file-journal-reporter.mjs`) and the `run-tests.mjs`
wrappers. Read the named § before touching that machinery. (Sub-file of
`pa/scripts/CLAUDE.md`; not auto-loaded — the pointer there is the trigger.)

## § gate-push — gate-push.mjs + runner concurrency (2026-10-30 push-gate durability wave)

- **`pa/scripts/gate-push.mjs` is the push skill's Step-2.3 gate runner** (replaced the inline shell one-liner): FIVE phases in CI-mirror order (pa-build, vi-build, pa-test, vi-test, py-test — do NOT reorder; the bot-build/bot-test phases died with projects/telegram-bot at WP-12, 2026-11-16, and LOCK_HASH_FILES dropped the bot lockfile the same day; vi-test joined 2026-11-26 gate-radius wave — CI runs `npm test` in projects/voice-inbox and the gate did not), each phase result journaled to `<PA_HOME>/gate-journal/<HEAD-sha>.json` (tmp+rename; OUTSIDE the worktree — the skill deletes the worktree after every gate). On a re-run of the SAME sha, phases already `green` in the journal are skipped (`journal-skip:` lines), so a gate killed mid-run resumes where it died. **RUN EVERY LEG (2026-11-26):** a failed or timed-out TEST phase (pa-test/vi-test/py-test) is journaled and the remaining legs STILL run — the old stop-at-first-red let a suite red at base mask every later leg; after the loop `gate: FAILED phases: <names in run order>` prints, the lockfile-hash store is SKIPPED (it certifies a fully green gate), and the exit is the FIRST failed leg's code (124 if that one timed out). A failed BUILD phase (pa-build/vi-build) still stops immediately (`— journal updated, remaining phases skipped`): tests over a broken build prove nothing. The final stdout line is always `GATE_EXIT=<n>` (the skill's `grep -c GATE_EXIT` poll). `PA_GATE_JOURNAL=0` disables journal reads AND writes (clean re-run). On a fully green gate it writes the lockfile-hash store (`<worktree>.lock-hashes.json`, byte-identical to `git hash-object ... | tr '\n' ' '`) exactly as the old one-liner did — that store is independent of the journal flag. Test injection: `--commands <json>` (name-keyed `{cwd, command}` overrides) + `--journal-dir`; never pass either in a real gate. Pinned by `pa/scripts/tests/test_gate_push_journal.py` (temp git repo + marker commands; never real npm, never the real PA_HOME) **for the build-phase stop path and lane mechanics** and by `pa/tests/gate-blast-radius-e2e.test.ts` (2026-11-26: real gate on a throwaway git repo, no `--commands` injection — the run-every-leg, PA_GATE_BASE and vi-radius contracts). **Gotcha for future phase/lock changes:** the python suite spins the gate via `--commands`/`--journal-dir` injection — a phase deleted or renamed in `PHASES`/`LOCK_HASH_FILES` must be swept from `PHASE_NAMES`, both `lock_files` lists, `_build_commands_file`, the failure-test's injected phase and every lane assert the SAME wave, or the suite reds (18 reds for 119 days here; the vi-test addition 2026-11-26 has NOT yet been swept there — its `PHASE_NAMES` still lists four phases and its pa-test-failure test still pins the old stop-at-first-red, so it needs the same-wave sweep).
- **Per-phase wall-clock cap (2026-10-31 npm-test-speed wave)**: each phase runs under `PA_GATE_PHASE_TIMEOUT_MS` (default 3600000 = 60 min; positive-int override, junk/0 falls to default, NO disable path). On breach the phase's whole process TREE is killed (Windows `taskkill /T /F` — `spawnSync`'s own `timeout` only kills cmd.exe and the npm→node--test→children tree below survives), the phase is journaled `failed` with `reason:'timeout'` (never `green` — a re-run re-runs it), the message names the phase + cap, and `GATE_EXIT=124`. Why: two gates on 2026-10-30 wedged 3h+ when the pa-test phase's `node --test` parent spun at 100% CPU with its last-started child blocked on a full stdout pipe — unbounded until now. Attribution gotcha (pinned by the red-first test): the force-killed child's silent `close` (exit 1) races the timer handler — set the killed-by-cap flag BEFORE `killTree()` and attribute in the close handler, or the timeout reads as a plain failure. runGate/main are async now; the script is still CLI-only (import guard).
- **Runner concurrency is memory-adaptive (2026-10-30)**: both run-tests.mjs wrappers (pa, voice-inbox; the telegram-bot wrapper was deleted with the bot, 2026-11-17) export `chooseTestConcurrency(freememBytes, env)` — 1 under 3 GB free, 2 under 5 GB, otherwise omit `--test-concurrency` (Node default); `PA_TEST_CONCURRENCY=<positive int>` overrides. `os.freemem()` is an approximation (one instant of system-wide free pages). Keep the three copies identical — the pa test loads all three and would catch drift. The wrappers are import-guarded now (`main()` runs only when directly invoked): a test may `require()` any run-tests.mjs without starting a suite — before the guard, requiring bot/vi's wrapper EXECUTED a full nested suite run (hit live during this wave's red proof, including an unintended inline bot dist rebuild via the AI-255 arm).

## § cheap-lane — cheap-push lane (2026-11-01 gateperf wave)

- **`gate-push.mjs` classifies the pending diff before the phases run** (`<base>...HEAD` in the worktree — `<base>` is `PA_GATE_BASE=<ref>` when set and non-empty (2026-11-26 gate-radius wave: phase work is never pushed, so origin/main is usually absent on a working branch and the lane fell back to full every time), else `origin/main`; a NON-resolving PA_GATE_BASE logs `PA_GATE_BASE=<ref> does not resolve — full gate` and runs full — NEVER a silent fallback to origin/main; a resolving one logs `cheap-lane: base <ref> (PA_GATE_BASE)` and rides the journal doc as `base`): docs/markdown-only → the three test suites are journaled `skipped` (builds still run); tests-only → each test phase runs ONLY the touched files (`npm test -- <basenames>` / per-file `unittest discover` chained with `&&`); ≤5 non-doc non-test code files → BLAST-RADIUS lane (test files whose source mentions a changed module's stem — SUBSTRING match, over-matches by design; a short stem like `bus` matching extra green files is the cheap direction). Radius code paths are `pa/src/**` AND `projects/voice-inbox/src/**` excluding its test files (2026-11-26) — `voice-inbox/public`, `voice-inbox/scripts`, python, and everything else stay out → full; gate test roots are `pa/tests`, `pa/scripts/tests/test_*.py`, and `projects/voice-inbox/src/tests/*.test.ts` (2026-11-26), and every changed stem (plus its one-hop expansion over BOTH src trees) is matched against ALL roots, so a `pa/src` change pulls in vi tests that mention it and vice versa; a hit lands in the phase that owns that root (`vi-test: npm test -- <sorted basenames>`). The code lane's zero-tests rule spans BOTH JS suites: pa AND vi sets both empty → FULL (`empty blast radius`); an empty set in ONE suite is a scoped skip (`code lane (no <pa|voice-inbox|python> test mentions a changed module)`), so a vi-only change with no pa mention no longer falls to full. Anything uncertain → FULL. Fail direction is ALWAYS toward full: no base ref, a changed tests-dir helper (non-`.test.` file under `tests/`), `package*.json`/`tsconfig*`/`.github/`, a test outside the gate test roots, or a plan that would run zero tests all fall back. `PA_GATE_FULL=1` forces full. `--commands` injection still wins over lane COMMANDS, but a lane SKIP wins over injection. The lane chosen rides the journal doc's `lane` field. Classification/plan builders are exported (`classifyChangedFiles`, `buildLanePlan`, `blastRadiusTestFiles`) — pinned by `pa/tests/gate-cheap-lane.test.ts` (pure) + `test_gate_push_journal.py::GatePushLaneTestCase` (CLI-level, fake npm on PATH records the exact scoped command). Hardening pass, same wave (deep-recheck batch): diff parsed `--no-renames -z` (renamed/deleted files stay in the radius); a docs lane diff ALSO runs doc-reading tests (`DOC_READER_RE` over test sources — a doc a test reads no longer goes unverified); an empty pending diff is a FULL gate. Pinned by `pa/tests/gate-lane-hardening.test.ts` + `pa/tests/gate-blast-radius-e2e.test.ts` (2026-11-26: end-to-end on a throwaway git repo — PA_GATE_BASE resolve/no-resolve/unset, vi radius split, run-every-leg).

## § file-journal — per-file gate journal (2026-11-01 gateperf wave)

- **Every gate phase runs with `PA_GATE_SHA` in its env.** run-tests.mjs (pa wrapper ONLY — bot/vi copies not yet taught) journals per-FILE greens to `<PA_HOME>/gate-journal/<sha>.files.json` when it sees it (respecting `PA_GATE_JOURNAL=0`), recording the effective concurrency. Per-FILE verdicts are NOT parseable from default TAP on Node 22 (top-level tests hoist; green files appear with no path) — the producer is the custom reporter `pa/scripts/file-journal-reporter.mjs`, registered alongside tap→stdout and appending ndjson pass/fail events to `<sha>.events.ndjson`. Key subtlety: the gate's phase-cap tree-kill gives run-tests.mjs NO close handler, so the journal write never happens for a killed run — the reporter's INCREMENTAL appends are the durable record; the next run of the same sha harvests the events file's greens, THEN truncates it. Hardening (2026-11-01, verifier F1/F7/F8): (1) **green needs a POSITIVE file-level completion signal** — a passing file emits NO file-level `test:pass` on Node 22, so subtest passes prove nothing (a file killed after its first passing subtest has pass events); the reporter forwards node's per-file `test:summary` as `{type:'file:done', success}` and `parseFileJournalEvents` marks green only on `file:done` success:true with no `test:fail` for the file (same rule on tee harvest; no `file:done` = re-run; a Node without `test:summary` journals nothing green — safe direction). (2) **Persist before truncate**: `prepareFileJournal` writes the merged `<sha>.files.json` (tmp+rename) BEFORE truncating the tee, and a failed persist leaves the tee intact, so a run 2 killed early cannot lose run 1's greens. (3) **One key function** — `normalizeJournalKey` (exported by the reporter, imported by run-tests as `normFilePath`): path.resolve + realpath when the path exists + forward slashes + lowercase drive letter, applied in BOTH producer and parser (real events mixed `C:\Users` and `D:\Users` spellings of one file via a junction); any `test:fail` whose BASENAME matches a candidate also fails it (fail direction). Only GREEN files skip; greens are same-sha-only (the filename carries the sha). Interactive/scoped runs (no `PA_GATE_SHA`) are byte-identical to before. Lifecycle functions exported from run-tests.mjs (`prepareFileJournal`, `recordFileJournal`, `parseFileJournalEvents`, …), pinned in `gate-cheap-lane.test.ts` against a REAL spawned `node --test` run.

## § run-tests-ci — run-tests.mjs CI-portability (2026-11-01 CI wave)

- **The `node --test` argv is BATCHED** (`chunkTestFilesByArgv`, 20k-char
  budget, batches sequential): Windows CreateProcess caps one command line at
  ~32k chars and a CI checkout (`D:\a\<org>\<repo>\...`) stretches all ~484
  test paths past it — spawn ENAMETOOLONG before a single test ran (run
  41328529956, windows-latest). Batches concatenate TAP + journal events, so
  the dark-file detector and the file journal each still judge the whole run;
  any batch's nonzero exit fails the run. Pinned by `run-tests-wrapper.test.ts`
  against a CI-shaped 484-file list. The bot/vi wrapper copies do NOT have the
  batcher — same fix needed there when their suites outgrow the cap (they
  carry ~200/… files; check before "porting" by reflex).
- **`invokedDirectly()` must compare REALPATHS** (added to the guard's
  fallback arm): Node canonicalizes `import.meta.url` through realpath, so a
  runner spawned via a non-canonical path (macos tmpdirs under the
  `/var → /private/var` symlink; a junction) never matched textually and
  main() silently never ran — exit 0, ZERO output (run 41328529956, macos;
  killed the AI-180 sandbox test 114). Can-fail pinned by the junction-spawn
  test in `build-lock.test.ts`. **All THREE wrappers (pa, bot, vi) carry the
  realpath compare now** (bot+vi fixed 2026-11-02, `87a7cf3`, mirroring
  5a178a4) — keep the three copies identical when editing the guard.
  Windows node canonicalizes junctions in `import.meta.url` EXACTLY like
  macos `/var` symlinks, so the junction-spawn can-fail reproduces
  cross-platform: spawn `node <junction>/scripts/run-tests.mjs --doesnotexist`
  — old guard = silent exit 0, fixed = loud `No test files matched` exit 1.
  Can-fail-revert trap: `git show HEAD:<one file>` to stage the old-guard
  proof also reverts that file's `realpathSync` IMPORT — re-apply the whole
  file, not just the function, or the restored guard dies on ReferenceError
  inside the outer catch and still reads as a (false) no-op.

## § run-tests-legc — run-tests.mjs Leg-C hardening (2026-11-02, pa wrapper only)

- **Every pa batch spawn carries `--test-force-exit` + a per-shard wall-clock
  bound** (`chooseShardTimeoutMs`, `PA_TEST_SHARD_TIMEOUT_MS`, default 45 min,
  no disable path; `buildTestArgs`/`spawnTestBatch` exported for pins). Two CI
  occurrences of the same windows hang (second: run 41413249593, ~71 min with
  no verdict). THREE layers, each load-bearing: force-exit (runner exits after
  tests complete — TAP + journal verdicts already written), the **exit-grace
  settle** (a test process lingering past its tests INHERITS the runner's pipe
  handles, so `'close'` never fires even after a force-exited runner is gone —
  `'exit'` + 10 s grace settles on the buffered TAP; verified live with a
  lingering-handle fixture), and the shard bound (tree-kill `taskkill /T /F`,
  exit 124 = the gate phase-cap convention, TAP-tail diagnostic, dark-file
  check skipped over a killed stream). `--test-timeout` does NOT cover this
  class — run 41413249593 had it armed and hung anyway (it bounds a TEST, not
  the post-suite linger). Bot/vi wrappers unchanged — port all three layers
  together if their suites ever hang, never force-exit alone (it does not fix
  the hang by itself).
- **Dropping the positional file spread from the `node --test` argv makes
  every batch DISCOVERY-run the whole dist** (first draft of buildTestArgs,
  2026-11-02, caught by its own E2E): filters keep working (`n=1` selected)
  but the spawn ignores them, every scoped run silently becomes the full
  suite, and the discovery child's TAP interleaves into the caller's log
  looking like a filter failure. **And a CORE flag placed AFTER the files is
  never parsed at all** — node stops parsing its own options at the first
  positional, so `--test-force-exit` trailing the file list silently
  deactivates (proven 0.3 s vs hang on the identical command flipped); the
  trailing `--test-reporter*` args only ever worked because those are
  runner-parsed. Rule: ALL options lead, the file list is the argv tail. The
  wrapper pin asserts exactly that shape — keep it when touching
  buildTestArgs.
