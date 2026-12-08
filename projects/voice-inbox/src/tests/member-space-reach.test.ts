/**
 * Account-isolation wave W4, WP-5 (2026-11-26) — the reach stamp + member
 * kb_note seam, RED FIRST (the red output is recorded in
 * phase2/reports/WP-5-REPORT.md before the seam landed).
 *
 * SPEC §3.2 (reach stamp): a member dispatch gains exactly two env keys,
 * from `memberReachEnv(tenantId)` — PA_MEMBER_SPACE_DIR / PA_COMMON_SPACE_DIR
 * — worker-facing pointers only (the guard never reads them for allow
 * decisions, C2). An operator dispatch gains NOTHING (byte-identity). A
 * member dispatch whose reach is unavailable (the seam absent, a malformed
 * tenant id, an uncreatable dir) does NOT dispatch — the same refusal path
 * as the absent member rules (C18).
 * SPEC §3.6 / E9 (the WP-4 writer's vi half): a member lane's kb_note lands
 * in HER space via `appendMemberKbNote` — never the operator's
 * PA_KB_SOURCES_PATH file. The P4 gate narrows to `run_skill`, which stays
 * refused with the plain member notice; the member writer seam absent is a
 * fail-closed refusal (the plain action-unavailable notice).
 *
 * Harness: the member-tenant-isolation pattern (temp PA_HOME, REAL pa/dist
 * lane-engine modules + real thread store, fake worker capturing prompt and
 * the REAL getEnv bag) with HAND-BUILT route entries (tenant_id stamped per
 * the writer-sweep contract) so the seam cases stay independent of the
 * route_task.py producer leg. The REAL knowledge-spaces + kb-note functions
 * ride the surface exactly as loadEnginePa whitelists them. Every run is
 * against a temp PA_HOME; tenant ids are FICTIONAL. Never touches ~/.pa.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  enqueueRouteRecord,
  _setPwaThreadAdapterLiveTrackedForTest,
  type PwaThreadDeps,
} from '../pwa-thread-adapter.js';
import {
  _setLaneLedgerSyncMarkFailedForTest,
  _setLaneLedgerSyncResumableForTest,
  _setLaneLedgerSyncSelectForTest,
} from '../lane-ledger-sync.js';
import {
  __resetTenantRoleCacheForTests,
  createTask,
  openLedger,
  upsertTenant,
} from '../ledger.js';
import {
  MEMBER_LANE_REFUSAL_NOTICE,
  prepareLaneDispatch,
  runPwaMetaActions,
  type ExecutorRouteEntry,
  type LaneDispatch,
  type LaneExecutorDeps,
  type LaneExecutorPa,
} from '../lane-executor.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const laneKey = await import('../../../../pa/dist/src/lib/lane-engine/lane-key.js');
const rulesMod = await import('../../../../pa/dist/src/lib/pwa-worker-rules.js');
const knowledgeSpaces = await import('../../../../pa/dist/src/lib/knowledge-spaces.js');
const kbNoteMod = await import('../../../../pa/dist/src/lib/kb-note.js');

/** The repo root: tests live at dist/tests (two levels below the package
 *  root), so walk four levels up from the module dir. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

const OPERATOR_TENANT = 't-1000000000';
const MEMBER_TENANT = 't-1700000000001';
const INBOX = '0_0';
const MEMBER_STORE_KEY = `${INBOX}.${MEMBER_TENANT}`;
const MEMBER_REQUEST = 'add milk to my shopping list reminders';
const OPERATOR_REQUEST = 'summarize my running plan choice for this week';
const KB_NOTE_DOMAIN = 'health';
const KB_NOTE_TEXT = 'a personal note';

let DIR = '';
let paHomeDir = '';
let viDir = '';
let laneThreadsDir = '';
let prevPaHome: string | undefined;

interface LogLine { level: 'info' | 'warn' | 'error'; msg: string; ctx?: Record<string, unknown> }
let logs: LogLine[] = [];

/** The captured worker dispatch: prompt + the failover options (env read
 *  through the REAL getEnv bag for a fake hop worker). */
interface Captured {
  prompt: string;
  resource?: unknown;
  env: Record<string, string | undefined>;
}
let captured: Captured[] = [];

function freshDir(): void {
  DIR = mkdtempSync(join(tmpdir(), 'member-space-reach-'));
  paHomeDir = join(DIR, 'pa-home');
  viDir = join(paHomeDir, 'voice-inbox');
  laneThreadsDir = join(DIR, 'lane-threads');
  mkdirSync(viDir, { recursive: true });
  mkdirSync(paHomeDir, { recursive: true });
  mkdirSync(laneThreadsDir, { recursive: true });
  logs = [];
  captured = [];
}

