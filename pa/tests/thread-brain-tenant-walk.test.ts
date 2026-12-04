// thread-brain tenant walk — WP-10 of the member-tenant leak-fence wave
// (spec plans/2026-11-18-member-tenant-leak-SPEC.md §6 WP-10 + §3.4).
//
// A member lane's brain dir + lane store use the SUFFIXED store key
// `0_<seq>.t-<tenantId>` (WP-2's grammar, lane-key.ts). WP-10 widens the
// nightly walk's + the hidden-turn dispatch's guards from `/^0_\d+$/` to the
// CHAT-0-ANCHORED store-key grammar (PWA_INBOX_LANE_STORE_KEY_RE — the full
// PWA_LANE_STORE_KEY_RE grammar would also admit negative-chat TELEGRAM
// topics into the pwa walk) so member lanes:
//   - join the nightly funnel exactly like operator lanes (her brain dir,
//     her lane store file, her covers stamp — operator files untouched);
//   - dispatch with the member env stamps (PA_WORKER_TENANT_ROLE=member +
//     PA_VOICE_INBOX_TENANT) so the WP-9 hook fence and the
//     task_complete.py attribution rule (A-D13) classify the consolidation
//     worker member-correct;
//   - leave every operator key BYTE-IDENTICAL (the getEnv floor stays
//     exactly { PA_WORKER_CLI }, own brain/lane files only), and every
//     genuinely foreign key shape (negative-chat telegram keys, suffixed or
//     not) still refuses as frozen.
//
// §3.4's structural proof rides here (describe 3): the operator's captured
// CLI session lives in the OPERATOR store file (`0_0.json`'s record); a
// member continuation on the suffixed key reads HER store file and therefore
// can never reference the operator session id. The discriminator seeds the
// OPERATOR store with a would-be incumbent carrying HER sibling task id and
// the operator session — a store-file mixup would wake THAT record; the pin
// asserts the wake lands on her record and the operator record is untouched.

import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { PERSONAL_ENV_KEYS } from '../src/lib/member-env.js';
import {
  runThreadBrainTurns,
  splitTopicBrainDir,
  EVERY_MS,
  DEFAULT_THREAD_QUIET_MS,
  _resetRetryGuardForTest,
  type ThreadBrainTurnsDeps,
} from '../src/lib/maintenance/jobs/thread-brain-turns.js';
import {
  dispatchBrainTurn,
  type BrainTurnInput,
  type BrainTurnOutcome,
} from '../src/lib/thread-brain-dispatch.js';
import {
  configureThreadStore,
  createThread,
  getThread,
  listThreads,
  updateThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
  type ThreadRecord,
} from '../src/lib/lane-engine/thread-store.js';
import {
  continueLaneConversation,
  _setLaneLedgerReaderForTest,
} from '../src/lib/lane-engine/conversation-continuation.js';
import {
  cwdToClaudeProjectDir,
  _setSessionHomeDirForTest,
} from '../src/lib/lane-engine/session-resume.js';
import { flushLog } from '../src/lib/log.js';
import type { RunOptions } from '../src/types.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

const NOW = Date.parse('2026-11-18T12:00:00.000Z');
const COVERS_STALE = '2026-11-01T00:00:00.000Z';
const QUIET_TURN = '2026-11-18T09:00:00.000Z'; // 3 h old at NOW — past the 15 min window
const TENANT = '1700000000001';
const MEMBER_KEY = `0_5.t-${TENANT}`;

/** Stamp first line, then the H1 title — the shape topic_brains.py writes. */
function stampFirstLine(covers: string, foldedInto?: string): string {
  const folded = foldedInto !== undefined ? ` folded-into=${foldedInto}` : '';
  return `<!-- topic-brain: consolidated=${covers} covers=${covers}${folded} -->\n# Fixture topic\n\nFixture body.\n`;
}

// ---------------------------------------------------------------------------
// Describe 1 + 2 shared seeding: temp PA_HOME with real files
// ---------------------------------------------------------------------------

async function seedLaneBrain(dir: string, key: string, content: string): Promise<void> {
  const brainDir = join(dir, 'topic-brains', key);
  await mkdir(brainDir, { recursive: true });
  await writeFile(join(brainDir, 'BRAIN.md'), content, 'utf8');
}

