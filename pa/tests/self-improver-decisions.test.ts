import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'fs';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { exec as execCb } from 'child_process';
import { promisify } from 'util';
import { decideItem, assessItem } from '../src/lib/self-improver-decisions.js';
import type { DecisionDeps } from '../src/lib/self-improver-decisions.js';
import { createTempPaHome, createTempDraft, createTempSkill, createTempConfig, cleanup } from './helpers.js';
import { computeFingerprint, isDuplicate, cleanRejected } from '../src/drafts.js';
import { appendAuditRecord, readAuditRecords } from '../src/lib/improvement-audit.js';
import { readReviewsStore, mutateReviewsStore } from '../src/lib/self-improver-reviews.js';
import { readFixLedger, appendFixRecord } from '../src/lib/fix-ledger.js';
import { decideCommand } from '../src/commands/improvements.js';
import { exclusiveLockKey } from '../src/commands/run.js';
import { GIT_WORKFLOW_RESOURCE, GIT_LOCK_WAIT_MS } from '../src/code-fixer.js';
import type { BlackboardLockClient } from '../src/code-fixer.js';
import type { RollbackFlag } from '../src/failure-analyzer.js';
import type { DraftMeta, DraftProposal } from '../src/types.js';

// ---------------------------------------------------------------------------
// E2E witnesses for the decision module (2026-09-28 approval wave, WP-2).
// Every surface (PWA answer, Telegram press, CLI) funnels through decideItem();
// these tests drive it directly with injected deps, plus one real-git Undo.
// ---------------------------------------------------------------------------

const runShell = promisify(execCb);

function makeLockFake(opts: { acquire?: boolean } = {}): { bb: BlackboardLockClient } {
  const bb: BlackboardLockClient = {
    acquireLock: async () => opts.acquire !== false,
    updateHeartbeat: async () => true,
    releaseLock: async () => {},
  };
  return { bb };
}

const gitGuardFn = async () => ({ allowed: true, reason: 'test double' } as const);

function makeMeta(overrides: Partial<DraftMeta> = {}): DraftMeta {
  return {
    proposed_at: new Date().toISOString(),
    reason: 'test',
    source_turns: [],
    status: 'pending',
    fingerprint: computeFingerprint('x', 'x'),
    source_type: 'failure',
    ...overrides,
  };
}

function makeProposal(overrides: Partial<DraftProposal> = {}): DraftProposal {
  return {
    name: 'test-skill',
    reason: 'Repeated pattern',
    source_message_ids: [],
    frontmatter: {},
    prompt: 'Summarize unread emails.',
    ...overrides,
  };
}

async function readAudit(dir: string): Promise<any[]> {
  try {
    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

describe('decideItem — input validation', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  it('refuses the "later" choice', async () => {
    const result = await decideItem({ kind: 'draft', key: 'x', choice: 'later', via: 'cli' });
    assert.equal(result.status, 'refused');
    assert.match(result.text, /could not be verified/);
  });

  it('refuses a choice that is not one of the kind\'s keys', async () => {
    const result = await decideItem({ kind: 'draft', key: 'x', choice: 'bogus', via: 'cli' });
    assert.equal(result.status, 'refused');
  });

  it('refuses a key that does not match the kind\'s charset', async () => {
    const result = await decideItem({ kind: 'draft', key: 'bad key!', choice: 'install', via: 'cli' });
    assert.equal(result.status, 'refused');
  });

  it('refuses an unknown kind', async () => {
    const result = await decideItem({ kind: 'bogus' as any, key: 'x', choice: 'install', via: 'cli' });
    assert.equal(result.status, 'refused');
  });
});

describe('decideItem — authorization', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  it('refuses a pwa decision when the store has no matching review', async () => {
    const result = await decideItem({ kind: 'draft', key: 'x', choice: 'install', via: 'pwa', ref: 'ir-nonexistent' });
    assert.equal(result.status, 'refused');
  });

  it('accepts a pwa decision when the store has a matching pending review with the item', async () => {
    await createTempDraft(dir, 'pwa-draft', 'A prompt.', makeMeta());
    const requestId = 'ir-abcdef123456';
    await mutateReviewsStore(dir, (store) => {
      store.reviews['2026-09-28'] = {
        date: '2026-09-28', tenant_id: 't', conversation_id: 'c', task_id: 'vi-1',
        request_id: requestId, title: 'Nightly review', opened_at: new Date().toISOString(),
        status: 'pending', items: [{ step: 1, kind: 'draft', key: 'pwa-draft', label: 'New skill: Pwa-draft' }],
        carried: 0, decisions: [], lease: null,
      };
    });
    const result = await decideItem({ kind: 'draft', key: 'pwa-draft', choice: 'install', via: 'pwa', ref: requestId });
    assert.equal(result.status, 'applied');
  });

  it('refuses a pwa decision when the review does not contain the item', async () => {
    const requestId = 'ir-abcdef123456';
    await mutateReviewsStore(dir, (store) => {
      store.reviews['2026-09-28'] = {
        date: '2026-09-28', tenant_id: 't', conversation_id: 'c', task_id: 'vi-1',
        request_id: requestId, title: 'Nightly review', opened_at: new Date().toISOString(),
        status: 'pending', items: [{ step: 1, kind: 'draft', key: 'other-draft', label: 'Other' }],
        carried: 0, decisions: [], lease: null,
      };
    });
    const result = await decideItem({ kind: 'draft', key: 'pwa-draft', choice: 'install', via: 'pwa', ref: requestId });
    assert.equal(result.status, 'refused');
  });

  it('refuses a telegram decision with a malformed ref', async () => {
    const result = await decideItem({ kind: 'family', key: 'sys-voice-route-unpicked', choice: 'mute', via: 'telegram', ref: 'not-a-cb-ref' });
    assert.equal(result.status, 'refused');
  });

  it('accepts a telegram decision with a well-formed cb- ref', async () => {
    const result = await decideItem({ kind: 'family', key: 'sys-voice-route-unpicked', choice: 'mute', via: 'telegram', ref: 'cb-abcdef123456' });
    assert.equal(result.status, 'applied');
  });
});

