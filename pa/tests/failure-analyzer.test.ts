import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'fs/promises';
import { delimiter, join } from 'path';
import { readRecentFailures, buildFailurePrompt, analyzeFailurePatterns, checkForRollbacks, censusProposals, tracebackCodeTarget } from '../src/failure-analyzer.js';
import type { FailureRecord, CensusProposalInput } from '../src/failure-analyzer.js';
import type { runWithFailover } from '../src/workers.js';
import { readFailureAnalyzerState, writeFailureAnalyzerState, readNotes, appendRunNote, renderNotesForPrompt, PROMPT_NOTE_CAP, MAX_NOTES_IN_FILE } from '../src/lib/failure-analyzer-state.js';
import type { RunNote } from '../src/lib/failure-analyzer-state.js';
import { createTempPaHome, createTempSkill, createTempDraft, cleanup } from './helpers.js';
import { appendAuditRecord } from '../src/lib/improvement-audit.js';
import { updateJobState } from '../src/lib/maintenance/state.js';
import type { DraftMeta, RunMeta } from '../src/types.js';
import type { AlertCensus, CensusFamily } from '../src/lib/alert-census.js';
import type { RcaRow, SystemicProposalInput } from '../src/lib/systemic-types.js';

async function createTempMeta(dir: string, skillName: string, meta: RunMeta): Promise<void> {
  const logDir = join(dir, 'logs', skillName);
  await mkdir(logDir, { recursive: true });
  const ts = meta.timestamp.replace(/[:.]/g, '-').slice(0, 19);
  await writeFile(join(logDir, `${ts}-abc123.meta`), JSON.stringify(meta, null, 2), 'utf8');
}

function makeErrorMeta(overrides: Partial<RunMeta> = {}): RunMeta {
  return {
    worker: 'codex',
    status: 'error',
    exitCode: -1,
    duration: 300000,
    timestamp: new Date().toISOString(),
    error: 'Killed: exceeded max timeout of 600s',
    ...overrides,
  };
}