async function seedLaneStore(
  dir: string,
  key: string,
  records: Array<{ id: string; updatedAt: string; status?: string }>,
): Promise<void> {
  const storeDir = join(dir, 'voice-inbox', 'lane-threads');
  await mkdir(storeDir, { recursive: true });
  const obj: Record<string, unknown> = {};
  for (const r of records) {
    obj[r.id] = {
      id: r.id,
      n: 1,
      title: 'Fixture turn',
      goal: 'x',
      status: r.status ?? 'done',
      createdAt: r.updatedAt,
      updatedAt: r.updatedAt,
      workdir: join(dir, 'topic-brains', key),
      runSeq: 1,
      attempts: 0,
      pendingInput: [],
    };
  }
  await writeFile(join(storeDir, `${key}.json`), JSON.stringify(obj), 'utf8');
}

async function readBrainRaw(dir: string, key: string): Promise<string | null> {
  try {
    return await readFile(join(dir, 'topic-brains', key, 'BRAIN.md'), 'utf8');
  } catch {
    return null;
  }
}

// --- Describe 1: the walk claims member lanes ------------------------------

interface DispatchCall {
  key: string;
  turnTsMs: number;
  coversMs: number;
}

function makeWalkHarness(
  over: Record<string, unknown> = {},
  dispatchPatch?: Partial<BrainTurnOutcome> | ((call: DispatchCall) => Partial<BrainTurnOutcome>),
): { deps: ThreadBrainTurnsDeps; calls: DispatchCall[] } {
  const calls: DispatchCall[] = [];
  const deps = {
    quietMsFn: async () => DEFAULT_THREAD_QUIET_MS,
    nowFn: () => new Date(NOW),
    dispatchBrainTurnFn: async (input: BrainTurnInput) => {
      const call: DispatchCall = { key: input.key, turnTsMs: input.turnTsMs, coversMs: input.coversMs };
      calls.push(call);
      const patch = typeof dispatchPatch === 'function' ? dispatchPatch(call) : dispatchPatch;
      return { key: call.key, mode: 'fresh' as const, ok: true, coversBeforeMs: call.coversMs, ...(patch ?? {}) };
    },
    ...over,
  } as unknown as ThreadBrainTurnsDeps;
  return { deps, calls };
}

function makeCtx(): MaintenanceJobContext {
  return { now: NOW, everyMs: EVERY_MS };
}