describe('decideItem — draft', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  it('installs a new-skill draft via approveDraft (skills/<name> created)', async () => {
    await createTempDraft(dir, 'new-skill', 'A brand new skill prompt.', makeMeta());
    const result = await decideItem({ kind: 'draft', key: 'new-skill', choice: 'install', via: 'cli' });
    assert.equal(result.status, 'applied');
    assert.match(result.text, /Installed the new skill/);
    assert.ok(existsSync(join(dir, 'skills', 'new-skill', 'skill.md')), 'new-skill must be installed');
    const records = await readAudit(dir);
    assert.ok(records.some((r) => r.action === 'operator-approved-draft' && r.item_key === 'new-skill'));
  });

  it('installs a fix draft via applyFix in place (NO skills/<name> created)', async () => {
    await createTempSkill(dir, 'reminders', 'Original prompt.');
    await createTempDraft(dir, 'reminders-fix', 'Fixed prompt.', makeMeta({ target_skill: 'reminders' }));
    const result = await decideItem({ kind: 'draft', key: 'reminders-fix', choice: 'install', via: 'cli' });
    assert.equal(result.status, 'applied');
    assert.match(result.text, /Applied the suggested fix to/);
    assert.ok(!existsSync(join(dir, 'skills', 'reminders-fix', 'skill.md')), 'applyFix is in place — no sibling skill');
    const content = await readFile(join(dir, 'skills', 'reminders', 'skill.md'), 'utf8');
    assert.match(content, /Fixed prompt/);
    const records = await readAudit(dir);
    assert.ok(records.some((r) => r.action === 'operator-approved-draft' && r.item_key === 'reminders-fix'));
  });

  it('discards a draft and blocks re-proposal by fingerprint even after purge', async () => {
    const prompt = 'Operator-discarded prompt.';
    const fingerprint = computeFingerprint('discard-me', prompt);
    await createTempDraft(dir, 'discard-me', prompt, makeMeta({ fingerprint }));
    const result = await decideItem({ kind: 'draft', key: 'discard-me', choice: 'discard', via: 'cli' });
    assert.equal(result.status, 'applied');
    assert.match(result.text, /Threw away/);
    const records = await readAudit(dir);
    assert.ok(records.some((r) => r.action === 'operator-rejected-draft' && r.fingerprint === fingerprint));
    // Purge the draft dir — the audit trail's fingerprint must still block re-proposal.
    await cleanRejected();
    assert.ok(await isDuplicate(makeProposal({ name: 'discard-me-2', prompt })),
      'the operator-rejected fingerprint must block re-proposal after purge');
  });

  it('returns not-applicable when the draft is not pending', async () => {
    await createTempDraft(dir, 'non-pending', 'A prompt.', makeMeta({ status: 'approved' }));
    const result = await decideItem({ kind: 'draft', key: 'non-pending', choice: 'install', via: 'cli' });
    assert.equal(result.status, 'not-applicable');
    assert.match(result.text, /no longer applicable/);
  });

  it('returns not-applicable when the draft is missing', async () => {
    const result = await decideItem({ kind: 'draft', key: 'never-existed', choice: 'install', via: 'cli' });
    assert.equal(result.status, 'not-applicable');
  });

  it('returns already-decided when the draft was already operator-decided', async () => {
    const prompt = 'Already decided prompt.';
    const meta = makeMeta({ fingerprint: computeFingerprint('decided-draft', prompt) });
    await createTempDraft(dir, 'decided-draft', prompt, meta);
    // ts strictly AFTER the draft's proposed_at: production's already-decided
    // filter is `ts > proposedAt`, and on fast CI filesystems an append-time
    // new Date() can land in the same millisecond as proposed_at, making the
    // seeded record invisible (CI failure 2026-10-05: status came back
    // 'applied'). A real decision always postdates the proposal.
    await appendAuditRecord({
      ts: new Date(new Date(meta.proposed_at).getTime() + 60_000).toISOString(),
      draft: 'decided-draft', source_type: 'failure',
      action: 'operator-approved-draft', risk_flags: [], reason: 'Installed by the operator (cli).',
      item_kind: 'draft', item_key: 'decided-draft', decided_via: 'cli',
    });
    const result = await decideItem({ kind: 'draft', key: 'decided-draft', choice: 'install', via: 'cli' });
    assert.equal(result.status, 'already-decided');
  });
});

