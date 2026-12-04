// BUGWAVE-CONTINUATION (2026-10-11, incident vi-bd75c5fa1afa) — regression
// tests for the claude cwd→project-dir slug used by lane session validity.
// The live claude CLI slugifies EVERY non-alphanumeric of the cwd to "-";
// the old helper kept "." and "_", derived a project dir that never exists,
// and every follow-up turn spawned a fresh session ("session-unusable").
// The incident strings are the live ones with the operator's user name
// neutralised to `user` (slug pins stay consistent with the workdir);
// everything lives under a temp home (no live CLI session state is touched).
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cwdToClaudeProjectDir,
  claudeSessionPath,
  isLaneSessionValid,
  laneSessionTranscriptPath,
  _setSessionHomeDirForTest,
} from '../src/lib/lane-engine/session-resume.js';
import { decideLaneContinuation } from '../src/lib/lane-engine/conversation-continuation.js';

/** The pwa inbox-lane workdir of the incident (lane 0_0 records; user name neutralised). */
const INCIDENT_WORKDIR = 'C:\\Users\\user\\.pa\\topic-brains\\0_0';
/** The project-dir slug the LIVE claude CLI writes for that workdir. */
const INCIDENT_PROJECT_DIR = 'C--Users-user--pa-topic-brains-0-0';
/** t-77's captured session (the one the follow-ups should have resumed). */
const INCIDENT_SESSION_ID = 'd921efe5-929e-4b4f-bd79-fa3e77a22720';

describe('claude cwd slug matches the live CLI (BUGWAVE-CONTINUATION)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-slug-home-'));
    _setSessionHomeDirForTest(home);
  });

  afterEach(() => {
    _setSessionHomeDirForTest(undefined);
    rmSync(home, { recursive: true, force: true });
  });

  it('cwdToClaudeProjectDir maps the incident workdir to the dir claude actually wrote', () => {
    assert.equal(cwdToClaudeProjectDir(INCIDENT_WORKDIR), INCIDENT_PROJECT_DIR);
    // Dots and underscores are dashified too — the legacy rule kept them and
    // derived a directory that never exists on disk.
    assert.ok(!INCIDENT_PROJECT_DIR.includes('.'), 'no dot survives the slug');
    assert.ok(!INCIDENT_PROJECT_DIR.includes('_'), 'no underscore survives the slug');
    // Non-incidents keep matching (the pre-existing pin, restated here).
    assert.equal(cwdToClaudeProjectDir('C:/My Project'), 'C--My-Project');
    assert.equal(cwdToClaudeProjectDir('C:/code/claude-demo'), 'C--code-claude-demo');
  });

  it('isLaneSessionValid passes for t-77\'s captured session when the transcript sits where claude wrote it', async () => {
    // Plant the transcript at the CLI-REAL dir — hard-coded, NOT derived via
    // the helper, so a regression of the slug rule cannot pass this test by
    // writing to its own (wrong) directory.
    const realDir = join(home, '.claude', 'projects', INCIDENT_PROJECT_DIR);
    mkdirSync(realDir, { recursive: true });
    writeFileSync(join(realDir, `${INCIDENT_SESSION_ID}.jsonl`), '{}\n', 'utf8');
    const incidentSession = {
      session_id: INCIDENT_SESSION_ID,
      worker: 'claude',
      started_at: new Date().toISOString(), // t-77 age: minutes — inside the 24h TTL
    };
    assert.equal(await isLaneSessionValid(incidentSession, INCIDENT_WORKDIR), true);
    // And the derived path points at exactly the file claude wrote.
    assert.equal(
      claudeSessionPath(INCIDENT_SESSION_ID, INCIDENT_WORKDIR),
      join(realDir, `${INCIDENT_SESSION_ID}.jsonl`),
    );
    assert.equal(
      await laneSessionTranscriptPath(incidentSession, INCIDENT_WORKDIR),
      join(realDir, `${INCIDENT_SESSION_ID}.jsonl`),
    );
  });

  it('the t-77 done record + a follow-up turn is a WAKE (resume), not a fresh spawn', () => {
    const t77 = {
      id: 't-77',
      n: 77,
      title: 'Lane turn rq-test',
      goal: '[Voice task vi-bd75c5fa1afa routed from inbox] What platforms...',
      status: 'done' as const,
      workdir: INCIDENT_WORKDIR,
      voiceTaskIds: ['vi-bd75c5fa1afa'],
      session: { session_id: INCIDENT_SESSION_ID, worker: 'claude', started_at: new Date().toISOString() },
      runSeq: 1,
      attempts: 0,
      pendingInput: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const decision = decideLaneContinuation({
      threads: [t77],
      voiceTaskIds: ['vi-408eb7569395'], // t-78's turn-2 ask
      chainHead: 'claude',
      workdir: INCIDENT_WORKDIR,
      conversationId: 'vi-bd75c5fa1afa',
      siblingTaskIds: ['vi-bd75c5fa1afa'],
      openTaskIds: new Set(),
      sessionUsable: true, // the validity half above, now passing
      inFlight: false,
      pendingInputCap: 5,
    });
    assert.equal(decision.kind, 'wake');
    assert.equal(decision.kind === 'wake' ? decision.thread.session?.session_id : undefined, INCIDENT_SESSION_ID);
  });

  it('the incident arm is named: with the session unusable the decider says session-unusable (never a silent wake)', () => {
    const t77 = {
      id: 't-77',
      n: 77,
      title: 'Lane turn rq-test',
      goal: 'g',
      status: 'done' as const,
      workdir: INCIDENT_WORKDIR,
      voiceTaskIds: ['vi-bd75c5fa1afa'],
      session: { session_id: INCIDENT_SESSION_ID, worker: 'claude', started_at: new Date().toISOString() },
      runSeq: 1,
      attempts: 0,
      pendingInput: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const decision = decideLaneContinuation({
      threads: [t77],
      voiceTaskIds: ['vi-408eb7569395'],
      chainHead: undefined,
      workdir: INCIDENT_WORKDIR,
      conversationId: 'vi-bd75c5fa1afa',
      siblingTaskIds: ['vi-bd75c5fa1afa'],
      openTaskIds: new Set(),
      sessionUsable: false, // the pre-fix state: slug mismatch -> file never found
      inFlight: false,
      pendingInputCap: 5,
    });
    assert.deepEqual(decision, { kind: 'spawn', reason: 'session-unusable' });
  });
});