describe('failure-analyzer', () => {
  let dir: string;

  before(async () => {
    dir = await createTempPaHome();
  });

  after(async () => {
    await cleanup(dir);
  });

  describe('readRecentFailures', () => {
    it('reads meta files and filters to errors within date range', async () => {
      await createTempMeta(dir, 'my-skill', makeErrorMeta({ error: 'Timed out' }));

      const failures = await readRecentFailures(7);
      const skillFailures = failures.filter((f) => f.skillName === 'my-skill');
      assert.ok(skillFailures.length >= 1);
      assert.equal(skillFailures[0].error, 'Timed out');
    });

    it('excludes old failures outside the date window', async () => {
      const oldTimestamp = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
      await createTempMeta(dir, 'old-skill', makeErrorMeta({ timestamp: oldTimestamp, error: 'Old error' }));

      const failures = await readRecentFailures(7);
      const oldFailures = failures.filter((f) => f.skillName === 'old-skill');
      assert.equal(oldFailures.length, 0);
    });

    it('excludes successful runs', async () => {
      await createTempMeta(dir, 'success-skill', {
        worker: 'claude',
        status: 'success',
        exitCode: 0,
        duration: 1000,
        timestamp: new Date().toISOString(),
      });

      const failures = await readRecentFailures(7);
      const successRuns = failures.filter((f) => f.skillName === 'success-skill');
      assert.equal(successRuns.length, 0);
    });

    it('returns empty array when logs dir does not exist', async () => {
      const origHome = process.env.PA_HOME;
      try {
        process.env.PA_HOME = join(dir, 'no-such-subdir');
        const failures = await readRecentFailures(7);
        assert.deepEqual(failures, []);
      } finally {
        process.env.PA_HOME = origHome;
      }
    });
  });

  describe('buildFailurePrompt', () => {
    it('groups failures by skill and includes counts', () => {
      const failures: FailureRecord[] = [
        { skillName: 'my-skill', error: 'Timeout', timestamp: new Date().toISOString(), duration: 600000, worker: 'codex' },
        { skillName: 'my-skill', error: 'Timeout', timestamp: new Date().toISOString(), duration: 600000, worker: 'codex' },
        { skillName: 'other-skill', error: 'Auth error', timestamp: new Date().toISOString(), duration: 1000, worker: 'claude' },
        { skillName: 'other-skill', error: 'Auth error', timestamp: new Date().toISOString(), duration: 1000, worker: 'claude' },
      ];

      const prompt = buildFailurePrompt(failures, [], []);
      assert.match(prompt, /my-skill/);
      assert.match(prompt, /other-skill/);
      assert.match(prompt, /2 failures/);
      assert.match(prompt, /Timeout/);
      assert.match(prompt, /Auth error/);
    });

    it('renders single-failure skills too — the notes-recurrence rule needs them visible (watermark wave 2026-10-28)', () => {
      const failures: FailureRecord[] = [
        { skillName: 'one-off', error: 'Fluke', timestamp: new Date().toISOString(), duration: 100, worker: 'codex' },
      ];

      const prompt = buildFailurePrompt(failures, [], []);
      assert.match(prompt, /one-off\*\*: 1 failure/);
      assert.match(prompt, /ONLY if the notes above show the same skill failing in earlier runs/);
    });

    it('includes existing skills in exclusion context', () => {
      const prompt = buildFailurePrompt([], ['daily-mail-brief'], []);
      assert.match(prompt, /daily-mail-brief/);
    });

    it('requests an optional code_target file-path hint (2026-07-11 code-fix capability)', () => {
      const failures: FailureRecord[] = [
        { skillName: 'daily-mail-brief', error: 'Missing BRIEFING marker', timestamp: new Date().toISOString(), duration: 5000, worker: 'codex' },
        { skillName: 'daily-mail-brief', error: 'Missing BRIEFING marker', timestamp: new Date().toISOString(), duration: 5000, worker: 'codex' },
      ];
      const prompt = buildFailurePrompt(failures, ['daily-mail-brief'], []);
      assert.match(prompt, /code_target/);
    });

    it('offers no diagnostic/new-skill option and requires a non-null target_skill (operator directive 2026-10-28)', () => {
      const failures: FailureRecord[] = [
        { skillName: 'my-skill', error: 'Timeout', timestamp: new Date().toISOString(), duration: 600000, worker: 'codex' },
        { skillName: 'my-skill', error: 'Timeout', timestamp: new Date().toISOString(), duration: 600000, worker: 'codex' },
      ];
      const prompt = buildFailurePrompt(failures, ['my-skill'], []);
      assert.doesNotMatch(prompt, /diagnostic/i);
      assert.doesNotMatch(prompt, /option 2/i);
      assert.doesNotMatch(prompt, /literal JSON value null/);
      assert.match(prompt, /malformed proposal/);
      assert.match(prompt, /\[\]/);
    });
  });

  describe('incremental watermark + notes (operator directive 2026-10-28)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();
    const stateFile = () => join(dir, 'failure-analyzer-state.json');
    const notesFile = () => join(dir, 'self-improver-notes.md');
    const readWatermark = async (): Promise<string | undefined> =>
      (await readFailureAnalyzerState(dir)).state.watermark;

    function stubRunner(output: string, success = true): { fn: typeof runWithFailover; calls: string[] } {
      const calls: string[] = [];
      const fn = (async (prompt: string) => {
        calls.push(prompt);
        return {
          result: { success, output, error: success ? undefined : 'boom', exitCode: success ? 0 : 1 },
          worker: 'stub',
        };
      }) as unknown as typeof runWithFailover;
      return { fn, calls };
    }

    it('P1: the watermark gates the window — only post-watermark failures processed; moving it back re-includes earlier ones', async () => {
      await createTempMeta(dir, 'wm-old-skill', makeErrorMeta({ timestamp: ago(10), error: 'Old timeout' }));
      await createTempMeta(dir, 'wm-old-skill', makeErrorMeta({ timestamp: ago(10), error: 'Old timeout' }));
      await createTempMeta(dir, 'wm-new-skill', makeErrorMeta({ error: 'New timeout' }));
      await createTempMeta(dir, 'wm-new-skill', makeErrorMeta({ error: 'New timeout' }));

      await writeFailureAnalyzerState(dir, { version: 1, watermark: ago(5) });
      const r1 = stubRunner('[]');
      await analyzeFailurePatterns(r1.fn);
      assert.ok(r1.calls.length >= 1);
      assert.match(r1.calls[0], /wm-new-skill/);
      assert.doesNotMatch(r1.calls[0], /wm-old-skill/);

      // Move the watermark BACK — the earlier failures must re-enter the window. This
      // proves the watermark is a window, not a filter that drops everything.
      await writeFailureAnalyzerState(dir, { version: 1, watermark: ago(20) });
      const r2 = stubRunner('[]');
      await analyzeFailurePatterns(r2.fn);
      assert.match(r2.calls[0], /wm-old-skill/);
      assert.match(r2.calls[0], /wm-new-skill/);
    });

    it('P2: the watermark does not advance on a failed run; it advances on a successful one', async () => {
      await createTempMeta(dir, 'wm-fail-skill', makeErrorMeta({ error: 'Timeout' }));
      await createTempMeta(dir, 'wm-fail-skill', makeErrorMeta({ error: 'Timeout' }));
      const before = ago(0.04); // ~1h ago
      await writeFailureAnalyzerState(dir, { version: 1, watermark: before });

      const failStub = stubRunner('[]', false);
      await analyzeFailurePatterns(failStub.fn);
      assert.equal(await readWatermark(), before, 'a failed run must leave the watermark untouched');

      const okStub = stubRunner('[]');
      const proposals = await analyzeFailurePatterns(okStub.fn);
      assert.deepEqual(proposals, []);
      const after = await readWatermark();
      assert.ok(after && after > before, 'a successful run advances the watermark');
    });

    it('bootstrap: no state file ⇒ first run processes nothing and seeds the watermark from the newest failure', async () => {
      const calls: string[] = [];
      const fn = (async () => {
        calls.push('called');
        return { result: { success: true, output: '[]', exitCode: 0 }, worker: 'stub' };
      }) as unknown as typeof runWithFailover;

      await writeFile(stateFile(), 'GARBAGE{{{', 'utf8'); // corrupt state ⇒ treated as absent
      const proposals = await analyzeFailurePatterns(fn);
      assert.deepEqual(proposals, []);
      assert.equal(calls.length, 0, 'the seeded first run must be a no-op');
      const wm = await readWatermark();
      assert.ok(wm, 'the watermark must be seeded');
      const failures = await readRecentFailures(365);
      const newest = failures.map((f) => f.timestamp).sort().at(-1);
      assert.equal(wm, newest, 'seed = newest existing failure record');
    });

    it('notes round-trip: a run records what it saw and proposed; the NEXT run reads it back in its prompt', async () => {
      await createTempMeta(dir, 'wm-note-skill', makeErrorMeta({ error: 'Timeout' }));
      await createTempMeta(dir, 'wm-note-skill', makeErrorMeta({ error: 'Timeout' }));
      await writeFailureAnalyzerState(dir, { version: 1, watermark: ago(1) });

      const proposalJson = JSON.stringify([{
        name: 'wm-note-skill-fix', reason: 'root cause', source_message_ids: [],
        target_skill: 'wm-note-skill', prompt: 'fixed prompt v1',
      }]);
      const r1 = stubRunner(proposalJson);
      await analyzeFailurePatterns(r1.fn);

      const notes = await readNotes(dir);
      const entry = notes.find((n) => n.patterns.some((p) => p.startsWith('wm-note-skill')));
      assert.ok(entry, 'the run must append a note');
      assert.equal(entry!.outcome, 'ok');
      assert.ok(entry!.proposals.some((p) => p.name.startsWith('wm-note-skill-fix')), 'note records what was proposed');

      // Next run reads the note back: move the watermark back so the window is re-processed
      await writeFailureAnalyzerState(dir, { version: 1, watermark: ago(1) });
      const r2 = stubRunner('[]');
      await analyzeFailurePatterns(r2.fn);
      assert.match(r2.calls[0], /wm-note-skill-fix/);
      assert.match(r2.calls[0], /Notes from previous runs/);
    });

    it('a proposal without target_skill is malformed and dropped — never treated as a new skill', async () => {
      await createTempMeta(dir, 'wm-null-target-skill', makeErrorMeta({ error: 'Timeout' }));
      await createTempMeta(dir, 'wm-null-target-skill', makeErrorMeta({ error: 'Timeout' }));
      await writeFailureAnalyzerState(dir, { version: 1, watermark: ago(1) });

      const badJson = JSON.stringify([{ name: 'orphan-proposal', reason: 'r', source_message_ids: [], prompt: 'p' }]);
      const r = stubRunner(badJson);
      const proposals = await analyzeFailurePatterns(r.fn);
      assert.deepEqual(proposals, []);
    });

    it('a malformed notes file is skipped, not fatal — the run still completes', async () => {
      await createTempMeta(dir, 'wm-bad-notes-skill', makeErrorMeta({ error: 'Timeout' }));
      await createTempMeta(dir, 'wm-bad-notes-skill', makeErrorMeta({ error: 'Error' }));
      await writeFailureAnalyzerState(dir, { version: 1, watermark: ago(1) });
      await writeFile(notesFile(), '}}} not markdown at all {{', 'utf8');

      const r = stubRunner('[]');
      const proposals = await analyzeFailurePatterns(r.fn);
      assert.deepEqual(proposals, []);
      assert.match(r.calls[0], /no notes yet/);
      assert.ok(await readWatermark(), 'the run still advanced the watermark');
    });

    it('notes stay bounded: file keeps more than the prompt sees; prompt injection is capped', async () => {
      const note = (i: number): RunNote => ({
        at: new Date(Date.now() - (MAX_NOTES_IN_FILE + 5 - i) * 60000).toISOString(),
        outcome: 'ok', patterns: [`pad-skill-${i} ×1`], proposals: [],
      });
      for (let i = 0; i < MAX_NOTES_IN_FILE + 5; i++) {
        await appendRunNote(dir, note(i));
      }
      const all = await readNotes(dir);
      assert.equal(all.length, MAX_NOTES_IN_FILE, 'the file is pruned to the newest MAX_NOTES_IN_FILE entries');
      const rendered = renderNotesForPrompt(all);
      const headers = rendered.split('\n').filter((l) => l.startsWith('## ')).length;
      assert.equal(headers, PROMPT_NOTE_CAP, 'prompt injection carries only the newest PROMPT_NOTE_CAP entries');
      assert.ok(rendered.includes('pad-skill-124'), 'the newest entry is in the prompt view');
      assert.doesNotMatch(rendered, /pad-skill-0 /, 'older entries stay out of the prompt view');
    });
  });

  describe('checkForRollbacks', () => {
    function draftMeta(overrides: Partial<DraftMeta> = {}): DraftMeta {
      return {
        proposed_at: new Date().toISOString(),
        reason: 'test',
        source_turns: [],
        status: 'approved',
        fingerprint: 'abc123',
        source_type: 'failure',
        reviewed_at: new Date().toISOString(),
        ...overrides,
      };
    }

    async function makeFailingSkill(skillName: string): Promise<void> {
      // 3 errors, 1 success within the last 24h → 75% failure rate, over the 50% threshold
      for (let i = 0; i < 3; i++) {
        await createTempMeta(dir, skillName, makeErrorMeta({ timestamp: new Date(Date.now() - i * 60000).toISOString() }));
      }
      await createTempMeta(dir, skillName, {
        worker: 'codex', status: 'success', exitCode: 0, duration: 1000,
        timestamp: new Date().toISOString(),
      });
    }

    it('flags "restore" for a skill with a matching applied_in_place fix draft, most recent one wins', async () => {
      await makeFailingSkill('reminders');
      await createTempSkill(dir, 'reminders', 'Broken now.');
      await createTempDraft(dir, 'reminders-fix', 'Old fix.', draftMeta({
        target_skill: 'reminders', applied_in_place: true, approved_autonomously: true,
        reviewed_at: new Date(Date.now() - 60000).toISOString(),
      }));
      await createTempDraft(dir, 'reminders-fix-2', 'Newer fix.', draftMeta({
        target_skill: 'reminders', applied_in_place: true, approved_autonomously: true,
        reviewed_at: new Date().toISOString(),
      }));

      const flags = await checkForRollbacks();
      const flag = flags.find((f) => f.skillName === 'reminders');
      assert.ok(flag, 'expected a rollback flag for reminders');
      assert.equal(flag!.kind, 'restore');
      assert.equal(flag!.draftName, 'reminders-fix-2'); // the more recent one
    });

    it('flags "delete" for a brand-new autonomously-approved skill with no in-place-fix draft', async () => {
      await makeFailingSkill('new-diagnostic-skill');
      await createTempSkill(dir, 'new-diagnostic-skill', 'Broken now.');
      await createTempDraft(dir, 'new-diagnostic-skill', 'Original.', draftMeta({
        approved_autonomously: true,
      }));

      const flags = await checkForRollbacks();
      const flag = flags.find((f) => f.skillName === 'new-diagnostic-skill');
      assert.ok(flag, 'expected a rollback flag for new-diagnostic-skill');
      assert.equal(flag!.kind, 'delete');
      assert.equal(flag!.draftName, 'new-diagnostic-skill');
    });

    it('does not flag a manually-approved skill (no approved_autonomously)', async () => {
      await makeFailingSkill('manual-skill');
      await createTempSkill(dir, 'manual-skill', 'Broken now.');
      await createTempDraft(dir, 'manual-skill', 'Original.', draftMeta({
        approved_autonomously: undefined,
      }));

      const flags = await checkForRollbacks();
      assert.equal(flags.find((f) => f.skillName === 'manual-skill'), undefined);
    });

    it('does not flag a skill with a healthy (low) failure rate', async () => {
      await createTempSkill(dir, 'healthy-skill', 'Fine.');
      await createTempDraft(dir, 'healthy-skill', 'Original.', draftMeta({ approved_autonomously: true }));
      for (let i = 0; i < 4; i++) {
        await createTempMeta(dir, 'healthy-skill', {
          worker: 'codex', status: 'success', exitCode: 0, duration: 1000,
          timestamp: new Date(Date.now() - i * 60000).toISOString(),
        });
      }

      const flags = await checkForRollbacks();
      assert.equal(flags.find((f) => f.skillName === 'healthy-skill'), undefined);
    });

    it('does not flag a skill with a single failed run (100% of n=1 is not a meaningful sample)', async () => {
      await createTempSkill(dir, 'sparse-skill', 'Broken now.');
      await createTempDraft(dir, 'sparse-skill', 'Original.', draftMeta({ approved_autonomously: true }));
      await createTempMeta(dir, 'sparse-skill', makeErrorMeta({ timestamp: new Date().toISOString() }));

      const flags = await checkForRollbacks();
      assert.equal(flags.find((f) => f.skillName === 'sparse-skill'), undefined,
        'a single failing run must not trigger a rollback regardless of its 100% rate');
    });

    it('flags "git-revert" with the commit hash for a failing skill with a recent applied-code-fix audit record (2026-07-11)', async () => {
      await makeFailingSkill('coding-dirs-update');
      await appendAuditRecord({
        ts: new Date().toISOString(), draft: 'coding-dirs-update-fix', source_type: 'failure',
        target_skill: 'coding-dirs-update', action: 'applied-code-fix', risk_flags: [],
        reason: 'markers missing', commit_hash: 'abc1234',
        files_changed: ['projects/coding-dirs-updater/update_coding_dirs.py'],
      });

      const flags = await checkForRollbacks();
      const flag = flags.find((f) => f.skillName === 'coding-dirs-update');
      assert.ok(flag, 'expected a rollback flag for the code-fixed failing skill');
      assert.equal(flag!.kind, 'git-revert');
      assert.equal(flag!.commitHash, 'abc1234');
      assert.equal(flag!.draftName, 'coding-dirs-update-fix');
    });

    it('does NOT flag git-revert when the applied-code-fix record is older than the lookback window', async () => {
      // NOTE: this suite shares one temp PA_HOME across tests (before, not beforeEach), so
      // the audit file accumulates — each git-revert test uses its own unique skill name.
      await makeFailingSkill('cdu-stale-skill');
      await appendAuditRecord({
        ts: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(), // 8d > 7d lookback
        draft: 'cdu-stale-skill-fix', source_type: 'failure',
        target_skill: 'cdu-stale-skill', action: 'applied-code-fix', risk_flags: [],
        reason: 'markers missing', commit_hash: 'abc1234',
      });

      const flags = await checkForRollbacks();
      assert.equal(flags.find((f) => f.skillName === 'cdu-stale-skill'), undefined);
    });

    it('the most recent applied-code-fix record wins when several exist for the same skill', async () => {
      await makeFailingSkill('cdu-multi-skill');
      await appendAuditRecord({
        ts: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
        draft: 'older-fix', source_type: 'failure', target_skill: 'cdu-multi-skill',
        action: 'applied-code-fix', risk_flags: [], reason: 'x', commit_hash: 'old1111',
      });
      await appendAuditRecord({
        ts: new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString(), // 1h ago — strictly newer
        draft: 'newer-fix', source_type: 'failure', target_skill: 'cdu-multi-skill',
        action: 'applied-code-fix', risk_flags: [], reason: 'y', commit_hash: 'new2222',
      });

      const flags = await checkForRollbacks();
      const flag = flags.find((f) => f.skillName === 'cdu-multi-skill');
      assert.equal(flag?.commitHash, 'new2222');
    });

    it('prefers "restore" (in-place prompt fix) over git-revert when both exist for the same skill', async () => {
      await makeFailingSkill('reminders');
      await createTempSkill(dir, 'reminders', 'Broken now.');
      await createTempDraft(dir, 'reminders-fix', 'Fix.', draftMeta({
        target_skill: 'reminders', applied_in_place: true, approved_autonomously: true,
      }));
      await appendAuditRecord({
        ts: new Date().toISOString(), draft: 'reminders-code-fix', source_type: 'failure',
        target_skill: 'reminders', action: 'applied-code-fix', risk_flags: [],
        reason: 'x', commit_hash: 'abc1234',
      });

      const flags = await checkForRollbacks();
      const flag = flags.find((f) => f.skillName === 'reminders');
      assert.equal(flag?.kind, 'restore', 'the in-place prompt-fix restore takes precedence');
    });

    it('never flags self-improver itself for rollback, even with a high failure rate', async () => {
      for (let i = 0; i < 3; i++) {
        await createTempMeta(dir, 'self-improver', makeErrorMeta({ timestamp: new Date(Date.now() - i * 60000).toISOString() }));
      }
      // Even in the hypothetical case where self-improver somehow had a matching draft entry:
      await createTempSkill(dir, 'self-improver', 'Broken now.');
      await createTempDraft(dir, 'self-improver', 'Original.', draftMeta({ approved_autonomously: true }));

      const flags = await checkForRollbacks();
      assert.equal(flags.find((f) => f.skillName === 'self-improver'), undefined,
        'self-improver must never be a rollback target, by explicit exclusion');
    });

    // Ledger-driven pass (2026-08-23, correction 22): computeFailureRates() is skill-log-dir
    // driven and structurally cannot see a maintenance job's failures — the block appended
    // before `return flags;` reads the maintenance ledger directly instead.
    describe('maintenance-job rollback (ledger-driven, 2026-08-23)', () => {
      it('flags "git-revert" when a job fix regressed: consecutiveFailures >= 2 and lastAttemptAt is AFTER the fix ts', async () => {
        const fixTs = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // 1h ago
        await appendAuditRecord({
          ts: fixTs, draft: 'restore-drill-alert-fix', source_type: 'failure',
          target_skill: 'restore-drill', target_kind: 'maintenance-job', action: 'applied-code-fix',
          risk_flags: [], reason: 'ENOENT in restore-drill', commit_hash: 'job1234',
        });
        await updateJobState('restore-drill', (prev) => ({
          ...prev,
          consecutiveFailures: 3,
          lastAttemptAt: new Date().toISOString(), // now — after the fix ts
        }));

        const flags = await checkForRollbacks();
        const flag = flags.find((f) => f.skillName === 'restore-drill');
        assert.ok(flag, 'expected a rollback flag for the regressed maintenance job');
        assert.equal(flag!.kind, 'git-revert');
        assert.equal(flag!.commitHash, 'job1234');
        assert.equal(flag!.draftName, 'restore-drill-alert-fix');
      });

      it('does NOT flag when lastAttemptAt is BEFORE the fix ts (no attempt since the fix landed)', async () => {
        const fixTs = new Date().toISOString(); // now
        await appendAuditRecord({
          ts: fixTs, draft: 'clobber-sentinel-alert-fix', source_type: 'failure',
          target_skill: 'clobber-sentinel-early', target_kind: 'maintenance-job', action: 'applied-code-fix',
          risk_flags: [], reason: 'x', commit_hash: 'job5678',
        });
        await updateJobState('clobber-sentinel-early', (prev) => ({
          ...prev,
          consecutiveFailures: 3,
          lastAttemptAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), // 1h ago — BEFORE fixTs
        }));

        const flags = await checkForRollbacks();
        assert.equal(flags.find((f) => f.skillName === 'clobber-sentinel-early'), undefined);
      });

      it('does NOT flag when consecutiveFailures < 2 (a single fresh failure is not a regression signal)', async () => {
        const fixTs = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        await appendAuditRecord({
          ts: fixTs, draft: 'redteam-recurring-alert-fix', source_type: 'failure',
          target_skill: 'redteam-recurring-low', target_kind: 'maintenance-job', action: 'applied-code-fix',
          risk_flags: [], reason: 'x', commit_hash: 'job9999',
        });
        await updateJobState('redteam-recurring-low', (prev) => ({
          ...prev,
          consecutiveFailures: 1,
          lastAttemptAt: new Date().toISOString(),
        }));

        const flags = await checkForRollbacks();
        assert.equal(flags.find((f) => f.skillName === 'redteam-recurring-low'), undefined);
      });
    });

    // 2026-09-27 fix: a human 'rollback-accepted' audit record is a terminal decision to KEEP
    // a condemned commit live (see improvements.ts's acceptRollbackCommand). checkForRollbacks
    // must not keep re-flagging it — the executor (self-improver.ts's rollback()) retries
    // `git revert` on every run otherwise, and a failing retry can leave the shared tree
    // conflicted (see the "revert conflict cleanup" describe in self-improver.test.ts).
    describe('rollback-accepted suppression (2026-09-27)', () => {
      it('does NOT flag a condemned commit that already has a matching rollback-accepted record', async () => {
        await makeFailingSkill('accepted-skill');
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: 'accepted-skill-fix', source_type: 'failure',
          target_skill: 'accepted-skill', action: 'applied-code-fix', risk_flags: [],
          reason: 'x', commit_hash: 'deadbeef01',
        });
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: 'accepted-skill-fix', source_type: 'failure',
          target_skill: 'accepted-skill', action: 'rollback-accepted', risk_flags: [],
          reason: 'human reviewed and kept it', commit_hash: 'deadbeef01',
          accepted_at: new Date().toISOString(), accepted_by: 'human',
        });

        const flags = await checkForRollbacks();
        assert.equal(flags.find((f) => f.skillName === 'accepted-skill'), undefined,
          'an accepted commit must never be re-flagged for rollback');
      });

      it('matches a short-sha accepted record against a full-sha flag (prefix-tolerant)', async () => {
        await makeFailingSkill('accepted-short-sha');
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: 'accepted-short-sha-fix', source_type: 'failure',
          target_skill: 'accepted-short-sha', action: 'applied-code-fix', risk_flags: [],
          reason: 'x', commit_hash: '0123456789abcdef0123456789abcdef01234567', // full 40-char sha
        });
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: 'accepted-short-sha-fix', source_type: 'failure',
          target_skill: 'accepted-short-sha', action: 'rollback-accepted', risk_flags: [],
          reason: 'human reviewed and kept it', commit_hash: '0123456', // short 7-char abbreviation
          accepted_at: new Date().toISOString(), accepted_by: 'human',
        });

        const flags = await checkForRollbacks();
        assert.equal(flags.find((f) => f.skillName === 'accepted-short-sha'), undefined,
          'a short-sha acceptance record must suppress a full-sha flag for the same commit');
      });

      it('still flags an un-accepted condemned commit (regression guard)', async () => {
        await makeFailingSkill('never-accepted-skill');
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: 'never-accepted-skill-fix', source_type: 'failure',
          target_skill: 'never-accepted-skill', action: 'applied-code-fix', risk_flags: [],
          reason: 'x', commit_hash: 'cafef00d99',
        });
        // An acceptance for a DIFFERENT commit must not suppress this one.
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: 'unrelated-fix', source_type: 'failure',
          target_skill: 'unrelated-skill', action: 'rollback-accepted', risk_flags: [],
          reason: 'unrelated', commit_hash: 'ffffffffff',
          accepted_at: new Date().toISOString(), accepted_by: 'human',
        });

        const flags = await checkForRollbacks();
        const flag = flags.find((f) => f.skillName === 'never-accepted-skill');
        assert.ok(flag, 'an un-accepted condemned commit must still be flagged');
        assert.equal(flag!.kind, 'git-revert');
        assert.equal(flag!.commitHash, 'cafef00d99');
      });
    });

    // 2026-09-28 fix: a commit whose `git revert` keeps failing (merge conflict, protected
    // WIP) re-fires the flag on EVERY run — commit 17f939e accumulated 45 rollback-failed
    // records in two days, all doomed. After ROLLBACK_MAX_ATTEMPTS failed attempts the flag
    // must stop firing; only a human `pa improvements accept <hash>` (or the lookback
    // expiring) ends the state permanently.
    describe('rollback-failed attempt cap (2026-09-28)', () => {
      async function seedCondemnedCommit(skillName: string, commitHash: string): Promise<void> {
        await makeFailingSkill(skillName);
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: `${skillName}-fix`, source_type: 'failure',
          target_skill: skillName, action: 'applied-code-fix', risk_flags: [],
          reason: 'x', commit_hash: commitHash,
        });
      }

      async function seedRollbackFailed(skillName: string, commitHash: string, minutesAgo: number): Promise<void> {
        await appendAuditRecord({
          ts: new Date(Date.now() - minutesAgo * 60000).toISOString(), draft: `${skillName}-fix`,
          source_type: 'failure', target_skill: skillName, action: 'rollback-failed',
          risk_flags: [], reason: 'merge conflict', commit_hash: commitHash,
        });
      }

      it('does NOT flag a commit with 3 matching rollback-failed records (>= cap)', async () => {
        await seedCondemnedCommit('cap-skill', 'capped001');
        for (let i = 0; i < 3; i++) await seedRollbackFailed('cap-skill', 'capped001', i + 1);

        const flags = await checkForRollbacks();
        assert.equal(flags.find((f) => f.skillName === 'cap-skill'), undefined,
          'a commit at the attempt cap must not be re-flagged for rollback');
      });

      it('STILL flags a commit with only 2 matching rollback-failed records (below cap)', async () => {
        await seedCondemnedCommit('under-cap-skill', 'undercap1');
        for (let i = 0; i < 2; i++) await seedRollbackFailed('under-cap-skill', 'undercap1', i + 1);

        const flags = await checkForRollbacks();
        const flag = flags.find((f) => f.skillName === 'under-cap-skill');
        assert.ok(flag, 'a commit below the attempt cap must still be flagged');
        assert.equal(flag!.kind, 'git-revert');
        assert.equal(flag!.commitHash, 'undercap1');
      });

      it('counting is commit-scoped: failed attempts on commit A do not suppress commit B of the same skill', async () => {
        await seedCondemnedCommit('cap-scoped-skill', 'aaaa1111');
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: 'cap-scoped-skill-fix', source_type: 'failure',
          target_skill: 'cap-scoped-skill', action: 'applied-code-fix', risk_flags: [],
          reason: 're-fix', commit_hash: 'bbbb2222', // newer — this is the commit the flag carries
        });
        for (let i = 0; i < 3; i++) await seedRollbackFailed('cap-scoped-skill', 'aaaa1111', i + 1);

        const flags = await checkForRollbacks();
        const flag = flags.find((f) => f.skillName === 'cap-scoped-skill');
        assert.ok(flag, "commit B's flag must survive commit A's exhausted attempts");
        assert.equal(flag!.commitHash, 'bbbb2222');
      });

      it('a rollback-accepted for the same commit takes precedence over the attempt cap', async () => {
        await seedCondemnedCommit('cap-accepted-skill', 'bothcap01');
        for (let i = 0; i < 3; i++) await seedRollbackFailed('cap-accepted-skill', 'bothcap01', i + 1);
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: 'cap-accepted-skill-fix', source_type: 'failure',
          target_skill: 'cap-accepted-skill', action: 'rollback-accepted', risk_flags: [],
          reason: 'human reviewed and kept it', commit_hash: 'bothcap01',
          accepted_at: new Date().toISOString(), accepted_by: 'human',
        });

        const flags = await checkForRollbacks();
        assert.equal(flags.find((f) => f.skillName === 'cap-accepted-skill'), undefined,
          'an accepted commit stays suppressed whether or not the attempt cap also applies');
      });
    });

    // C-8 arm (2026-09-28 approval wave, WP-2): a commit whose `git revert` already
    // succeeded — an operator Undo or an autonomous rollback wrote a 'rolled-back'
    // record carrying revert_commit_hash — must never be re-flagged. Without this,
    // checkForRollbacks re-flags the commit every night and rollback() retries a
    // doomed `git revert` on an already-reverted commit forever (R-15).
    describe('rolled-back suppression / C-8 (2026-09-28)', () => {
      async function seedCondemnedCommit(skillName: string, commitHash: string): Promise<void> {
        await makeFailingSkill(skillName);
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: `${skillName}-fix`, source_type: 'failure',
          target_skill: skillName, action: 'applied-code-fix', risk_flags: [],
          reason: 'x', commit_hash: commitHash,
        });
      }

      it('does NOT flag a commit that has a rolled-back record carrying revert_commit_hash', async () => {
        await seedCondemnedCommit('reverted-skill', 'reverted01');
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: 'reverted-skill-fix', source_type: 'failure',
          target_skill: 'reverted-skill', action: 'rolled-back', risk_flags: [],
          reason: 'Undone by the operator (cli).', commit_hash: 'reverted01',
          revert_commit_hash: 'revertabc',
        });

        const flags = await checkForRollbacks();
        assert.equal(flags.find((f) => f.skillName === 'reverted-skill'), undefined,
          'an already-reverted commit must never be re-flagged for rollback');
      });

      it('matches a short-sha rolled-back record against a full-sha flag (prefix-tolerant)', async () => {
        await seedCondemnedCommit('reverted-short', '0123456789abcdef0123456789abcdef01234567');
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: 'reverted-short-fix', source_type: 'failure',
          target_skill: 'reverted-short', action: 'rolled-back', risk_flags: [],
          reason: 'Undone by the operator (cli).', commit_hash: '0123456',
          revert_commit_hash: 'revertdef',
        });

        const flags = await checkForRollbacks();
        assert.equal(flags.find((f) => f.skillName === 'reverted-short'), undefined,
          'a short-sha rolled-back record must suppress a full-sha flag for the same commit');
      });

      it('STILL flags a commit whose rolled-back record carries NO revert_commit_hash', async () => {
        await seedCondemnedCommit('not-reverted-skill', 'notrevertd1');
        await appendAuditRecord({
          ts: new Date().toISOString(), draft: 'not-reverted-skill-fix', source_type: 'failure',
          target_skill: 'not-reverted-skill', action: 'rolled-back', risk_flags: [],
          reason: 'Undone by the operator (cli).', commit_hash: 'notrevertd1',
          // no revert_commit_hash — the revert did not actually happen
        });

        const flags = await checkForRollbacks();
        const flag = flags.find((f) => f.skillName === 'not-reverted-skill');
        assert.ok(flag, 'a rolled-back record without revert_commit_hash must NOT suppress the flag');
        assert.equal(flag!.kind, 'git-revert');
      });
    });
  });
});