describe('thread-brain tenant walk — the nightly funnel claims member lanes (WP-10)', () => {
  let dir: string;

  beforeEach(async () => {
    _resetRetryGuardForTest();
    dir = await createTempPaHome();
    await mkdir(join(dir, 'topic-brains'), { recursive: true });
    await mkdir(join(dir, 'voice-inbox', 'lane-threads'), { recursive: true });
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('WP10-W1: a member lane (suffixed brain dir + suffixed lane store) joins the walk — her turn ts comes from HER store file, operator files byte-identical', async () => {
    const OP_KEY = '0_5';
    const opBrainBefore = stampFirstLine('2026-11-01T00:00:00.000Z');
    await seedLaneBrain(dir, OP_KEY, opBrainBefore);
    await seedLaneStore(dir, OP_KEY, [{ id: 't-1', updatedAt: QUIET_TURN }]);
    await seedLaneBrain(dir, MEMBER_KEY, stampFirstLine('2026-11-02T00:00:00.000Z'));
    // Her newest turn is a DIFFERENT timestamp than the operator lane's — the
    // candidate must carry HERS, proving the suffixed store file was read.
    const herTurn = '2026-11-18T08:30:00.000Z';
    await seedLaneStore(dir, MEMBER_KEY, [{ id: 't-1', updatedAt: herTurn }]);

    const h = makeWalkHarness();
    const res = await runThreadBrainTurns(makeCtx(), h.deps);

    assert.deepEqual(
      h.calls.map((c) => c.key).sort(),
      ['0_5', MEMBER_KEY],
      'both the operator lane and the member lane dispatch as candidates',
    );
    const memberCall = h.calls.find((c) => c.key === MEMBER_KEY);
    assert.ok(memberCall, 'the member lane must candidate');
    assert.equal(memberCall.turnTsMs, Date.parse(herTurn), 'her turn ts was read from HER suffixed store file');
    assert.equal(memberCall.coversMs, Date.parse('2026-11-02T00:00:00.000Z'), 'her covers came from HER brain dir');
    assert.equal(res.detail?.laneConsidered, 2);
    assert.equal(res.detail?.items, 2);
    // The operator lane's data is untouched and its own.
    const opCall = h.calls.find((c) => c.key === OP_KEY);
    assert.equal(opCall?.turnTsMs, Date.parse(QUIET_TURN), 'the operator candidate carries its own turn ts');
  });

  it('WP10-W2: a member lane whose covers lag dispatches into HER consolidation path — the stamp advance lands under topic-brains/<suffixed>/', async () => {
    await seedLaneBrain(dir, MEMBER_KEY, stampFirstLine(COVERS_STALE));
    await seedLaneStore(dir, MEMBER_KEY, [{ id: 't-1', updatedAt: QUIET_TURN }]);
    // The fake dispatch plays the REAL executor's downstream effect: the
    // consolidation turn advances the brain's covers= stamp — in HER dir.
    const h = makeWalkHarness({}, (call) => {
      void import('fs/promises').then((fs) =>
        fs.writeFile(join(dir, 'topic-brains', call.key, 'BRAIN.md'), stampFirstLine(QUIET_TURN), 'utf8'),
      );
      return {};
    });

    const r1 = await runThreadBrainTurns(makeCtx(), h.deps);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].key, MEMBER_KEY);
    assert.equal(r1.detail?.items, 1);
    await new Promise((r) => setTimeout(r, 50));

    const r2 = await runThreadBrainTurns(makeCtx(), h.deps);
    assert.equal(h.calls.length, 1, 'pass 2 must NOT re-dispatch — her stamp advanced in HER dir');
    const skipped = r2.detail?.skippedThreads as Array<{ threadId: string; reason: string }>;
    assert.deepEqual(
      skipped,
      [{ threadId: '5', reason: 'covered' }],
      'the skip entry carries the ROUTING thread id (the .t-<id> suffix stripped before splitting)',
    );
    const herBrain = await readBrainRaw(dir, MEMBER_KEY);
    assert.ok(herBrain?.includes(QUIET_TURN), 'the consolidation write landed under topic-brains/<suffixed>/');
    assert.equal(await readBrainRaw(dir, '0_5'), null, 'no operator dir was ever created for her lane');
  });

  it('WP10-W3: a suffixed NEGATIVE-CHAT (telegram) dir is never lane-considered — the chat-0 anchor holds (WP-2 anchoring correction)', async () => {
    await seedLaneBrain(dir, '0_9', stampFirstLine(COVERS_STALE));
    await seedLaneStore(dir, '0_9', [{ id: 't-1', updatedAt: QUIET_TURN }]);
    // The frozen twin, member-suffixed: a real grammar shape that the FULL
    // store-key regex would wrongly admit into the pwa walk.
    const suffixedTelegram = `-1000000000000_42.t-${TENANT}`;
    await seedLaneBrain(dir, suffixedTelegram, stampFirstLine(COVERS_STALE));
    await seedLaneStore(dir, suffixedTelegram, [{ id: 't-1', updatedAt: QUIET_TURN }]);

    const h = makeWalkHarness();
    const res = await runThreadBrainTurns(makeCtx(), h.deps);

    assert.deepEqual(h.calls.map((c) => c.key), ['0_9'], 'only the pwa-keyed lane dispatches');
    assert.equal(res.detail?.laneConsidered, 1, 'the suffixed telegram dir is not lane-considered');
  });

  it('WP10-W4: splitTopicBrainDir strips the .t-<id> suffix BEFORE splitting — the routing parts survive (a naive split yields the malformed 0.t-<id>)', () => {
    assert.deepEqual(splitTopicBrainDir(MEMBER_KEY), { chatId: 0, threadId: '5' });
    assert.deepEqual(splitTopicBrainDir('0_5'), { chatId: 0, threadId: '5' });
    assert.deepEqual(splitTopicBrainDir(`0_0.t-${TENANT}`), { chatId: 0, threadId: '0' });
    assert.deepEqual(splitTopicBrainDir('-1000000000000_1040'), { chatId: -1000000000000, threadId: '1040' });
    assert.equal(splitTopicBrainDir('garbage'), null, 'no underscore at all');
    assert.equal(splitTopicBrainDir('_5'), null, 'empty chat part');
    assert.equal(splitTopicBrainDir('0_'), null, 'empty thread part');
  });
});