describe('decideItem — applied-change', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  it('keep writes a rollback-accepted record and applies no effect', async () => {
    const ts = new Date().toISOString();
    await appendAuditRecord({
      ts, draft: 'reminders-fix', source_type: 'failure',
      target_skill: 'reminders', action: 'applied-fix', risk_flags: [], reason: 'r',
    });
    // The staleness check for an in-place fix requires the draft meta (approved +
    // applied_in_place) and the backup to exist.
    await createTempDraft(dir, 'reminders-fix', 'Fixed.', makeMeta({ status: 'approved', target_skill: 'reminders', applied_in_place: true }));
    await writeFile(join(dir, 'skill-drafts', 'reminders-fix', 'target-backup.skill.md'), 'Original.', 'utf8');
    const result = await decideItem({ kind: 'applied-change', key: ts, choice: 'keep', via: 'cli' });
    assert.equal(result.status, 'applied');
    assert.match(result.text, /Kept the change to/);
    const records = await readAudit(dir);
    const rec = records.find((r) => r.action === 'rollback-accepted');
    assert.ok(rec, 'expected a rollback-accepted record');
    assert.equal(rec.item_kind, 'applied-change');
    assert.equal(rec.accepted_by, 'operator');
  });

  /** Recording deps for a skill-file undo (restore/delete are filesystem-only).
   *  Without injected deps executeUndo acquires the REAL git-workflow lock on the
   *  shared blackboard and runs `git diff --cached --name-only` in the REAL repo,
   *  so any foreign session's staged files fail the decision ('failed'/
   *  changesWaiting) — machine-state coupling (CI-runner isolation wave 99078a5
   *  idiom; rediscovered 2026-11-05). The fakes RECORD their calls and the
   *  assertions below check the injection was taken, so dropping the injection
   *  fails the test regardless of the shared tree's staged state (can-fail). */
  function makeUndoDeps(): { deps: DecisionDeps; lockCalls: string[]; commands: string[] } {
    const lockCalls: string[] = [];
    const commands: string[] = [];
    const bb: BlackboardLockClient = {
      acquireLock: async () => { lockCalls.push('acquire'); return true; },
      updateHeartbeat: async () => true,
      releaseLock: async () => { lockCalls.push('release'); },
    };
    const deps: DecisionDeps = {
      blackboardFn: bb,
      gitGuardFn,
      execFn: async (cmd: string) => { commands.push(cmd); return { stdout: '', stderr: '' }; },
    };
    return { deps, lockCalls, commands };
  }

  it('undo of an in-place fix restores the backup', async () => {
    const ts = new Date().toISOString();
    await appendAuditRecord({
      ts, draft: 'reminders-fix', source_type: 'failure',
      target_skill: 'reminders', action: 'applied-fix', risk_flags: [], reason: 'r',
    });
    await createTempDraft(dir, 'reminders-fix', 'Fixed.', makeMeta({ status: 'approved', target_skill: 'reminders', applied_in_place: true }));
    await writeFile(join(dir, 'skill-drafts', 'reminders-fix', 'target-backup.skill.md'), 'Original.', 'utf8');
    await createTempSkill(dir, 'reminders', 'Fixed.');
    const { deps, lockCalls, commands } = makeUndoDeps();
    const result = await decideItem({ kind: 'applied-change', key: ts, choice: 'undo', via: 'cli' }, deps);
    assert.equal(result.status, 'applied');
    assert.match(result.text, /Undid the change to/);
    assert.equal(await readFile(join(dir, 'skills', 'reminders', 'skill.md'), 'utf8'), 'Original.');
    const records = await readAudit(dir);
    assert.ok(records.some((r) => r.action === 'rolled-back'));
    // The injected gate path was actually taken (fails if the injection is dropped).
    assert.ok(commands.some((c) => c.includes('diff --cached')), 'the staged-index check must run on the injected execFn, not the real repo');
    assert.ok(lockCalls.includes('acquire') && lockCalls.includes('release'), 'the git-workflow lock must be acquired+released on the injected blackboard, not the shared one');
  });

  it('undo of a new skill deletes the deployed skill', async () => {
    const ts = new Date().toISOString();
    await appendAuditRecord({
      ts, draft: 'new-skill', source_type: 'conversation',
      action: 'approved-new-skill', risk_flags: [], reason: 'r',
    });
    await createTempSkill(dir, 'new-skill', 'Deployed.');
    // The draft dir survives approval (approveDraft installs the skill but keeps the
    // draft) — the undo's markDraftMeta targets it.
    await createTempDraft(dir, 'new-skill', 'Deployed.', makeMeta({ status: 'approved' }));
    const { deps, lockCalls, commands } = makeUndoDeps();
    const result = await decideItem({ kind: 'applied-change', key: ts, choice: 'undo', via: 'cli' }, deps);
    assert.equal(result.status, 'applied');
    assert.match(result.text, /Undid the change to/);
    await assert.rejects(() => readFile(join(dir, 'skills', 'new-skill', 'skill.md'), 'utf8'));
    // The injected gate path was actually taken (fails if the injection is dropped).
    assert.ok(commands.some((c) => c.includes('diff --cached')), 'the staged-index check must run on the injected execFn, not the real repo');
    assert.ok(lockCalls.includes('acquire') && lockCalls.includes('release'), 'the git-workflow lock must be acquired+released on the injected blackboard, not the shared one');
  });

  it('returns not-applicable when the change was already auto-rolled-back', async () => {
    const ts = new Date().toISOString();
    await appendAuditRecord({
      ts, draft: 'reminders-fix', source_type: 'failure',
      target_skill: 'reminders', action: 'applied-fix', risk_flags: [], reason: 'r',
    });
    await appendAuditRecord({
      ts: new Date(Date.now() + 1000).toISOString(), draft: 'reminders-fix', source_type: 'failure',
      target_skill: 'reminders', action: 'rolled-back', risk_flags: [], reason: 'auto',
    });
    const result = await decideItem({ kind: 'applied-change', key: ts, choice: 'undo', via: 'cli' });
    assert.equal(result.status, 'not-applicable');
    assert.match(result.text, /already undone automatically/);
  });

  it('returns already-decided "in chat" when a legacy pm acceptance (decided_via telegram) exists', async () => {
    const ts = new Date().toISOString();
    await appendAuditRecord({
      ts, draft: 'reminders-fix', source_type: 'failure',
      target_skill: 'reminders', action: 'applied-fix', risk_flags: [], reason: 'r',
    });
    await appendAuditRecord({
      ts: new Date(Date.now() + 1000).toISOString(), draft: 'reminders-fix', source_type: 'failure',
      target_skill: 'reminders', action: 'rollback-accepted', risk_flags: [], reason: 'Kept',
      decided_via: 'telegram', accepted_by: 'operator',
    });
    const result = await decideItem({ kind: 'applied-change', key: ts, choice: 'keep', via: 'cli' });
    assert.equal(result.status, 'already-decided');
    assert.match(result.text, /in chat/);
  });

  it('returns already-decided when the change was already operator-undone', async () => {
    const ts = new Date().toISOString();
    await appendAuditRecord({
      ts, draft: 'reminders-fix', source_type: 'failure',
      target_skill: 'reminders', action: 'applied-fix', risk_flags: [], reason: 'r',
    });
    await appendAuditRecord({
      ts: new Date(Date.now() + 1000).toISOString(), draft: 'reminders-fix', source_type: 'failure',
      target_skill: 'reminders', action: 'rolled-back', risk_flags: [], reason: 'Undone',
      decided_via: 'cli',
    });
    const result = await decideItem({ kind: 'applied-change', key: ts, choice: 'undo', via: 'cli' });
    assert.equal(result.status, 'already-decided');
  });
});

