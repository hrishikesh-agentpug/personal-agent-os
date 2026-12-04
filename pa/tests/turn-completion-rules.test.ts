import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { resolvePythonCommand } from '../src/lib/python.js';
import { TURN_COMPLETION_RULES, TURN_COMPLETION_RULES_TEXT, TC_TRACKED_RUN } from '../src/lib/turn-completion-rules.js';

// answer-completeness 2026-10-30, WP-A (spec §4 tests T1-T3).

function repoRoot(): string {
  // compiled: pa/dist/tests/<file>.js ; source: pa/tests/<file>.ts
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    try {
      readFileSync(join(dir, 'projects', 'reminders', 'condition_resume.py'));
      return dir;
    } catch {
      dir = resolve(dir, '..');
    }
  }
  throw new Error('repo root not found');
}

/** Tokenize a shell-ish command respecting double quotes. */
function tokenize(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  let has = false;
  for (const ch of s) {
    if (ch === '"') { inQ = !inQ; has = true; continue; }
    if (!inQ && /\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = ''; has = false;
      continue;
    }
    cur += ch;
  }
  if (has || cur) out.push(cur);
  return out;
}

function r4Args(mutate?: (s: string) => string): string[] {
  const r4 = TURN_COMPLETION_RULES[3]!;
  const m = /`(python3 [^`]*)`/.exec(r4);
  assert.ok(m, 'R4 has a backticked python3 command');
  let cmd = m![1]!.split(' || ')[0]!;
  if (mutate) cmd = mutate(cmd);
  const toks = tokenize(cmd);
  assert.equal(toks[0], 'python3');
  const root = repoRoot();
  return toks.slice(1).map((t) =>
    t.replace('<repo>', root)
      .replace('<task_id>', 'vi-0123456789ab')
      .replace('<short label>', 't2-label')
      .replace('<what must be true first>', 'the file exists')
      .replace('<what to do then>', 'report it')
      .replace('<minutes>', '5'));
}

function runR4(args: string[], home: string) {
  const [script, ...flags] = args;
  return spawnSync(process.env.PYTHON ?? 'python', [script!, ...flags], {
    env: { ...process.env, PA_HOME: home },
    windowsHide: true,
    encoding: 'utf8',
  });
}

describe('turn-completion-rules', () => {
  it('T1 shape: 5 bullets, no apostrophes, tracked-run prefix', () => {
    assert.equal(TURN_COMPLETION_RULES.length, 5);
    for (const b of TURN_COMPLETION_RULES) {
      assert.ok(b.startsWith('- '), b.slice(0, 20));
      assert.ok(!b.includes("'"), 'no apostrophe');
    }
    assert.ok(TC_TRACKED_RUN.startsWith('- A run tracked in the async-work registry'));
    assert.equal(TURN_COMPLETION_RULES_TEXT, TURN_COMPLETION_RULES.join('\n'));
    assert.doesNotMatch(TURN_COMPLETION_RULES[3]!, /--chat-id/);
  });

  it('T2 the R4 command runs and arms a conversation resume', () => {
    const home = mkdtempSync(join(tmpdir(), 'tcr-t2-'));
    try {
      const res = runR4(r4Args(), home);
      assert.equal(res.status, 0, `stderr: ${res.stderr}\nstdout: ${res.stdout}`);
      const files = readdirSync(join(home, 'condition-resume')).filter((f) => f.endsWith('.json'));
      assert.equal(files.length, 1);
      const rec = JSON.parse(readFileSync(join(home, 'condition-resume', files[0]!), 'utf8'));
      assert.equal(rec.conversation_id, 'vi-0123456789ab');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('T2 can fail: a misspelled flag exits 2', () => {
    const home = mkdtempSync(join(tmpdir(), 'tcr-t2b-'));
    try {
      const res = runR4(r4Args((c) => c.replace('--first-check-in-minutes', '--first-chek-in-minutes')), home);
      assert.equal(res.status, 2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('T3 no bullet teaches watch_job or depends_on', () => {
    for (const b of TURN_COMPLETION_RULES) {
      assert.ok(!b.includes('watch_job'));
      assert.ok(!b.includes('depends_on'));
    }
  });
  // Turn parts (2026-11-30, slice C): the 5th bullet teaches the non-closing part call.
  function partArgs(file: string, mutate?: (s: string) => string): string[] {
    const m = /`(python3 [^`]*)`/.exec(TURN_COMPLETION_RULES[4]!);
    assert.ok(m, 'R5 has a backticked python3 command');
    let cmd = m![1]!.split(' || ')[0]!;
    if (mutate) cmd = mutate(cmd);
    // The unquoted multi-word placeholder is filled before tokenizing.
    cmd = cmd.replace('<file with the text>', file);
    const toks = tokenize(cmd);
    assert.equal(toks[0], 'python3');
    const root = repoRoot();
    return toks.slice(1).map((t) =>
      t.replace('<repo>', root)
        .replace('<task_id>', 'vi-0123456789ab')
        .replace('<key>', 't4-plan')
        .replace('<short title>', 'Plan'));
  }

  function seedLedger(home: string): string {
    const root = repoRoot();
    const src = readFileSync(join(root, 'projects', 'voice-inbox', 'src', 'ledger.ts'), 'utf8');
    const sql = /LEDGER_SCHEMA_SQL = `([\s\S]*?)`;/.exec(src)![1]!;
    const ver = Number(/LEDGER_SCHEMA_VERSION = (\d+)/.exec(src)![1]);
    mkdirSync(join(home, 'voice-inbox'), { recursive: true });
    const dbPath = join(home, 'voice-inbox', 'ledger.sqlite');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(sql);
    db.pragma(`user_version = ${ver}`);
    const now = new Date().toISOString();
    db.prepare("INSERT OR IGNORE INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at) VALUES ('t-1700000000000', 42, -1001234567890, 'Operator', ?)").run(now);
    db.prepare("INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, result_summary, created_at, updated_at, conversation_id) VALUES ('vi-0123456789ab', 't-1700000000000', 'text', NULL, 'plan it', 'running', NULL, ?, ?, 'vi-0123456789ab')").run(now, now);
    db.close();
    return dbPath;
  }

  function runPart(args: string[], home: string) {
    const [script, ...flags] = args;
    const py = resolvePythonCommand(process.env);
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('PA_WORKER_')) env[k] = v;
    env.PA_HOME = home;
    env.PA_NOTIFY_DISABLED = '1';
    env.PA_VAULT_VALUES_CMD = `${py} -c "print('[]')"`;
    return spawnSync(py, [script!, ...flags], { env, windowsHide: true, encoding: 'utf8' });
  }

  it('T4 the parts command runs: it appends a part to a running task and closes nothing', () => {
    const home = mkdtempSync(join(tmpdir(), 'tcr-t4-'));
    try {
      const dbPath = seedLedger(home);
      const file = join(home, 'part.txt');
      writeFileSync(file, 'Plan: invoices first.');
      const res = runPart(partArgs(file), home);
      assert.equal(res.status, 0, `stderr: ${res.stderr}\nstdout: ${res.stdout}`);
      const db = new Database(dbPath, { readonly: true });
      try {
        const evs = db.prepare("SELECT payload_json AS payload FROM events WHERE kind = 'task.result_ready'").all() as { payload: string }[];
        assert.equal(evs.length, 1);
        assert.deepEqual(JSON.parse(evs[0]!.payload).part, { key: 't4-plan', rev: 1, text: 'Plan: invoices first.', title: 'Plan' });
        const row = db.prepare("SELECT state FROM tasks WHERE task_id = 'vi-0123456789ab'").get() as { state: string };
        assert.equal(row.state, 'running');
      } finally {
        db.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('T4 can fail: a misspelled --part exits 2', () => {
    const home = mkdtempSync(join(tmpdir(), 'tcr-t4b-'));
    try {
      seedLedger(home);
      const file = join(home, 'part.txt');
      writeFileSync(file, 'Plan: invoices first.');
      const res = runPart(partArgs(file, (c) => c.replace('--part', '--prat')), home);
      assert.equal(res.status, 2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