// ---------------------------------------------------------------------------
// Describe 2: the dispatch flows the suffixed key opaquely + stamps member env
// ---------------------------------------------------------------------------

interface DispatchOptionsCall {
  prompt: string;
  options: RunOptions;
}

function makeDispatchHarness(over: Record<string, unknown> = {}): {
  deps: Parameters<typeof dispatchBrainTurn>[1];
  calls: DispatchOptionsCall[];
  locks: Array<{ resource: string; agent: string; pid: number; timeoutMs: number; contextId?: string }>;
} {
  const calls: DispatchOptionsCall[] = [];
  const locks: Array<{ resource: string; agent: string; pid: number; timeoutMs: number; contextId?: string }> = [];
  const deps = {
    laneSessionValidFn: (async () => false) as any,
    resumeArgsFn: ((session: { worker: string; session_id: string }, workerName: string) =>
      workerName === session.worker ? ['--resume', session.session_id] : undefined) as any,
    runWithFailoverFn: (async (prompt: string, options: RunOptions) => {
      calls.push({ prompt, options });
      return { result: { success: true, output: 'Brain updated.', exitCode: 0 }, worker: 'claude' };
    }) as any,
    loadSecretsFn: (async () => ({ TEST_SECRET: 's' })) as any,
    acquireLockFn: (async (resource: string, agent: string, pid: number, timeoutMs: number, contextId?: string) => {
      locks.push({ resource, agent, pid, timeoutMs, contextId });
      return true;
    }) as any,
    releaseLockFn: (async () => {}) as any,
    nowFn: () => new Date(NOW),
    appendTrailFn: (async () => {}) as any,
    ...over,
  };
  return { deps: deps as Parameters<typeof dispatchBrainTurn>[1], calls, locks };
}

const dispatchInput = (key: string, over: Partial<BrainTurnInput> = {}) => ({
  key,
  turnTsMs: Date.parse(QUIET_TURN),
  coversMs: Date.parse(COVERS_STALE),
  ...over,
});