// ---------------------------------------------------------------------------
// censusProposals / tracebackCodeTarget (2026-08-23 alerts wave, §WP-J2b step 1) — pure,
// no LLM call, no I/O, so these run with no PA_HOME fixture at all.
// ---------------------------------------------------------------------------

function makeFamily(overrides: Partial<CensusFamily> = {}): CensusFamily {
  return {
    family: 'test-family',
    subjectSample: 'Skill failed: test-family',
    sent: 5,
    suppressed: 0,
    other: 0,
    firstSeen: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    lastSeen: new Date().toISOString(),
    ownerKind: 'skill',
    owner: 'test-family',
    distinctBodies: 1,
    classification: 'deterministic-defect',
    ownerStatus: { consecutiveFailures: 3, lastError: 'Traceback (most recent call last):\n  File "run.py", line 1, in <module>' },
    ...overrides,
  };
}

function makeCensus(families: CensusFamily[]): AlertCensus {
  return {
    generatedAt: new Date().toISOString(),
    windowDays: 7,
    since: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
    until: new Date().toISOString(),
    totalSent: families.reduce((s, f) => s + f.sent, 0),
    totalSuppressed: 0,
    sentPerDay: {},
    families,
    maskedFailures: [],
    topLine: 'test census',
  };
}

function makeInput(overrides: Partial<CensusProposalInput> = {}): CensusProposalInput {
  return {
    skills: [{ name: 'daily-mail-brief', frontmatter: { cmd: 'python run_brief.py' } }],
    maintenanceJobNames: ['restore-drill', 'clobber-sentinel'],
    jobFileExists: () => true,
    repoRoot: 'D:/any-clone-dir',
    ...overrides,
  };
}

