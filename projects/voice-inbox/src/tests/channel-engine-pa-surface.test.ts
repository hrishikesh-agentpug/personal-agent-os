/**
 * SR-WPB critical addition (WP-D verify finding 1, 2026-10-08): the
 * production whitelist `loadEnginePa` is the ONLY path that arms the
 * executor seams in the live server — both feature harnesses (WP-C's steer
 * tests, WP-D's prepare-dispatch tests) inject the seams by hand, so a field
 * missing from the whitelist ships a DEAD feature behind green tests. This
 * suite drives the REAL `loadEnginePa` over the REAL pa/dist and asserts the
 * returned surface actually carries the steer-resume fields. Can-fail: built
 * against the unwired channel-engine it goes red (`undefined` is not a
 * function); it went red before the SR-WPB wiring landed and green after.
 *
 * Failover-worker-attribution WP-4 (2026-10-30): the same guard now covers the
 * four NEW seams (hop tracker, deterministic running-stamp hook, pin-only
 * resolvers) plus a functional tracker check — the whitelist is still the only
 * production arming path, and the hand-injected harnesses in lane-executor-w4
 * would stay green through a whitelist miss.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnginePa, readManualSelectsFromLedger, readTaskCreatedAtFromLedger } from '../channel-engine.js';

// projects/voice-inbox — the root the deliberate source pins read from (the
// contracts.test.ts PKG_ROOT pattern).
const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
import { createTask, openLedger, setConversationMeta } from '../ledger.js';

describe('loadEnginePa — the production whitelist carries the steer-resume seams (SR-WPB)', () => {
  // One real resolution for the whole suite — pure dynamic imports, no state.
  let surface: Awaited<ReturnType<typeof loadEnginePa>> | undefined;
  async function pa(): Promise<Awaited<ReturnType<typeof loadEnginePa>>> {
    if (surface === undefined) surface = await loadEnginePa();
    return surface;
  }

  it('carries readSteerResumeCached (the steer-resume flag reader)', async () => {
    const s = await pa();
    assert.equal(typeof s.readSteerResumeCached, 'function', 'loadEnginePa must expose pa readSteerResumeCached');
  });

  it('carries laneSessionTranscriptPath + laneIncumbentSessionPath (the WP-D briefing-pointer seams)', async () => {
    const s = await pa();
    assert.equal(typeof s.laneSessionTranscriptPath, 'function', 'loadEnginePa must expose laneSessionTranscriptPath');
    assert.equal(typeof s.laneIncumbentSessionPath, 'function', 'loadEnginePa must expose laneIncumbentSessionPath');
  });

  it('carries the conversation-notes seams: notesRefresher, answerThreadQuestion and infraAlerts (2026-11-30)', async () => {
    // Dead-seam trap: without these whitelist lines the notes engine never
    // starts in production while every hand-injected test stays green.
    const s = await pa();
    assert.equal(typeof s.notesRefresher?.refreshConversationNotes, 'function', 'loadEnginePa must expose pa notesRefresher.refreshConversationNotes');
    assert.equal(typeof s.notesRefresher?.refreshConversationSummary, 'function', 'loadEnginePa must expose pa notesRefresher.refreshConversationSummary (schema v30)');
    assert.equal(typeof s.followupAnswer?.answerThreadQuestion, 'function', 'loadEnginePa must expose pa followupAnswer.answerThreadQuestion');
    assert.equal(typeof s.infraAlerts?.writeInfraAlerts, 'function', 'loadEnginePa must expose pa infraAlerts.writeInfraAlerts');
  });

  it('carries the ask-reader seams: answerFromEvidence, redactEvidenceText, READER_DENY_GLOBS (2026-11-30)', async () => {
    // Dead-seam trap: without these whitelist-reaching exports the reader never
    // starts in production while every hand-injected test stays green.
    const s = await pa();
    assert.equal(typeof s.followupAnswer?.answerFromEvidence, 'function', 'pa followupAnswer.answerFromEvidence');
    assert.equal(typeof s.followupAnswer?.redactEvidenceText, 'function', 'pa followupAnswer.redactEvidenceText');
    assert.ok(Array.isArray(s.followupAnswer?.READER_DENY_GLOBS), 'pa followupAnswer.READER_DENY_GLOBS');
  });

  it('carries kbSourcesPath (tells an unconfigured operator KB from a failed write)', async () => {
    const s = await pa();
    assert.equal(typeof (s as { kbSourcesPath?: unknown }).kbSourcesPath, 'function', 'loadEnginePa must expose pa kbSourcesPath');
  });

  it('carries voiceInboxProgressLog (the answer/redirect progress seam, 2026-12-09)', async () => {
    const s = await pa();
    const real = await import('../../../../pa/dist/src/lib/voice-inbox-ledger.js');
    assert.equal(
      (s as { voiceInboxProgressLog?: unknown }).voiceInboxProgressLog,
      real.voiceInboxProgressLog,
      'loadEnginePa must whitelist pa voiceInboxProgressLog (identity with the real export)',
    );
  });

  it('carries runPromiseCritic (the vi-side unarmed_promise seam, 2026-10-16)', async () => {
    const s = await pa();
    assert.equal(typeof s.runPromiseCritic, 'function', 'loadEnginePa must expose pa runPromiseCritic');
  });

  it('carries logAmbiguousDeferral (the WP-J build-tier ambiguous-deferral seam, 2026-11-05)', async () => {
    // The dead-seam trap's witness: a seam missing from the loadEnginePa
    // whitelist is DEAD in production while every hand-injected harness stays
    // green. Remove the whitelist line in channel-engine.ts and THIS assert
    // fails.
    const s = await pa();
    assert.equal(typeof s.logAmbiguousDeferral, 'function', 'loadEnginePa must expose pa logAmbiguousDeferral');
  });

  it('carries resolveSteerAuto (the drain steer ask, routing-brain-owns-dispatch 2026-10-19)', async () => {
    // The dead-seam trap's witness: a seam missing from the loadEnginePa
    // whitelist is DEAD in production while every hand-injected harness stays
    // green. Remove the whitelist line in channel-engine.ts and THIS assert
    // fails — that is the documented can-fail proof (left to the verifier).
    const s = await pa();
    assert.equal(typeof s.resolveSteerAuto, 'function', 'loadEnginePa must expose pa resolveSteerAuto');
  });

  it('carries oneTurnContract (the one-turn worker contract, annotation-comments WP-B4)', async () => {
    const s = await pa();
    assert.equal(typeof s.oneTurnContract, 'function', 'loadEnginePa must expose pa oneTurnContract');
    assert.match(s.oneTurnContract!(['vi-0123456789ab', 'vi-0123456789cd']), /ONE turn/);
  });

  it('carries laneLiveness + getProcessSnapshot (dispatch-durability WP-9b)', async () => {
    // The reconciler's two NEW seams: a whitelist miss here disables the whole
    // step in production while every hand-injected harness stays green.
    const s = await pa();
    assert.equal(typeof s.laneLiveness?.classifyLaneRun, 'function', 'loadEnginePa must expose laneLiveness.classifyLaneRun');
    assert.equal(typeof s.laneLiveness?.findLiveWorkerPid, 'function', 'loadEnginePa must expose laneLiveness.findLiveWorkerPid');
    assert.equal(typeof s.getProcessSnapshot, 'function', 'loadEnginePa must expose process-tree getProcessSnapshot');
  });

  it('still carries the pre-existing resume seams the steer gate consumes', async () => {
    const s = await pa();
    assert.equal(typeof s.isLaneSessionValid, 'function');
    assert.equal(typeof s.laneResumeArgsFor, 'function');
    assert.equal(typeof s.parseBrainCarry, 'function');
    assert.equal(typeof s.composeInterruptPrompt, 'function');
  });

  it('the wired reader actually reads the flag (a boolean, never a throw)', async () => {
    // End-to-end shape check over the REAL module: the whitelist must not
    // carry a stub — it must be pa's cached reader bound to the config file.
    const s = await pa();
    const reader = s.readSteerResumeCached;
    assert.ok(reader !== undefined);
    // Absent key in the real config file (default-off rollout): false, never
    // a throw — the reader is fail-soft by contract.
    assert.equal(typeof reader(), 'boolean');
  });

  it('carries the WP-4 failover seams (hop tracker, running-stamp hook, pin-only resolvers)', async () => {
    // The dead-seam trap again: the lane-executor-w4 harness injects these
    // seams by hand, so a whitelist miss would ship them DEAD in production
    // behind green tests. Remove any whitelist line in channel-engine.ts and
    // THIS assert fails — the documented can-fail proof.
    const s = await pa();
    assert.equal(typeof s.createFailoverHopTracker, 'function', 'loadEnginePa must expose pa createFailoverHopTracker');
    assert.equal(typeof s.makeVoiceRunningStampHook, 'function', 'loadEnginePa must expose pa makeVoiceRunningStampHook');
    assert.equal(typeof s.resolveWorkerPinnedLlm, 'function', 'loadEnginePa must expose pa resolveWorkerPinnedLlm');
    assert.equal(typeof s.resolveWorkerPinnedEffort, 'function', 'loadEnginePa must expose pa resolveWorkerPinnedEffort');
  });

  it('the wired tracker actually tracks (two starts ⇒ the second hop carries the cascade facts)', async () => {
    // End-to-end shape check over the REAL module: the whitelist must not
    // carry a stub tracker — two `starting` phases must yield exactly the
    // cascade facts the lane env stamps on the second hop.
    const s = await pa();
    const tracker = s.createFailoverHopTracker!();
    tracker.onPhase({ phase: 'starting', worker: 'a' });
    tracker.onPhase({ phase: 'starting', worker: 'b' });
    assert.deepEqual(tracker.envFor('b'), { PA_ROUTING_FAILOVERS: '1', PA_ROUTING_HOP_FROM: 'a' });
    assert.deepEqual(tracker.envFor('a'), {}, 'the first hop carries no cascade facts');
  });

  it('carries standingRulesSection (the standing-rules injection seam, 2026-11-12 unification)', async () => {
    // The dead-seam trap's witness again: lane-executor tests inject the seam
    // by hand, so a whitelist miss would leave PWA prompts rule-less forever
    // behind green tests. Remove the whitelist block in channel-engine.ts and
    // THIS assert fails. Functional shape: returns a string, never throws —
    // the section for a key with no rules in the REAL rules file is ''.
    const s = await pa();
    assert.equal(typeof s.standingRulesSection, 'function', 'loadEnginePa must expose the standingRulesSection seam');
    assert.equal(typeof s.standingRulesSection!('0_0'), 'string');
    assert.doesNotThrow(() => s.standingRulesSection!('0_0'));
  });

  it('carries the WP-5 member-fence seams (member rules variant + lane-key helpers)', async () => {
    // Member-tenant leak fence (WP-5, 2026-11-18): the dead-seam trap again —
    // the member-tenant-isolation harness injects these by hand, so a
    // whitelist miss would ship the operator recall bullet into member
    // prompts and dispatch member turns unsuffixed while every hand-injected
    // harness stays green. Remove any whitelist line in channel-engine.ts and
    // THIS assert fails. Functional shape over the REAL modules: the member
    // variant differs from the operator rules exactly at the recall bullet.
    const s = await pa();
    assert.equal(typeof s.PWA_WORKER_RULES_MEMBER, 'string', 'loadEnginePa must expose PWA_WORKER_RULES_MEMBER');
    const memberRules = s.PWA_WORKER_RULES_MEMBER!;
    assert.ok(memberRules.includes('are out of bounds for this account'), 'the member variant carries the out-of-bounds line');
    assert.ok(!memberRules.includes('Run `pa recall'), 'the member variant dropped the operator recall command');
    assert.ok(s.PWA_WORKER_RULES.includes('Run `pa recall'), 'the operator rules keep the recall bullet');
    assert.equal(typeof s.laneStoreKeyFor, 'function', 'loadEnginePa must expose laneStoreKeyFor');
    assert.equal(typeof s.routingKeyOfStoreKey, 'function', 'loadEnginePa must expose routingKeyOfStoreKey');
    assert.equal(typeof s.isMemberLaneStoreKey, 'function', 'loadEnginePa must expose isMemberLaneStoreKey');
    assert.equal(s.laneStoreKeyFor!('0_0', 't-1700000000001', false), '0_0.t-1700000000001', 'member derivation suffixes');
    assert.equal(s.laneStoreKeyFor!('0_0', 't-1700000000001', true), '0_0', 'operator derivation is byte-identical');
    assert.equal(s.routingKeyOfStoreKey!('0_0.t-1700000000001'), '0_0', 'routing key strips the suffix');
    assert.equal(s.routingKeyOfStoreKey!('0_0'), '0_0', 'routing key is identity when unsuffixed');
    assert.equal(s.isMemberLaneStoreKey!('0_0.t-1700000000001'), true, 'the suffix is the member marker');
    assert.equal(s.isMemberLaneStoreKey!('0_0'), false);
    // Member gates (2026-11-23): the secret allowlist seams - a whitelist miss
    // would dispatch member turns with the operator's whole secrets map.
    assert.equal(typeof s.filterSecretsForMember, 'function', 'loadEnginePa must expose filterSecretsForMember');
    assert.equal(typeof s.memberEnvBlanks, 'function', 'loadEnginePa must expose memberEnvBlanks');
    assert.deepEqual(
      s.filterSecretsForMember!({ ZHIPU_API_KEY: 'z', COROS_PASSWORD: 'p' }),
      { ZHIPU_API_KEY: 'z' },
      'the member allowlist keeps the AI-CLI key and drops the personal one',
    );
    // W4 WP-5 (2026-11-26): the reach stamp + member-writer seams — the
    // dead-seam trap again (the member-space-reach harness injects them by
    // hand). Remove either whitelist line in channel-engine.ts and THIS
    // assert fails. (The typed view is the red-first recipe: the fields ride
    // the surface the suite drives, declared on the interface when the seam
    // lands.)
    const reach = s as unknown as {
      memberReachEnv?: (tenantId: string, root?: string) => { PA_MEMBER_SPACE_DIR: string; PA_COMMON_SPACE_DIR: string } | null;
      appendMemberKbNote?: (tenantId: string, domain: string, note: string) => Promise<boolean>;
    };
    assert.equal(typeof reach.memberReachEnv, 'function', 'loadEnginePa must expose memberReachEnv');
    assert.equal(typeof reach.appendMemberKbNote, 'function', 'loadEnginePa must expose appendMemberKbNote');
    // §3.4 re-anchor pins (WP-4's landed bullet, re-expressed here): the
    // member variant names both space env vars and never names the operator
    // KB; the out-of-bounds / no-recall pins above already hold.
    assert.ok(memberRules.includes('PA_COMMON_SPACE_DIR'), 'the member bullet names PA_COMMON_SPACE_DIR');
    assert.ok(memberRules.includes('PA_MEMBER_SPACE_DIR'), 'the member bullet names PA_MEMBER_SPACE_DIR');
    assert.ok(!memberRules.includes('Ecosystem KB'), 'the member variant never names the operator Ecosystem KB');
    // Functional shape over the REAL module: both keys with exact paths, her
    // dir created, the common dir never, a malformed tenant refused. (The
    // second argument IS the spaces root — `<home>/spaces`.)
    const home = mkdtempSync(join(tmpdir(), 'vi-reach-shape-'));
    try {
      const spaces = join(home, 'spaces');
      assert.deepEqual(reach.memberReachEnv!('t-1700000000001', spaces), {
        PA_MEMBER_SPACE_DIR: join(spaces, 'members', 't-1700000000001'),
        PA_COMMON_SPACE_DIR: join(spaces, 'common'),
      }, 'the reach seam returns exactly the two space keys');
      assert.ok(existsSync(join(spaces, 'members', 't-1700000000001')), 'her member dir is created');
      assert.ok(!existsSync(join(spaces, 'common')), 'the common dir is never created by the reach seam');
      assert.equal(reach.memberReachEnv!('not-a-tenant', spaces), null, 'a malformed tenant id refuses the reach');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('carries operatorSelectEnv (the operator model-select per-hop word, 2026-11-13)', async () => {    // The dead-seam trap's witness again: the lane executor spreads the word
    // through this OPTIONAL seam, and the hand-injected harness would stay
    // green through a whitelist miss. Remove the whitelist line in
    // channel-engine.ts and THIS assert fails. Functional shape over the REAL
    // module: full honor -> 'operator'; any miss -> 'overridden'.
    const s = await pa();
    assert.equal(typeof s.operatorSelectEnv, 'function', 'loadEnginePa must expose pa operatorSelectEnv');
    assert.deepEqual(
      s.operatorSelectEnv!({ cli: 'w', model: 'm', effort: 'high' }, { worker: 'w', model: 'm', effort: 'high' }),
      { PA_ROUTING_OPERATOR_SELECT: 'operator' },
    );
    assert.deepEqual(
      s.operatorSelectEnv!({ cli: 'w', model: 'm' }, { worker: 'other', model: 'm' }),
      { PA_ROUTING_OPERATOR_SELECT: 'overridden' },
    );
  });

  it('carries modelSourceEnv + firstManualSelect (prompt-model-steering WP2, 2026-12-06)', async () => {
    // The dead-seam trap's witness: the executor spreads the bare-pick model
    // source through modelSourceEnv and derives the governing RAW envelope
    // through firstManualSelect — both hand-injectable, so a whitelist miss
    // ships them DEAD in production behind green harnesses. Remove either
    // whitelist line in channel-engine.ts and THIS assert fails.
    const s = await pa();
    assert.equal(typeof s.modelSourceEnv, 'function', 'loadEnginePa must expose pa modelSourceEnv');
    assert.deepEqual(s.modelSourceEnv!('prefs-row'), { PA_ROUTING_MODEL_SOURCE: 'prefs-row' });
    assert.deepEqual(s.modelSourceEnv!('worker-default'), { PA_ROUTING_MODEL_SOURCE: 'worker-default' });
    assert.deepEqual(s.modelSourceEnv!(undefined), {}, 'a named pick has no source key');
    assert.equal(typeof s.firstManualSelect, 'function', 'loadEnginePa must expose pa firstManualSelect');
    // Functional shape over the REAL module: the newest parseable envelope
    // governs, by the ledger clock when one is supplied.
    assert.deepEqual(
      s.firstManualSelect!(
        { a: '{"cli":"old"}', b: '{"cli":"new"}' },
        ['a', 'b'],
        { a: '2026-12-06T10:00:00.000Z', b: '2026-12-06T11:00:00.000Z' },
      ),
      { cli: 'new' },
    );
    assert.deepEqual(s.firstManualSelect!({ a: '{"cli":"old"}', b: null }, ['a', 'b']), { cli: 'old' });
    assert.equal(s.firstManualSelect!(undefined, ['a']), undefined);
  });

  it('carries workerCoolingDown (WP2c: the resume-attach gate reads the live bench)', async () => {
    // The dead-seam trap's witness: the resume premise gate consults this
    // OPTIONAL seam, and a hand-injected harness would stay green through a
    // whitelist miss (the seam inert → resumes stay availability-blind in
    // production). Remove the whitelist line in channel-engine.ts and THIS
    // assert fails. Functional shape over the REAL module: a bench seeded by
    // the REAL producer (recordRateLimit) into a temp PA_HOME reads back
    // cooling; an unbenched worker reads not-cooling.
    const s = await pa();
    assert.equal(typeof s.workerCoolingDown, 'function', 'loadEnginePa must expose pa workerCoolingDown');
    const rl = await import('../../../../pa/dist/src/rate-limits.js');
    const home = mkdtempSync(join(tmpdir(), 'vi-wcd-seam-'));
    const prev = process.env.PA_HOME;
    process.env.PA_HOME = home;
    try {
      rl.clearRateLimitCache();
      await rl.recordRateLimit('claude', 30, '[usage-limit] surface-guard fixture', 'usage-limit-session');
      assert.equal(await s.workerCoolingDown!('claude'), true, 'an active bench reads cooling through the surface');
      assert.equal(await s.workerCoolingDown!('agy'), false, 'a worker with no bench reads not-cooling');
    } finally {
      rl.clearRateLimitCache();
      if (prev === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('wires readManualSelects (the ledger pick reader feeding the lane executor)', async () => {
    // readManualSelects is NOT a pa seam — it reads vi's OWN ledger
    // (tasks.manual_select, schema v24) and rides LaneExecutorDeps, wired in
    // startChannelEngine from readManualSelectsFromLedger. So the whitelist
    // guard here drives the REAL reader over a REAL ledger, producer to
    // consumer: setConversationMeta writes the pick (WP-E's endpoint shape),
    // createTask snapshots it into tasks.manual_select (WP-D's producer), and
    // the reader returns the raw JSON-TEXT per task id (WP-F's seam).
    const dir = mkdtempSync(join(tmpdir(), 'vi-ms-reader-'));
    let db: ReturnType<typeof openLedger> | undefined;
    try {
      db = openLedger(join(dir, 'ledger.sqlite'));
      // better-sqlite3 enforces FKs by default — seed the tenant row first.
      db.prepare(
        "INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at) VALUES ('t-ms', 42, 42, 'MS Wave', '2026-11-13T00:00:00.000Z')"
      ).run();
      const root = createTask(db, 't-ms', { source: 'text', requestText: 'conversation root' });
      setConversationMeta(db, 't-ms', root.task_id, { manualSelect: '{"cli":"claude","model":"opus"}' }, '2026-11-13T00:00:00.000Z');
      const picked = createTask(db, 't-ms', { source: 'text', requestText: 'pick test', conversationId: root.task_id });
      const auto = createTask(db, 't-ms', { source: 'text', requestText: 'auto turn' });
      const picks = await readManualSelectsFromLedger(dir, [picked.task_id, auto.task_id, 'vi-ffffffffffff']);
      assert.equal(picks[picked.task_id], '{"cli":"claude","model":"opus"}', 'the raw JSON-TEXT snapshot rides the map');
      assert.equal(picks[auto.task_id], null, 'a self-rooted create snapshots NULL (Auto)');
      assert.ok(!('vi-ffffffffffff' in picks), 'missing ids are absent from the map');
    } finally {
      try { db?.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
    // Fail-open shape: an absent ledger reads as {} — never a throw into the
    // dispatch (a no-pick turn is today's dispatch).
    const missing = await readManualSelectsFromLedger(join(dir, 'nope'), ['vi-0123456789ab']);
    assert.deepEqual(missing, {});
  });

  it('wires readTaskCreatedAtFromLedger (the fold-clock reader feeding decideLaneDispatch, WP2 2026-12-06)', async () => {
    // Producer-to-consumer over a REAL ledger: createTask stamps created_at,
    // the reader returns it per task id, missing ids are absent, and any
    // fault (absent ledger) reads {} — the clock-less ask is the documented
    // position fallback, never a dead lane. THE LIVE-WIRING GUARD: delete the
    // readTaskCreatedAt wiring in startChannelEngine and WP1's clock-driven
    // fold governance is dead in production while this stays the only suite
    // asserting the reader exists.
    const dir = mkdtempSync(join(tmpdir(), 'vi-ms-clock-'));
    let db: ReturnType<typeof openLedger> | undefined;
    try {
      db = openLedger(join(dir, 'ledger.sqlite'));
      db.prepare(
        "INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at) VALUES ('t-ms2', 43, 43, 'MS Clock', '2026-12-06T00:00:00.000Z')"
      ).run();
      const a = createTask(db, 't-ms2', { source: 'text', requestText: 'first' });
      const b = createTask(db, 't-ms2', { source: 'text', requestText: 'second' });
      const clock = await readTaskCreatedAtFromLedger(dir, [a.task_id, b.task_id, 'vi-ffffffffffff']);
      assert.match(String(clock[a.task_id]), /^\d{4}-\d{2}-\d{2}T/, 'created_at rides as an ISO string');
      assert.match(String(clock[b.task_id]), /^\d{4}-\d{2}-\d{2}T/);
      assert.ok(!('vi-ffffffffffff' in clock), 'missing ids are absent from the clock map');
      // The clock is the REAL column: it matches the row's own created_at.
      const row = db.prepare('SELECT created_at FROM tasks WHERE task_id = ?').get(a.task_id) as { created_at: string };
      assert.equal(clock[a.task_id], row.created_at);
    } finally {
      try { db?.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
    const missing = await readTaskCreatedAtFromLedger(join(dir, 'nope'), ['vi-0123456789ab']);
    assert.deepEqual(missing, {});
    assert.deepEqual(await readTaskCreatedAtFromLedger(dir, []), {}, 'no ids ⇒ no read');
    // THE LIVE-WIRING PIN (dead-seam trap, proven 2026-12-06): MS-FS10
    // injects the seam by hand, so deleting the startChannelEngine wiring
    // leaves every functional suite green while production stays clock-less
    // (WP1's fold governance dead on steer folds). The reader is wired ONCE,
    // beside readManualSelects; this pin is the assertion that fires when
    // the line is removed (deliberate source pin, the test_task_telemetry
    // T24 pattern). Proven red: removing the wiring line fails this assert.
    const engineSrc = readFileSync(join(PKG_ROOT, 'src', 'channel-engine.ts'), 'utf8');
    assert.ok(
      engineSrc.includes('readTaskCreatedAt: (taskIds) => readTaskCreatedAtFromLedger(viDir, taskIds)'),
      'startChannelEngine must wire readTaskCreatedAt beside readManualSelects',
    );
  });
});
