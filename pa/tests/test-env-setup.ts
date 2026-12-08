// Sets global environment flags before any test file loads.
// Prevents real external side-effects (Telegram sends, etc.) during test runs.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// D13 amendment (2026-08-23, WP-D): capture the real global fetch BEFORE any
// test file's top-level code runs, so pa/src/lib/telegram-proxy.ts's
// PA_NOTIFY_DISABLED kill switch can tell "the real fetch" apart from a test
// double a test later installs on globalThis.fetch. Must be the first
// statement in this preload — a test file that mocks globalThis.fetch at
// import time still runs after this preload's module body finishes.
(globalThis as unknown as { __PA_REAL_FETCH__?: typeof fetch }).__PA_REAL_FETCH__ = globalThis.fetch;

process.env.PA_NOTIFY_DISABLED = '1';
// The pa CLI tees an agy worker's output by exporting AGY_TEE_OUT to the worker
// process (worker-exec.ts keys the tee path off it when present). When a test run is
// HOSTED INSIDE such a worker — the push skill's gate runs via an agy dispatch — the
// variable leaks into every spawned test and worker-exec returns the inherited path
// instead of a per-contextId one, failing worker-exec-tee-path-result.test.ts with
// 'teePath should be keyed by contextId' (false red at the push gate, 2026-08-24).
// Scrub it before any module loads, like PA_HOME above.
delete process.env.AGY_TEE_OUT;
// Same for the lane heartbeat path: it names a live log whose mtime a lane reads as liveness.
delete process.env.PA_LANE_HEARTBEAT_FILE;

// Phase-1 awareness publication (2026-09-25, WP-A): once executeWorker opens
// a dispatch edit-audit window on every dispatch, an un-flagged pa test that
// spawns a worker would run a REAL `git status` (plus per-entry stats,
// readActive, ledger/fold writes) on the live D: checkout. Mirrors the bot
// preload's PA_WORKER_EDIT_AUDIT='0' (test-env-setup.ts:47 there). A test
// that exercises windows sets it to '1'/'alert' per case.
process.env.PA_WORKER_EDIT_AUDIT = '0';

// Idle gate (phase 2): off for every test by default. A test that exercises the gate sets
// PA_IDLE_GATE='1' per case and injects its activity reader, so no test reads the desktop's input.
process.env.PA_IDLE_GATE = '0';


// Machine-wide worker admission control (AI-096) shares its slot pool across
// the concurrently-running test-file processes (the blackboard path is baked
// at import, before per-test PA_HOME overrides apply). Under the production
// default of 3 slots, parallel test files' real executeWorker spawns contend
// and spuriously time out ("All worker slots busy") on loaded machines —
// observed 5+ times across 2026-07-10 alone. Raise the cap for tests;
// worker-slots.test.ts exercises admission control itself and sets/deletes
// this explicitly per test, so it is unaffected by this default.
process.env.PA_MAX_CONCURRENT_WORKERS = process.env.PA_MAX_CONCURRENT_WORKERS || '64';

// Commit-headroom admission (dispatch-durability 2026-10-22, WP-5/D8): the
// admission floor is measured on the LIVE machine (Win32_OperatingSystem.
// FreeVirtualMemory), so a loaded machine would stall EVERY test dispatch
// that spawns a worker — the same class of machine-dependent failure the
// slot-pool pin above already fixes for slots. On 2026-10-22 a parallel gate
// run drove the live headroom to 1169 MB (below the 3072 MB background floor)
// and four dispatch assertions in OTHER files failed on the machine's memory
// state. Floors are 0 (gate off) for the whole suite; a test that exercises
// the gate itself (tests/worker-slot-memory-admission.test.ts, and WP-4's
// tests/memory-admission.test.ts) deletes these per case and sets them
// explicitly.
process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB = '0';
process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '0';

// DO NOT REGRESS: the suite must never be able to reach the real ~/.pa.
//
// Before 2026-07-21 the pa suite ran with PA_HOME unset unless an individual
// test set it, so every log line emitted outside a temp-PA_HOME window landed
// in the production forensic log (~/.pa/app.log.jsonl) — fake worker failures,
// fake exhaustion alerts, fake telegram sends with resolvable refIds. Three
// separate windows produce that: (a) files that never set PA_HOME at all,
// (b) the gap between helpers.cleanup()'s reset and the next beforeEach, and
// (c) fire-and-forget async work that outlives its test (worker-exec's exit
// alert, the bg-task orphan sweep, a killed worker's late 'close' event).
// Pinning the destination at enqueue time (pa/src/lib/log.ts) fixes none of
// those, because at enqueue time PA_HOME genuinely is unset.
//
// So: give the WHOLE RUN a temp PA_HOME here, in the preload, before any
// module loads (module-level singletons — notably the blackboard — bake their
// path at import time). A test that forgets to set one still cannot reach
// production. Tests that set their own PA_HOME are unaffected; helpers.ts
// cleanup() resets to this suite default instead of deleting the variable.
//
// pa/tests/test-env-guard-gate.test.ts (2026-08-23) now enforces, mechanically,
// that every test file which can bypass this preload (a direct scoped run)
// imports pa/tests/test-env-guard.ts first — see that file's own header.
const suiteHome = mkdtempSync(join(tmpdir(), 'pa-suite-'));

// The Codex rollout reader (orphan-attribution.ts) must never scan a real
// ~/.codex/sessions during the suite — point it at an absent directory.
process.env.PA_CODEX_SESSIONS_DIR = join(suiteHome, 'codex-sessions-absent');

// Phase-5 integrations layer (2026-09-25): the catalog and overlay are read from the REPO and
// stubs are written under the user's ~/.claude/skills — pin all three to per-run temp
// locations so no test sees this deployment's catalog or writes a real stub. Tests that
// exercise them set these per case.
process.env.PA_INTEGRATIONS_CATALOG_DIR = join(suiteHome, 'integrations-catalog-absent');
process.env.PA_INTEGRATIONS_OVERLAY_DIR = join(suiteHome, 'integrations-overlay-absent');
process.env.PA_CLAUDE_SKILLS_DIR = join(suiteHome, 'claude-skills');

// Explicit, test-only signal consumed by pa/src/lib/log.ts: if a resolved log
// path still points at the real ~/.pa (a test cleared or overrode PA_HOME),
// the logger redirects here instead of polluting production. Never set outside
// a test preload — the logger's guard must not fire in production.
process.env.PA_TEST_LOG_HOME = suiteHome;

// Unconditional (2026-08-05, no `if (!process.env.PA_HOME)` guard) — code-fixer.ts's
// attemptCodeFix() and self-improver.ts's rollback() take a REAL blackboard lock
// (skill-exclusive:git-workflow) during their own tests. If PA_HOME were ever
// externally set (it isn't today — checked the shell, secrets.env, and CI workflows —
// but `run.ts` spawns cmd-based skills with `{...process.env, ...secrets}`, so it
// propagates if it's ever set anywhere upstream), a conditional guard here would let
// a test process contend for the PRODUCTION lock under a different PID than whatever
// legitimately holds it, hanging for the full GIT_LOCK_WAIT_MS wait. Always override.
process.env.PA_HOME = suiteHome;

// Each test file runs in its own process, so each gets (and removes) its own
// suite home. Best-effort: never let teardown fail a run.
process.on('exit', () => {
  try {
    rmSync(suiteHome, { recursive: true, force: true });
  } catch {
    // Leftover temp dir is harmless; the OS reclaims it.
  }
});