describe('censusProposals (2026-08-23 alerts wave)', () => {
  it('cmd-based skill owner -> one proposal with target_kind skill and census evidence', () => {
    const census = makeCensus([makeFamily({ owner: 'daily-mail-brief', family: 'daily-mail-brief-defect' })]);
    const results = censusProposals(census, makeInput());

    assert.equal(results.length, 1);
    assert.equal(results[0].proposal.name, 'daily-mail-brief-alert-fix');
    assert.equal(results[0].proposal.target_skill, 'daily-mail-brief');
    assert.equal(results[0].proposal.target_kind, 'skill');
    assert.equal(results[0].evidence.length, 1);
    assert.equal(results[0].evidence[0].worker, 'census');
    assert.equal(results[0].evidence[0].skillName, 'daily-mail-brief');
  });

  it('non-cmd skill owner -> no proposal (a prompt fix cannot repair a deterministic defect)', () => {
    const census = makeCensus([makeFamily({ owner: 'daily-mail-brief' })]);
    const input = makeInput({ skills: [{ name: 'daily-mail-brief', frontmatter: {} }] });
    assert.deepEqual(censusProposals(census, input), []);
  });

  it('unknown skill owner (not in skills list) -> no proposal', () => {
    const census = makeCensus([makeFamily({ owner: 'never-registered-skill' })]);
    assert.deepEqual(censusProposals(census, makeInput()), []);
  });

  it('maintenance-job owner with an existing job file -> target_kind maintenance-job, jobs-dir code_target', () => {
    const census = makeCensus([makeFamily({
      owner: 'restore-drill', family: 'restore-drill-defect', ownerKind: 'maintenance-job',
      ownerStatus: { consecutiveFailures: 5, lastError: 'ENOENT: no such file' },
    })]);
    const results = censusProposals(census, makeInput());

    assert.equal(results.length, 1);
    assert.equal(results[0].proposal.target_kind, 'maintenance-job');
    assert.equal(results[0].proposal.target_skill, 'restore-drill');
    assert.equal(results[0].proposal.code_target, 'pa/src/lib/maintenance/jobs/restore-drill.ts');
  });

  it('maintenance-job whose file does not exist -> no proposal', () => {
    const census = makeCensus([makeFamily({ owner: 'restore-drill', ownerKind: 'maintenance-job' })]);
    const input = makeInput({ jobFileExists: () => false });
    assert.deepEqual(censusProposals(census, input), []);
  });

  it('healthy owner now (consecutiveFailures 0) -> no proposal, even if classified deterministic-defect', () => {
    const census = makeCensus([makeFamily({ owner: 'daily-mail-brief', ownerStatus: { consecutiveFailures: 0 } })]);
    assert.deepEqual(censusProposals(census, makeInput()), []);
  });

  it('non-deterministic-defect classifications -> no proposal', () => {
    for (const classification of ['human-gated', 'repeat-unchanged', 'transient', 'informational'] as const) {
      const census = makeCensus([makeFamily({ owner: 'daily-mail-brief', classification })]);
      assert.deepEqual(censusProposals(census, makeInput()), [], `classification=${classification} must not propose`);
    }
  });

  it('two families for the same owner -> no duplicate proposal name (higher-sent family, listed first, wins)', () => {
    const census = makeCensus([
      makeFamily({ owner: 'daily-mail-brief', family: 'daily-mail-brief-defect-a', sent: 20 }),
      makeFamily({ owner: 'daily-mail-brief', family: 'daily-mail-brief-defect-b', sent: 5 }),
    ]);
    const results = censusProposals(census, makeInput());

    assert.equal(results.length, 1, 'never emit two proposals with the same name');
    assert.equal(results[0].proposal.name, 'daily-mail-brief-alert-fix');
    assert.match(results[0].proposal.reason, /daily-mail-brief-defect-a/, 'the first (higher-sent) family wins');
  });

  it('worker/system/unknown owner kinds -> no proposal', () => {
    for (const ownerKind of ['worker', 'system', 'unknown'] as const) {
      const census = makeCensus([makeFamily({ ownerKind, owner: ownerKind === 'unknown' ? undefined : 'x' })]);
      assert.deepEqual(censusProposals(census, makeInput()), []);
    }
  });

  it('suppressedBy \'fix-record\' deterministic-defect family ⇒ no proposal', () => {
    const census = makeCensus([makeFamily({ owner: 'daily-mail-brief', suppressedBy: 'fix-record' as const })]);
    assert.deepEqual(censusProposals(census, makeInput()), []);
  });

  it('suppressedBy \'green-signal\' ⇒ no proposal', () => {
    const census = makeCensus([makeFamily({ owner: 'daily-mail-brief', suppressedBy: 'green-signal' as const })]);
    assert.deepEqual(censusProposals(census, makeInput()), []);
  });

  it('regressedAfterFix family (not suppressed) ⇒ proposal still emitted', () => {
    const census = makeCensus([
      makeFamily({
        owner: 'daily-mail-brief',
        regressedAfterFix: true,
        fixedAt: '2026-08-10T00:00:00.000Z',
      }),
    ]);
    const results = censusProposals(census, makeInput());
    assert.equal(results.length, 1);
    assert.equal(results[0].proposal.name, 'daily-mail-brief-alert-fix');
  });
});

