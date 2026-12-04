// Self-guard for test files that produce REAL side effects when PA_HOME leaks
// (worker-exec's exit alert, telegram sends). tests/test-env-setup.ts already
// does this for the whole suite, but ONLY via the `--import` preload — and the
// scoped runs this repo's own guidance recommends
// (`node --test dist/tests/x.test.js`) bypass it. On 2026-08-17 that leak sent
// 3 real Telegram alerts to pa-alerts and wrote 64 synthetic rows into the
// production forensic log (the 2026-08-23 alerts-week review §5.3).
// Import this FIRST, before any pa module, in every test file that can notify.
// pa/tests/test-env-guard-gate.test.ts (2026-08-23) now enforces this
// mechanically for any test file that directly imports telegram.js, notify.js,
// workers.js or worker-exec.js — see that file's header for its known
// direct-imports-only limitation.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.PA_TEST_LOG_HOME) {
  const home = mkdtempSync(join(tmpdir(), 'pa-test-guard-'));
  process.env.PA_TEST_LOG_HOME = home;
  process.env.PA_HOME = home;
  process.env.PA_CODEX_SESSIONS_DIR = join(home, 'codex-sessions-absent');
  // Phase-5 integrations layer (2026-09-25): the catalog and overlay are read from the REPO and
  // stubs are written under the user's ~/.claude/skills — pin all three to per-run temp
  // locations so no test sees this deployment's catalog or writes a real stub. Tests that
  // exercise them set these per case.
  process.env.PA_INTEGRATIONS_CATALOG_DIR = join(home, 'integrations-catalog-absent');
  process.env.PA_INTEGRATIONS_OVERLAY_DIR = join(home, 'integrations-overlay-absent');
  process.env.PA_CLAUDE_SKILLS_DIR = join(home, 'claude-skills');
}
process.env.PA_NOTIFY_DISABLED = process.env.PA_NOTIFY_DISABLED ?? '1';
process.env.PA_WORKER_EDIT_AUDIT = process.env.PA_WORKER_EDIT_AUDIT ?? '0';
process.env.PA_IDLE_GATE = process.env.PA_IDLE_GATE ?? '0';

export {};