describe('decideItem — subsystem', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  it('fix-tonight writes a grant and an operator-granted-subsystem record', async () => {
    const result = await decideItem({ kind: 'subsystem', key: 'sys-voice-route-unpicked', choice: 'fix-tonight', via: 'cli' });
    assert.equal(result.status, 'applied');
    assert.match(result.text, /Approved a fix for/);
    const { store } = await readReviewsStore(dir);
    assert.ok(store.grants.some((g) => g.family === 'sys-voice-route-unpicked'), 'expected a subsystem grant');
    const records = await readAudit(dir);
    assert.ok(records.some((r) => r.action === 'operator-granted-subsystem'));
  });

  it('not-now writes an operator-declined-subsystem record', async () => {
    const result = await decideItem({ kind: 'subsystem', key: 'sys-voice-route-unpicked', choice: 'not-now', via: 'cli' });
    assert.equal(result.status, 'applied');
    assert.match(result.text, /Left/);
    const records = await readAudit(dir);
    assert.ok(records.some((r) => r.action === 'operator-declined-subsystem'));
  });

  it('returns already-decided when a grant is already active', async () => {
    await decideItem({ kind: 'subsystem', key: 'sys-voice-route-unpicked', choice: 'fix-tonight', via: 'cli' });
    const result = await decideItem({ kind: 'subsystem', key: 'sys-voice-route-unpicked', choice: 'fix-tonight', via: 'cli' });
    assert.equal(result.status, 'already-decided');
  });

  it('leaves ONE grant when a decision races the already-decided check (atomic addSubsystemGrant)', async () => {
    // The TOCTOU the already-decided check cannot close on its own: two decisions
    // for the same family both read the store BEFORE either grant is written (the
    // review consumer mid-apply plus a Telegram pm: press), so both clear check 4
    // and reach the effect. The gate holds each read until two are in flight, which
    // reproduces that interleaving deterministically — readReviewsStore is the REAL
    // one, so only the ordering is pinned, never the store's answer.
    let reads = 0;
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const raceDeps: DecisionDeps = {
      readReviewsStoreFn: async (ph) => {
        const out = await readReviewsStore(ph);
        if (++reads >= 2) openGate();
        await gate;
        return out;
      },
    };

    const [consumer, press] = await Promise.all([
      decideItem({ kind: 'subsystem', key: 'sys-voice-route-unpicked', choice: 'fix-tonight', via: 'cli' }, raceDeps),
      decideItem({ kind: 'subsystem', key: 'sys-voice-route-unpicked', choice: 'fix-tonight', via: 'telegram', ref: 'cb-abcdef123456' }, raceDeps),
    ]);

    const { store } = await readReviewsStore(dir);
    assert.equal(store.grants.filter((g) => g.family === 'sys-voice-route-unpicked').length, 1,
      'two racing decisions must leave exactly ONE active grant');

    const statuses = [consumer.status, press.status];
    assert.equal(statuses.filter((s) => s === 'applied').length, 1,
      `exactly one decision applies the grant, got ${statuses.join(' / ')}`);
    const loser = consumer.status === 'applied' ? press : consumer;
    assert.equal(loser.status, 'already-decided', 'the decision that lost the race must report already-decided');
    assert.match(loser.text, /already decided/, 'the losing decision renders the already-decided text');

    const records = await readAudit(dir);
    assert.equal(records.filter((r) => r.action === 'operator-granted-subsystem').length, 1,
      'the losing decision is a no-op — it must write no grant audit record');
  });

  it('returns not-applicable when the family is in config autoApplyFamilies', async () => {
    await createTempConfig(dir, [], { self_improver: { systemic: { auto_apply_families: ['sys-voice-route-unpicked'] } } });
    const result = await decideItem({ kind: 'subsystem', key: 'sys-voice-route-unpicked', choice: 'fix-tonight', via: 'cli' });
    assert.equal(result.status, 'not-applicable');
    assert.match(result.text, /already fixed automatically/);
  });
});