// ---------------------------------------------------------------------------
// Subsystem code-fix proposals (2026-09-28, the systemic-failure spec §3.9/§5.6).
// ---------------------------------------------------------------------------

function makeSystemicFamily(overrides: Partial<CensusFamily> = {}): CensusFamily {
  return makeFamily({
    family: 'sys-voice-route-unpicked',
    ownerKind: 'subsystem',
    owner: 'voice-inbox-fallback',
    classification: 'systemic',
    majorRule: 'reroute-without-worker',
    count: 3,
    evidence: [{ kind: 'ledger-event', ref: 'evt-1', at: new Date().toISOString(), excerpt: 'no live worker' }],
    ownerStatus: undefined,
    ...overrides,
  });
}

function makeRca(overrides: Partial<RcaRow> = {}): RcaRow {
  return {
    family: 'sys-voice-route-unpicked',
    diagnosis: 'a worker failed to pick up the route',
    confidence: 0.8,
    fix_class: 'code',
    code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts',
    ...overrides,
  };
}

function makeSystemicInput(overrides: Partial<SystemicProposalInput> = {}): SystemicProposalInput {
  const rca = makeRca();
  return {
    rcaByFamily: new Map([[rca.family, rca]]),
    autoApplyFamilies: [rca.family],
    reportOnlyExtra: [],
    recentSubsystemTargets: new Set(),
    ...overrides,
  };
}

