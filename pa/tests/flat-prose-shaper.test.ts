import './test-env-guard.js';

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import { repoRootFromModule } from '../src/lib/git-root.js';
import {
  FLAT_PROSE_MAX_CHARS,
  needsFlatProseShaping,
  shapeFlatProseBody,
} from '../src/lib/flat-prose-shaper.js';

let REPO_ROOT: string;
let TASK_COMPLETE: string;
let LEDGER_TS: string;
const TENANT_ID = 't-42';

// --- DLQ-shaped fixture bodies (fictionalized from the 2026-09-28
// delivery-dlq.jsonl "Account transfers" and "example-work-platform" entries:
// real amounts and anchors replaced with round fictional figures) ---
const ACCOUNT_TRANSFERS_BODY =
  'The recurring transfer plan (exampleterm8 ₹80,000, exampleterm11 ₹1,10,000, savings stays ₹60,000) ' +
  'was re-issued with a working WhatsApp button after the link problem, and this turn confirmed the plan ' +
  'is otherwise unchanged from the standing schedule — except it missed the ₹5,000 food-card ' +
  'deduction, for which corrected figures were issued.';

const PLATFORM_SIGNIN_BODY =
  "example-work-platform needs your Google sign-in to open your profile. On the live screen now showing the Google " +
  "login, tap the live view and go fullscreen to type your email and password yourself (the page is " +
  "being watched) — or paste your Google email here and I'll continue and hand back to you only if " +
  "it asks for the password.\nTask: vi-67b39706e86a";

async function extractLedgerSchema(): Promise<{ sql: string; version: number }> {
  const text = await readFile(LEDGER_TS, 'utf8');
  const sqlMatch = /LEDGER_SCHEMA_SQL = `([\s\S]*?)`;/.exec(text);
  assert.ok(sqlMatch, 'LEDGER_SCHEMA_SQL not found in ledger.ts');
  const versionMatch = /export const LEDGER_SCHEMA_VERSION = (\d+);/.exec(text);
  assert.ok(versionMatch, 'LEDGER_SCHEMA_VERSION not found in ledger.ts');
  return { sql: sqlMatch![1], version: Number(versionMatch![1]) };
}

async function makeLedger(paHome: string): Promise<string> {
  const dbPath = join(paHome, 'voice-inbox', 'ledger.sqlite');
  await import('fs/promises').then((fs) => fs.mkdir(join(paHome, 'voice-inbox'), { recursive: true }));
  const { sql, version } = await extractLedgerSchema();
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(sql);
  db.pragma(`user_version = ${version}`);
  db.prepare(
    'INSERT OR IGNORE INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)' +
    ' VALUES (?, 42, -1001234567890, ?, ?)',
  ).run(TENANT_ID, 'Operator', new Date().toISOString());
  db.close();
  return dbPath;
}

function runTaskCompleteCreate(paHome: string, body: string): { code: number | null; stdout: string; stderr: string } {
  const python = process.env.PA_PYTHON ?? 'python';
  const res = spawnSync(python, [
    TASK_COMPLETE, '--create',
    '--skill', 'attention-card',
    '--title', 'Test card',
    '--short', 'Test card short.',
    '--long', body,
    '--quiet',
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PA_HOME: paHome,
      PA_NOTIFY_DISABLED: '1',
      PA_VOICE_INBOX_TENANT: undefined,
      PA_OPERATOR_USER_ID: undefined,
    } as NodeJS.ProcessEnv,
    timeout: 60_000,
  });
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