describe('decideItem — family', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  it('mute writes a fix record with the via-specific note', async () => {
    const result = await decideItem({ kind: 'family', key: 'sys-voice-route-unpicked', choice: 'mute', via: 'telegram', ref: 'cb-abcdef123456' });
    assert.equal(result.status, 'applied');
    assert.match(result.text, /Stopped alerts about/);
    const fixRecords = await readFixLedger(dir);
    assert.ok(fixRecords.some((r) => r.family === 'sys-voice-route-unpicked' && r.note.includes('muted from nightly report button')),
      'the telegram via must write the telegram note');
  });

  it('mute via cli writes the cli note', async () => {
    const result = await decideItem({ kind: 'family', key: 'sys-voice-route-unpicked', choice: 'mute', via: 'cli' });
    assert.equal(result.status, 'applied');
    const fixRecords = await readFixLedger(dir);
    assert.ok(fixRecords.some((r) => r.note.includes('muted from the command line')));
  });

  it('keep-alerting writes an operator-kept-family record and no fix record', async () => {
    const result = await decideItem({ kind: 'family', key: 'sys-voice-route-unpicked', choice: 'keep-alerting', via: 'cli' });
    assert.equal(result.status, 'applied');
    const records = await readAudit(dir);
    assert.ok(records.some((r) => r.action === 'operator-kept-family'));
    const fixRecords = await readFixLedger(dir);
    assert.equal(fixRecords.some((r) => r.family === 'sys-voice-route-unpicked'), false);
  });

  it('asOf rule: an operator record AFTER asOf ⇒ already-decided', async () => {
    const recordTs = new Date().toISOString();
    await appendAuditRecord({
      ts: recordTs, draft: 'sys-voice-route-unpicked', source_type: 'failure',
      action: 'operator-muted-family', risk_flags: [], reason: 'Muted',
      item_kind: 'family', item_key: 'sys-voice-route-unpicked', decided_via: 'telegram',
    });
    const asOf = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // 1h before the record
    const result = await decideItem({ kind: 'family', key: 'sys-voice-route-unpicked', choice: 'mute', via: 'cli', asOf });
    assert.equal(result.status, 'already-decided');
  });

  it('asOf rule: an operator record BEFORE asOf does not block (applied)', async () => {
    const recordTs = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(); // 2h ago
    await appendAuditRecord({
      ts: recordTs, draft: 'sys-voice-route-unpicked', source_type: 'failure',
      action: 'operator-muted-family', risk_flags: [], reason: 'Muted',
      item_kind: 'family', item_key: 'sys-voice-route-unpicked', decided_via: 'telegram',
    });
    const asOf = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // 1h ago — after the record
    const result = await decideItem({ kind: 'family', key: 'sys-voice-route-unpicked', choice: 'mute', via: 'cli', asOf });
    assert.equal(result.status, 'applied');
  });
});