describe('censusProposals — subsystem branch (2026-09-28 systemic-failure spec)', () => {
  it('emits a subsystem proposal for an allowlisted code family', () => {
    const census = makeCensus([makeSystemicFamily()]);
    const input = makeInput({ systemic: makeSystemicInput() });
    const results = censusProposals(census, input);

    assert.equal(results.length, 1);
    assert.equal(results[0].proposal.name, 'sys-voice-inbox-fallback-fix');
    assert.equal(results[0].proposal.target_kind, 'subsystem');
    assert.equal(results[0].proposal.target_skill, 'voice-inbox-fallback');
    assert.equal(results[0].proposal.code_target, 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts');
    assert.equal(results[0].proposal.family, 'sys-voice-route-unpicked');
    assert.match(results[0].proposal.reason, /sys-voice-route-unpicked/);
    assert.equal(results[0].evidence.length, 1);
    assert.equal(results[0].evidence[0].skillName, 'voice-inbox-fallback');
  });

  it('emits nothing for a non-allowlisted family', () => {
    const census = makeCensus([makeSystemicFamily()]);
    const input = makeInput({ systemic: makeSystemicInput({ autoApplyFamilies: [] }) });
    assert.deepEqual(censusProposals(census, input), []);
  });

  it('emits nothing for a report-only code_target', () => {
    const census = makeCensus([makeSystemicFamily()]);
    const rca = makeRca({ code_target: 'pa/src/worker-exec.ts' }); // bot-core
    const input = makeInput({ systemic: makeSystemicInput({ rcaByFamily: new Map([[rca.family, rca]]) }) });
    assert.deepEqual(censusProposals(census, input), []);
  });

  it('emits nothing for an owner in cooldown', () => {
    const census = makeCensus([makeSystemicFamily()]);
    const input = makeInput({ systemic: makeSystemicInput({ recentSubsystemTargets: new Set(['voice-inbox-fallback']) }) });
    assert.deepEqual(censusProposals(census, input), []);
  });

  it('emits nothing when the RCA row is not fix_class code, or code_target is null', () => {
    const census = makeCensus([makeSystemicFamily()]);
    const rcaOperator = makeRca({ fix_class: 'operator' });
    let input = makeInput({ systemic: makeSystemicInput({ rcaByFamily: new Map([[rcaOperator.family, rcaOperator]]) }) });
    assert.deepEqual(censusProposals(census, input), []);

    const rcaNullTarget = makeRca({ code_target: null });
    input = makeInput({ systemic: makeSystemicInput({ rcaByFamily: new Map([[rcaNullTarget.family, rcaNullTarget]]) }) });
    assert.deepEqual(censusProposals(census, input), []);
  });

  it('emits nothing when the family is suppressed, not systemic, or not owned by a subsystem', () => {
    const suppressed = makeCensus([makeSystemicFamily({ suppressedBy: 'fix-record' })]);
    assert.deepEqual(censusProposals(suppressed, makeInput({ systemic: makeSystemicInput() })), []);

    const notSystemic = makeCensus([makeSystemicFamily({ classification: 'deterministic-defect', majorRule: undefined })]);
    assert.deepEqual(censusProposals(notSystemic, makeInput({ systemic: makeSystemicInput() })), []);

    const notSubsystem = makeCensus([makeSystemicFamily({ ownerKind: 'skill' })]);
    assert.deepEqual(censusProposals(notSubsystem, makeInput({ systemic: makeSystemicInput() })), []);
  });

  it('does nothing when input.systemic is absent (v1 report-only default)', () => {
    const census = makeCensus([makeSystemicFamily()]);
    assert.deepEqual(censusProposals(census, makeInput()), []);
  });
});

// ---------------------------------------------------------------------------
// Subsystem rollback arm (2026-09-28, the systemic-failure spec §3.9). GATE-2: a regressed
// census family whose fixCommit matches an applied subsystem fix must flag git-revert.
// ---------------------------------------------------------------------------

describe('checkForRollbacks — subsystem arm (2026-09-28 systemic-failure spec)', () => {
  it('GATE-2: flags git-revert for a regressed family whose fixCommit matches an applied subsystem fix', async () => {
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'sys-voice-inbox-fallback-fix', source_type: 'failure',
      target_skill: 'voice-inbox-fallback', target_kind: 'subsystem', action: 'applied-code-fix',
      risk_flags: [], reason: 'fixed the reroute bug', commit_hash: 'abc1234def',
    });
    const census = makeCensus([makeSystemicFamily({ regressedAfterFix: true, fixCommit: 'abc1234' })]);

    const flags = await checkForRollbacks(census);
    const flag = flags.find((f) => f.skillName === 'voice-inbox-fallback' && f.targetKind === 'subsystem');
    assert.ok(flag, 'expected a subsystem git-revert flag');
    assert.equal(flag!.kind, 'git-revert');
    assert.equal(flag!.commitHash, 'abc1234def');
    assert.equal(flag!.targetKind, 'subsystem');
  });

  it('stays silent when the family is not regressed or the commit differs', async () => {
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'sys-model-router-fix', source_type: 'failure',
      target_skill: 'model-router', target_kind: 'subsystem', action: 'applied-code-fix',
      risk_flags: [], reason: 'x', commit_hash: 'ffff0000ab',
    });
    const notRegressed = makeCensus([makeSystemicFamily({ owner: 'model-router', regressedAfterFix: false, fixCommit: 'ffff0000' })]);
    let flags = await checkForRollbacks(notRegressed);
    assert.equal(flags.find((f) => f.skillName === 'model-router' && f.targetKind === 'subsystem'), undefined);

    const differentCommit = makeCensus([makeSystemicFamily({ owner: 'model-router', regressedAfterFix: true, fixCommit: 'deadbeef' })]);
    flags = await checkForRollbacks(differentCommit);
    assert.equal(flags.find((f) => f.skillName === 'model-router' && f.targetKind === 'subsystem'), undefined);
  });

  it('respects ROLLBACK_MAX_ATTEMPTS and rollback-accepted for subsystem commits', async () => {
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'sys-lane-watchdog-fix', source_type: 'failure',
      target_skill: 'lane-watchdog', target_kind: 'subsystem', action: 'applied-code-fix',
      risk_flags: [], reason: 'x', commit_hash: 'cap00001ab',
    });
    for (let i = 0; i < 3; i++) {
      await appendAuditRecord({
        ts: new Date(Date.now() - (i + 1) * 60000).toISOString(), draft: 'sys-lane-watchdog-fix',
        source_type: 'failure', target_skill: 'lane-watchdog', target_kind: 'subsystem',
        action: 'rollback-failed', risk_flags: [], reason: 'merge conflict', commit_hash: 'cap00001ab',
      });
    }
    const capped = makeCensus([makeSystemicFamily({ owner: 'lane-watchdog', regressedAfterFix: true, fixCommit: 'cap00001' })]);
    let flags = await checkForRollbacks(capped);
    assert.equal(flags.find((f) => f.skillName === 'lane-watchdog' && f.targetKind === 'subsystem'), undefined,
      'a commit at the attempt cap must not be re-flagged');

    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'sys-operator-output-fix', source_type: 'failure',
      target_skill: 'operator-output', target_kind: 'subsystem', action: 'applied-code-fix',
      risk_flags: [], reason: 'x', commit_hash: 'acc00001ab',
    });
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'sys-operator-output-fix', source_type: 'failure',
      target_skill: 'operator-output', action: 'rollback-accepted', risk_flags: [],
      reason: 'human reviewed and kept it', commit_hash: 'acc00001ab',
      accepted_at: new Date().toISOString(), accepted_by: 'human',
    });
    const accepted = makeCensus([makeSystemicFamily({ owner: 'operator-output', regressedAfterFix: true, fixCommit: 'acc00001' })]);
    flags = await checkForRollbacks(accepted);
    assert.equal(flags.find((f) => f.skillName === 'operator-output' && f.targetKind === 'subsystem'), undefined,
      'an accepted subsystem commit must stay suppressed');
  });

  it('does not collide with a same-named maintenance-job flag', async () => {
    // voice-inbox-fallback is also a maintenance-job name (C-14) — a job-arm flag for it must
    // not be treated as the subsystem flag (and vice versa); both may legitimately coexist.
    await appendAuditRecord({
      ts: new Date(Date.now() - 60 * 60 * 1000).toISOString(), draft: 'voice-inbox-fallback-alert-fix',
      source_type: 'failure', target_skill: 'voice-inbox-fallback', target_kind: 'maintenance-job',
      action: 'applied-code-fix', risk_flags: [], reason: 'job fix', commit_hash: 'job00001ab',
    });
    await updateJobState('voice-inbox-fallback', (prev) => ({
      ...prev,
      consecutiveFailures: 3,
      lastAttemptAt: new Date().toISOString(),
    }));
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'sys-voice-inbox-fallback-fix', source_type: 'failure',
      target_skill: 'voice-inbox-fallback', target_kind: 'subsystem', action: 'applied-code-fix',
      risk_flags: [], reason: 'subsystem fix', commit_hash: 'sub00001ab',
    });
    const census = makeCensus([makeSystemicFamily({ regressedAfterFix: true, fixCommit: 'sub00001' })]);

    const flags = await checkForRollbacks(census);
    const jobFlag = flags.find((f) => f.commitHash === 'job00001ab');
    const subsystemFlag = flags.find((f) => f.commitHash === 'sub00001ab');
    assert.ok(jobFlag, 'the maintenance-job arm flag must still fire');
    assert.equal(jobFlag!.targetKind, undefined, 'the job-arm flag carries no targetKind');
    assert.ok(subsystemFlag, 'the subsystem arm flag must also fire');
    assert.equal(subsystemFlag!.targetKind, 'subsystem');
  });
});

