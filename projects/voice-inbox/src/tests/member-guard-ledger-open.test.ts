/**
 * WP-5 (W4) regression: the member-tenant guard must OPEN the WAL ledger on
 * the system python. ORCHESTRATOR-RULINGS 2026-11-26 04:35, Blocker A
 * (option b): `_member_tenant_guard.py` used to open the ledger
 * `mode=ro`, which SQLite refuses for a WAL database once the `-wal`/`-shm`
 * sidecars are gone (a read-only connection cannot create the shared-index
 * file) — `SQLITE-ERROR: unable to open database file` → the guard's
 * fail-closed branch refused → every member running-stamp flip died on any
 * deployment that resolves python to the system 3.9.6. The fix opens
 * `mode=rw` (read-write; the guard still only SELECTs). NOT `immutable=1`
 * (stale reads under concurrent writers).
 *
 * The layout reproduced here is EXACTLY the production/harness one: the real
 * `openLedger` (better-sqlite3, `journal_mode=wal`) + real tenant/task rows,
 * then a clean last-connection close — which checkpoints and REMOVES the
 * sidecars, leaving `ledger.sqlite` alone. The pinned interpreter is the
 * SYSTEM python (`/usr/bin/python3` on macOS — the binary the no-PYTHON
 * deployments resolve to), never an ambient `$PYTHON`; on hosts without the
 * pinned interpreter (the phase-6 Windows switchover) the cases skip with
 * the reason stated rather than red for the wrong platform.
 *
 * Can-fail: revert the guard to `mode=ro` → the first case goes red on
 * `/usr/bin/python3` (mutant M-WP5c in WP-5-REPORT.md).
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createTask, openLedger, upsertTenant } from '../ledger.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const GUARD_PY = join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts', '_member_tenant_guard.py');
const memberGate = await import('../../../../pa/dist/src/lib/member-gate.js');

/** The pinned guard interpreter: the SYSTEM python the stamp resolves to
 *  without `$PYTHON` (the ruling names `/usr/bin/python3`), overridable for
 *  hosts that keep the system python elsewhere. */
const GUARD_PYTHON = process.env.PA_TEST_GUARD_PYTHON
  ?? (process.platform === 'darwin' ? '/usr/bin/python3' : 'python3');
const GUARD_PYTHON_READY = existsSync(GUARD_PYTHON);

/** Fictional (public-tracked fixture, the same ids the other member suites
 *  use): her tenant, and a second tenant whose task must stay refused. */
const MEMBER_TENANT = 't-1700000000001';
const OTHER_TENANT = 't-1700000000002';

let HOME = '';

beforeEach(() => {
  HOME = mkdtempSync(join(tmpdir(), 'member-guard-ledger-open-'));
});

afterEach(() => {
  rmSync(HOME, { recursive: true, force: true });
});

interface Seed {
  ledgerPath: string;
  herTaskId: string;
  otherTaskId: string;
}

/** Build the WAL-without-sidecars layout the guard must survive: the REAL
 *  ledger module (better-sqlite3, WAL) + real rows, closed cleanly — and
 *  PROVE both halves of the layout (journal_mode was wal; sidecars gone). */
function seedLedger(home: string): Seed {
  const viDir = join(home, 'voice-inbox');
  mkdirSync(viDir, { recursive: true });
  const ledgerPath = join(viDir, 'ledger.sqlite');
  const db = openLedger(ledgerPath);
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal',
    'the production ledger opens in WAL journal mode (the layout this regression guards)');
  upsertTenant(db, { telegramUserId: 1700000000001, telegramChatId: 1700000000001, displayName: 'Asha' });
  upsertTenant(db, { telegramUserId: 1700000000002, telegramChatId: 1700000000002, displayName: 'Rohan' });
  const herTask = createTask(db, MEMBER_TENANT, { source: 'text', requestText: 'her own ask' });
  const otherTask = createTask(db, OTHER_TENANT, { source: 'text', requestText: 'someone else ask' });
  db.close();
  assert.ok(!existsSync(`${ledgerPath}-wal`) && !existsSync(`${ledgerPath}-shm`),
    'a clean close removes the WAL sidecars — the exact layout the mode=ro open refused');
  return { ledgerPath, herTaskId: herTask.task_id, otherTaskId: otherTask.task_id };
}

/** Run the REAL guard through the pinned interpreter against a temp home.
 *  The child env is minimal and hermetic (no ambient PYTHONHOME/PYTHONPATH)
 *  — the guard sees exactly the env a worker script sees. */
function runGuard(home: string, taskId: string, role: 'member' | 'operator'): {
  status: number | null;
  stderr: string;
} {
  const driver = join(home, 'guard-driver.py');
  writeFileSync(driver, [
    'import sys',
    `sys.path.insert(0, r'${join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts')}')`,
    'from _member_tenant_guard import guard_task',
    'guard_task(sys.argv[1])',
    '',
  ].join('\n'), 'utf8');
  const res = spawnSync(GUARD_PYTHON, [driver, taskId], {
    cwd: home,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      PA_HOME: home,
      PA_WORKER_TENANT_ROLE: role,
      PA_VOICE_INBOX_TENANT: MEMBER_TENANT,
    },
  });
  return { status: res.status, stderr: res.stderr ?? '' };
}

describe('member guard ledger open — WAL without sidecars on the system python (WP-5 Blocker A)', () => {
  const skipUnlessPython = GUARD_PYTHON_READY
    ? false
    : `guard interpreter not present: ${GUARD_PYTHON} (non-macOS host skips, never reds for the wrong platform)`;

  it('a member task passes the guard on the system python (regression: mode=ro could not open the WAL ledger)', { skip: skipUnlessPython }, () => {
    const seed = seedLedger(HOME);
    const res = runGuard(HOME, seed.herTaskId, 'member');
    assert.equal(res.status, 0, `her own task passes the guard (stderr: ${res.stderr.trim()})`);
    assert.equal(res.stderr.trim(), '', 'no refusal line — the ledger OPEN succeeded (the old mode=ro died here)');
  });

  it('a foreign tenant task still refuses — mode=rw did not weaken the fence', { skip: skipUnlessPython }, () => {
    const seed = seedLedger(HOME);
    const res = runGuard(HOME, seed.otherTaskId, 'member');
    assert.equal(res.status, 2, 'the foreign task refuses with exit 2');
    assert.equal(res.stderr.trim(), memberGate.MEMBER_REFUSAL_TEXT,
      'the refusal is the ONE member line (text twin of pa member-gate)');
  });

  it('a missing ledger still refuses and mode=rw never creates one', { skip: skipUnlessPython }, () => {
    const res = runGuard(HOME, 'vi-0123456789ab', 'member');
    assert.equal(res.status, 2, 'the missing ledger refuses with exit 2 (fail-closed)');
    assert.equal(res.stderr.trim(), memberGate.MEMBER_REFUSAL_TEXT,
      'the refusal is the ONE member line');
    assert.ok(!existsSync(join(HOME, 'voice-inbox', 'ledger.sqlite')),
      'the mode=rw open never created the missing ledger file');
    assert.ok(!existsSync(join(HOME, 'voice-inbox')),
      'the refusal fires before any filesystem touch');
  });

  it('operator role stays a no-op (byte-identity: any task passes without the guard firing)', { skip: skipUnlessPython }, () => {
    const seed = seedLedger(HOME);
    const res = runGuard(HOME, seed.otherTaskId, 'operator');
    assert.equal(res.status, 0, 'the operator path is untouched by the member guard');
    assert.equal(res.stderr.trim(), '', 'no refusal line for the operator');
  });
});