describe('decideItem — cluster', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  it('mark-handled writes a complaint-cluster fix record', async () => {
    const result = await decideItem({ kind: 'cluster', key: 'vi-abcdef123456', choice: 'mark-handled', via: 'cli' });
    assert.equal(result.status, 'applied');
    assert.match(result.text, /Marked your complaint as handled/);
    const fixRecords = await readFixLedger(dir);
    assert.ok(fixRecords.some((r) => r.family === 'complaint-cluster:vi-abcdef123456'));
    const records = await readAudit(dir);
    assert.ok(records.some((r) => r.action === 'operator-handled-cluster'));
  });

  it('keep-tracking writes an operator-kept-cluster record', async () => {
    const result = await decideItem({ kind: 'cluster', key: 'vi-abcdef123456', choice: 'keep-tracking', via: 'cli' });
    assert.equal(result.status, 'applied');
    const records = await readAudit(dir);
    assert.ok(records.some((r) => r.action === 'operator-kept-cluster'));
  });

  it('returns not-applicable when a fix record already contains the cluster key', async () => {
    await appendFixRecord(dir, { family: 'complaint-cluster:vi-abcdef123456', fixedAt: new Date().toISOString(), note: 'complaint cluster vi-abcdef123456 marked handled', source: 'x' });
    const result = await decideItem({ kind: 'cluster', key: 'vi-abcdef123456', choice: 'mark-handled', via: 'cli' });
    assert.equal(result.status, 'not-applicable');
    assert.match(result.text, /already dealt with/);
  });
});

describe('decideItem — undo failure paths (no audit written)', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  async function seedCodeFix(): Promise<string> {
    const ts = new Date().toISOString();
    await appendAuditRecord({
      ts, draft: 'x-fix', source_type: 'failure',
      target_skill: 'x', action: 'applied-code-fix', risk_flags: [], reason: 'r', commit_hash: 'abc1234',
    });
    return ts;
  }

  it('lock busy ⇒ failed "another change is in progress", no audit', async () => {
    const ts = await seedCodeFix();
    const { bb } = makeLockFake({ acquire: false });
    const result = await decideItem(
      { kind: 'applied-change', key: ts, choice: 'undo', via: 'cli' },
      { blackboardFn: bb, gitGuardFn },
    );
    assert.equal(result.status, 'failed');
    assert.match(result.text, /another change is in progress/);
    const records = await readAudit(dir);
    assert.equal(records.filter((r) => r.action === 'rolled-back' || r.action === 'rollback-failed').length, 0,
      'a failed undo must write NO audit record');
  });

  it('staged index ⇒ failed "other changes are waiting to be saved", no audit', async () => {
    const ts = await seedCodeFix();
    const { bb } = makeLockFake();
    const result = await decideItem(
      { kind: 'applied-change', key: ts, choice: 'undo', via: 'cli' },
      {
        blackboardFn: bb,
        gitGuardFn,
        execFn: async (cmd: string) => cmd.includes('diff --cached') ? { stdout: 'file.ts\n', stderr: '' } : { stdout: '', stderr: '' },
      },
    );
    assert.equal(result.status, 'failed');
    assert.match(result.text, /other changes are waiting to be saved/);
    const records = await readAudit(dir);
    assert.equal(records.filter((r) => r.action === 'rolled-back' || r.action === 'rollback-failed').length, 0);
  });

  it('git workflow not allowed ⇒ failed "changes to the code are turned off here", no audit', async () => {
    const ts = await seedCodeFix();
    const { bb } = makeLockFake();
    const result = await decideItem(
      { kind: 'applied-change', key: ts, choice: 'undo', via: 'cli' },
      {
        blackboardFn: bb,
        gitGuardFn: async () => ({ allowed: false, reason: 'git_workflow.enabled is false' } as const),
        execFn: async () => ({ stdout: '', stderr: '' }),
      },
    );
    assert.equal(result.status, 'failed');
    assert.match(result.text, /changes to the code are turned off here/);
    const records = await readAudit(dir);
    assert.equal(records.filter((r) => r.action === 'rolled-back' || r.action === 'rollback-failed').length, 0);
  });
});

describe('decideItem — never throws', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  it('returns failed (not a throw) when a dep throws unexpectedly', async () => {
    // readAuditRecordsFn throws OUTSIDE resolveContext's own try/catch — the error
    // propagates to decideItem's catch, which must return failed (never throw).
    const result = await decideItem(
      { kind: 'draft', key: 'x', choice: 'install', via: 'cli' },
      { readAuditRecordsFn: async () => { throw new Error('boom'); } },
    );
    assert.equal(result.status, 'failed');
    assert.match(result.text, /could not be done right now/);
  });
});