describe('tracebackCodeTarget (2026-08-23 alerts wave; WB-53 repo-root-relative)', () => {
  const ROOT = 'D:/any-clone-dir';

  it('extracts a repo-relative path from a File "..." traceback line under the detected repo root', () => {
    const text = 'Traceback (most recent call last):\n  File "D:\\any-clone-dir\\projects\\daily-mail-brief\\scripts\\run_brief.py", line 42, in main\n    raise RuntimeError';
    assert.equal(tracebackCodeTarget(text, ROOT), 'projects/daily-mail-brief/scripts/run_brief.py');
  });

  it('takes the LAST frame that resolves under the repo when there are several', () => {
    const text = [
      'File "D:\\any-clone-dir\\pa\\scripts\\a.py", line 1, in <module>',
      'File "D:\\any-clone-dir\\pa\\scripts\\b.py", line 2, in helper',
    ].join('\n');
    assert.equal(tracebackCodeTarget(text, ROOT), 'pa/scripts/b.py');
  });

  it('skips a frame outside the repo and still returns the one that resolves under it', () => {
    const text = [
      'File "C:\\Python313\\lib\\subprocess.py", line 100, in run',
      'File "D:\\any-clone-dir\\pa\\scripts\\backup_secrets.py", line 223, in main',
    ].join('\n');
    assert.equal(tracebackCodeTarget(text, ROOT), 'pa/scripts/backup_secrets.py');
  });

  it('resolves code targets from ANY clone directory, not just one hardcoded segment (WB-53)', () => {
    const text = 'File "D:\\example repo\\pa-fork\\projects\\x\\a.py", line 3, in f'; // pii-scan:ignore-line
    assert.equal(tracebackCodeTarget(text, 'D:/example repo/pa-fork'), 'projects/x/a.py'); // pii-scan:ignore-line
  });

  it('returns undefined when no frame resolves under the repo', () => {
    const text = 'File "C:\\Python313\\lib\\subprocess.py", line 100, in run';
    assert.equal(tracebackCodeTarget(text, ROOT), undefined);
  });

  it('returns undefined for text with no traceback frame at all', () => {
    assert.equal(tracebackCodeTarget('ENOENT: no such file or directory', ROOT), undefined);
  });
});

