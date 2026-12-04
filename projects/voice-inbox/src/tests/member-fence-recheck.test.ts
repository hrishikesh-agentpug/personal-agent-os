/**
 * Member-tenant leak fence — code deep-recheck pins (2026-11-23,
 * plans/2026-11-18-member-tenant-leak-briefs/DEEP-RECHECK-CODE.md).
 *
 * Each case is a member-turn surface the landed wave left on the OPERATOR
 * shape, driven through the real production function:
 *
 *   MR1  the fork-resume prompt (a resumed turn whose head CLI has no session
 *        of its own) carries the MEMBER rules variant, never the operator
 *        rules — the operator rules' recall bullet points at the operator's
 *        memory and profile. Operator control: the operator rules.
 *   MR2  a member turn never reads sessions named in its text — the reader
 *        searches every CLI store on the machine (the operator's transcripts)
 *        server-side, where the worker's read-guard never sees it. Operator
 *        control: the section renders.
 *   MR3  the lean follow-up text (`buildLeanEntryText`, the follow-up engine's
 *        item text) names "the requester's device" for a member; absent role
 *        stays the operator wording byte-for-byte.
 *   MR4  a released steer's briefing for a member tenant carries the member
 *        lookup line (tenant filter + teaching sentence); operator unchanged.
 *   MR5  `tenantRoleCached` never caches a THROWN read — a transient ledger
 *        fault answers 'member' once and self-heals on the next call.
 *   MR6  (pass 2) a member's ask follow-up never reads sessions its text
 *        names — the follow-up engine's twin of MR2 (`followupNamedSessions`
 *        is the engine's call-site gate).
 *
 * Temp PA_HOME + temp ledger; never touches ~/.pa.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  prepareLaneDispatch,
  type LaneDispatch,
  type LaneExecutorDeps,
  type LaneExecutorPa,
} from '../lane-executor.js';
import { buildLeanEntryText } from '../bridge-writer.js';
import { briefingForReleasedSteer } from '../conversation-briefing.js';
import { followupNamedSessions } from '../followup-engine.js';
import { __resetTenantRoleCacheForTests, openLedger, tenantRoleCached, upsertTenant } from '../ledger.js';

const laneKey = await import('../../../../pa/dist/src/lib/lane-engine/lane-key.js');
// WP-5 (W4) reach + member-writer seams (ORCHESTRATOR-RULINGS 2026-11-26
// 04:35 Blocker B): injected into the hand-built surface exactly as
// loadEnginePa whitelists them — injection ONLY, no assertion in this file
// changed; the fail-closed refusal for an ABSENT seam stays (lane-executor).
const knowledgeSpacesMod = await import('../../../../pa/dist/src/lib/knowledge-spaces.js');
const kbNoteMod = await import('../../../../pa/dist/src/lib/kb-note.js');

const MEMBER_TENANT = 't-1700000000001'; // fictional (public-tracked fixture)
const MEMBER_KEY = `0_5.${MEMBER_TENANT}`;
const OPERATOR_KEY = '0_5';
const OPERATOR_RULES = 'OPERATOR-RULES-SENTINEL';
const MEMBER_RULES = 'MEMBER-RULES-SENTINEL';
const TRANSCRIPT = 'OPERATOR-TRANSCRIPT-SENTINEL';
const NAMED_SESSION = '11111111-2222-3333-4444-555555555555';

let HOME = '';
let PRIOR_PA_HOME: string | undefined;

function surface(spy: { reads: number }): LaneExecutorPa {
  return {
    runWithFailover: async () => ({ result: { output: 'ok' }, worker: 'claude' }),
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set<string>(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    // WP-5 (W4, Blocker B): the two member seams, real pa/dist producers —
    // a member dispatch reaches her space instead of refusing; an operator
    // dispatch never calls either (the seams are member-lane-only).
    memberReachEnv: knowledgeSpacesMod.memberReachEnv,
    appendMemberKbNote: kbNoteMod.appendMemberKbNote,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: () => [] as string[],
    PWA_WORKER_RULES: OPERATOR_RULES,
    PWA_WORKER_RULES_MEMBER: MEMBER_RULES,
    isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey,
    routingKeyOfStoreKey: laneKey.routingKeyOfStoreKey,
    // No session is resumable -> the resumed turn takes the FORK arm.
    isLaneSessionValid: async () => false,
    laneResumeArgsFor: () => undefined,
    findSessionReferences: (text: string) =>
      text.includes(NAMED_SESSION) ? [{ id: NAMED_SESSION, worker: 'claude' }] : [],
    readReferencedSession: (ref: { id: string; worker?: string }) => {
      spy.reads++;
      return { id: ref.id, worker: 'claude', source: 'native', path: '/x/s.jsonl', text: `- said: ${TRANSCRIPT}` };
    },
  } as unknown as LaneExecutorPa;
}

function deps(spy: { reads: number }): LaneExecutorDeps {
  return {
    pa: surface(spy),
    voiceInboxDir: join(HOME, 'voice-inbox'),
    paHomeDir: HOME,
    repoRoot: HOME,
    logFn: () => {},
    nowFn: () => Date.parse('2026-11-23T06:30:00.000Z'),
  };
}

function job(key: string, text: string): LaneDispatch {
  return {
    key,
    th: 1,
    resource: `pwa-${key}-th1`,
    task_ids: ['vi-0123456789ab'],
    text,
    q_id: 'rq-1',
    started_at: '2026-11-23T06:30:00.000Z',
  };
}

const RESUME = {
  session: { session_id: 'sess-1', worker: 'claude', started_at: new Date().toISOString() },
  drainedText: 'and the second part?',
  lastResult: 'the first part is done',
};

describe('member fence — code deep-recheck pins', () => {
  before(() => {
    PRIOR_PA_HOME = process.env.PA_HOME;
  });
  after(() => {
    if (PRIOR_PA_HOME === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = PRIOR_PA_HOME;
  });
  beforeEach(() => {
    if (HOME !== '') rmSync(HOME, { recursive: true, force: true });
    HOME = mkdtempSync(join(tmpdir(), 'member-fence-recheck-'));
    process.env.PA_HOME = HOME;
    __resetTenantRoleCacheForTests();
  });

  it('MR1: the fork-resume prompt carries the member rules on a member lane (operator control: operator rules)', async () => {
    const spy = { reads: 0 };
    const member = await prepareLaneDispatch(job(MEMBER_KEY, 'first part'), deps(spy), () => {}, RESUME);
    assert.ok(member.prompt.includes('## Prior result'), 'the case must reach the FORK arm');
    assert.ok(member.prompt.includes(MEMBER_RULES), 'member fork prompt must carry the member rules');
    assert.ok(!member.prompt.includes(OPERATOR_RULES), 'member fork prompt must NOT carry the operator rules');

    const operator = await prepareLaneDispatch(job(OPERATOR_KEY, 'first part'), deps(spy), () => {}, RESUME);
    assert.ok(operator.prompt.includes('## Prior result'));
    assert.ok(operator.prompt.includes(OPERATOR_RULES), 'operator fork prompt keeps the operator rules');
    assert.ok(!operator.prompt.includes(MEMBER_RULES));
  });

  it('MR2: a member turn never reads a session named in its text (operator control: the section renders)', async () => {
    const text = `what did claude session ${NAMED_SESSION} do?`;
    const memberSpy = { reads: 0 };
    const member = await prepareLaneDispatch(job(MEMBER_KEY, text), deps(memberSpy), () => {});
    assert.equal(memberSpy.reads, 0, 'the session reader must not run for a member lane');
    assert.ok(!member.prompt.includes(TRANSCRIPT), 'no named-session transcript in a member prompt');

    const opSpy = { reads: 0 };
    const operator = await prepareLaneDispatch(job(OPERATOR_KEY, text), deps(opSpy), () => {});
    assert.equal(opSpy.reads, 1, 'the operator turn reads the named session');
    assert.ok(operator.prompt.includes(TRANSCRIPT), 'the operator prompt carries the named session');
  });

  it("MR3: the lean follow-up text names the requester's device for a member; absent role is the operator wording", () => {
    const device = { device_os: 'Android 15', device_install: 'app' as const, device_timezone: null, device_locale: null };
    const base = { taskId: 'vi-0123456789ab', requestText: 'and tomorrow?', repoRoot: 'C:/repo', device };
    // Passed through variables (not literals) so the call shape compiles
    // against any buildLeanEntryText signature — the assertion is behavioral.
    const memberInput = { ...base, role: 'member' as const };
    const operatorInput = { ...base, role: 'operator' as const };
    const member = buildLeanEntryText(memberInput);
    assert.ok(member.includes("Asked from the requester's device: "), member);
    assert.ok(!member.includes("the operator's device"), member);
    const operator = buildLeanEntryText(base);
    assert.ok(operator.includes("Asked from the operator's device: "), operator);
    assert.equal(buildLeanEntryText(operatorInput), operator, 'explicit operator = absent role, byte-identical');
  });

  it('MR4: a member released-steer briefing carries the tenant-filtered lookup line; operator unchanged', () => {
    const db = openLedger(join(HOME, 'ledger.sqlite'));
    try {
      upsertTenant(db, { telegramUserId: 42, telegramChatId: -100042 }); // t-42, operator
      upsertTenant(db, { telegramUserId: 1700000000001, telegramChatId: 0 });
      db.prepare("UPDATE tenants SET role = 'member' WHERE tenant_id = ?").run(MEMBER_TENANT);
      const seed = (taskId: string, tenantId: string, conv: string, createdAt: string): void => {
        db.prepare(
          `INSERT INTO tasks
             (task_id, tenant_id, source, transcript, request_text, state, routed_to, routing_reason,
              result_summary, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode)
           VALUES (?, ?, 'text', NULL, 'an earlier ask', 'done', NULL, NULL, 'an answer', ?, ?, ?, NULL, NULL, NULL)`
        ).run(taskId, tenantId, createdAt, createdAt, conv);
      };
      seed('vi-aaaaaaaaaaa1', MEMBER_TENANT, 'vi-aaaaaaaaaaa1', '2026-11-20T10:00:00.000Z');
      seed('vi-bbbbbbbbbbb1', 't-42', 'vi-bbbbbbbbbbb1', '2026-11-20T10:00:00.000Z');

      const member = briefingForReleasedSteer(db, {
        task_id: 'vi-aaaaaaaaaaa2', tenant_id: MEMBER_TENANT, text: 'is it done?', steer_conversation: 'vi-aaaaaaaaaaa1',
      });
      assert.ok(member.includes('Conversation so far (vi-aaaaaaaaaaa1)'), member);
      assert.ok(member.includes(`AND tenant_id = '${MEMBER_TENANT}'`), `member lookup must filter by tenant:\n${member}`);
      assert.ok(member.includes(`Filter every tasks/input_requests query by tenant_id = '${MEMBER_TENANT}'.`), member);

      const operator = briefingForReleasedSteer(db, {
        task_id: 'vi-bbbbbbbbbbb2', tenant_id: 't-42', text: 'is it done?', steer_conversation: 'vi-bbbbbbbbbbb1',
      });
      assert.ok(operator.includes('Conversation so far (vi-bbbbbbbbbbb1)'), operator);
      assert.ok(!operator.includes('AND tenant_id ='), 'operator lookup line stays byte-identical (no tenant clause)');
    } finally {
      db.close();
    }
  });

  it("MR6: a member's ask follow-up never reads sessions its text names (operator control: it does)", () => {
    let reads = 0;
    const reader = (text: string): string | undefined => {
      reads++;
      return text.includes(NAMED_SESSION) ? `claude session ${NAMED_SESSION}: ${TRANSCRIPT}` : undefined;
    };
    const text = `is claude session ${NAMED_SESSION} done?`;
    assert.equal(followupNamedSessions(reader, text, 'member'), undefined, 'member: no named-session digest');
    assert.equal(reads, 0, 'member: the machine-wide session reader never runs');
    assert.ok(followupNamedSessions(reader, text, 'operator')?.includes(TRANSCRIPT), 'operator: the digest rides');
    assert.equal(followupNamedSessions(() => { throw new Error('boom'); }, text, 'operator'), undefined, 'a throwing reader reads as none');
  });

  it('MR5: tenantRoleCached never caches a thrown read — the next call self-heals', () => {
    let calls = 0;
    const flaky = {
      prepare: () => {
        calls++;
        if (calls === 1) throw new Error('SQLITE_BUSY: database is locked');
        return { get: () => ({ role: 'operator' }) };
      },
    } as unknown as Parameters<typeof tenantRoleCached>[0];
    assert.equal(tenantRoleCached(flaky, 't-77'), 'member', 'a thrown read fails closed for this call');
    assert.equal(tenantRoleCached(flaky, 't-77'), 'operator', 'the next call re-reads and heals');
    assert.equal(tenantRoleCached(flaky, 't-77'), 'operator', 'a clean read is cached');
    assert.equal(calls, 2, 'the clean read is cached — no third ledger read');
  });
});
