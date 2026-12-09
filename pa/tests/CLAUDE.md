# pa/tests — scoped brain (builders/verifiers in this area)

Gotchas learned while building WP-01 of the lane-learning wave (2026-11-13):

- **run-tests.mjs positional filter resolves against dist BEFORE the managed
  rebuild.** A brand-new `tests/*.test.ts` that is not compiled yet yields
  `No test files matched: <name>` and exit 1 — the auto-build never runs. Run
  `npm run build` once first (takes @build), then the scoped run works.
- **tsc compiles tests wholesale**, so a test importing a not-yet-existing
  export can never produce a run-level red: the suite's can-fail proof for new
  exports is necessarily at build level (TS2305/TS2353), captured against
  HEAD (use an isolated `git worktree` when the live tree has foreign
  in-flight files). Only-'ok'-is-success reminder: `statsFor` counts
  `outcome === 'ok'` as success, everything else as failure.
- **`TraceOutcome` vocabulary has no `'fail'`** ('ok'|'error'|'timeout'|
  'killed'|'failover' — pa/src/lib/turn-trace.ts). When a spec maps a non-zero
  exit to a telemetry-shaped `outcome`, 'fail' does not compile; use
  'timeout' for exit 124, 'error' otherwise. (A shipped lane diff shipped
  this bug and never built.)
- **Never restore file contents through the PowerShell pipeline**
  (`git show ... | Out-File -NoNewline` concatenates every pipeline line into
  ONE line — silent corruption caught only by tsc). Use a Git Bash `>`
  redirect and sha256-verify both sides.
- **Windows worktree teardown hazard:** remove any `mklink /J` junction with
  `cmd /c rmdir <junction>` BEFORE `git worktree remove --force` — a recursive
  delete can traverse the junction and wipe the real target (node_modules).
  Verify the target still exists afterwards.
- **Any new dep seam whose DEFAULT reads the operator's real config must be
  injected in the harness** (thread-brain-turns-job, 2026-11-13): `quietMsFn`
  defaults to a dynamic `config.js` import of `~/.pa/config.yaml`, so leaving
  it uninjected makes the suite non-hermetic and dependent on the operator's
  `idle.idle_after_minutes`. When adding a config-backed seam to a job, add it
  to that job's `makeHarness` defaults in the same edit.
- **A config field can have two defaults on purpose** — `idle.idle_after_minutes`
  falls back to 30 in idle-gate.ts (`DEFAULT_IDLE_AFTER_MINUTES`) but to 15 as
  the thread quiet window (`DEFAULT_THREAD_QUIET_MS`, operator directive
  2026-11-13). Mirroring a reader means mirroring its ACCESS PATH, not
  blindly its fallback number; check the spec's own named constant first.
- **During an active landing window, a freshly built dist goes AI-180-stale
  under your feet** (WP-B verify, 2026-11-14): the guard compares dist's
  recorded build-commit vs HEAD, and ANY session's landing moves HEAD between
  your build and your scoped run — the refusal (`built from X, but HEAD is Y`)
  is the cadence working, not a defect. Rebuild immediately before the run and
  expect one rebuild per landing; `PA_ALLOW_STALE_DIST=1` is not the answer
  here (a src change could ride the intervening commits unbuilt).
- **An existing control pin can pin the INCIDENT's failure shape, not the
  healthy path** (WP-7, 2026-11-14): `worker-pids-adoption.test.ts`'s
  "control: a genuine live worker descendant is still adopted" pinned
  dead-wrapper + live-descendant → adopted — exactly the output-dead-zombie
  shape the WP-7 rule declares defective. When a spec rule contradicts a pin,
  re-anchor the pin in the SAME edit and name the incident in the test title
  ("WP-7 re-anchor (vi-...)") so the next reader knows the pin moved on
  purpose. Audit every pin in a touched file against the new rule, not just
  the tests you add.
- **Per-describe helper copies are a real trap when reconciling fixtures**
  (voice-inbox-fallback, WP-1 reconciliation 2026-11-14): `buildContinuationPair`
  existed as TWO local describe-scoped copies (WP2 + WP3), and an Edit matched
  only the first — FB4 passed while FB5 stayed red on the identical failure in
  the same run. Before fixing a shared-looking test helper, `grep -n "function
  <name>"` the whole file and fix EVERY copy (or diff their bodies first —
  they drift).