// WP-18 (branch-merge-flow): the deferred-CI recovery probe follows the ref map and the
// flow's public repo. A fake `gh` on PATH records its argv, so the real default exec runs.
describe('checkForRollbacks — recovery probe follows the ref map (WP-18)', () => {
  it('probes the merge branch with -R <flow.public_repo> when the config sets them', async () => {
    const { chmod, readFile: rf } = await import('fs/promises');
    const { stringify } = await import('yaml');
    const dir = await createTempPaHome();
    const bin = join(dir, 'fakebin');
    const argvLog = join(dir, 'gh-argv.txt');
    await mkdir(bin, { recursive: true });
    const isWin = process.platform === 'win32';
    const ghPath = join(bin, isWin ? 'gh.cmd' : 'gh');
    if (isWin) {
      await writeFile(ghPath, `@echo off\r\necho %* >> "${argvLog}"\r\necho []\r\n`, 'utf8');
    } else {
      await writeFile(ghPath, `#!/bin/sh\necho "$@" >> "${argvLog}"\necho '[]'\n`, 'utf8');
      await chmod(ghPath, 0o755);
    }
    await writeFile(join(dir, 'config.yaml'), stringify({
      workers: [{ name: 'w1', command: 'node', args: [], check: 'echo ok', priority: 1, rate_limit_patterns: [] }],
      git_workflow: {
        refs: { machine_branch: 'mac', private_remote: 'private', public_remote: 'public', merge_branch: 'merge', release_branch: 'main' },
        flow: { public_repo: 'example-owner/example-public' },
      },
    }), 'utf8');
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'refmap-fix', source_type: 'failure',
      target_skill: 'refmap-skill', action: 'ci-verification-deferred', risk_flags: [],
      reason: 'billing', commit_hash: 'refmap01', ci_probe: 'environmental',
    });
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${prevPath}`;
    try {
      await checkForRollbacks();
    } finally {
      process.env.PATH = prevPath;
    }
    const argv = await rf(argvLog, 'utf8');
    assert.match(argv, /run list/);
    assert.match(argv, /-R example-owner\/example-public/);
    assert.match(argv, /--branch merge /);
    await cleanup(dir);
  });
});