describe('assessItem — checks 1-5 without effects', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  it('is decidable for a fresh pending draft', async () => {
    await createTempDraft(dir, 'fresh-draft', 'A prompt.', makeMeta());
    const result = await assessItem('draft', 'fresh-draft', { deps: {} });
    assert.equal(result.status, 'decidable');
  });

  it('is not-applicable for a non-pending draft', async () => {
    await createTempDraft(dir, 'stale-draft', 'A prompt.', makeMeta({ status: 'approved' }));
    const result = await assessItem('draft', 'stale-draft', { deps: {} });
    assert.equal(result.status, 'not-applicable');
  });

  it('is already-decided for an already-decided draft', async () => {
    const prompt = 'Decided prompt.';
    const meta = makeMeta({ fingerprint: computeFingerprint('decided-draft', prompt) });
    await createTempDraft(dir, 'decided-draft', prompt, meta);
    // ts strictly AFTER proposed_at (production filters `ts > proposedAt`; an
    // append-time new Date() can share proposed_at's millisecond on CI tmpfs).
    await appendAuditRecord({
      ts: new Date(new Date(meta.proposed_at).getTime() + 60_000).toISOString(), draft: 'decided-draft', source_type: 'failure',
      action: 'operator-approved-draft', risk_flags: [], reason: 'Installed',
      item_kind: 'draft', item_key: 'decided-draft', decided_via: 'cli',
    });
    const result = await assessItem('draft', 'decided-draft', { deps: {} });
    assert.equal(result.status, 'already-decided');
  });
});

// ---------------------------------------------------------------------------
// Real-git Undo: temp repo + bare remote. The revert commit lands on HEAD as a
// LOCAL commit (2026-10-28 one-pusher directive — the operator path delivers it
// via a detached `pa run push` spawn, never a raw git push through execFn), the
// audit record carries the revert hash, a second decide is already-decided, and
// a revert-by-someone-else is not-applicable.
// ---------------------------------------------------------------------------
describe('decideItem — applied-change undo (real git)', () => {
  let dir: string;
  let repo: string;
  let bare: string;
  let fixHash: string;

  const git = async (cmd: string): Promise<{ stdout: string; stderr: string }> => {
    const { stdout, stderr } = await runShell(cmd, { cwd: repo });
    return { stdout: String(stdout), stderr: String(stderr) };
  };

  beforeEach(async () => {
    dir = await createTempPaHome();
    await createTempConfig(dir, []);
    repo = await mkdtemp(join(tmpdir(), 'pa-decide-repo-'));
    bare = await mkdtemp(join(tmpdir(), 'pa-decide-bare-'));

    await git('git init -q');
    await git('git config user.email pa-test@example.com');
    await git('git config user.name "pa test"');
    await git('git config commit.gpgsign false');
    await git('git config core.autocrlf false');
    await runShell('git init -q --bare', { cwd: bare });

    await mkdir(join(repo, 'projects', 'x'), { recursive: true });
    await writeFile(join(repo, 'projects', 'x', 'script.py'), 'original\n', 'utf8');
    await git('git add -A');
    await git('git commit -q -m base');

    // The applied-code-fix commit.
    await writeFile(join(repo, 'projects', 'x', 'script.py'), 'fixed\n', 'utf8');
    await git('git add -A');
    await git('git commit -q -m "autonomous-code-fix: x-fix"');
    fixHash = (await git('git rev-parse HEAD')).stdout.trim();

    await git('git remote add origin ' + bare);
    await git('git push -q origin HEAD');
  });

  afterEach(async () => {
    await cleanup(dir);
    await rm(repo, { recursive: true, force: true }).catch(() => {});
    await rm(bare, { recursive: true, force: true }).catch(() => {});
  });

  /** Minimal spawn double for the undo's detached `pa run push` spawn. */
  function makePushSpawnDouble() {
    const calls: Array<{ command: string; args: string[]; opts: Record<string, unknown> }> = [];
    const fn = ((command: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ command, args, opts });
      return { on: () => {}, unref: () => {} };
    }) as unknown as DecisionDeps['pushSpawnFn'];
    return { fn: fn!, calls };
  }

  function undoDeps(bb: BlackboardLockClient, pushSpawnFn?: DecisionDeps['pushSpawnFn']): DecisionDeps {
    return {
      execFn: git,
      blackboardFn: bb,
      gitGuardFn,
      // Fail loud if an undo path ever spawns where the test did not ask for it.
      pushSpawnFn: pushSpawnFn ?? ((() => { throw new Error('unexpected real push spawn'); }) as DecisionDeps['pushSpawnFn']),
      pushRepoRootFn: async () => repo,
    };
  }

  it('reverts the fix on HEAD locally, spawns the push skill, audits the revert hash; a second decide is already-decided', async () => {
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'x-fix', source_type: 'failure',
      target_skill: 'x', action: 'applied-code-fix', risk_flags: [], reason: 'r', commit_hash: fixHash,
    });
    const { bb } = makeLockFake();
    const { fn: pushSpawnFn, calls: spawnCalls } = makePushSpawnDouble();
    const result = await decideItem({ kind: 'applied-change', key: fixHash, choice: 'undo', via: 'cli' }, undoDeps(bb, pushSpawnFn));

    assert.equal(result.status, 'applied');
    assert.match(result.text, /Undid the change to/);

    // The revert commit is on HEAD — as a LOCAL commit. The bare remote must be
    // UNCHANGED: this path delivers via the push-skill spawn, never a raw git push.
    const head = (await git('git rev-parse HEAD')).stdout.trim();
    assert.notEqual(head, fixHash, 'HEAD must be the revert commit, not the fix');
    const remoteHead = (await runShell('git rev-parse HEAD', { cwd: bare })).stdout.trim();
    assert.notEqual(remoteHead, head, 'no raw git push may fire on the operator path — the push skill owns delivery');

    // The push skill was spawned detached (`pa run push`).
    assert.equal(spawnCalls.length, 1, 'the operator undo must spawn the push skill exactly once');
    assert.equal(spawnCalls[0].args[spawnCalls[0].args.length - 2], 'run');
    assert.equal(spawnCalls[0].args[spawnCalls[0].args.length - 1], 'push');
    assert.equal(spawnCalls[0].opts.detached, true);

    // The audit record carries the revert hash.
    const records = await readAudit(dir);
    const rec = records.find((r) => r.action === 'rolled-back');
    assert.ok(rec, 'expected a rolled-back audit record');
    assert.equal(rec.commit_hash, fixHash);
    assert.equal(rec.revert_commit_hash, head);

    // A second decide is already-decided (checks 1-5 only — no spawn, no effect).
    const { bb: bb2 } = makeLockFake();
    const second = await decideItem({ kind: 'applied-change', key: fixHash, choice: 'undo', via: 'cli' }, undoDeps(bb2));
    assert.equal(second.status, 'already-decided');
  });

  it('returns not-applicable when someone else already reverted the commit', async () => {
    // Someone else reverts the fix commit first.
    await git(`git revert --no-edit ${fixHash}`);
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'x-fix', source_type: 'failure',
      target_skill: 'x', action: 'applied-code-fix', risk_flags: [], reason: 'r', commit_hash: fixHash,
    });
    const { bb } = makeLockFake();
    const result = await decideItem({ kind: 'applied-change', key: fixHash, choice: 'undo', via: 'cli' }, undoDeps(bb));
    assert.equal(result.status, 'not-applicable');
    assert.match(result.text, /no longer in place/);
  });
});