describe('thread-brain tenant walk — the dispatch partitions by store key (WP-10)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    await mkdir(join(dir, 'topic-brains'), { recursive: true });
    await mkdir(join(dir, 'voice-inbox', 'lane-threads'), { recursive: true });
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('WP10-D1: a member dispatch reads HER brain + HER store, locks/resources/lane-reads the suffixed key, and defaults the workdir to HER brain dir — operator files byte-identical', async () => {
    const OP_KEY = '0_5';
    const opBrainBefore = stampFirstLine(COVERS_STALE);
    await seedLaneBrain(dir, OP_KEY, opBrainBefore);
    await seedLaneStore(dir, OP_KEY, [{ id: 't-1', updatedAt: QUIET_TURN }]);
    await seedLaneBrain(dir, MEMBER_KEY, stampFirstLine('2026-11-02T00:00:00.000Z'));
    await seedLaneStore(dir, MEMBER_KEY, [{ id: 't-1', updatedAt: QUIET_TURN }]);
    const opLaneBefore = await readFile(join(dir, 'voice-inbox', 'lane-threads', `${OP_KEY}.json`), 'utf8');

    const h = makeDispatchHarness();
    const out = await dispatchBrainTurn(dispatchInput(MEMBER_KEY), h.deps);

    assert.equal(out.ok, true, 'the member dispatch actually ran (the identity proof is not vacuous)');
    assert.equal(h.locks.length, 1);
    assert.equal(h.locks[0].resource, `thread-brain-turn:${MEMBER_KEY}`, 'the D5 lock flows the suffixed key opaquely');
    assert.equal(h.calls[0].options.resource, `pwa-brain-${MEMBER_KEY}`, 'the worker slot resource flows the suffixed key opaquely');
    assert.equal(
      h.calls[0].options.cwd,
      join(dir, 'topic-brains', MEMBER_KEY),
      'the default workdir is HER brain dir — the consolidation turn runs (and writes) inside her dir',
    );
    assert.equal(out.coversBeforeMs, Date.parse('2026-11-02T00:00:00.000Z'), 'the covers stamp was read from HER BRAIN.md');
    // Operator surfaces byte-identical across the member dispatch.
    assert.equal(await readBrainRaw(dir, OP_KEY), opBrainBefore);
    assert.equal(
      await readFile(join(dir, 'voice-inbox', 'lane-threads', `${OP_KEY}.json`), 'utf8'),
      opLaneBefore,
      'the member dispatch never touched the operator lane store',
    );
  });

  it('account-isolation re-anchor (W3 ruling 2026-11-26 01:35): WP10-D2 — a member key stamps PA_WORKER_TENANT_ROLE=member + PA_VOICE_INBOX_TENANT + the two WP-4 reach dirs on every hop env, hermetic to the dispatching shell', async () => {
    await seedLaneBrain(dir, MEMBER_KEY, stampFirstLine(COVERS_STALE));
    await seedLaneStore(dir, MEMBER_KEY, [{ id: 't-1', updatedAt: QUIET_TURN }]);
    const h = makeDispatchHarness();

    // Deterministic env: every PERSONAL_ENV_KEYS member present in the
    // dispatching shell's ambient env is cleared for this case, so the
    // deepEqual below pins the map exactly and does not flip with the host
    // shell (the observed `GROQ_API_KEY: ''` blank is P3's memberEnvBlanks
    // behavior, not a leak — it simply must not make this pin
    // environment-conditional). getEnv computes the blanks lazily, so the
    // scrub stays active through both the dispatch and the getEnv calls.
    // No secret value is ever read into the test — only the key names.
    const savedEnv: Record<string, string | undefined> = {};
    const scrubbed: string[] = [];
    for (const key of PERSONAL_ENV_KEYS) {
      if (process.env[key] !== undefined) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
        scrubbed.push(key);
      }
    }
    try {
      await dispatchBrainTurn(dispatchInput(MEMBER_KEY), h.deps);

      const expected = (name: string) => ({
        PA_WORKER_CLI: name,
        PA_WORKER_TENANT_ROLE: 'member',
        PA_VOICE_INBOX_TENANT: `t-${TENANT}`,
        PA_MEMBER_SPACE_DIR: join(dir, 'spaces', 'members', `t-${TENANT}`),
        PA_COMMON_SPACE_DIR: join(dir, 'spaces', 'common'),
      });
      for (const name of ['agy', 'claude', 'zclaude', 'codex']) {
        const env = h.calls[0].options.getEnv?.({ name } as any);
        assert.deepEqual(
          env,
          expected(name),
          `hop ${name} carries the member stamps + the WP-4 reach dirs (tenant id keeps its t- prefix, A-D13 shape)`,
        );
      }
    } finally {
      for (const key of scrubbed) process.env[key] = savedEnv[key];
    }
  });

  it('WP10-D3 control: an OPERATOR key keeps getEnv exactly { PA_WORKER_CLI } — the byte-identical floor', async () => {
    await seedLaneBrain(dir, '0_9', stampFirstLine(COVERS_STALE));
    await seedLaneStore(dir, '0_9', [{ id: 't-1', updatedAt: QUIET_TURN }]);
    const h = makeDispatchHarness();

    await dispatchBrainTurn(dispatchInput('0_9'), h.deps);

    for (const name of ['agy', 'claude', 'zclaude', 'codex']) {
      assert.deepEqual(
        h.calls[0].options.getEnv?.({ name } as any),
        { PA_WORKER_CLI: name },
        `operator hop ${name} carries no tenant stamps`,
      );
    }
  });

  it('WP10-D4: genuinely foreign shapes still refuse (frozen-key) — plain telegram, SUFFIXED telegram, garbage', async () => {
    for (const key of ['-1000000000000_1040', `-1000000000000_1040.t-${TENANT}`, 'not-a-key', 'operator_5']) {
      const h = makeDispatchHarness();

      const out = await dispatchBrainTurn(dispatchInput(key), h.deps);

      assert.equal(out.mode, 'skipped', `${key} must skip`);
      assert.equal(out.reason, 'frozen-key', `${key} must refuse as frozen`);
      assert.equal(h.calls.length, 0, `${key} never dispatched`);
      assert.equal(h.locks.length, 0, `${key} never locked`);
    }
  });
});

