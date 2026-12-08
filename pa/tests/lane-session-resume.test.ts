// WP-1 (PWA continuation + batch semantics spec §2.3) — unit tests for the
// pa-core session-resume module (port of the Telegram bot's session.ts +
// session-capture.ts capture half; twin, not import).
// Synthetic ids, temp home/store only; no live CLI sessions are touched.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import {
  RESUME_COMPATIBLE,
  LANE_SESSION_TTL_MS,
  cwdToClaudeProjectDir,
  buildLaneResumeArgs,
  resumeArgsForWorker,
  captureLaneSession,
  isLaneSessionExpired,
  isLaneSessionValid,
  isLaneSessionCodeMode,
  CODE_MODE_MEMORY_CAP,
  _clearCodeModeMemoryForTest,
  laneSessionTranscriptPath,
  claudeSessionPath,
  _setSessionHomeDirForTest,
  sessionFileExists,
} from '../src/lib/lane-engine/session-resume.js';
import { loadConfig } from '../src/config.js';
import { executeWorker } from '../src/worker-exec.js';
import { flushLog } from '../src/lib/log.js';
import type { ThreadSessionInfo } from '../src/lib/lane-engine/thread-store.js';
import type { CommandResult } from '../src/types.js';
import Database from 'better-sqlite3';
import { devinSessionsDbPath, kiloSessionsDbPath, opencodeSessionsDbPath } from '../src/lib/session-discovery.js';