// ---------------------------------------------------------------------------
// decide CLI — exit codes + JSON line.
// ---------------------------------------------------------------------------
describe('decide CLI', () => {
  let dir: string;
  let output: string[];
  const originalLog = console.log;

  beforeEach(async () => {
    dir = await createTempPaHome();
    output = [];
    console.log = (...args: any[]) => output.push(args.join(' '));
  });

  afterEach(async () => {
    console.log = originalLog;
    await cleanup(dir);
  });

  it('exit 0 (applied) + text output for a draft install', async () => {
    await createTempDraft(dir, 'cli-draft', 'A prompt.', makeMeta());
    const code = await decideCommand(['draft', 'cli-draft', 'install', '--via', 'cli']);
    assert.equal(code, 0);
    assert.match(output[0], /Installed the new skill/);
  });

  it('exit 0 (applied) + exactly one JSON line with --json', async () => {
    await createTempDraft(dir, 'cli-draft', 'A prompt.', makeMeta());
    const code = await decideCommand(['draft', 'cli-draft', 'install', '--via', 'cli', '--json']);
    assert.equal(code, 0);
    assert.equal(output.length, 1, 'exactly one line');
    const parsed = JSON.parse(output[0]);
    assert.equal(parsed.decision.status, 'applied');
    assert.equal(parsed.decision.kind, 'draft');
    assert.equal(parsed.decision.key, 'cli-draft');
    assert.equal(parsed.decision.choice, 'install');
    assert.match(parsed.decision.text, /Installed the new skill/);
  });

  it('exit 3 (already-decided)', async () => {
    const prompt = 'Decided prompt.';
    const meta = makeMeta({ fingerprint: computeFingerprint('cli-draft', prompt) });
    await createTempDraft(dir, 'cli-draft', prompt, meta);
    // ts strictly AFTER the draft's proposed_at (see the decideItem test above
    // for the same-ms CI race this avoids — 2026-10-05).
    await appendAuditRecord({
      ts: new Date(new Date(meta.proposed_at).getTime() + 60_000).toISOString(),
      draft: 'cli-draft', source_type: 'failure',
      action: 'operator-approved-draft', risk_flags: [], reason: 'Installed',
      item_kind: 'draft', item_key: 'cli-draft', decided_via: 'cli',
    });
    const code = await decideCommand(['draft', 'cli-draft', 'install', '--via', 'cli']);
    assert.equal(code, 3);
  });

  it('exit 4 (not-applicable)', async () => {
    await createTempDraft(dir, 'cli-draft', 'A prompt.', makeMeta({ status: 'approved' }));
    const code = await decideCommand(['draft', 'cli-draft', 'install', '--via', 'cli']);
    assert.equal(code, 4);
  });

  it('exit 5 (refused) for a malformed key', async () => {
    const code = await decideCommand(['draft', 'bad key!', 'install', '--via', 'cli']);
    assert.equal(code, 5);
  });

  it('exit 2 (usage) for the "later" choice', async () => {
    const code = await decideCommand(['draft', 'cli-draft', 'later', '--via', 'cli']);
    assert.equal(code, 2);
  });

  it('exit 2 (usage) for missing args', async () => {
    const code = await decideCommand(['draft', 'cli-draft']);
    assert.equal(code, 2);
  });
});
