// vi suite preload (account-isolation WP-17, SPEC §3.12 item 4): pins the WHOLE RUN's PA_HOME
// to a per-process temp dir before any test file loads, mirroring pa/tests/test-env-setup.ts's
// unconditional pin. Without it, a test that never sets PA_HOME (or a fire-and-forget write
// that outlives its test) reaches the real ~/.pa. Tests that set their own PA_HOME are
// unaffected; per-test overrides still win. DO NOT REGRESS to a conditional guard.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const suiteHome = mkdtempSync(join(tmpdir(), 'vi-suite-'));
process.env.PA_HOME = suiteHome;
// Inherited from a lane worker shell, this names a live log that task_telemetry.py touches on
// every call (the lane's liveness signal). Direct runs use this preload without the runner's scrub.
delete process.env.PA_LANE_HEARTBEAT_FILE;

// Bind the process-wide SQLite driver exactly as the server host does (server.ts), so the vi ledger
// and the pa modules the E2E suites load share ONE better-sqlite3 image: two copies in one process
// split the WAL on POSIX (a close by one copy drops the other's locks). See src/sqlite-driver.ts.
const { bindSqliteDriver } = await import('../sqlite-driver.js');
bindSqliteDriver();

process.on('exit', () => {
  try {
    rmSync(suiteHome, { recursive: true, force: true });
  } catch {
    // Leftover temp dir is harmless; the OS reclaims it.
  }
});