describe('lane session resume (WP-1)', () => {
  let home: string;
  let workdir: string;

  const session = (over: Partial<ThreadSessionInfo> = {}): ThreadSessionInfo => ({
    session_id: 'sess-abc',
    worker: 'claude',
    started_at: new Date().toISOString(),
    ...over,
  });

  const result = (over: Partial<CommandResult> = {}): CommandResult => ({
    success: true,
    output: '',
    exitCode: 0,
    ...over,
  });

  /** Seed a claude-family transcript for `sessionId` under the fake home, keyed by `cwd`. */
  function seedTranscript(sessionId: string, cwd: string): void {
    const projDir = join(home, '.claude', 'projects', cwdToClaudeProjectDir(cwd));
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(projDir, `${sessionId}.jsonl`), '{}\n', 'utf8');
  }

  beforeEach(() => {
    _clearCodeModeMemoryForTest();
    home = mkdtempSync(join(tmpdir(), 'lane-sess-home-'));
    workdir = mkdtempSync(join(tmpdir(), 'lane-sess-wd-'));
    _setSessionHomeDirForTest(home);
  });

  afterEach(() => {
    _setSessionHomeDirForTest(undefined);
    rmSync(home, { recursive: true, force: true });
    rmSync(workdir, { recursive: true, force: true });
  });

  it('RESUME_COMPATIBLE is the claude<->zclaude pair only (twin of thread-executor.ts)', () => {
    assert.deepEqual(RESUME_COMPATIBLE, { claude: 'zclaude', zclaude: 'claude' });
  });

  it('LANE_SESSION_TTL_MS is the 24h resume TTL, never the 30d GC retention', () => {
    assert.equal(LANE_SESSION_TTL_MS, 24 * 60 * 60 * 1000);
  });

  it('cwdToClaudeProjectDir maps cwd the way Claude does (drive prefix + separators)', () => {
    assert.equal(cwdToClaudeProjectDir('C:/My Project'), 'C--My-Project');
    assert.equal(cwdToClaudeProjectDir('C:/code/claude-demo'), 'C--code-claude-demo');
  });

  it('buildLaneResumeArgs picks the per-CLI resume syntax', () => {
    assert.deepEqual(buildLaneResumeArgs(session({ worker: 'claude', session_id: 's1' })), ['--resume', 's1']);
    assert.deepEqual(buildLaneResumeArgs(session({ worker: 'zclaude', session_id: 's2' })), ['--resume', 's2']);
    assert.deepEqual(buildLaneResumeArgs(session({ worker: 'codex', session_id: 's3' })), ['resume', 's3']);
    assert.deepEqual(buildLaneResumeArgs(session({ worker: 'agy', session_id: 's4' })), ['--conversation', 's4']);
    assert.deepEqual(buildLaneResumeArgs(session({ worker: 'kgzclaude', session_id: 's6' })), ['--resume', 's6']);
    assert.deepEqual(buildLaneResumeArgs(session({ worker: 'kgqclaude', session_id: 's7' })), ['--resume', 's7']);
    assert.deepEqual(buildLaneResumeArgs(session({ worker: 'devin', session_id: 'guttural-spectrum' })), ['-r', 'guttural-spectrum']);
    assert.deepEqual(buildLaneResumeArgs(session({ worker: 'kilo', session_id: 'ses_e93ef2f02ffeuUQx5QPsCekqdY' })), ['-s', 'ses_e93ef2f02ffeuUQx5QPsCekqdY']);
    assert.deepEqual(buildLaneResumeArgs(session({ worker: 'opencode', session_id: 'ses_e93e75d1dffeBKf8JbNzzzXU8x' })), ['-s', 'ses_e93e75d1dffeBKf8JbNzzzXU8x']);
  });

  it('resumeArgsForWorker: own worker yes; claude<->zclaude sibling yes; foreign CLI undefined', () => {
    assert.deepEqual(resumeArgsForWorker(session({ worker: 'claude', session_id: 's1' }), 'claude'), ['--resume', 's1']);
    // The sibling gate: a session captured on zclaude may hand --resume to claude (and back).
    assert.deepEqual(resumeArgsForWorker(session({ worker: 'zclaude', session_id: 's2' }), 'claude'), ['--resume', 's2']);
    assert.deepEqual(resumeArgsForWorker(session({ worker: 'claude', session_id: 's1' }), 'zclaude'), ['--resume', 's1']);
    // agy/codex/devin stay strictly own-worker.
    assert.equal(resumeArgsForWorker(session({ worker: 'agy', session_id: 's4' }), 'claude'), undefined);
    assert.equal(resumeArgsForWorker(session({ worker: 'claude', session_id: 's1' }), 'agy'), undefined);
    assert.equal(resumeArgsForWorker(session({ worker: 'claude', session_id: 's1' }), 'codex'), undefined);
    assert.equal(resumeArgsForWorker(session({ worker: 'devin', session_id: 'd1' }), 'claude'), undefined);
    assert.equal(resumeArgsForWorker(session({ worker: 'claude', session_id: 's1' }), 'devin'), undefined);
    assert.deepEqual(resumeArgsForWorker(session({ worker: 'agy', session_id: 's4' }), 'agy'), ['--conversation', 's4']);
    assert.deepEqual(resumeArgsForWorker(session({ worker: 'devin', session_id: 'd1' }), 'devin'), ['-r', 'd1']);
    assert.deepEqual(resumeArgsForWorker(session({ worker: 'kilo', session_id: 'k1' }), 'kilo'), ['-s', 'k1']);
    assert.equal(resumeArgsForWorker(session({ worker: 'kilo', session_id: 'k1' }), 'opencode'), undefined);
    assert.deepEqual(resumeArgsForWorker(session({ worker: 'opencode', session_id: 'o1' }), 'opencode'), ['-s', 'o1']);
    assert.equal(resumeArgsForWorker(session({ worker: 'opencode', session_id: 'o1' }), 'kilo'), undefined);
  });

  it('isLaneSessionExpired: fresh session false; past the 24h TTL true', () => {
    assert.equal(isLaneSessionExpired(session()), false);
    assert.equal(isLaneSessionExpired(session({ started_at: new Date(Date.now() - LANE_SESSION_TTL_MS - 1000).toISOString() })), true);
  });

  it('isLaneSessionValid: present transcript true; missing transcript false; expired false even with the file present', async () => {
    seedTranscript('sess-ok', workdir);
    assert.equal(await isLaneSessionValid(session({ session_id: 'sess-ok' }), workdir), true);
    // missing transcript
    assert.equal(await isLaneSessionValid(session({ session_id: 'sess-absent' }), workdir), false);
    // expired but the file exists
    assert.equal(
      await isLaneSessionValid(session({ session_id: 'sess-ok', started_at: new Date(Date.now() - LANE_SESSION_TTL_MS - 60_000).toISOString() }), workdir),
      false,
    );
    // zclaude shares the claude transcript store
    assert.equal(await isLaneSessionValid(session({ session_id: 'sess-ok', worker: 'zclaude' }), workdir), true);
    // The Kaggle wrappers run the same claude binary, so they share it too.
    assert.equal(await isLaneSessionValid(session({ session_id: 'sess-ok', worker: 'kgzclaude' }), workdir), true);
    assert.equal(await isLaneSessionValid(session({ session_id: 'sess-ok', worker: 'kgqclaude' }), workdir), true);
    assert.equal(await isLaneSessionValid(session({ session_id: 'sess-absent', worker: 'kgzclaude' }), workdir), false);
  });

  it('isLaneSessionValid: agy checks the .pb conversation file, then the legacy .db; codex with no state db is false', async () => {
    const agy = (id: string): ThreadSessionInfo => session({ worker: 'agy', session_id: id });
    assert.equal(await isLaneSessionValid(agy('agy-v-none'), workdir), false);
    seedAgyFile('agy-v-pb', '.pb');
    assert.equal(await isLaneSessionValid(agy('agy-v-pb'), workdir), true);
    seedAgyFile('agy-v-db', '.db');
    assert.equal(await isLaneSessionValid(agy('agy-v-db'), workdir), true, 'the legacy .db format still counts');
    assert.equal(await isLaneSessionValid(session({ worker: 'codex', session_id: '00000000-0000-4000-8000-000000000000' }), workdir), false);
    assert.equal(await isLaneSessionValid(session({ worker: 'workerx', session_id: 'x' }), workdir), false, 'an unknown worker has no session store');
  });

  it('isLaneSessionValid: devin checks the session row in its own sessions.db', async () => {
    seedDevinDb(['guttural-spectrum']);
    assert.equal(await isLaneSessionValid(session({ worker: 'devin', session_id: 'guttural-spectrum' }), workdir), true);
    assert.equal(await isLaneSessionValid(session({ worker: 'devin', session_id: 'gone-session' }), workdir), false);
    // No store at all (a machine without devin) fails to "no session".
    rmSync(devinSessionsDbPath(home), { force: true });
    assert.equal(await isLaneSessionValid(session({ worker: 'devin', session_id: 'guttural-spectrum' }), workdir), false);
  });

  it('isLaneSessionValid: kilo checks its own session row (archived counts as gone)', async () => {
    const prevXdg = process.env.XDG_DATA_HOME;
    delete process.env.XDG_DATA_HOME;
    try {
      seedKiloDb([{ id: 'ses_live', archived: null }, { id: 'ses_archived', archived: 1792814000000 }]);
      assert.equal(await isLaneSessionValid(session({ worker: 'kilo', session_id: 'ses_live' }), workdir), true);
      assert.equal(await isLaneSessionValid(session({ worker: 'kilo', session_id: 'ses_archived' }), workdir), false);
      assert.equal(await isLaneSessionValid(session({ worker: 'kilo', session_id: 'ses_missing' }), workdir), false);
      rmSync(kiloSessionsDbPath(home), { force: true });
      assert.equal(await isLaneSessionValid(session({ worker: 'kilo', session_id: 'ses_live' }), workdir), false);
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdg;
    }
  });

  it('isLaneSessionValid: opencode checks its own store (same session-table contract)', async () => {
    const prevXdg = process.env.XDG_DATA_HOME;
    delete process.env.XDG_DATA_HOME;
    try {
      seedOpencodeDb([{ id: 'ses_oc', archived: null }, { id: 'ses_oc_archived', archived: 1792814000000 }]);
      assert.equal(await isLaneSessionValid(session({ worker: 'opencode', session_id: 'ses_oc' }), workdir), true);
      assert.equal(await isLaneSessionValid(session({ worker: 'opencode', session_id: 'ses_oc_archived' }), workdir), false);
      assert.equal(await isLaneSessionValid(session({ worker: 'opencode', session_id: 'ses_oc_missing' }), workdir), false);
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdg;
    }
  });

  it('captureLaneSession: claude/zclaude/codex take result.sessionId unconditionally', async () => {
    const c = await captureLaneSession('claude', result({ sessionId: 'sid-1', success: false }), 'pwa-0_0-th1');
    assert.deepEqual(c, { session_id: 'sid-1', worker: 'claude', started_at: c?.started_at });
    assert.ok(c?.started_at);
    const z = await captureLaneSession('zclaude', result({ sessionId: 'sid-2' }), 'r');
    assert.equal(z?.session_id, 'sid-2');
    const x = await captureLaneSession('codex', result({ sessionId: 'sid-3' }), 'r');
    assert.equal(x?.session_id, 'sid-3');
    // The Kaggle wrappers are the same binary: their discovered id captures too.
    assert.equal((await captureLaneSession('kgzclaude', result({ sessionId: 'sid-4' }), 'r'))?.session_id, 'sid-4');
    assert.equal((await captureLaneSession('kgqclaude', result({ sessionId: 'sid-5' }), 'r'))?.session_id, 'sid-5');
    // No sessionId -> nothing to capture
    assert.equal(await captureLaneSession('claude', result({ sessionId: undefined }), 'r'), undefined);
  });

  it('captureLaneSession: agy drops a non-success capture even with a sessionId (the load-bearing success gate)', async () => {
    seedAgyFile('agy-nosuccess', '.pb');
    assert.equal(await captureLaneSession('agy', result({ success: false, sessionId: 'agy-nosuccess' }), 'r'), undefined);
  });

  it('captureLaneSession: agy captures on success when .pb exists (the load-bearing success gate)', async () => {
    seedAgyFile('agy-live', '.pb');
    const got = await captureLaneSession('agy', result({ success: true, sessionId: 'agy-live' }), 'r');
    assert.deepEqual(got, { session_id: 'agy-live', worker: 'agy', started_at: got?.started_at });
    assert.equal(await captureLaneSession('agy', result({ success: true, sessionId: 'agy-gone' }), 'r'), undefined);
  });

  it('captureLaneSession: devin takes the discovered sessionId unconditionally (worker-exec found it in the store)', async () => {
    const got = await captureLaneSession('devin', result({ sessionId: 'guttural-spectrum', success: false }), 'pwa-0_0-th483');
    assert.deepEqual(got, { session_id: 'guttural-spectrum', worker: 'devin', started_at: got?.started_at });
    assert.equal(await captureLaneSession('devin', result({ sessionId: undefined }), 'r'), undefined);
  });

  it('captureLaneSession: kilo takes the sessionID its stream emitted', async () => {
    const got = await captureLaneSession('kilo', result({ sessionId: 'ses_e93ef2f02ffeuUQx5QPsCekqdY', success: false }), 'pwa-0_0-th9');
    assert.deepEqual(got, { session_id: 'ses_e93ef2f02ffeuUQx5QPsCekqdY', worker: 'kilo', started_at: got?.started_at });
    assert.equal(await captureLaneSession('kilo', result({ sessionId: undefined }), 'r'), undefined);
  });

  it('captureLaneSession: opencode takes its stream sessionID too', async () => {
    const got = await captureLaneSession('opencode', result({ sessionId: 'ses_e93e75d1dffeBKf8JbNzzzXU8x', success: false }), 'pwa-0_0-th10');
    assert.deepEqual(got, { session_id: 'ses_e93e75d1dffeBKf8JbNzzzXU8x', worker: 'opencode', started_at: got?.started_at });
    assert.equal(await captureLaneSession('opencode', result({ sessionId: undefined }), 'r'), undefined);
  });

  it('captureLaneSession: agy drops the capture when the .pb/.db conversation file is gone', async () => {
    // No file seeded for agy-gone.
    assert.equal(await captureLaneSession('agy', result({ success: true, sessionId: 'agy-gone' }), 'r'), undefined);
  });

  it('captureLaneSession: agy captures on success when .pb exists (and falls back to .db)', async () => {
    seedAgyFile('agy-live', '.pb');
    const got = await captureLaneSession('agy', result({ success: true, sessionId: 'agy-live' }), 'r');
    assert.deepEqual(got, { session_id: 'agy-live', worker: 'agy', started_at: got?.started_at });
    seedAgyFile('agy-old', '.db');
    const legacy = await captureLaneSession('agy', result({ success: true, sessionId: 'agy-old' }), 'r');
    assert.equal(legacy?.session_id, 'agy-old');
    // Unknown worker: no capture rule -> undefined
    assert.equal(await captureLaneSession('workerx', result({ sessionId: 'sid-x' }), 'r'), undefined);
  });

  function seedAgyFile(sessionId: string, ext: '.pb' | '.db'): void {
    const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${sessionId}${ext}`), '', 'utf8');
  }

  /** Seed devin's sessions store under the fake home (the platform state dir). */
  function seedDevinDb(sessionIds: readonly string[]): void {
    const path = devinSessionsDbPath(home);
    mkdirSync(join(path, '..'), { recursive: true });
    const db = new Database(path);
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, created_at INTEGER, last_activity_at INTEGER, hidden INTEGER DEFAULT 0)');
    const ins = db.prepare('INSERT INTO sessions (id, working_directory, created_at, last_activity_at) VALUES (?, ?, ?, ?)');
    for (const id of sessionIds) ins.run(id, 'C:\\work', 1, 1);
    db.close();
  }

  /** Seed kilo's session store under the fake home (XDG_DATA_HOME must be unset). */
  function seedKiloDb(rows: Array<{ id: string; archived: number | null }>): void {
    const path = kiloSessionsDbPath(home);
    mkdirSync(join(path, '..'), { recursive: true });
    const db = new Database(path);
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, time_archived INTEGER)');
    const ins = db.prepare('INSERT INTO session (id, time_archived) VALUES (?, ?)');
    for (const r of rows) ins.run(r.id, r.archived);
    db.close();
  }

  /** Seed opencode's session store under the fake home (XDG_DATA_HOME must be unset). */
  function seedOpencodeDb(rows: Array<{ id: string; archived: number | null }>): void {
    const path = opencodeSessionsDbPath(home);
    mkdirSync(join(path, '..'), { recursive: true });
    const db = new Database(path);
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, time_archived INTEGER)');
    const ins = db.prepare('INSERT INTO session (id, time_archived) VALUES (?, ?)');
    for (const r of rows) ins.run(r.id, r.archived);
    db.close();
  }

  // --- steer-resume WP-A: laneSessionTranscriptPath (additive; the advisory
  // --- briefing pointer — path derived for claude/codex, existence unchecked) ---

  it('laneSessionTranscriptPath: claude/zclaude derive the cwd-keyed JSONL path with NO existence check (advisory pointer)', async () => {
    seedTranscript('sess-live', workdir);
    const expected = join(home, '.claude', 'projects', cwdToClaudeProjectDir(workdir), 'sess-live.jsonl');
    assert.equal(await laneSessionTranscriptPath(session({ session_id: 'sess-live' }), workdir), expected);
    // The pointer is advisory: a missing artifact still yields the path.
    const expectedAbsent = join(home, '.claude', 'projects', cwdToClaudeProjectDir(workdir), 'sess-gone.jsonl');
    assert.equal(await laneSessionTranscriptPath(session({ session_id: 'sess-gone' }), workdir), expectedAbsent);
    assert.equal(
      await laneSessionTranscriptPath(session({ session_id: 'sess-live', worker: 'zclaude' }), workdir),
      expected,
      'zclaude shares the claude transcript store',
    );
    assert.equal(
      await laneSessionTranscriptPath(session({ session_id: 'sess-live', worker: 'kgzclaude' }), workdir),
      expected,
      'kgzclaude shares the claude transcript store',
    );
    assert.equal(
      await laneSessionTranscriptPath(session({ session_id: 'sess-live', worker: 'kgqclaude' }), workdir),
      expected,
      'kgqclaude shares the claude transcript store',
    );
  });

  it('laneSessionTranscriptPath: agy prefers the .pb, falls back to .db, undefined when both are missing', async () => {
    const agy = (id: string): ThreadSessionInfo => session({ worker: 'agy', session_id: id });
    const agyDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
    seedAgyFile('agy-t-pb', '.pb');
    assert.equal(await laneSessionTranscriptPath(agy('agy-t-pb'), workdir), join(agyDir, 'agy-t-pb.pb'));
    seedAgyFile('agy-t-db', '.db');
    assert.equal(await laneSessionTranscriptPath(agy('agy-t-db'), workdir), join(agyDir, 'agy-t-db.db'), 'legacy .db fallback');
    // Both present: the .pb (live format) wins.
    seedAgyFile('agy-t-both', '.pb');
    seedAgyFile('agy-t-both', '.db');
    assert.equal(await laneSessionTranscriptPath(agy('agy-t-both'), workdir), join(agyDir, 'agy-t-both.pb'));
    assert.equal(await laneSessionTranscriptPath(agy('agy-t-none'), workdir), undefined);
  });

  it('laneSessionTranscriptPath: codex points at the state_5.sqlite store; an unknown worker yields undefined', async () => {
    assert.equal(
      await laneSessionTranscriptPath(session({ worker: 'codex', session_id: '00000000-0000-4000-8000-000000000000' }), workdir),
      join(home, '.codex', 'state_5.sqlite'),
      'the codex pointer is the store file, not a per-session artifact',
    );
    assert.equal(await laneSessionTranscriptPath(session({ worker: 'kilo', session_id: 'k1' }), workdir), undefined);
    assert.equal(await laneSessionTranscriptPath(session({ worker: 'workerx', session_id: 'x' }), workdir), undefined);
  });

  it('laneSessionTranscriptPath: devin/kilo/opencode have no prose transcript', async () => {
    assert.equal(await laneSessionTranscriptPath(session({ worker: 'devin', session_id: 'guttural-spectrum' }), workdir), undefined);
    assert.equal(await laneSessionTranscriptPath(session({ worker: 'kilo', session_id: 'ses_e93ef2f02ffeuUQx5QPsCekqdY' }), workdir), undefined);
    assert.equal(await laneSessionTranscriptPath(session({ worker: 'opencode', session_id: 'ses_e93e75d1dffeBKf8JbNzzzXU8x' }), workdir), undefined);
  });

  // --- Code Mode guard (2026-12-02): a session STARTED in Claude Code's
  // --- experimental Code Mode resumes only on the CLI that started it. ---

  describe('Code Mode guard (2026-12-02)', () => {
    /** Seed a claude-family transcript whose first line is `firstLine`. */
    function seedHead(sessionId: string, firstLine: string): void {
      const projDir = join(home, '.claude', 'projects', cwdToClaudeProjectDir(workdir));
      mkdirSync(projDir, { recursive: true });
      writeFileSync(join(projDir, `${sessionId}.jsonl`), `${firstLine}\n{"type":"assistant"}\n`, 'utf8');
    }

    /** The production repl-mode opening record (trimmed). */
    const codeModeHead = (id: string): string =>
      `{"type":"repl-mode","replMode":true,"sessionId":"${id}","via":"login","content":"You are executing a turn"}`;
    /** The production opening record of a normal session (trimmed). */
    const normalHead = (id: string): string =>
      `{"type":"queue-operation","operation":"enqueue","sessionId":"${id}","content":"You are executing a turn"}`;

    const cmSession = (id: string, over: Partial<ThreadSessionInfo> = {}): ThreadSessionInfo =>
      session({ session_id: id, worker: 'claude', started_at: new Date().toISOString(), ...over });

    it('isLaneSessionCodeMode: a repl-mode head is Code Mode; a queue-operation head is not', async () => {
      seedHead('cm-shape-repl', codeModeHead('cm-shape-repl'));
      seedHead('cm-shape-queue', normalHead('cm-shape-queue'));
      assert.equal(await isLaneSessionCodeMode(cmSession('cm-shape-repl'), workdir), true);
      assert.equal(await isLaneSessionCodeMode(cmSession('cm-shape-queue'), workdir), false);
    });

    it('isLaneSessionCodeMode: the replMode flag alone counts', async () => {
      seedHead('cm-flag-only', '{"type":"other","replMode":true}');
      assert.equal(await isLaneSessionCodeMode(cmSession('cm-flag-only'), workdir), true);
    });

    it('isLaneSessionCodeMode: fails open', async () => {
      seedHead('cm-fo-empty', '{}');
      assert.equal(await isLaneSessionCodeMode(cmSession('cm-fo-empty'), workdir), false, 'an empty record is not Code Mode');
      seedHead('cm-fo-blank', '');
      assert.equal(await isLaneSessionCodeMode(cmSession('cm-fo-blank'), workdir), false, 'a blank first line is not Code Mode');
      assert.equal(await isLaneSessionCodeMode(cmSession('cm-fo-missing'), workdir), false, 'no transcript file');
      seedHead('cm-fo-noid', codeModeHead('cm-fo-noid'));
      assert.equal(await isLaneSessionCodeMode(cmSession('cm-fo-noid', { session_id: '' }), workdir), false, 'a blank id never probes');
      seedHead('cm-fo-agy', codeModeHead('cm-fo-agy'));
      assert.equal(await isLaneSessionCodeMode(cmSession('cm-fo-agy', { worker: 'agy' }), workdir), false, 'a non-claude-family worker never probes');
    });

    it('isLaneSessionCodeMode: a first record longer than the probe window is decided on its leading text', async () => {
      const padding = 'x'.repeat(300_000);
      seedHead('cm-long-repl', `{"type":"repl-mode","replMode":true,"content":"${padding}"}`);
      seedHead('cm-long-queue', `{"type":"queue-operation","operation":"enqueue","content":"${padding}"}`);
      assert.equal(await isLaneSessionCodeMode(cmSession('cm-long-repl'), workdir), true);
      assert.equal(await isLaneSessionCodeMode(cmSession('cm-long-queue'), workdir), false);
    });

    it('guard: after isLaneSessionValid a Code Mode session resumes on its own worker and is never handed to the sibling', async () => {
      seedHead('cm-guard', codeModeHead('cm-guard'));
      const s = cmSession('cm-guard');
      assert.equal(await isLaneSessionValid(s, workdir), true);
      assert.deepEqual(resumeArgsForWorker(s, 'claude'), ['--resume', 'cm-guard']);
      assert.equal(resumeArgsForWorker(s, 'zclaude'), undefined);
    });

    it('control: after isLaneSessionValid a normal claude session is still handed to the sibling', async () => {
      seedHead('cm-control', normalHead('cm-control'));
      const s = cmSession('cm-control');
      assert.equal(await isLaneSessionValid(s, workdir), true);
      assert.deepEqual(resumeArgsForWorker(s, 'zclaude'), ['--resume', 'cm-control']);
    });

    it('control: an unparsable head fails open', async () => {
      seedHead('cm-unparsable', 'not json at all');
      const s = cmSession('cm-unparsable');
      assert.equal(await isLaneSessionValid(s, workdir), true);
      assert.deepEqual(resumeArgsForWorker(s, 'zclaude'), ['--resume', 'cm-unparsable']);
    });

    it('no validity call, no change', async () => {
      seedHead('cm-nocall', codeModeHead('cm-nocall'));
      const s = cmSession('cm-nocall');
      assert.deepEqual(resumeArgsForWorker(s, 'zclaude'), ['--resume', 'cm-nocall']);
    });

    it('memory is bounded', async () => {
      const ids: string[] = [];
      for (let i = 0; i < CODE_MODE_MEMORY_CAP + 10; i++) {
        const id = `cm-cap-${i}`;
        seedHead(id, codeModeHead(id));
        ids.push(id);
        assert.equal(await isLaneSessionValid(cmSession(id), workdir), true);
      }
      const first = ids[0];
      const last = ids[ids.length - 1];
      assert.deepEqual(resumeArgsForWorker(cmSession(first), 'zclaude'), ['--resume', first], 'the oldest fact was evicted');
      assert.equal(resumeArgsForWorker(cmSession(last), 'zclaude'), undefined, 'the newest fact survives');
    });
  });
});

describe('lane session resume honours CLAUDE_CONFIG_DIR (profile pin)', () => {
  let root: string;
  let paHomeDir: string;
  let cfgDir: string;
  let workdir: string;
  const saved: Record<string, string | undefined> = {};

  const fresh = (): ThreadSessionInfo => ({ session_id: 'sess-prof', worker: 'claude', started_at: new Date().toISOString() });

  function seedAt(configRoot: string): void {
    const projDir = join(configRoot, 'projects', cwdToClaudeProjectDir(workdir));
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(projDir, 'sess-prof.jsonl'), '{}\n', 'utf8');
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lane-cfgdir-'));
    paHomeDir = join(root, 'pahome');
    cfgDir = join(root, 'cfg');
    workdir = join(root, 'wd');
    mkdirSync(paHomeDir, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    for (const k of ['PA_HOME', 'CLAUDE_CONFIG_DIR']) saved[k] = process.env[k];
    process.env.PA_HOME = paHomeDir;
    delete process.env.CLAUDE_CONFIG_DIR;
    _setSessionHomeDirForTest(undefined);
  });

  afterEach(() => {
    for (const k of ['PA_HOME', 'CLAUDE_CONFIG_DIR']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(root, { recursive: true, force: true });
  });

  const writeProfile = (dir: string): void =>
    writeFileSync(join(paHomeDir, 'config.yaml'), `profile:\n  name: t\n  cli_env:\n    CLAUDE_CONFIG_DIR: ${JSON.stringify(dir)}\n`, 'utf8');

  it('profile cli_env.CLAUDE_CONFIG_DIR: transcript under the pinned dir is found, path points into it', async () => {
    writeProfile(cfgDir);
    seedAt(cfgDir);
    assert.equal(await isLaneSessionValid(fresh(), workdir), true);
    const p = claudeSessionPath('sess-prof', workdir);
    assert.ok(p.startsWith(cfgDir), p);
    assert.equal(await laneSessionTranscriptPath(fresh(), workdir), p);
  });

  it('profile pin beats a differing ambient CLAUDE_CONFIG_DIR (spawn env order: profile overrides process.env)', async () => {
    process.env.CLAUDE_CONFIG_DIR = join(root, 'ambient-cfg');
    writeProfile(cfgDir);
    seedAt(cfgDir); // claude wrote here; nothing under ambient-cfg
    assert.equal(await isLaneSessionValid(fresh(), workdir), true);
    assert.ok(claudeSessionPath('sess-prof', workdir).startsWith(cfgDir));
  });

  it('ambient CLAUDE_CONFIG_DIR is honoured when the profile pins none', async () => {
    process.env.CLAUDE_CONFIG_DIR = cfgDir;
    seedAt(cfgDir);
    assert.equal(await isLaneSessionValid(fresh(), workdir), true);
  });

  it('no transcript under the pinned dir: invalid (a default-dir transcript must not satisfy it)', async () => {
    writeProfile(cfgDir);
    assert.equal(await isLaneSessionValid(fresh(), workdir), false);
  });

  it('no profile and no env: the ~/.claude default is unchanged', () => {
    assert.equal(
      claudeSessionPath('sess-prof', workdir),
      join(homedir(), '.claude', 'projects', cwdToClaudeProjectDir(workdir), 'sess-prof.jsonl'),
    );
  });
});

// 2026-12-05: a RENAMED OpenCode worker (config `stream_dialect: kilo` +
// `state_pattern: opencode.db`) resumes its own CLI thread between turns.
describe('lane session resume: renamed kilo-dialect worker', () => {
  let root: string;
  let paHomeDir: string;
  let stateDir: string;
  let prevPaHome: string | undefined;
  const SID = 'ses_localoc000000000000000001';

  const stub = (): string => join(root, 'stub.js');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lane-sess-localoc-'));
    paHomeDir = join(root, 'pa-home');
    stateDir = join(root, 'state');
    mkdirSync(paHomeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    prevPaHome = process.env.PA_HOME;
    process.env.PA_HOME = paHomeDir;
    writeFileSync(
      stub(),
      `console.log(JSON.stringify({type:'step_start',sessionID:'${SID}',part:{}}));\n` +
        `console.log(JSON.stringify({type:'text',sessionID:'${SID}',part:{type:'text',text:'ALPHA'}}));\n`,
      'utf8',
    );
    const worker = (name: string, extra: string): string =>
      `  - name: ${name}\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(stub())}, '{prompt}']\n` +
      `    check: echo ok\n    output_format: stream-json\n${extra}`;
    writeFileSync(
      join(paHomeDir, 'config.yaml'),
      'workers:\n' +
        worker('localoc', `    stream_dialect: kilo\n    state_dir: ${JSON.stringify(stateDir)}\n    state_pattern: opencode.db\n`) +
        worker('localkilo', `    stream_dialect: kilo\n    state_dir: ${JSON.stringify(stateDir)}\n    state_pattern: kilo.db\n`) +
        worker('other', ''),
      'utf8',
    );
    for (const [file, id] of [['opencode.db', SID], ['kilo.db', 'ses_localkilo']]) {
      const db = new Database(join(stateDir, file));
      db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, time_archived INTEGER)');
      db.prepare('INSERT INTO session (id, time_archived) VALUES (?, NULL)').run(id);
      db.close();
    }
  });

  afterEach(async () => {
    await flushLog();
    if (prevPaHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = prevPaHome;
    rmSync(root, { recursive: true, force: true });
  });

  const at = (session_id: string, worker: string): ThreadSessionInfo => ({ session_id, worker, started_at: new Date().toISOString() });

  it('the loaded config keeps stream_dialect, and the run surfaces its session id mid-run and at completion', async () => {
    const config = await loadConfig();
    const worker = config.workers.find((w) => w.name === 'localoc');
    assert.ok(worker);
    assert.equal(worker.stream_dialect, 'kilo');
    const seen: Array<[string, string]> = [];
    const run = await executeWorker(worker, 'hi', { timeout: 30, suppressExitAlert: true, onSessionId: (id, w) => seen.push([id, w]) });
    assert.deepEqual(seen, [[SID, 'localoc']]);
    assert.equal(run.sessionId, SID);
    assert.equal(run.output.trim(), 'ALPHA');
  });

  it('capture keeps the id, the store proves it, and only the same worker resumes with -s', async () => {
    const got = await captureLaneSession('localoc', { success: true, output: '', exitCode: 0, sessionId: SID }, 'pwa-0_0-th1');
    assert.ok(got, 'captured');
    assert.equal(got.worker, 'localoc');
    assert.equal(got.session_id, SID);
    assert.equal(await sessionFileExists(got), true);
    assert.equal(await isLaneSessionValid(got), true);
    assert.deepEqual(resumeArgsForWorker(got, 'localoc'), ['-s', SID]);
    assert.equal(resumeArgsForWorker(got, 'other'), undefined);
    assert.equal(resumeArgsForWorker(got, 'opencode'), undefined);
    assert.equal(resumeArgsForWorker(got, 'claude'), undefined);
    assert.equal(await laneSessionTranscriptPath(got), undefined);
  });

  it('a missing row is not valid (the turn starts fresh); a kilo.db worker reads the kilo store', async () => {
    assert.equal(await isLaneSessionValid(at('ses_missing', 'localoc')), false);
    assert.equal(await isLaneSessionValid(at('ses_localkilo', 'localkilo')), true);
    assert.equal(await isLaneSessionValid(at(SID, 'localkilo')), false);
  });

  it('fails open: unknown worker or unreadable config keeps the old behaviour', async () => {
    assert.equal(await captureLaneSession('other', { success: true, output: '', exitCode: 0, sessionId: SID }, 'r'), undefined);
    rmSync(join(paHomeDir, 'config.yaml'));
    assert.equal(await captureLaneSession('localoc', { success: true, output: '', exitCode: 0, sessionId: SID }, 'r'), undefined);
    assert.equal(await isLaneSessionValid(at(SID, 'localoc')), false);
    assert.deepEqual(buildLaneResumeArgs(at(SID, 'localoc')), ['--resume', SID]);
  });
});