- **The FIXTURE_SCHEMA_SQL AI-405 guard is now the drift catcher, and it
  fires at run time, not build time** (2026-11-14): the producer's v25 SSO
  columns (`google_sub`/`google_email`/`role` + partial unique index
  `tenants_google_sub` on `tenants`) landed without the hand-copy and the
  guard went red with `producer-only=[...]`. Same-wave contract: sync the
  hand-copy (columns AND indexes) whenever the producer schema moves; the
  guard red is the intended catch, never tune the guard's comparison.
- **A source-grep pin cannot survive prose that names the banned tokens**
  (availability-unification WP-A, 2026-11-14): a pin asserting the store src
  contains neither `dynamic-slots`/`model-concurrency`/`model-router` fired
  red on the module's own header comment that listed those tokens as banned.
  Grep pins over source text constrain comments too — write the prose with
  different words than the asserted-against strings.
- **The SPEC §9.2 patch-dist can-fail races concurrent foreign builds**
  (availability-unification WP-A, 2026-11-14): after mutating dist, a restore
  rebuild can FAIL on a foreign session's mid-edit src — your mutant then
  stays LIVE in dist (served to every process) until anyone's next successful
  build. Don't wait out the window: reverse the patch surgically (delete the
  unique injected line(s) and sha-verify against the pre-mutation bookend) —
  tsc output is deterministic, so the reversal restores the exact built bytes.
- **`pa run commit`'s survey can hold `skill-exclusive:git-workflow` for 10+
  minutes** (same WP, 2026-11-14): the commit skill runs `git log
  --name-only` history scans while holding the exclusive lock; TaskStop kills
  only the wrapper and the node child survives holding the lock. If you must
  abort one: sweep `Get-CimInstance Win32_Process` for the exact `pa.js run
  commit` command line, kill by captured PID, and let the stale blackboard
  entry reclaim by pid-liveness.
- **A dist line-patch mutant must stay syntactically valid or you get a
  wholesale module crash, not a targeted red** (availability-unification WP-C2,
  2026-11-14): dropping the trailing comma of the replaced object-literal line
  turned the mutant into a SyntaxError — every suite importing the module fails
  at require with 0 passes, which proves nothing about the check. After
  patching, `node -e "require('<dist module>')"` before running the suite; the
  can-fail red must be NAMED test(s), never a module-load crash.
- **A pure-consumer suite cannot catch a producer mutant — pin the seam at a
  runtime consumer instead** (same WP): model-router-floor injects health maps
  as fixtures, so neutering `availabilityHealthSnapshot` in dist leaves the
  floor suite green; the mutant is caught by the ladder suite's seeded-fact
  assertions, never by C2-R1's deepEqual — that is the DELEGATION pin (module
  snapshot vs compat snapshot), and it passes vacuously under the mutant
  because the compat export delegates to the same producer (errata
  2026-11-15: the named red is the seeded-fact assert,
  model-router-ladder.test.ts:709). When the
  brief's predicted red suite injects the dependency, the red lives in whatever
  test drives the REAL producer — locate it before claiming the can-fail
  failed.
- **Fixture/display names in new tests are FICTIONAL, never the operator's
  family** (profiles phase-3 WP-03 F1, 2026-11-15): person-shaped fixtures
  (`display_name`, tenant names, doc examples like `— <name>: prefers …`) must
  use invented names (e.g. `Asha`/`Vikram`). Real deployment names inside a
  `public-tracked` file make the placement row's `names:0` evidence a lie and
  leak family identity to the public mirror — genericize at write time, not
  at verify.
- **run-tests.mjs positional filter needs the FULL basename** (F4, 2026-11-15):
  `npm test -- notify.test` matches NOTHING (`matchesFilterName` compares the
  base against `name`, `name + '.test.js'`, and `name.replace(/\.test\.ts$/,
  '.test.js')` — a trailing `.test` with no `.ts` satisfies none). Pass
  `notify.test.ts` (or `notify`).
- **Consecutive changed-body sends inside the base window are
  dedup-suppressed** (F4, 2026-11-15): a CHANGED body resets to the base
  window but "never bypasses that base window", so a breaker test looping
  rapid same-key sends gets `dedup-suppressed` on call 2, not
  `breaker-open`. Rewind the record's timestamp past the window after each
  confirmed send (circuit-breaker describe's `rewindDedup(key)` helper in
  notify.test.ts — grep for per-describe copies before reusing).