describe('flat-prose-shaper', () => {
  before(async () => {
    REPO_ROOT = await repoRootFromModule(__filename);
    TASK_COMPLETE = join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts', 'task_complete.py');
    LEDGER_TS = join(REPO_ROOT, 'projects', 'voice-inbox', 'src', 'ledger.ts');
  });

  it('needsFlatProseShaping: short body never needs shaping', () => {
    assert.equal(needsFlatProseShaping('Deployed; the fix is live.'), false);
    assert.equal(needsFlatProseShaping(''), false);
    assert.equal(needsFlatProseShaping(null), false);
  });

  it('needsFlatProseShaping: a long body with no structural marker needs shaping', () => {
    const wall = 'x'.repeat(FLAT_PROSE_MAX_CHARS + 1);
    assert.equal(needsFlatProseShaping(wall), true);
  });

  it('needsFlatProseShaping: a long body with an existing blank line does not need shaping', () => {
    const half = 'x'.repeat(FLAT_PROSE_MAX_CHARS);
    assert.equal(needsFlatProseShaping(`${half}\n\n${half}`), false);
  });

  it('needsFlatProseShaping: markdown markers (heading/bullet/bold/table) exempt a long body', () => {
    const wall = 'x'.repeat(FLAT_PROSE_MAX_CHARS + 1);
    assert.equal(needsFlatProseShaping(`# Heading\n${wall}`), false);
    assert.equal(needsFlatProseShaping(`- item\n${wall}`), false);
    assert.equal(needsFlatProseShaping(`**bold** ${wall}`), false);
    assert.equal(needsFlatProseShaping(`|a|b|\n${wall}`), false);
  });

  it('shapeFlatProseBody: short body returned byte-identical (no-op)', () => {
    const body = 'Deployed; the fix is live.';
    assert.equal(shapeFlatProseBody(body), body);
  });

  it('shapeFlatProseBody: body with existing list/markdown returned byte-identical (untouched)', () => {
    const wall = 'x'.repeat(FLAT_PROSE_MAX_CHARS + 1);
    const withList = `Summary:\n- point one\n- point two\n\n${wall}`;
    assert.equal(shapeFlatProseBody(withList), withList);
  });

  it('shapeFlatProseBody: reshapes into >=2 blank-line paragraphs and preserves every word', () => {
    const shaped = shapeFlatProseBody(ACCOUNT_TRANSFERS_BODY);
    assert.notEqual(shaped, ACCOUNT_TRANSFERS_BODY);
    assert.match(shaped, /\n\s*\n/, 'has a blank-line paragraph break');
    assert.equal(needsFlatProseShaping(shaped), false, 'shaped body passes the guard');
    // word preservation: every whitespace-delimited token in the original
    // appears, in order, in the shaped output.
    const origWords = ACCOUNT_TRANSFERS_BODY.split(/\s+/).filter(Boolean);
    const shapedWords = shaped.split(/\s+/).filter(Boolean);
    assert.deepEqual(shapedWords, origWords);
  });

  it('shapeFlatProseBody: example-work-platform body reshapes and preserves every word', () => {
    const shaped = shapeFlatProseBody(PLATFORM_SIGNIN_BODY);
    assert.equal(needsFlatProseShaping(shaped), false);
    const origWords = PLATFORM_SIGNIN_BODY.split(/\s+/).filter(Boolean);
    const shapedWords = shaped.split(/\s+/).filter(Boolean);
    assert.deepEqual(shapedWords, origWords);
  });

  // -------------------------------------------------------------------
  // Parity: the REAL task_complete.py, run as a subprocess against a real
  // schema-built ledger, must accept every shaped body and refuse the
  // originals — this is the adversarial check against Python/TS drift the
  // dispatch asked for, not a self-check of the TS mirror's own logic.
  // -------------------------------------------------------------------
  describe('parity against the real task_complete.py', () => {
    let paHome: string;

    async function freshPaHome(): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), 'pa-flat-prose-parity-'));
      await makeLedger(dir);
      return dir;
    }

    it('original Account transfers body: refused (reproduces the DLQ defect)', async () => {
      paHome = await freshPaHome();
      try {
        const res = runTaskCompleteCreate(paHome, ACCOUNT_TRANSFERS_BODY);
        assert.equal(res.code, 1, `expected refusal, got rc=${res.code} stderr=${res.stderr}`);
        assert.match(res.stdout, /unbroken/);
      } finally {
        await rm(paHome, { recursive: true, force: true });
      }
    });

    it('shaped Account transfers body: accepted', async () => {
      paHome = await freshPaHome();
      try {
        const shaped = shapeFlatProseBody(ACCOUNT_TRANSFERS_BODY);
        const res = runTaskCompleteCreate(paHome, shaped);
        assert.equal(res.code, 0, `expected acceptance, got rc=${res.code} stdout=${res.stdout} stderr=${res.stderr}`);
      } finally {
        await rm(paHome, { recursive: true, force: true });
      }
    });

    it('original example-work-platform body: refused', async () => {
      paHome = await freshPaHome();
      try {
        const res = runTaskCompleteCreate(paHome, PLATFORM_SIGNIN_BODY);
        assert.equal(res.code, 1, `expected refusal, got rc=${res.code} stderr=${res.stderr}`);
        assert.match(res.stdout, /unbroken/);
      } finally {
        await rm(paHome, { recursive: true, force: true });
      }
    });

    it('shaped example-work-platform body: accepted', async () => {
      paHome = await freshPaHome();
      try {
        const shaped = shapeFlatProseBody(PLATFORM_SIGNIN_BODY);
        const res = runTaskCompleteCreate(paHome, shaped);
        assert.equal(res.code, 0, `expected acceptance, got rc=${res.code} stdout=${res.stdout} stderr=${res.stderr}`);
      } finally {
        await rm(paHome, { recursive: true, force: true });
      }
    });

    it('the old `> `-per-line wrap does NOT pass (proves the old retry was permanently dead)', async () => {
      paHome = await freshPaHome();
      try {
        const wrapped = ACCOUNT_TRANSFERS_BODY.split('\n').map((l) => `> ${l}`).join('\n');
        const res = runTaskCompleteCreate(paHome, wrapped);
        assert.equal(res.code, 1, 'the `> ` wrap adds no blank line, so it must still be refused');
      } finally {
        await rm(paHome, { recursive: true, force: true });
      }
    });
  });
});
