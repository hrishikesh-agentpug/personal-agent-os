// Session discovery (2026-10-24): devin never prints its session id on
// stdout, so worker-exec reads it back from devin's own store. Synthetic
// stores only; no live CLI session is touched.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  CLAUDE_FAMILY_WORKERS,
  claudeConfigRoot,
  claudeProjectDir,
  cwdToClaudeProjectDir,
  devinSessionsDbPath,
  devinStateDir,
  discoverClaudeFamilySession,
  discoverDevinSession,
  discoverSessionId,
  devinSessionExists,
  expandHomeDir,
  kiloSessionExists,
  kiloSessionsDbPath,
  kiloStateDir,
  opencodeFreeLimitSince,
  opencodeLogPath,
  opencodeSessionExists,
  opencodeSessionsDbPath,
  opencodeStateDir,
} from '../src/lib/session-discovery.js';

/** A minimal devin sessions store: only the columns discovery reads. */
function seedDb(path: string, opts: { sessions: Array<{ id: string; created_at: number }>; prompts: Array<{ id: number; content: string; timestamp: number; session_id: string }> }): void {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      working_directory TEXT,
      created_at INTEGER,
      last_activity_at INTEGER,
      hidden INTEGER DEFAULT 0
    );
    CREATE TABLE prompt_history (
      id INTEGER PRIMARY KEY,
      content TEXT,
      timestamp INTEGER,
      session_id TEXT,
      is_shell INTEGER DEFAULT 0
    );
  `);
  const insSession = db.prepare('INSERT INTO sessions (id, working_directory, created_at, last_activity_at) VALUES (?, ?, ?, ?)');
  for (const s of opts.sessions) insSession.run(s.id, 'C:\\work', s.created_at, s.created_at);
  const insPrompt = db.prepare('INSERT INTO prompt_history (id, content, timestamp, session_id) VALUES (?, ?, ?, ?)');
  for (const p of opts.prompts) insPrompt.run(p.id, p.content, p.timestamp, p.session_id);
  db.close();
}

describe('session discovery (devin)', () => {
  let dir: string;
  let dbPath: string;
  const nowMs = 1_800_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'devin-discovery-'));
    dbPath = join(dir, 'sessions.db');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns the session id whose prompt matches, inside the spawn window', () => {
    seedDb(dbPath, {
      sessions: [{ id: 'guttural-spectrum', created_at: nowSec }],
      prompts: [{ id: 1, content: 'Reply with exactly: OK', timestamp: nowSec + 1, session_id: 'guttural-spectrum' }],
    });
    assert.equal(discoverDevinSession({ prompt: 'Reply with exactly: OK', sinceMs: nowMs, dbPath }), 'guttural-spectrum');
  });

  it('ignores a prompt recorded before the spawn window (an older session in the same store)', () => {
    seedDb(dbPath, {
      sessions: [{ id: 'stale-session', created_at: nowSec - 600 }],
      prompts: [{ id: 1, content: 'Reply with exactly: OK', timestamp: nowSec - 600, session_id: 'stale-session' }],
    });
    assert.equal(discoverDevinSession({ prompt: 'Reply with exactly: OK', sinceMs: nowMs, dbPath }), undefined);
  });

  it('ignores a different prompt from a concurrent session in the same window', () => {
    seedDb(dbPath, {
      sessions: [{ id: 'other-lane', created_at: nowSec }],
      prompts: [{ id: 1, content: 'A different lane turn', timestamp: nowSec + 1, session_id: 'other-lane' }],
    });
    assert.equal(discoverDevinSession({ prompt: 'Reply with exactly: OK', sinceMs: nowMs, dbPath }), undefined);
  });

  it('matches a long prompt on its head only (the stored copy may be truncated)', () => {
    const prompt = 'HEAD-UNIQUE ' + 'x'.repeat(5000);
    seedDb(dbPath, {
      sessions: [{ id: 'long-session', created_at: nowSec }],
      prompts: [{ id: 1, content: 'HEAD-UNIQUE ' + 'x'.repeat(5000), timestamp: nowSec + 1, session_id: 'long-session' }],
    });
    assert.equal(discoverDevinSession({ prompt, sinceMs: nowMs, dbPath }), 'long-session');
  });

  it('fails open: missing db, empty prompt, and a schema-less file all yield undefined', () => {
    assert.equal(discoverDevinSession({ prompt: 'x', sinceMs: nowMs, dbPath: join(dir, 'absent.db') }), undefined);
    seedDb(dbPath, { sessions: [], prompts: [] });
    assert.equal(discoverDevinSession({ prompt: '', sinceMs: nowMs, dbPath }), undefined);
    const junk = join(dir, 'junk.db');
    new Database(junk).close();
    assert.equal(discoverDevinSession({ prompt: 'x', sinceMs: nowMs, dbPath: junk }), undefined);
  });

  it('devinSessionExists: true only for a stored id', () => {
    seedDb(dbPath, { sessions: [{ id: 'known-session', created_at: nowSec }], prompts: [] });
    assert.equal(devinSessionExists('known-session', dbPath), true);
    assert.equal(devinSessionExists('gone-session', dbPath), false);
    assert.equal(devinSessionExists('', dbPath), false);
    assert.equal(devinSessionExists('known-session', join(dir, 'absent.db')), false);
  });

  it('discoverSessionId: devin only; honors an explicit state_dir', () => {
    seedDb(dbPath, {
      sessions: [{ id: 'state-dir-session', created_at: nowSec }],
      prompts: [{ id: 1, content: 'from a state dir', timestamp: nowSec + 1, session_id: 'state-dir-session' }],
    });
    assert.equal(
      discoverSessionId({ worker: 'devin', prompt: 'from a state dir', sinceMs: nowMs, stateDir: dir }),
      'state-dir-session',
    );
    assert.equal(discoverSessionId({ worker: 'claude', prompt: 'from a state dir', sinceMs: nowMs, stateDir: dir }), undefined);
    assert.equal(discoverSessionId({ worker: 'claude', prompt: 'x', sinceMs: nowMs }), undefined);
  });

  it('path helpers: platform state dir, sessions.db inside it, ~ expansion', () => {
    const home = join(dir, 'home');
    assert.equal(devinSessionsDbPath(home), join(devinStateDir(home), 'sessions.db'));
    assert.match(devinStateDir(home), /devin[\\/]cli$/);
    assert.equal(
      expandHomeDir('~/AppData/Roaming/devin/cli').replace(/\\/g, '/'),
      join(homedir(), 'AppData/Roaming/devin/cli').replace(/\\/g, '/'),
    );
    assert.equal(expandHomeDir('C:/already/absolute'), 'C:/already/absolute');
  });
});

describe('session discovery (claude-family wrappers)', () => {
  let home: string;
  let cwd: string;
  const nowMs = Date.now();
  const uuid = '11111111-2222-4333-8444-555555555555';

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'claude-discovery-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'claude-discovery-wd-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  /** Write a transcript whose first user entry is `prompt`. */
  function seedTranscript(id: string, prompt: string, opts: { mtimeMs?: number; lead?: object[]; content?: unknown } = {}): string {
    const projDir = claudeProjectDir(cwd, home);
    mkdirSync(projDir, { recursive: true });
    const path = join(projDir, `${id}.jsonl`);
    const lines = [
      ...(opts.lead ?? []).map((e) => JSON.stringify(e)),
      JSON.stringify({ type: 'user', message: { role: 'user', content: opts.content ?? prompt }, sessionId: id, cwd }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'ok' } }),
    ];
    writeFileSync(path, lines.join('\n') + '\n', 'utf8');
    if (opts.mtimeMs !== undefined) {
      const s = opts.mtimeMs / 1000;
      utimesSync(path, s, s);
    }
    return path;
  }

  it('the claude-family set is every worker that runs the claude binary', () => {
    assert.deepEqual([...CLAUDE_FAMILY_WORKERS].sort(), ['claude', 'kgqclaude', 'kgzclaude', 'zclaude']);
  });

  it('cwdToClaudeProjectDir is the live-verified slug rule', () => {
    assert.equal(cwdToClaudeProjectDir('C:/My Project'), 'C--My-Project');
    assert.equal(cwdToClaudeProjectDir('C:\\Users\\user\\.pa\\topic-brains\\0_0'), 'C--Users-user--pa-topic-brains-0-0');
  });

  it('returns the transcript whose first user message is this prompt', () => {
    seedTranscript(uuid, 'You are executing a turn in conversation lane "Inbox" (0_0)');
    assert.equal(
      discoverClaudeFamilySession({ prompt: 'You are executing a turn in conversation lane "Inbox" (0_0)', sinceMs: nowMs, cwd, homeDir: home }),
      uuid,
    );
  });

  it('skips a summary/lead entry before the user message (claude writes those first)', () => {
    seedTranscript(uuid, 'PROMPT-HEAD for this turn', { lead: [{ type: 'summary', summary: 'older conversation' }] });
    assert.equal(discoverClaudeFamilySession({ prompt: 'PROMPT-HEAD for this turn', sinceMs: nowMs, cwd, homeDir: home }), uuid);
  });

  it('accepts the array content form and normalizes CRLF', () => {
    seedTranscript(uuid, 'line one\r\nline two', { content: [{ type: 'text', text: 'line one\nline two' }] });
    assert.equal(discoverClaudeFamilySession({ prompt: 'line one\r\nline two', sinceMs: nowMs, cwd, homeDir: home }), uuid);
  });

  it('ignores a transcript older than the spawn window and one carrying a different prompt', () => {
    seedTranscript(uuid, 'the prompt', { mtimeMs: nowMs - 600_000 });
    assert.equal(discoverClaudeFamilySession({ prompt: 'the prompt', sinceMs: nowMs, cwd, homeDir: home }), undefined);
    seedTranscript(uuid, 'someone else text', { mtimeMs: nowMs });
    assert.equal(discoverClaudeFamilySession({ prompt: 'the prompt', sinceMs: nowMs, cwd, homeDir: home }), undefined);
  });

  it('ignores non-UUID jsonl files and a missing project dir (fail open)', () => {
    seedTranscript('not-a-session-id', 'the prompt');
    assert.equal(discoverClaudeFamilySession({ prompt: 'the prompt', sinceMs: nowMs, cwd, homeDir: home }), undefined);
    assert.equal(discoverClaudeFamilySession({ prompt: 'the prompt', sinceMs: nowMs, cwd: join(cwd, 'absent'), homeDir: home }), undefined);
    assert.equal(discoverClaudeFamilySession({ prompt: '', sinceMs: nowMs, cwd, homeDir: home }), undefined);
  });

  it('picks the matching one of two concurrent transcripts in the same cwd', () => {
    seedTranscript(uuid, 'lane A prompt');
    seedTranscript('99999999-8888-4777-8666-555555555555', 'lane B prompt');
    assert.equal(discoverClaudeFamilySession({ prompt: 'lane B prompt', sinceMs: nowMs, cwd, homeDir: home }), '99999999-8888-4777-8666-555555555555');
    assert.equal(discoverClaudeFamilySession({ prompt: 'lane A prompt', sinceMs: nowMs, cwd, homeDir: home }), uuid);
  });

  it('discoverSessionId routes claude-family workers to the transcript store', () => {
    seedTranscript(uuid, 'routed prompt');
    for (const worker of ['claude', 'zclaude', 'kgzclaude', 'kgqclaude']) {
      assert.equal(
        discoverSessionId({ worker, prompt: 'routed prompt', sinceMs: nowMs, cwd, homeDir: home }),
        uuid,
        `${worker} should share the claude transcript store`,
      );
    }
    // No cwd = no transcript store to read.
    assert.equal(discoverSessionId({ worker: 'kgzclaude', prompt: 'routed prompt', sinceMs: nowMs, homeDir: home }), undefined);
    // A non-claude worker is not routed here.
    assert.equal(discoverSessionId({ worker: 'agy', prompt: 'routed prompt', sinceMs: nowMs, cwd, homeDir: home }), undefined);
  });
});

describe('session discovery (kilo)', () => {
  let home: string;
  let dbPath: string;
  let prevXdg: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'kilo-discovery-'));
    prevXdg = process.env.XDG_DATA_HOME;
    delete process.env.XDG_DATA_HOME;
    dbPath = kiloSessionsDbPath(home);
  });

  afterEach(() => {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    rmSync(home, { recursive: true, force: true });
  });

  function seedKiloDb(rows: Array<{ id: string; archived: number | null }>): void {
    mkdirSync(join(dbPath, '..'), { recursive: true });
    const db = new Database(dbPath);
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, time_archived INTEGER)');
    const ins = db.prepare('INSERT INTO session (id, time_archived) VALUES (?, ?)');
    for (const r of rows) ins.run(r.id, r.archived);
    db.close();
  }

  it('state dir and db path: ~/.local/share/kilo by default, XDG_DATA_HOME wins when set', () => {
    assert.equal(kiloStateDir(home), join(home, '.local', 'share', 'kilo'));
    assert.equal(kiloSessionsDbPath(home), join(kiloStateDir(home), 'kilo.db'));
    process.env.XDG_DATA_HOME = join(home, 'xdg');
    assert.equal(kiloStateDir(home), join(home, 'xdg', 'kilo'));
  });

  it('kiloSessionExists: present and not archived true; archived, absent and missing-db false', () => {
    seedKiloDb([
      { id: 'ses_live', archived: null },
      { id: 'ses_archived', archived: 1792814000000 },
    ]);
    assert.equal(kiloSessionExists('ses_live', dbPath), true);
    assert.equal(kiloSessionExists('ses_archived', dbPath), false);
    assert.equal(kiloSessionExists('ses_missing', dbPath), false);
    assert.equal(kiloSessionExists('', dbPath), false);
    assert.equal(kiloSessionExists('ses_live', join(home, 'absent.db')), false);
  });
});

describe('session discovery (opencode)', () => {
  let home: string;
  let dbPath: string;
  let prevXdg: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'opencode-discovery-'));
    prevXdg = process.env.XDG_DATA_HOME;
    delete process.env.XDG_DATA_HOME;
    dbPath = opencodeSessionsDbPath(home);
  });

  afterEach(() => {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    rmSync(home, { recursive: true, force: true });
  });

  function seedOpencodeDb(rows: Array<{ id: string; archived: number | null }>): void {
    mkdirSync(join(dbPath, '..'), { recursive: true });
    const db = new Database(dbPath);
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, time_archived INTEGER)');
    const ins = db.prepare('INSERT INTO session (id, time_archived) VALUES (?, ?)');
    for (const r of rows) ins.run(r.id, r.archived);
    db.close();
  }

  it('state dir and db path: ~/.local/share/opencode by default, XDG_DATA_HOME wins', () => {
    assert.equal(opencodeStateDir(home), join(home, '.local', 'share', 'opencode'));
    assert.equal(opencodeSessionsDbPath(home), join(opencodeStateDir(home), 'opencode.db'));
    process.env.XDG_DATA_HOME = join(home, 'xdg');
    assert.equal(opencodeStateDir(home), join(home, 'xdg', 'opencode'));
  });

  it('opencodeSessionExists: same session-table contract as kilo', () => {
    seedOpencodeDb([
      { id: 'ses_live', archived: null },
      { id: 'ses_archived', archived: 1792814000000 },
    ]);
    assert.equal(opencodeSessionExists('ses_live', dbPath), true);
    assert.equal(opencodeSessionExists('ses_archived', dbPath), false);
    assert.equal(opencodeSessionExists('ses_missing', dbPath), false);
    assert.equal(opencodeSessionExists('', dbPath), false);
    assert.equal(opencodeSessionExists('ses_live', join(home, 'absent.db')), false);
  });

  it('opencodeFreeLimitSince: only a fresh log line counts (stale ones never bench the worker)', () => {
    const logPath = opencodeLogPath(home);
    mkdirSync(join(logPath, '..'), { recursive: true });
    const stale = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    writeFileSync(
      logPath,
      `timestamp=${stale} level=ERROR run=old error.error="AI_APICallError: Free usage limit reached"\n`,
      'utf8',
    );
    // A 3h-old limit line is outside this run's window.
    assert.equal(opencodeFreeLimitSince({ sinceMs: Date.now() - 60_000, stateDir: home }), undefined);

    // A fresh NON-limit line is not a hit.
    const fresh = new Date().toISOString();
    writeFileSync(logPath, `timestamp=${fresh} level=INFO run=new message="stream"\n`, { encoding: 'utf8', flag: 'a' });
    assert.equal(opencodeFreeLimitSince({ sinceMs: Date.now() - 60_000, stateDir: home }), undefined);

    // A fresh limit line is.
    writeFileSync(
      logPath,
      `timestamp=${fresh} level=ERROR run=new error.error="AI_APICallError: Free usage limit reached. Subscribe to OpenCode Go"\n`,
      { encoding: 'utf8', flag: 'a' },
    );
    const hit = opencodeFreeLimitSince({ sinceMs: Date.now() - 60_000, stateDir: home });
    assert.ok(hit && /free usage limit/i.test(hit));

    // A missing log is a miss, never a throw.
    assert.equal(opencodeFreeLimitSince({ sinceMs: Date.now(), stateDir: join(home, 'nope') }), undefined);
  });
});

describe('claudeConfigRoot / claudeProjectDir', () => {
  let root: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cfgroot-'));
    for (const k of ['PA_HOME', 'CLAUDE_CONFIG_DIR']) saved[k] = process.env[k];
    process.env.PA_HOME = root;
    delete process.env.CLAUDE_CONFIG_DIR;
  });
  afterEach(() => {
    for (const k of ['PA_HOME', 'CLAUDE_CONFIG_DIR']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(root, { recursive: true, force: true });
  });

  const writeProfile = (dir: string): void =>
    writeFileSync(join(root, 'config.yaml'), `profile:\n  name: t\n  cli_env:\n    CLAUDE_CONFIG_DIR: ${JSON.stringify(dir)}\n`, 'utf8');

  it('default is ~/.claude; ambient env beats the default; the profile pin beats ambient env', () => {
    assert.equal(claudeConfigRoot(), join(homedir(), '.claude'));
    process.env.CLAUDE_CONFIG_DIR = join(root, 'e');
    assert.equal(claudeConfigRoot(), join(root, 'e'));
    // Workers are spawned with {...process.env, ...profile.cli_env} (worker-exec.ts
    // mergedEnv), so the profile value is where claude WRITES the transcript.
    writeProfile(join(root, 'p'));
    assert.equal(claudeConfigRoot(), join(root, 'p'));
  });

  it('a blank profile pin falls through to env, then the default', () => {
    writeProfile('   ');
    process.env.CLAUDE_CONFIG_DIR = join(root, 'e');
    assert.equal(claudeConfigRoot(), join(root, 'e'));
    delete process.env.CLAUDE_CONFIG_DIR;
    assert.equal(claudeConfigRoot(), join(homedir(), '.claude'));
  });

  it('a leading ~ expands; claudeProjectDir omitted-home uses the root, explicit home is unchanged', () => {
    process.env.CLAUDE_CONFIG_DIR = '~/.claude-alt';
    assert.equal(claudeConfigRoot(), join(homedir(), '.claude-alt'));
    assert.equal(claudeProjectDir('/x/y'), join(homedir(), '.claude-alt', 'projects', cwdToClaudeProjectDir('/x/y')));
    assert.equal(claudeProjectDir('/x/y', '/h'), join('/h', '.claude', 'projects', cwdToClaudeProjectDir('/x/y')));
  });
});