- **A pre-existing transport red can be proven unrelated without a HEAD
  rebuild** (F4, 2026-11-15): notify-cmd.test.ts's two route-resolution
  tests stub globalThis.fetch but the WP-06 pwa-only demux never hits it
  ("ledger missing: start the server first", 0 fetch calls). Proof that a
  diff didn't cause it: the test passes no `--dedup-key`, so
  `dedupKey === undefined` and every breaker line is gated behind
  `dedupKey !== undefined` — trace the gate, don't rebuild HEAD.
- **The AI-255 inline autobuild DESTROYS a red-first proof** (WP-C rehome
  wave, 2026-11-16): a scoped run against a deliberately stale dist (built
  from pre-change src + new tests) triggers the inline rebuild of the
  WORKING TREE src — the red you came to capture silently becomes green (or
  refuses on tsc). Red-first recipe: build the red state FIRST (tests in,
  src untouched), then run with `PA_NO_AUTOBUILD=1 PA_ALLOW_STALE_DIST=1`,
  but only after verifying the dist's `.build-stamp` sha vs intervening
  commits (`git show --stat` each — any pa/src hit voids the override), or
  prove red in a scratch worktree.
- **A backgrounded git checkout piped through `| tail` WEDGES** (same wave):
  the memory-pressure reaper kills the pipe reader, git blocks forever on a
  full stdout pipe while holding `index.lock` (the lock is HELD by a live
  git.exe — never hand-remove it until you have verified no live git by
  command line, not by a `ps -W` name pattern which misses `git.exe`).
  Direct git's output to a FILE in every background task; recover a wedged
  checkout with `taskkill /T /F /PID <captured>` + lock rm + `reset --hard`
  (own scratch worktrees only).
- **The fake `appendRouteEntry` in voice-inbox-fallback.test.ts is
  channel-aware** (WP-C, 2026-11-16): it mirrors the real producer's
  writer-side demux (bridge-writer `resolveQueueTarget`) — a pwa-channel
  target's line lands in `route-queue-pwa.jsonl`, telegram in
  `route-queue.jsonl`. New queue-file assertions must pick the file by the
  target's RESOLVED channel, not by habit. P1-1's old `route-queue.jsonl`
  assertion pinned the FAKE's non-demuxing behavior and was re-anchored.
- **Appending a positional param to a long signature surfaces pre-existing
  arg misalignment at tsc** (card-noise Fix A, 2026-11-17): threading
  `operator_output_receipts` onto `handleSkillResult` (12 params) tripped
  TS2345 on the integration-gate call site — it had been passing
  `strict_output === true` in the `inboxDelivery` slot all along (11 args;
  inert because a gate refusal never attempts delivery). The new param is
  what made tsc see it. Expect one such latent misalignment per append;
  align it and name it, don't cast the arg to silence the error.
- **The fallback's dead-target PARK requires the re-home markers** (WP-C,
  2026-11-16): `channel: 'telegram'` stamp or `hidden: true` on a REAL
  registry row. Absent-channel rows outside chat `0` (scope-telegram by the
  W1 classifier) are the suite-wide fixture canon for LEGITIMATE targets —
  classifying them parkable mass-reds ~98 tests (NR-*/RB-* describe). WP-B's
  python classifies those rows dead too, but its failure mode is benign
  (passthrough); only WP-C parks, so only WP-C needs the marker gate.
- **A test built for a not-yet-existing opts field can still compile RED-FIRST
  with a whole-object cast** (card-noise Fix B, 2026-11-17): casting the opts
  bag (`o as unknown as DeliveryCallOpts`) and asserting new reason strings
  through a `(res as { reason?: string })` read lets the full build compile
  the new test against PRE-fix src — the red run then fails on behavior (two
  mints, wrong reason), not on TS2353/TS2367, and needs no
  PA_NO_AUTOBUILD/ALLOW_STALE_DIST dance. Assert through casts at exactly the
  new-type seams (opts fields + reason literals); import nothing from the
  not-yet-built module (compute store paths/hash formulas inline in the test)
  or the red run dies on module-not-found instead of asserting.
- **A source pin in a dist-run test must read the COMPILED `.js`, not the
  `.ts`** (telegram-residue sweep, 2026-11-17): a test executes from
  `pa/dist/tests/`, so `join(__dirname, '..', 'src', 'lib', '<mod>.ts')` is
  ENOENT — read `<mod>.js` (tsc emits in place beside src). The grep then
  constrains the module's COMMENTS too (the documented prose trap): keep
  tombstone/removed-feature comments free of the pinned tokens or the pin is
  permanently red.