// ---------------------------------------------------------------------------
// Describe 3: §3.4 seeded-operator-session proof (close-resume /
// conversation-continuation) — a member continuation never references an
// operator session id
// ---------------------------------------------------------------------------

const OP_CONT_KEY = '0_0';
const MEMBER_CONT_KEY = `0_0.t-${TENANT}`;
const CONT_WORKDIR = join(tmpdir(), 'wp10-tenant-walk-wd');

const vi = (i: number): string => `vi-${String(i).padStart(12, '0')}`;

function contSession(id: string): NonNullable<ThreadRecord['session']> {
  return { session_id: id, worker: 'claude', started_at: new Date().toISOString() };
}

async function seedContinuation(key: string, over: {
  voiceTaskIds: string[];
  conversationId: string;
  sessionId: string;
  status?: string;
}): Promise<ThreadRecord> {
  const created = await createThread(key, {
    title: 'turn',
    goal: 'the ask',
    workdir: CONT_WORKDIR,
    voiceTaskIds: over.voiceTaskIds,
    conversationId: over.conversationId,
  });
  if (!created.ok) throw new Error(`seed createThread failed on ${key}: ${created.reason}`);
  await updateThread(key, created.thread.id, {
    status: over.status ?? 'done',
    session: contSession(over.sessionId),
  } as Partial<ThreadRecord>);
  const got = await getThread(key, created.thread.id);
  assert.ok(got, `the seeded record must read back on ${key}`);
  return got;
}