interface SeedIds { memberTask: string; operatorTask: string }

/** The tenants (roles seeded explicitly — the lane-key derivation branches on
 *  the role) and one live task per tenant, so every route entry carries a real
 *  task id the engine can stamp. */
function seed(): SeedIds {
  const db = openLedger(join(viDir, 'ledger.sqlite'));
  try {
    upsertTenant(db, { telegramUserId: 1000000000, telegramChatId: 1000000000, displayName: 'Operator' });
    upsertTenant(db, { telegramUserId: 1700000000001, telegramChatId: 1700000000001, displayName: 'Asha' });
    db.prepare(`UPDATE tenants SET role = 'operator' WHERE tenant_id = ?`).run(OPERATOR_TENANT);
    db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(MEMBER_TENANT);
    const member = createTask(db, MEMBER_TENANT, { source: 'text', requestText: MEMBER_REQUEST });
    const operator = createTask(db, OPERATOR_TENANT, { source: 'text', requestText: OPERATOR_REQUEST });
    return { memberTask: member.task_id, operatorTask: operator.task_id };
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

/** A hand-built route entry — the writer-sweep contract's line shape with the
 *  tenant_id stamped (the same fields enqueueRouteRecord consumes: chat/thread
 *  compose the routing key, task_id becomes the lane's task ids, tenant_id
 *  resolves the partition). */
function entryFor(taskId: string, tenantId: string, text: string): ExecutorRouteEntry {
  return { chat_id: 0, thread_id: 0, task_id: taskId, text, tenant_id: tenantId, ts: new Date().toISOString() };
}

/** The thread deps the E2E drives: the REAL pa modules (store, engine,
 *  pwaLanes, lane-key helpers, member rules, knowledge-spaces, kb-note) with a
 *  fake failover worker — the same seams loadEnginePa whitelists.
 *  `reach: false` omits the reach seam (the refusal harness's red-first arm). */
function makeThreadDeps(opts: { reach?: boolean } = {}): PwaThreadDeps {
  const runWithFailover: LaneExecutorPa['runWithFailover'] = async (prompt, options) => {
    const o = options as Record<string, unknown>;
    const getEnv = o.getEnv as ((w: { name: string }) => Record<string, string>) | undefined;
    const env = getEnv ? getEnv({ name: 'claude' }) : {};
    captured.push({ prompt, resource: o.resource, env });
    return { result: { output: 'PA_REPLY ok' }, worker: 'claude' };
  };
  const paSurface = {
    runWithFailover,
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set<string>(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [{ key: INBOX, name: 'Inbox', description: 'the inbox lane' }],
    extractVoiceInboxTaskIds: () => [],
    PWA_WORKER_RULES: rulesMod.PWA_WORKER_RULES,
    standingRulesSection: () => '',
    // WP-2/WP-4/WP-5's committed pa exports, injected exactly as loadEnginePa
    // whitelists them (the cast is the red-first recipe — the seam fields
    // exist on the surface the suite drives, not yet on the interface).
    ...({
      PWA_WORKER_RULES_MEMBER: rulesMod.PWA_WORKER_RULES_MEMBER,
      laneStoreKeyFor: laneKey.laneStoreKeyFor,
      routingKeyOfStoreKey: laneKey.routingKeyOfStoreKey,
      isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey,
      ...(opts.reach !== false
        ? {
            memberReachEnv: knowledgeSpaces.memberReachEnv,
            appendMemberKbNote: kbNoteMod.appendMemberKbNote,
          }
        : {}),
    } as Partial<LaneExecutorPa>),
  } as unknown as LaneExecutorPa;
  const laneDeps: LaneExecutorDeps = {
    pa: paSurface,
    voiceInboxDir: viDir,
    paHomeDir,
    repoRoot: REPO,
    inboxTopic: INBOX,
    logFn: (level, msg, ctx) => { logs.push({ level, msg, ctx }); },
  };
  return { laneDeps, store, engine, pwaLanes, log: laneDeps.logFn ?? (() => {}) };
}

const jobFor = (key: string): LaneDispatch => ({ key, th: 1, resource: `pwa-${key}-th1`, task_ids: [], text: 't', q_id: 'q', started_at: new Date().toISOString() });

beforeEach(() => {
  freshDir();
  prevPaHome = process.env.PA_HOME;
  process.env.PA_HOME = paHomeDir;
  store.configureThreadStore({
    channel: 'pwa',
    rootDir: () => laneThreadsDir,
    maxGoalChars: 1_000_000,
    maxVoiceTaskIds: 200,
    emitTopicEvents: false,
  });
  __resetTenantRoleCacheForTests();
  // The settle arm's ledger seams stay OFF the real ledger (the harness
  // pattern from member-tenant-isolation.test.ts).
  _setLaneLedgerSyncSelectForTest(() => []);
  _setLaneLedgerSyncMarkFailedForTest(() => 0);
  _setLaneLedgerSyncResumableForTest(() => []);
  _setPwaThreadAdapterLiveTrackedForTest(async () => new Set<string>());
});

afterEach(async () => {
  await engine._waitForThreadExecutionsForTest();
  if (prevPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = prevPaHome;
  __resetTenantRoleCacheForTests();
  _setLaneLedgerSyncSelectForTest(undefined);
  _setLaneLedgerSyncMarkFailedForTest(undefined);
  _setLaneLedgerSyncResumableForTest(undefined);
  _setPwaThreadAdapterLiveTrackedForTest(undefined);
  store._resetThreadStoreConfigForTest();
  store._clearThreadsForTest();
  rmSync(DIR, { recursive: true, force: true });
});

describe('member space reach — the WP-5 dispatch-seam reach stamp (SPEC §3.2)', () => {
  it('MEMBER: the dispatch env carries EXACTLY the two space keys with temp-home values, and her member dir exists after the dispatch', async () => {
    const ids = seed();
    await enqueueRouteRecord(entryFor(ids.memberTask, MEMBER_TENANT, MEMBER_REQUEST), makeThreadDeps());
    await engine._waitForThreadExecutionsForTest();

    assert.equal(captured.length, 1, `exactly one dispatch (got ${captured.length})`);
    const env = captured[0].env;
    assert.equal(env.PA_MEMBER_SPACE_DIR, join(paHomeDir, 'spaces', 'members', MEMBER_TENANT),
      'the reach stamp names HER member space dir (temp-home value)');
    assert.equal(env.PA_COMMON_SPACE_DIR, join(paHomeDir, 'spaces', 'common'),
      'the reach stamp names the common space dir (temp-home value)');
    assert.ok(existsSync(join(paHomeDir, 'spaces', 'members', MEMBER_TENANT)),
      'memberReachEnv mkdirs her member dir (recursive)');
    assert.ok(!existsSync(join(paHomeDir, 'spaces', 'common')),
      'the common dir is never created by the reach seam (the publisher owns it)');
    // EXACTLY two space keys — the stamp is additive to the member block and
    // mints no third key.
    assert.deepEqual(
      Object.keys(env).filter((k) => k.includes('SPACE')).sort(),
      ['PA_COMMON_SPACE_DIR', 'PA_MEMBER_SPACE_DIR'],
      'exactly two SPACE env keys ride a member dispatch',
    );
    // The landed member stamps still ride (the reach stamp replaces nothing).
    assert.equal(env.PA_VOICE_INBOX_TENANT, MEMBER_TENANT, 'PA_VOICE_INBOX_TENANT still stamped');
    assert.equal(env.PA_WORKER_TENANT_ROLE, 'member', 'PA_WORKER_TENANT_ROLE still stamped');
    assert.equal(env.PA_VOICE_INBOX_TASK_IDS, ids.memberTask, 'PA_VOICE_INBOX_TASK_IDS still stamped');
    assert.ok(captured[0].prompt.includes(MEMBER_REQUEST), 'her request text rides the prompt');
  });

  it('OPERATOR: the operator env carries NEITHER reach key (byte-identity — the operator gains nothing)', async () => {
    const ids = seed();
    await enqueueRouteRecord(entryFor(ids.operatorTask, OPERATOR_TENANT, OPERATOR_REQUEST), makeThreadDeps());
    await engine._waitForThreadExecutionsForTest();

    assert.equal(captured.length, 1, `exactly one dispatch (got ${captured.length})`);
    const env = captured[0].env;
    assert.equal(env.PA_MEMBER_SPACE_DIR, undefined, 'no member space key on an operator dispatch');
    assert.equal(env.PA_COMMON_SPACE_DIR, undefined, 'no common space key on an operator dispatch');
    assert.equal(env.PA_VOICE_INBOX_TENANT, undefined, 'no tenant stamp (byte-identity)');
    assert.equal(env.PA_WORKER_TENANT_ROLE, undefined, 'no role stamp (byte-identity)');
    assert.ok(!existsSync(join(paHomeDir, 'spaces')), 'no spaces tree is ever created on an operator dispatch');
    assert.ok(captured[0].prompt.includes(OPERATOR_REQUEST), 'the operator request rides the prompt');
  });

  it('a member dispatch with the reach seam ABSENT is refused — the exact refusal message, zero spawns, zero queue writes', async () => {
    const ids = seed();
    const queuePath = join(viDir, 'route-queue-pwa.jsonl');
    // C18 at the seam: the same refusal path as the absent member rules, with
    // the reach message. Direct at prepareLaneDispatch (the harness pattern
    // from member-tenant-isolation's fail-closed case).
    const direct = makeThreadDeps({ reach: false });
    await assert.rejects(
      () => prepareLaneDispatch(jobFor(MEMBER_STORE_KEY), direct.laneDeps, () => {}),
      /member lane refused: the member space is not available/,
      'the reach refusal surfaces the exact message at the seam',
    );
    // And through the REAL engine: the executor's prepare-time catch re-throws
    // and its fire-and-forget wrapper leaves the rejection unhandled by design
    // (`void exec.finally` — the pre-existing prepare-throw behavior), so the
    // refusal surfaces on the process's unhandledRejection channel. For this
    // window we detach the process-level listeners (the test runner's
    // included) and consume rejections ourselves, then restore them — the
    // runner must not flag the refusal the contract DEMANDS. The contract
    // (C18): nothing dispatches, nothing is written.
    const savedListeners = process.listeners('unhandledRejection');
    const rejections: unknown[] = [];
    const onRej = (err: unknown): void => { rejections.push(err); };
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', onRej);
    const before = existsSync(queuePath) ? readFileSync(queuePath, 'utf8') : '';
    try {
      await enqueueRouteRecord(entryFor(ids.memberTask, MEMBER_TENANT, MEMBER_REQUEST), makeThreadDeps({ reach: false }));
      await engine._waitForThreadExecutionsForTest();
      await new Promise((r) => setTimeout(r, 100)); // let the rejection land
    } finally {
      process.off('unhandledRejection', onRej);
      for (const l of savedListeners) process.on('unhandledRejection', l);
    }
    assert.equal(captured.length, 0, `zero worker spawns (got ${captured.length})`);
    assert.equal(existsSync(queuePath) ? readFileSync(queuePath, 'utf8') : '', before, 'zero queue writes');
    assert.ok(
      rejections.some((e) => (e as Error).message === 'member lane refused: the member space is not available'),
      `the throw surfaces with the exact refusal message (got: ${JSON.stringify(rejections.map((e) => (e as Error).message))})`,
    );
    assert.ok(!existsSync(join(paHomeDir, 'spaces')), 'no spaces tree is created for a refused dispatch');
  });
});

describe('member kb_note — the WP-5 member-writer branch (SPEC §3.6, E9)', () => {
  /** The meta deps for a kb_note envelope: the REAL pa writers (operator
   *  appendKbNote + member appendMemberKbNote, both from pa/dist) so a note
   *  routed to the WRONG space flips a filesystem canary, not just a recorder. */
  function kbDeps(
    kbCalls: string[],
    opts: { withMemberWriter?: boolean; memberWrites?: Promise<boolean>[] } = {},
  ): LaneExecutorDeps {
    const pa = {
      parsePaMeta: (out: string) => ({ cleaned: out, meta: { actions: [
        { type: 'kb_note', domain: KB_NOTE_DOMAIN, note: KB_NOTE_TEXT },
      ] } }),
      PA_META_PROTECTED_SKILLS: new Set<string>(),
      // The REAL operator writer: if a member note ever routed to the operator
      // path, PA_KB_SOURCES_PATH's bytes change and the canary assert fails.
      appendKbNote: async (d: string, n: string) => { kbCalls.push(`${d}:${n}`); return kbNoteMod.appendKbNote(d, n); },
      // The REAL member writer; its promise is recorded so the case can assert
      // exactly one write ran and what it reported (Sources.md also exists as
      // a bare skeleton before the note is in it, so existence proves nothing).
      ...(opts.withMemberWriter !== false
        ? {
            appendMemberKbNote: (t: string, d: string, n: string) => {
              const write = kbNoteMod.appendMemberKbNote(t, d, n);
              opts.memberWrites?.push(write);
              return write;
            },
          }
        : {}),
      isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey,
      routingKeyOfStoreKey: laneKey.routingKeyOfStoreKey,
    } as unknown as LaneExecutorPa;
    return { pa, paHomeDir, repoRoot: REPO } as LaneExecutorDeps;
  }

  it('MEMBER: a kb_note lands in HER space and never in the operator Sources.md (E9)', async () => {
    seed();
    const opSources = join(DIR, 'operator-Sources.md');
    writeFileSync(opSources, 'OPERATOR-KB-CANARY: untouched bytes', 'utf8');
    const prevKb = process.env.PA_KB_SOURCES_PATH;
    process.env.PA_KB_SOURCES_PATH = opSources;
    try {
      const kbCalls: string[] = [];
      const memberWrites: Promise<boolean>[] = [];
      const notices = await runPwaMetaActions(jobFor(MEMBER_STORE_KEY), 'reply', kbDeps(kbCalls, { memberWrites }), (l, m, c) => { logs.push({ level: l, msg: m, ctx: c }); });
      const herSources = join(paHomeDir, 'spaces', 'members', MEMBER_TENANT, 'Sources.md');
      assert.deepEqual(await Promise.all(memberWrites), [true], 'exactly one member write, and it succeeded');
      assert.ok(existsSync(herSources), 'her Sources.md was written');
      const hers = readFileSync(herSources, 'utf8');
      assert.ok(hers.includes(KB_NOTE_TEXT), 'the note landed in her own space');
      assert.ok(hers.includes(`## ${KB_NOTE_DOMAIN}`), 'the same domain-section shape the operator path writes');
      assert.equal(readFileSync(opSources, 'utf8'), 'OPERATOR-KB-CANARY: untouched bytes',
        'the operator Sources.md bytes are unchanged (E9: never the operator file)');
      assert.deepEqual(kbCalls, [], 'the operator appendKbNote seam is never called on a member lane');
      assert.deepEqual(notices, [], 'a landed note is silent — no refusal notice');
    } finally {
      if (prevKb === undefined) delete process.env.PA_KB_SOURCES_PATH;
      else process.env.PA_KB_SOURCES_PATH = prevKb;
    }
  });

  it('MEMBER fail-closed: the member-writer seam ABSENT refuses the note with the plain action notice — never the operator file', async () => {
    seed();
    const opSources = join(DIR, 'operator-Sources.md');
    writeFileSync(opSources, 'OPERATOR-KB-CANARY: untouched bytes', 'utf8');
    const prevKb = process.env.PA_KB_SOURCES_PATH;
    process.env.PA_KB_SOURCES_PATH = opSources;
    try {
      const kbCalls: string[] = [];
      const notices = await runPwaMetaActions(jobFor(MEMBER_STORE_KEY), 'reply', kbDeps(kbCalls, { withMemberWriter: false }), (l, m, c) => { logs.push({ level: l, msg: m, ctx: c }); });
      assert.deepEqual(notices, ["_(action 'kb_note' is not available on this lane)_"],
        'the fail-closed refusal is the plain action-unavailable notice');
      assert.equal(existsSync(join(paHomeDir, 'spaces', 'members', MEMBER_TENANT, 'Sources.md')), false,
        'nothing landed in her space either (the writer is absent)');
      assert.equal(readFileSync(opSources, 'utf8'), 'OPERATOR-KB-CANARY: untouched bytes',
        'the operator Sources.md bytes are unchanged (fail-closed)');
      assert.deepEqual(kbCalls, [], 'the operator writer is never called on a member lane');
    } finally {
      if (prevKb === undefined) delete process.env.PA_KB_SOURCES_PATH;
      else process.env.PA_KB_SOURCES_PATH = prevKb;
    }
  });
});

describe('kb_note durability — the actions step owns the write outcome', () => {
  const FAILED_NOTICE = '_(The note could not be saved.)_';
  type Writer = (...args: string[]) => Promise<boolean>;
  type Lane = 'member' | 'operator';
  let opSources = '';
  let prevKb: string | undefined;
  beforeEach(() => {
    seed();
    opSources = join(DIR, 'operator-Sources.md');
    prevKb = process.env.PA_KB_SOURCES_PATH;
    process.env.PA_KB_SOURCES_PATH = opSources;
  });
  afterEach(() => {
    if (prevKb === undefined) delete process.env.PA_KB_SOURCES_PATH;
    else process.env.PA_KB_SOURCES_PATH = prevKb;
  });

  const sourcesOf = (lane: Lane): string => lane === 'member'
    ? join(paHomeDir, 'spaces', 'members', MEMBER_TENANT, 'Sources.md')
    : opSources;

  /** The REAL pa writers behind a delay, so a caller that does not await the
   *  write is caught every time rather than only on a loaded machine. */
  const slowReal: Record<Lane, Writer> = {
    member: async (t, d, n) => { await new Promise((r) => setTimeout(r, 200)); return kbNoteMod.appendMemberKbNote(t, d, n); },
    operator: async (d, n) => { await new Promise((r) => setTimeout(r, 200)); return kbNoteMod.appendKbNote(d, n); },
  };

  async function run(lane: Lane, writer: Writer, extra: Partial<LaneExecutorDeps> = {}) {
    const seen: Array<{ level: string; msg: string; ctx?: unknown }> = [];
    const pa = {
      parsePaMeta: (out: string) => ({ cleaned: out, meta: { actions: [
        { type: 'kb_note', domain: KB_NOTE_DOMAIN, note: KB_NOTE_TEXT },
      ] } }),
      PA_META_PROTECTED_SKILLS: new Set<string>(),
      appendKbNote: writer,
      appendMemberKbNote: writer,
      kbSourcesPath: kbNoteMod.kbSourcesPath,
      isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey,
      routingKeyOfStoreKey: laneKey.routingKeyOfStoreKey,
    } as unknown as LaneExecutorPa;
    const notices = await runPwaMetaActions(
      jobFor(lane === 'member' ? MEMBER_STORE_KEY : INBOX), 'reply',
      { pa, paHomeDir, repoRoot: REPO, ...extra } as LaneExecutorDeps,
      (level, msg, ctx) => { seen.push({ level, msg, ctx }); },
    );
    return { notices, seen };
  }

  function assertFailureSurfaced(lane: Lane, out: Awaited<ReturnType<typeof run>>): void {
    assert.deepEqual(out.notices, [FAILED_NOTICE], 'one plain could-not-save notice');
    const warns = out.seen.filter((l) => l.level === 'warn' && /kb_note not saved/.test(l.msg));
    assert.equal(warns.length, 1, `one warn line (got ${JSON.stringify(out.seen)})`);
    const ctx = warns[0].ctx as { action?: string; key?: string; resource?: string };
    const key = lane === 'member' ? MEMBER_STORE_KEY : INBOX;
    assert.deepEqual([ctx.action, ctx.key, ctx.resource], ['kb_note', key, `pwa-${key}-th1`]);
    assert.ok(!JSON.stringify(out.seen).includes(KB_NOTE_TEXT), 'the note text never reaches the log');
    const turnLog = readFileSync(join(paHomeDir, 'topic-brains', key, 'turns.log'), 'utf8');
    assert.ok(turnLog.includes(FAILED_NOTICE), 'the notice is in the turn log');
  }

  for (const lane of ['member', 'operator'] as const) {
    it(`${lane}: the note is on disk the moment the actions step resolves`, async () => {
      const { notices } = await run(lane, slowReal[lane]);
      // No polling and no awaiting of the writer: read straight away.
      const text = existsSync(sourcesOf(lane)) ? readFileSync(sourcesOf(lane), 'utf8') : '';
      assert.ok(text.includes(KB_NOTE_TEXT), 'the note is saved before runPwaMetaActions resolves');
      assert.deepEqual(notices, [], 'a landed note is silent');
    });

    it(`${lane}: a real write that cannot land (Sources.md is a directory) warns and notifies`, async () => {
      mkdirSync(sourcesOf(lane), { recursive: true });
      assertFailureSurfaced(lane, await run(lane, slowReal[lane]));
    });

    it(`${lane}: a writer returning false warns and notifies`, async () => {
      assertFailureSurfaced(lane, await run(lane, async () => false));
    });

    it(`${lane}: a writer that rejects warns and notifies without throwing`, async () => {
      assertFailureSurfaced(lane, await run(lane, async () => { throw new Error(`disk refused ${KB_NOTE_TEXT}`); }));
    });

    it(`${lane}: a hung writer is abandoned at the bound, with the same warn and notice`, async () => {
      let release: (v: boolean) => void = () => {};
      const hung = new Promise<boolean>((r) => { release = r; });
      // The guard keeps an unbounded wait a plain red instead of a stalled file.
      const guard = setTimeout(() => release(true), 2_000);
      try {
        assertFailureSurfaced(lane, await run(lane, () => hung, { kbNoteTimeoutMs: 50 }));
      } finally {
        clearTimeout(guard);
        release(true);
      }
    });
  }

  /** One reply carrying one kb_note per writer, called in order. */
  async function runNotes(lane: Lane, writers: Writer[], budgetMs?: number) {
    let next = 0;
    const seen: Array<{ level: string; msg: string }> = [];
    const key = lane === 'member' ? MEMBER_STORE_KEY : INBOX;
    const writer: Writer = (...args) => writers[next++](...args);
    const pa = {
      parsePaMeta: (out: string) => ({ cleaned: out, meta: { actions: writers.map(() => (
        { type: 'kb_note', domain: KB_NOTE_DOMAIN, note: KB_NOTE_TEXT }
      )) } }),
      PA_META_PROTECTED_SKILLS: new Set<string>(),
      appendKbNote: writer,
      appendMemberKbNote: writer,
      kbSourcesPath: kbNoteMod.kbSourcesPath,
      isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey,
      routingKeyOfStoreKey: laneKey.routingKeyOfStoreKey,
    } as unknown as LaneExecutorPa;
    const startedAt = performance.now();
    const notices = await runPwaMetaActions(
      jobFor(key), 'reply',
      { pa, paHomeDir, repoRoot: REPO, ...(budgetMs !== undefined ? { kbNoteTimeoutMs: budgetMs } : {}) } as LaneExecutorDeps,
      (level, msg) => { seen.push({ level, msg }); },
    );
    return { notices, seen, started: next, elapsedMs: performance.now() - startedAt };
  }

  const after = (ms: number, saved = true): Writer => () => new Promise((r) => setTimeout(() => r(saved), ms));

  for (const lane of ['member', 'operator'] as const) {
    it(`${lane}: two hung notes in one reply share one wait budget`, async () => {
      // The late resolve keeps an unbounded wait a plain red, not a stall.
      const out = await runNotes(lane, [after(5_000), after(5_000)], 1_000);
      assert.deepEqual(out.notices, [FAILED_NOTICE, FAILED_NOTICE]);
      assert.equal(out.started, 2, 'both writes start');
      assert.ok(out.elapsedMs < 1_600, `one shared budget, not one per note (waited ${Math.round(out.elapsedMs)} ms)`);
    });
  }

  it('a later note gets only the time the earlier ones left', async () => {
    const out = await runNotes('operator', [after(600), after(600)], 1_000);
    assert.deepEqual(out.notices, [FAILED_NOTICE], 'the second note outlasts the remaining budget');
  });

  it('a later note that fits in the remaining time is saved silently', async () => {
    const out = await runNotes('operator', [after(50), after(50)], 1_000);
    assert.deepEqual(out.notices, []);
  });

  it('once the budget is spent, a later write starts but is not awaited', async () => {
    const out = await runNotes('operator', [after(2_000), after(20), () => Promise.reject(new Error('late'))], 200);
    assert.equal(out.started, 3);
    assert.deepEqual(out.notices, [FAILED_NOTICE, FAILED_NOTICE, FAILED_NOTICE]);
    assert.equal(out.seen.filter((l) => l.level === 'warn' && l.msg === 'kb_note not saved: the write timed out').length, 3);
  });

  /** The server's real shape: the key is in <PA_HOME>/secrets.env only. */
  function secretsDefine(target: string): void {
    writeFileSync(join(paHomeDir, 'secrets.env'), `OTHER_KEY=other-value-canary\nPA_KB_SOURCES_PATH="${target}"\n`, 'utf8');
  }
  const realOperator = kbNoteMod.appendKbNote as Writer;

  it('operator: the path comes from secrets.env when the process env lacks it', async () => {
    delete process.env.PA_KB_SOURCES_PATH;
    const target = join(DIR, 'secret-kb', 'Sources.md');
    secretsDefine(target);
    const out = await runNotes('operator', [realOperator]);
    const text = existsSync(target) ? readFileSync(target, 'utf8') : '';
    assert.ok(text.includes(KB_NOTE_TEXT), 'the note lands in the file secrets.env names');
    assert.deepEqual(out.notices, []);
    assert.ok(!JSON.stringify(out.seen).includes('other-value-canary'), 'no other secret reaches the log');
  });

  it('operator: a path in the process env wins over secrets.env', async () => {
    const target = join(DIR, 'secret-kb', 'Sources.md');
    secretsDefine(target);
    const out = await runNotes('operator', [realOperator]);
    assert.ok(readFileSync(opSources, 'utf8').includes(KB_NOTE_TEXT), 'the env path receives the note');
    assert.equal(existsSync(target), false, 'the secrets.env path is not touched');
    assert.deepEqual(out.notices, []);
  });

  it('member: a secrets.env operator path leaves her note in her own space', async () => {
    delete process.env.PA_KB_SOURCES_PATH;
    const target = join(DIR, 'secret-kb', 'Sources.md');
    secretsDefine(target);
    const out = await runNotes('member', [kbNoteMod.appendMemberKbNote as Writer]);
    assert.ok(readFileSync(sourcesOf('member'), 'utf8').includes(KB_NOTE_TEXT));
    assert.equal(existsSync(target), false, 'the operator KB is not touched');
    assert.deepEqual(out.notices, []);
  });

  it('operator with no KB path configured: one info line per process, no failure warn', async () => {
    delete process.env.PA_KB_SOURCES_PATH;
    // A secrets.env without the key is as unconfigured as no file at all.
    writeFileSync(join(paHomeDir, 'secrets.env'), 'OTHER_KEY=x\n', 'utf8');
    const first = await runNotes('operator', [kbNoteMod.appendKbNote as Writer, kbNoteMod.appendKbNote as Writer]);
    const second = await runNotes('operator', [kbNoteMod.appendKbNote as Writer]);
    const seen = [...first.seen, ...second.seen];
    assert.deepEqual(seen.filter((l) => l.level === 'warn'), [], 'an unconfigured KB is not a failure');
    assert.equal(seen.filter((l) => l.level === 'info' && /notes are off/.test(l.msg)).length, 1, JSON.stringify(seen));
    // The note is still not saved, so the turn log still says so.
    assert.deepEqual(first.notices, [FAILED_NOTICE, FAILED_NOTICE]);
    assert.deepEqual(second.notices, [FAILED_NOTICE]);
  });
});

describe('member run_skill — the P4 gate after the WP-5 narrowing', () => {
  it('MEMBER: run_skill is still refused with the plain member notice, nothing spawned', async () => {
    seed();
    const spawnCalls: string[][] = [];
    const pa = {
      parsePaMeta: (out: string) => ({ cleaned: out, meta: { actions: [{ type: 'run_skill', skill: 'commit' }] } }),
      PA_META_PROTECTED_SKILLS: new Set<string>(),
      isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey,
      routingKeyOfStoreKey: laneKey.routingKeyOfStoreKey,
    } as unknown as LaneExecutorPa;
    const spawnFn = ((cmd: string, args: string[]) => {
      spawnCalls.push([cmd, ...args]);
      return { on() { return this; }, unref() { /* detached stub */ } };
    }) as unknown as LaneExecutorDeps['spawnFn'];
    const notices = await runPwaMetaActions(jobFor(MEMBER_STORE_KEY), 'reply', { pa, paHomeDir, repoRoot: REPO, spawnFn } as LaneExecutorDeps, (l, m, c) => { logs.push({ level: l, msg: m, ctx: c }); });
    assert.deepEqual(notices, [MEMBER_LANE_REFUSAL_NOTICE], 'the plain member wording, no action names');
    assert.deepEqual(spawnCalls, [], 'no skill ever spawns on a member lane');
    assert.ok(logs.some((l) => /run_skill refused: member lane/.test(l.msg)), 'the run_skill refusal line logged');
  });

  it('OPERATOR: the operator lane still fires the skill (byte-identical)', async () => {
    seed();
    const spawnCalls: string[][] = [];
    const pa = {
      parsePaMeta: (out: string) => ({ cleaned: out, meta: { actions: [{ type: 'run_skill', skill: 'commit' }] } }),
      PA_META_PROTECTED_SKILLS: new Set<string>(),
      isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey,
      routingKeyOfStoreKey: laneKey.routingKeyOfStoreKey,
    } as unknown as LaneExecutorPa;
    const spawnFn = ((cmd: string, args: string[]) => {
      spawnCalls.push([cmd, ...args]);
      return { on() { return this; }, unref() { /* detached stub */ } };
    }) as unknown as LaneExecutorDeps['spawnFn'];
    await runPwaMetaActions(jobFor(INBOX), 'reply', { pa, paHomeDir, repoRoot: REPO, spawnFn } as LaneExecutorDeps, () => {});
    assert.deepEqual(spawnCalls.map((c) => c.slice(0, 3)), [['pa', 'run', 'commit']], 'the operator spawn is unchanged');
  });
});