- **The HEAD-worktree red proof needs the worktree's OWN node_modules
  junction + the pin's import sweep** (same sweep): `New-Item -ItemType
  Junction` for `pa/node_modules` (a bare `New-Item` without `-ItemType
  Junction` silently makes an EMPTY dir), copy in ONLY the tests that import
  no new exports — a test importing a not-yet-existing export fails the
  worktree BUILD (TS2339, dist never lands) instead of running; that
  build-level red is itself the can-fail proof for new exports — capture it
  in the log, then revert that test to HEAD in the worktree and rebuild for
  the behavior reds.

- **A helper's typed PARAMETER defeats the `as`-cast red-first trick (libn
  WP-L1, 2026-11-18):** Fix B casts survive object literals assigned/cast
  directly (`[...] as TopicRegistryEntry[]` — no excess-property check), but
  a fixture HELPER's typed parameter contextually checks the argument
  literals — passing a not-yet-existing field there TS2353s the whole red
  build and dist never lands. Widen the helper's param with
  `& { <newField>?: <type> }` (comment why) so the red state compiles and
  the reds stay behavior-level.

- **`deliverOperatorOutput` opts ride `input.opts`, never a second argument
  (libn deep-recheck, 2026-11-18):** a harness passing its seam bag as
  arg 2 compiles fine and the opts are silently DROPPED (paHomeDir,
  cardFn, repoRootFn, pythonFn all default) — the E2E then exercises the
  production defaults and "forced failures" deliver anyway. When a real
  door E2E lands a card, read it from the ledger with the REAL column
  names (`request_text`=title, `result_summary`=body, `result_short`=short,
  `routed_to`=home lane); seeding a schema-ready temp ledger is
  `vi/dist/ledger.js` `openLedger` + `upsertTenant` (telegramUserId
  'operator').

- **Dep-seam red-first rides the same cast recipe as opts bags (cloud-gateway
  WP-11, 2026-11-18):** a NEW dep field on an existing deps interface
  (`SvcDeps.relayPollerJsPath`) can ride the red build through a whole-object
  cast on the harness's override bag (`makeDeps(home, { … } as
  Partial<SvcDeps>)`) — excess-property checking never fires, the reds stay
  behaviour-level, and no PA_NO_AUTOBUILD/ALLOW_STALE_DIST dance is needed
  when src is untouched. Related: the Git Bash `sh` on this box runs via
  `spawnSync('sh', ['-c' …])`, so generated POSIX wrapper scripts can get
  REAL behaviour tests (source the REAL builder's extraction block, never a
  hand-copy) with a `t.skip('no sh')` guard — but a skip on THIS box is a
  gate failure, not a pass. RECHECK-2 delta: the same recipe extends to
  FULL-wrapper exec — `process.execPath` is the real node for the exec line
  (no PATH dependency), strip any leaked outer secret from the child env
  (the wrapper's `-z` guard means env wins), and compare `process.argv[1]`
  separator-normalized (Windows node rewrites `/`→`\`; spaces/content are
  the quoting contract). Can-fail via a scratch dist-mirror mutant, never
  the live tree.

- **A scratch-mutation run whose red path writes files must redirect
  USERPROFILE/HOME (WP-11 verify, 2026-11-18):** svc-style harness tests that
  omit `userHomeDir` default it to the REAL profile home, so a mutant that
  deletes a refusal gate writes `Library/LaunchAgents/*.plist` + the wrapper
  into the live user profile mid-"confined" scratch run. Point
  `USERPROFILE`/`HOME` at a scratch fake-home for any can-fail that can
  reach a write path — proven here: the gate-less relay mutant minted a
  plist in the redirected fake home, never the real one.

- **A registry count moves FIVE pins, and one hides in a test TITLE (strays
  wave, 2026-11-18):** deleting `chat-lane-retention` needed the
  `MAINTENANCE_JOBS.length` pin, the name-set pin, the destructive-set pin,
  the docs counts line (registry-derived pin in the same file) — AND the
  host-split pin whose count rides in its TITLE ("splits jobs correctly by
  host (61 pa, 0 bot)"). A green rerun after the first four edits caught it:
  grep the number itself (`grep -n "'61'\|(61 pa" pa/tests/`), never just
  `MAINTENANCE_JOBS.length`, before declaring a count change done.

- **A grep-zero gate bans its tokens in the spec's own replacement text too (kbtn WP-4,
  2026-11-18):** the WP-4 gate banned `canMute|oauthReauth` in both files while the spec's
  prescribed absence pins (`assert.ok(!('oauthReauth' in msg))`) contain those exact tokens —
  both cannot hold; code block binds, so the absence pins became an exact key-set pin
  (`Object.keys(msg).sort()` deepEqual) which proves field deletion, contains no gated token,
  and is strictly stronger. Complements the source-pin token-trap entries above.
  (kbtn WP-5, same day: the SAME trap binds across WPs — the wave-end grep (SPEC §5.3)
  expects `replyMarkup` in only chains/orphan-watch tests, while WP-6/7's prescribed
  absence pins (`assert.equal('replyMarkup' in (opts[0] ?? {}), false)`) carry that
  literal; WP-5 used the key-set deepEqual on the whole opts bag instead — WP-6/7
  should too, or the wave-end gate fails. kbtn WP-6 (same day) DID: both pins are
  `Object.keys(calls[0].opts ?? {}).sort()` deepEquals over the full expected key set
  (`['dedupKey','machineTurn','severity','topic','triggerSummary']` for check-failed,
  `['dedupKey','severity','topic']` for expired) — strictly stronger than an absence
  pin and token-free. RESIDUAL: this brain file itself names the token, so the §5.3
  grep over `pa/tests` flags `pa/tests/CLAUDE.md` — the orchestrator must scope that
  grep to `*.ts` or add this file to the expected list.)

- **A fake process-snapshot fixture must satisfy the AI-328 window it is verifying** (tenant-stamp WP-12, 2026-11-18): `partitionVerifiedTreeMembers` auto-verifies ONLY `rootPid`; every other family pid needs `createdMs >= startedAt - 5s`. A fixture seeding `startedAt = now` against `createdMs` minutes EARLIER makes each non-root pid a stale-PPID phantom — the kill under-counts (1 of 2) and the pin goes red on clean code. Seed `startedAt` predating the createdMs window (the `seedBoth` pattern: startedAt = now-60s, createdMs = now-60s/-59s), and when a registry-kill pin reds, check the fixture window BEFORE suspecting the equality semantics.

- **Red-green proof with NEW exports: compile the inert scaffolding FIRST** (linger-defer WP1, 2026-11-23): a spec-mandated red run whose tests import a new seam/classifier can only fail "for the right reason" if the inert exports (consts, test seams, pure classifier) are already built — otherwise the suite dies at import (TS2305 shape) and no verdict is red. Stage it: scaffolding build → red run (behavior tests fail on verdicts, unit tests green) → behavioral change → green. Complements the TS2305 can-fail note above by giving the countermeasure instead of accepting build-level failure as the proof.
- **One OS probe can outlast a ~1.2s stub hold under combined-gate load** (linger-defer WP1, 2026-11-23): under the 5-suite combined run, the stub's own `setTimeout(1250)` fired ~1.7x late (~2080ms exit) and the linger probe's fresh WMI snapshot + cmdline read ran past the stub's death — the run settled clean-exit (correct behavior) but the asserted log row never existed. A stub timer the ASSERTION depends on needs ≥2x headroom over the loaded-machine delay factor; assert on rows written DURING the run only when the fixture guarantees the triggering state outlives the probe.
- **`MCP_WRAPPER_SHAPE_RE` matches the literal `pa mcp serve`** (linger-defer WP1, 2026-11-23): a cmdline like `node pa/dist/bin/pa.js mcp serve` (path-shaped) does NOT match it — `pa.js mcp serve` breaks the literal. Spec examples citing path-shaped cmdlines against this RE are unsatisfiable as written; fixtures must use the shim shape (`cmd /c pa mcp serve`) or another RE alternative (`jev-browser-wingman with-chrome`, `@playwright/mcp` forward-slash paths). Check any new fixture cmdline against the actual RE before trusting a spec example.

- **The flow E2E world must stay runner-portable (public CI repair, 2026-12-08):** `pa/tests/helpers/flow-world.ts` runs on Linux, macOS and Windows. Resolve Python by executing a real `python3`/`python` and taking `sys.executable` (never a private `~/.local/pa-runtime` layout), build child PATH from the outer PATH with `path.delimiter` (never POSIX fragments), write `gh`/`strict-engine`/`power` launchers as `.cmd` on Windows and shell scripts elsewhere, and kill process trees with `taskkill /T` on Windows. A Mac-only helper passes locally and reds every flow E2E on the public runners.