describe('thread-brain tenant walk — seeded operator session is unreachable from a member continuation (WP-10, §3.4)', () => {
  let home: string;
  let storeDir: string;
  let sessionHome: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'wp10-tenant-home-'));
    storeDir = mkdtempSync(join(tmpdir(), 'wp10-tenant-store-'));
    sessionHome = mkdtempSync(join(tmpdir(), 'wp10-tenant-sess-'));
    process.env.PA_HOME = home;
    _setStoreDirForTest(storeDir);
    _clearThreadsForTest();
    configureThreadStore({
      channel: 'pwa',
      rootDir: () => storeDir,
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 5,
      emitTopicEvents: false,
    });
    _setSessionHomeDirForTest(sessionHome);
    mkdirSync(join(sessionHome, '.claude', 'projects', cwdToClaudeProjectDir(CONT_WORKDIR)), { recursive: true });
    // Both captured sessions have live transcripts (the 24 h TTL + transcript
    // existence gate must pass for whichever session the continuation finds).
    const projDir = join(sessionHome, '.claude', 'projects', cwdToClaudeProjectDir(CONT_WORKDIR));
    writeFileSync(join(projDir, 'sess-operator.jsonl'), '{}\n', 'utf8');
    writeFileSync(join(projDir, 'sess-member.jsonl'), '{}\n', 'utf8');
    mkdirSync(CONT_WORKDIR, { recursive: true });
  });

  afterEach(async () => {
    await flushLog();
    _setLaneLedgerReaderForTest(undefined);
    _setSessionHomeDirForTest(undefined);
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    for (const d of [home, storeDir, sessionHome]) rmSync(d, { recursive: true, force: true });
  });

  it('WP10-S1: a member continuation on 0_0.t-<id> wakes HER record in HER store — the operator record (seeded as a would-be incumbent holding HER sibling id) is never referenced', async () => {
    const herA = vi(1);
    const herB = vi(2);
    // The TRAP in the OPERATOR store: a record carrying HER sibling task id
    // and the OPERATOR captured session. A continuation that consulted
    // 0_0.json for the member key would pick this record as the incumbent
    // (sibling id matches) and resume sess-operator — the leak this wave
    // fences. Her OWN record lives in HER suffixed store only.
    const opTrap = await seedContinuation(OP_CONT_KEY, {
      voiceTaskIds: [herA],
      conversationId: herA,
      sessionId: 'sess-operator',
    });
    const hers = await seedContinuation(MEMBER_CONT_KEY, {
      voiceTaskIds: [herA],
      conversationId: herA,
      sessionId: 'sess-member',
    });

    _setLaneLedgerReaderForTest((ids) => ({
      conversationId: herA,
      taskIds: [herA, ...ids.filter((i) => i !== herA)],
      openTaskIds: new Set([...ids, herA]),
    }));

    const got = await continueLaneConversation({
      key: MEMBER_CONT_KEY,
      taskIds: [herB],
      text: 'her follow-up',
      chainHead: 'claude',
      workdir: CONT_WORKDIR,
    });

    assert.deepEqual(got, { ok: true, threadId: hers.id, mode: 'wake', threadN: hers.n }, 'the wake landed on HER record');
    const afterHer = await getThread(MEMBER_CONT_KEY, hers.id);
    assert.ok(afterHer);
    assert.equal(afterHer.status, 'queued', 'her record parked queued');
    assert.deepEqual(afterHer.pendingInput, ['her follow-up']);
    assert.equal(afterHer.session?.session_id, 'sess-member', 'the member continuation references HER session id, never the operator\'s');

    const afterOp = await getThread(OP_CONT_KEY, opTrap.id);
    assert.ok(afterOp);
    assert.equal(afterOp.status, 'done', 'the operator record was never woken');
    assert.deepEqual(afterOp.pendingInput, [], 'no input was queued onto the operator record');
    assert.equal(afterOp.session?.session_id, 'sess-operator', 'the operator session id was never consumed or overwritten');
    assert.deepEqual(afterOp.voiceTaskIds, [herA], 'the operator record is byte-identical in its carried ids');
    assert.equal((await listThreads(OP_CONT_KEY)).length, 1, 'no second record was minted in the operator store');
    assert.equal((await listThreads(MEMBER_CONT_KEY)).length, 1, 'no second record was minted in her store');
  });

  it('WP10-S2 control: an OPERATOR continuation on 0_0 wakes the operator record — the member store never leaks INTO the operator lane either', async () => {
    const opA = vi(3);
    const opB = vi(4);
    const op = await seedContinuation(OP_CONT_KEY, {
      voiceTaskIds: [opA],
      conversationId: opA,
      sessionId: 'sess-operator',
    });
    // Her record carries the OPERATOR sibling id in HER store — the reverse
    // trap: an operator continuation that consulted her store would wake IT.
    const hers = await seedContinuation(MEMBER_CONT_KEY, {
      voiceTaskIds: [opA],
      conversationId: opA,
      sessionId: 'sess-member',
    });

    _setLaneLedgerReaderForTest((ids) => ({
      conversationId: opA,
      taskIds: [opA, ...ids.filter((i) => i !== opA)],
      openTaskIds: new Set([...ids, opA]),
    }));

    const got = await continueLaneConversation({
      key: OP_CONT_KEY,
      taskIds: [opB],
      text: 'operator follow-up',
      chainHead: 'claude',
      workdir: CONT_WORKDIR,
    });

    assert.deepEqual(got, { ok: true, threadId: op.id, mode: 'wake', threadN: op.n }, 'the wake landed on the operator record');
    const afterOp = await getThread(OP_CONT_KEY, op.id);
    assert.ok(afterOp);
    assert.equal(afterOp.status, 'queued');
    assert.deepEqual(afterOp.pendingInput, ['operator follow-up']);
    assert.equal(afterOp.session?.session_id, 'sess-operator');

    const afterHer = await getThread(MEMBER_CONT_KEY, hers.id);
    assert.ok(afterHer);
    assert.equal(afterHer.status, 'done', 'her record was never woken by an operator continuation');
    assert.deepEqual(afterHer.pendingInput, []);
    assert.equal(afterHer.session?.session_id, 'sess-member', 'her session id untouched');
  });
});
