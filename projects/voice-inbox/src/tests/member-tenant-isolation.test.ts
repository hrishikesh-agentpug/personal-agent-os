/**
 * Member-tenant leak-fence WP-5 (2026-11-18) — the vi dispatch-seam E2E,
 * RED FIRST (the red output was recorded in
 * plans/2026-11-18-member-tenant-leak-briefs/WP-05-REPORT.md before the
 * seam landed).
 *
 * The real path, end to end, over a temp PA_HOME:
 *
 *   REAL route_task.py routes a member ask to `0_0` (the route line is the
 *   REAL producer output — WP-7's member frame, device segment and
 *   tenant_id stamp all come off the actual script against the temp ledger
 *   + temp topic registry) → the REAL enqueueRouteRecord seam claims, fires
 *   and dispatches through the REAL pa-core lane engine (thread store +
 *   executor modules from pa/dist) into a fake worker that captures
 *   prompt/env.
 *
 * Member leg asserts the tenant partition: suffixed store file
 * `0_0.t-<tenantId>.json`, suffixed workdir, the member envelope in the
 * prompt (WP-7 frame, NO operator standing rules, NO operator recall
 * bullet, NO operator brain/registry seed, NO operator-audience/paging
 * wording), all THREE env stamps (PA_VOICE_INBOX_TENANT /
 * PA_WORKER_TENANT_ROLE / PA_VOICE_INBOX_TASK_IDS), the running-stamp
 * topicKey staying the ROUTING key `0_0` (her row flips routed→running),
 * resource `pwa-0_0.t-<id>-th1`, and the operator's `0_0.json` store (with
 * its captured session) never touched.
 *
 * Operator leg is the byte-identity pin: bare `0_0`, registry lane name,
 * standing rules + operator recall bullet present, no member env stamps,
 * unsuffixed resource.
 *
 * A writer-sweep describe pins §3.1's route-line writer list (every writer
 * stamps tenant_id) so a future tenant-less writer fails fast — the
 * adapter's "missing row AND missing line field → unsuffixed + loud warn"
 * legacy default is the guard this pin backs.
 *
 * Harness: temp PA_HOME (process.env.PA_HOME, so the REAL route_task.py and
 * the REAL task_telemetry.py stamp both resolve the temp home), temp store
 * root, the REAL pa lane-key helpers + PWA_WORKER_RULES_MEMBER from
 * pa/dist (WP-2/WP-4's committed exports) injected as the executor seams —
 * the same functions loadEnginePa whitelists. Never touches ~/.pa state.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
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
  getTask,
  openLedger,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { MEMBER_LANE_REFUSAL_NOTICE, prepareLaneDispatch, runPwaMetaActions } from '../lane-executor.js';
import type { ExecutorRouteEntry, LaneDispatch, LaneExecutorDeps, LaneExecutorPa } from '../lane-executor.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const laneKey = await import('../../../../pa/dist/src/lib/lane-engine/lane-key.js');
const rulesMod = await import('../../../../pa/dist/src/lib/pwa-worker-rules.js');
const knowledgeSpacesMod = await import('../../../../pa/dist/src/lib/knowledge-spaces.js');
const kbNoteMod = await import('../../../../pa/dist/src/lib/kb-note.js');
const voiceRunningStamp = await import('../../../../pa/dist/src/lib/voice-running-stamp.js');
const memberEnvMod = await import('../../../../pa/dist/src/lib/member-env.js');
const memberGateMod = await import('../../../../pa/dist/src/lib/member-gate.js');

/** The repo root: tests live at dist/tests (two levels below the package
 *  root), so walk four levels up from the module dir. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const ROUTE_TASK_PY = join(REPO, 'projects', 'voice-inbox', 'scripts', 'route_task.py');

const OPERATOR_TENANT = 't-1000000000';
const MEMBER_TENANT = 't-1700000000001';
const INBOX = '0_0';
const MEMBER_STORE_KEY = `${INBOX}.${MEMBER_TENANT}`;

/** The registry lane name the OPERATOR lane resolves to (the member key
 *  must MISS this lookup — the operator's registry entry must never
 *  surface in her prompt). */
const REGISTRY_NAME = 'Inbox';

const OPERATOR_STANDING_RULES_SEED = 'STANDING RULE SEED (operator harness): keep replies short.';
/** The operator-only fragment of the recall bullet — the member variant
 *  replaces that bullet, so this fragment must never ride a member prompt
 *  (the member bullet's own 'Do NOT run pa recall' wording contains the
 *  bare token, hence the command fragment, not the token). */
const OPERATOR_RECALL_FRAGMENT = 'Run `pa recall';
const MEMBER_RECALL_FRAGMENT = 'are out of bounds for this account';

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
  /** The dispatch options.env (the secrets bag the worker is handed). */
  optEnv?: Record<string, string>;
}
let captured: Captured[] = [];

/** The continuation consult recorder — the pa-core decider seam the inbox
 *  exclusion deliberately keeps alive for inbox-lane turns. */
let consultCalls: Array<Record<string, unknown>> = [];

function freshDir(): void {
  DIR = mkdtempSync(join(tmpdir(), 'member-tenant-iso-'));
  paHomeDir = join(DIR, 'pa-home');
  // viDir is <PA_HOME>/voice-inbox — the REAL scripts resolve the ledger and
  // the topic registry from PA_HOME, so the fixtures must live there.
  viDir = join(paHomeDir, 'voice-inbox');
  laneThreadsDir = join(DIR, 'lane-threads');
  mkdirSync(viDir, { recursive: true });
  mkdirSync(paHomeDir, { recursive: true });
  mkdirSync(laneThreadsDir, { recursive: true });
  logs = [];
  captured = [];
  consultCalls = [];
}

function writeRegistry(): void {
  writeFileSync(
    join(paHomeDir, 'telegram-topic-names.json'),
    JSON.stringify({ '0': { '0': { name: REGISTRY_NAME, description: 'the inbox lane' } } }, null, 2),
    'utf8',
  );
}

interface SeedIds { operatorCard: string; memberTask: string; operatorTask: string }

function seedLedger(): SeedIds {
  const db = openLedger(join(viDir, 'ledger.sqlite'));
  try {
    upsertTenant(db, { telegramUserId: 1000000000, telegramChatId: 1000000000, displayName: 'Operator' });
    upsertTenant(db, { telegramUserId: 1700000000001, telegramChatId: 1700000000001, displayName: 'Asha' });
    // Roles are seeded explicitly (upsertTenant leaves the schema default).
    db.prepare(`UPDATE tenants SET role = 'operator' WHERE tenant_id = ?`).run(OPERATOR_TENANT);
    db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(MEMBER_TENANT);

    // The operator's AWAITING card — a live ask that must never be consumed,
    // superseded or surfaced by the member dispatch.
    const card = createTask(db, OPERATOR_TENANT, {
      source: 'text',
      requestText: 'the operator asks about their own GitHub billing plan choice',
    });
    transitionTask(db, OPERATOR_TENANT, card.task_id, 'running', {
      eventKind: 'task.progress',
      eventSummary: 'Working on the billing plan question',
    });
    transitionTask(db, OPERATOR_TENANT, card.task_id, 'awaiting_input', {
      eventKind: 'task.input_needed',
      eventSummary: 'Which plan should I pick?',
    });

    // Member ask + operator ask — both with device metadata so the REAL
    // build_device_segment renders (member wording vs operator wording).
    const member = createTask(db, MEMBER_TENANT, {
      source: 'text',
      requestText: 'add milk to my shopping list reminders',
    });
    const operator = createTask(db, OPERATOR_TENANT, {
      source: 'text',
      requestText: 'summarize my running plan choice for this week',
    });
    for (const id of [member.task_id, operator.task_id]) {
      db.prepare(`UPDATE tasks SET device_os = 'Android', device_install = 'app', device_timezone = 'Asia/Kolkata', device_locale = 'en-IN' WHERE task_id = ?`).run(id);
    }
    return { operatorCard: card.task_id, memberTask: member.task_id, operatorTask: operator.task_id };
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

/** Seed the OPERATOR lane store: one PARKED record carrying a captured CLI
 *  session — the state a member continuation must never reference. Parked
 *  (until far ahead) so no pump ever claims it: it is fixture, not work. */
async function seedOperatorStore(): Promise<void> {
  const created = await store.createThread(INBOX, {
    title: 'Operator turn',
    goal: 'the operator prior turn goal',
    workdir: join(paHomeDir, 'topic-brains', INBOX),
    voiceTaskIds: [],
    startQueued: true,
  });
  assert.ok(created.ok, `seed createThread: ${JSON.stringify(created)}`);
  await store.updateThread(INBOX, 't-1', {
    session: { session_id: 'sess-operator-captured-1', worker: 'claude', started_at: '2026-11-18T00:00:00.000Z' },
    parkedUntil: new Date(Date.now() + 3_600_000).toISOString(),
    unavailableParks: 1,
  });
}

/** REAL route_task.py route of a task to `0_0` against the temp PA_HOME —
 *  the producer half of the E2E. Returns the parsed route line. */
function routeTask(taskId: string): Record<string, unknown> {
  const res = spawnSync(process.env.PYTHON ?? 'python3', [
    ROUTE_TASK_PY, '--task', taskId, '--topic', INBOX,
    '--reason', 'tenant isolation proof for the inbox lane',
  ], {
    cwd: REPO,
    env: { ...process.env, PA_HOME: paHomeDir },
    timeout: 120_000,
    encoding: 'utf8',
  });
  assert.equal(
    res.status,
    0,
    `route_task.py failed (exit ${String(res.status)}): stderr=${res.stderr?.slice(0, 2000) ?? ''} stdout=${res.stdout?.slice(0, 2000) ?? ''} err=${res.error?.message ?? ''}`,
  );
  const queuePath = join(viDir, 'route-queue-pwa.jsonl');
  assert.ok(existsSync(queuePath), 'route_task.py wrote the pwa route queue');
  const lines = readFileSync(queuePath, 'utf8').split('\n').filter((l) => l.trim() !== '');
  assert.equal(lines.length, 1, `exactly one route line (got ${lines.length})`);
  return JSON.parse(lines[0]) as Record<string, unknown>;
}

/** The thread deps the E2E drives: the REAL pa modules (store, engine,
 *  pwaLanes, lane-key helpers, member rules) with a fake failover worker —
 *  the same seams production whitelists in loadEnginePa. */
function makeThreadDeps(withConsult: boolean, extra: { secrets?: Record<string, string>; memberEnv?: boolean } = {}): PwaThreadDeps {
  const runWithFailover: LaneExecutorPa['runWithFailover'] = async (prompt, options) => {
    const o = options as Record<string, unknown>;
    const getEnv = o.getEnv as ((w: { name: string }) => Record<string, string>) | undefined;
    const env = getEnv ? getEnv({ name: 'claude' }) : {};
    captured.push({ prompt, resource: o.resource, env, optEnv: o.env as Record<string, string> | undefined });
    // Drive the REAL running-stamp hook through its production entry (the
    // executor core forwards onDispatchPhase into worker-exec; the fake
    // worker invokes it directly at the starting phase, like
    // runWithFailover would at its first hop).
    const phase = o.onDispatchPhase as
      | ((ev: { phase: string; worker: string; dispatchId?: string; at: number }, hopEnv?: (w: string) => Promise<Record<string, string>>) => void)
      | undefined;
    if (typeof phase === 'function') {
      phase(
        { phase: 'starting', worker: 'claude', dispatchId: 'wp5-dispatch-1', at: Date.now() },
        async (w: string) => (getEnv ? getEnv({ name: w }) : {}),
      );
    }
    return { result: { output: 'PA_REPLY ok' }, worker: 'claude' };
  };
  const paSurface = {
    runWithFailover,
    loadSecrets: async () => ({ ...(extra.secrets ?? {}) }),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set<string>(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [{ key: INBOX, name: REGISTRY_NAME, description: 'the inbox lane' }],
    extractVoiceInboxTaskIds: () => [],
    PWA_WORKER_RULES: rulesMod.PWA_WORKER_RULES,
    // The REAL running-stamp hook (whitelisted in loadEnginePa) — the member
    // leg drives it through the fake worker's starting phase and asserts the
    // ROUTING-key ownership flip.
    makeVoiceRunningStampHook: voiceRunningStamp.makeVoiceRunningStampHook,
    standingRulesSection: () => OPERATOR_STANDING_RULES_SEED,
    // Member leg only: the continuation consult must run for inbox-lane
    // turns (the exclusion is continuity-only) — recorded, refused (fresh
    // spawn), and asserted to carry the SUFFIXED key. Every task resolves
    // as its own conversation root.
    ...(withConsult
      ? {
          voiceInboxTaskConversationIds: (ids: readonly string[]) => new Map(ids.map((id) => [id, id] as const)),
          continueLaneConversation: async (input: Record<string, unknown>) => {
            consultCalls.push(input);
            return undefined;
          },
        }
      : {}),
    // WP-2/WP-4's committed pa exports, injected exactly as loadEnginePa
    // whitelists them (the cast is the red-first recipe — the seam fields
    // exist on the surface the suite drives, not yet on the interface).
    ...({
      PWA_WORKER_RULES_MEMBER: rulesMod.PWA_WORKER_RULES_MEMBER,
      laneStoreKeyFor: laneKey.laneStoreKeyFor,
      routingKeyOfStoreKey: laneKey.routingKeyOfStoreKey,
      isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey,
      // WP-5 reach + member-writer seams (W4, SPEC §3.2/§3.6): injected exactly
      // as loadEnginePa whitelists them (the same pattern as the WP-2/WP-4
      // seams above).
      memberReachEnv: knowledgeSpacesMod.memberReachEnv,
      appendMemberKbNote: kbNoteMod.appendMemberKbNote,
      // Member gates (2026-11-23): the REAL pa/dist allowlist + blanker, injected
      // as loadEnginePa whitelists them (omitted = the fail-closed floor).
      ...(extra.memberEnv === true
        ? { filterSecretsForMember: memberEnvMod.filterSecretsForMember, memberEnvBlanks: memberEnvMod.memberEnvBlanks }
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

async function waitForTaskState(taskId: string, want: string, ms: number): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    const db = openLedger(join(viDir, 'ledger.sqlite'));
    let state = '';
    try {
      state = (getTask(db, MEMBER_TENANT, taskId)?.state) ?? '';
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
    if (state === want) return state;
    if (Date.now() > deadline) return state;
    await new Promise((r) => setTimeout(r, 250));
  }
}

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
  // pattern from pwa-thread-adapter.test.ts).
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

describe('member-tenant isolation — the vi dispatch seam (WP-5 E2E)', () => {
  it('MEMBER: a member ask routed to 0_0 dispatches wholly inside her partition (store, workdir, prompt, env, stamp, resource)', async () => {
    writeRegistry();
    const ids = seedLedger();
    await seedOperatorStore();

    // Producer pins: the REAL route line carries her tenant and WP-7's
    // member frame/device wording.
    const line = routeTask(ids.memberTask);
    assert.equal(line.tenant_id, MEMBER_TENANT, 'the route line stamps tenant_id');
    assert.equal(line.chat_id, 0);
    assert.equal(line.thread_id, 0);
    const lineText = String(line.text);
    assert.match(lineText, /family member's account \(tenant t-1700000000001\)/, 'WP-7 member frame rides the route line');
    assert.ok(!lineText.includes("Asked from the operator's device"), 'member device wording, never the operator segment');

    const deps = makeThreadDeps(true);
    await enqueueRouteRecord(line as unknown as ExecutorRouteEntry, deps);
    await engine._waitForThreadExecutionsForTest();

    // One dispatch, hers.
    assert.equal(captured.length, 1, `exactly one dispatch (got ${captured.length})`);
    const cap = captured[0];
    const prompt = cap.prompt;

    // Store partition: her file exists; the operator file holds ONLY the
    // pre-seeded record (her turn never landed there).
    assert.ok(existsSync(join(laneThreadsDir, `${MEMBER_STORE_KEY}.json`)), 'the suffixed store file was created');
    const operatorThreads = await store.listThreads(INBOX);
    assert.equal(operatorThreads.length, 1, '0_0.json holds only the pre-seeded operator record');
    assert.equal(operatorThreads[0].session?.session_id, 'sess-operator-captured-1', 'the operator captured session is untouched');

    // Her record: suffixed workdir, no conversationId (the inbox-lane
    // exclusion compared the ROUTING key — a suffixed key must not miss it).
    const herThreads = await store.listThreads(MEMBER_STORE_KEY);
    assert.equal(herThreads.length, 1);
    const rec = herThreads[0];
    assert.equal(rec.conversationId, undefined, 'member inbox turn stores no conversationId (exclusion kept on the routing key)');
    assert.equal(rec.workdir, join(paHomeDir, 'topic-brains', MEMBER_STORE_KEY), 'the record workdir is HER brain dir');
    assert.ok(existsSync(rec.workdir), 'her workdir dir was created');
    assert.ok(!existsSync(join(paHomeDir, 'topic-brains', INBOX)), 'the operator brain dir was never created');

    // Resource + claim.
    assert.equal(cap.resource, `pwa-${MEMBER_STORE_KEY}-th1`, 'the dispatch resource is tenant-suffixed');

    // Continuation consult ran (exclusion is continuity-only) on HER key.
    assert.equal(consultCalls.length, 1, 'the continuation consult ran for the inbox-lane member turn');
    assert.equal(consultCalls[0].key, MEMBER_STORE_KEY, 'the consult keyed HER store, never 0_0');

    // Prompt envelope: her frame in; every operator seed out.
    assert.ok(prompt.includes('add milk to my shopping list reminders'), 'her request text rides the prompt');
    assert.ok(prompt.includes("family member's account (tenant t-1700000000001)"), 'the member frame is in the prompt');
    assert.ok(prompt.includes("Asked from the requester's device"), 'member device wording');
    assert.ok(!prompt.includes("Asked from the operator's device"), 'no operator device framing');
    assert.ok(!prompt.includes(OPERATOR_STANDING_RULES_SEED), 'no operator standing-rules section');
    assert.ok(!prompt.includes(OPERATOR_RECALL_FRAGMENT), 'no operator recall bullet');
    assert.ok(prompt.includes(MEMBER_RECALL_FRAGMENT), 'the member rules variant is the rules block');
    assert.ok(!prompt.includes(`lane "${REGISTRY_NAME}"`), 'the operator registry name never surfaces (registry miss by design)');
    assert.ok(prompt.includes(MEMBER_STORE_KEY), 'the lane line names her suffixed key');
    assert.ok(!prompt.includes('page via pa ping only if the operator must act'), 'no operator paging clause');
    assert.ok(!prompt.includes("operator's next step only"), 'no operator next-step parenthetical');
    assert.ok(!prompt.includes('the operator asks about their own GitHub billing plan choice'), 'no operator task content leaks into her prompt');

    // Env stamps: all three, hers only.
    assert.equal(cap.env.PA_VOICE_INBOX_TENANT, MEMBER_TENANT, 'PA_VOICE_INBOX_TENANT stamped');
    assert.equal(cap.env.PA_WORKER_TENANT_ROLE, 'member', 'PA_WORKER_TENANT_ROLE stamped');
    assert.equal(cap.env.PA_VOICE_INBOX_TASK_IDS, ids.memberTask, 'PA_VOICE_INBOX_TASK_IDS stamped');
    // WP-5 reach stamp (W4, SPEC §3.2): exactly two space keys ride her env,
    // pointed at the temp home.
    assert.equal(cap.env.PA_MEMBER_SPACE_DIR, join(paHomeDir, 'spaces', 'members', MEMBER_TENANT), 'her reach stamp names HER member space dir');
    assert.equal(cap.env.PA_COMMON_SPACE_DIR, join(paHomeDir, 'spaces', 'common'), 'her reach stamp names the common space dir');

    // Running stamp: topicKey stayed the ROUTING key — her routed row flips.
    const state = await waitForTaskState(ids.memberTask, 'running', 15_000);
    assert.equal(state, 'running', 'the stamp hook (topicKey 0_0) flipped her routed row running');
    const db = openLedger(join(viDir, 'ledger.sqlite'));
    try {
      const row = getTask(db, MEMBER_TENANT, ids.memberTask);
      assert.equal(row?.routed_to, INBOX, 'ledger routed_to stays the UNSUFFIXED routing key');
      const card = getTask(db, OPERATOR_TENANT, ids.operatorCard);
      assert.equal(card?.state, 'awaiting_input', 'the operator awaiting card untouched');
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  });

  it('OPERATOR byte-identity: the operator turn dispatches exactly as at HEAD (store, workdir, registry name, standing rules, no member stamps)', async () => {
    writeRegistry();
    const ids = seedLedger();
    await seedOperatorStore();

    const line = routeTask(ids.operatorTask);
    const deps = makeThreadDeps(false);
    await enqueueRouteRecord(line as unknown as ExecutorRouteEntry, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(captured.length, 1, `exactly one dispatch (got ${captured.length})`);
    const cap = captured[0];
    const prompt = cap.prompt;

    assert.ok(!existsSync(join(laneThreadsDir, `${MEMBER_STORE_KEY}.json`)), 'no member store file on an operator turn');
    const threads = await store.listThreads(INBOX);
    assert.equal(threads.length, 2, 'the operator turn appended to the bare 0_0 store');
    const rec = threads[threads.length - 1];
    assert.equal(rec.conversationId, undefined, 'inbox-lane exclusion unchanged');
    assert.equal(rec.workdir, join(paHomeDir, 'topic-brains', INBOX), 'the operator workdir is the bare lane brain');
    assert.equal(cap.resource, 'pwa-0_0-th2', 'the dispatch resource is byte-identical (unsuffixed)');
    assert.ok(prompt.includes(`lane "${REGISTRY_NAME}"`), 'the registry lane name rides the operator prompt (unchanged)');
    assert.ok(prompt.includes(OPERATOR_STANDING_RULES_SEED), 'standing rules present for the operator');
    assert.ok(prompt.includes(OPERATOR_RECALL_FRAGMENT), 'the operator recall bullet is unchanged');
    assert.ok(prompt.includes("Asked from the operator's device"), 'operator device wording unchanged');
    assert.ok(!prompt.includes("family member's account"), 'no member frame on an operator prompt');
    assert.ok(!prompt.includes(MEMBER_RECALL_FRAGMENT), 'no member rules variant on an operator prompt');
    assert.equal(cap.env.PA_VOICE_INBOX_TENANT, undefined, 'no tenant env stamp');
    assert.equal(cap.env.PA_WORKER_TENANT_ROLE, undefined, 'no role env stamp');
    assert.equal(cap.env.PA_VOICE_INBOX_TASK_IDS, undefined, 'no task-ids env stamp');
    assert.ok(!existsSync(join(paHomeDir, 'topic-brains', MEMBER_STORE_KEY)), 'no member brain dir');
  });

  it('missing tenant resolution (no line field, no ledger row) → unsuffixed + loud warn (the legacy default the writer-sweep pin backs)', async () => {
    writeRegistry();
    const ids = seedLedger();
    await seedOperatorStore();
    const line = routeTask(ids.memberTask);
    delete line.tenant_id;
    line.task_id = 'vi-ffffffffffff'; // no ledger row for this id
    const deps = makeThreadDeps(false);
    await enqueueRouteRecord(line as unknown as ExecutorRouteEntry, deps);
    await engine._waitForThreadExecutionsForTest();
    assert.ok(
      logs.some((l) => l.level === 'warn' && /tenant/i.test(l.msg)),
      `a loud warn names the missing tenant resolution (got: ${JSON.stringify(logs.map((l) => l.msg))})`,
    );
    assert.ok(!existsSync(join(laneThreadsDir, '0_0.vi-ffffffffffff.json')), 'no store key derived from the unknown id');
    const threads = await store.listThreads(INBOX);
    assert.equal(threads.length, 2, 'the turn landed unsuffixed (legacy/operator default)');
  });
});

// --- writer-sweep pin (spec §3.1): every route-line writer stamps tenant_id ---
describe('route-line writer sweep pins tenant_id (spec §3.1)', () => {
  const read = (rel: string): string => readFileSync(join(REPO, rel), 'utf8');

  it('route_task.py stamps tenant_id in the frozen QUEUE_FIELDS prefix', () => {
    const src = read('projects/voice-inbox/scripts/route_task.py');
    const m = /QUEUE_FIELDS = \[([^\]]*)\]/.exec(src);
    assert.ok(m, 'QUEUE_FIELDS found');
    assert.ok(m[1].includes('tenant_id'), `QUEUE_FIELDS carries tenant_id (got: ${m[1]})`);
  });

  it('bridge-writer.ts writes tenant_id onto every carrier line', () => {
    const src = read('projects/voice-inbox/src/bridge-writer.ts');
    assert.ok(src.includes('tenant_id: input.tenantId'), 'the line builder stamps tenant_id from its input');
    assert.ok(/tenantId: string/.test(src), 'appendRouteEntry input REQUIRES tenantId');
  });

  it('every routes.ts appendRouteEntry call site passes tenantId', () => {
    const src = read('projects/voice-inbox/src/routes.ts');
    const re = /appendRouteEntry\(/g;
    let count = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      const slice = src.slice(m.index, m.index + 600);
      assert.ok(
        /tenantId/.test(slice),
        `appendRouteEntry call site #${count + 1} must pass tenantId (source near index ${m.index})`,
      );
      count++;
    }
    assert.ok(count >= 3, `expected the routes.ts writer call sites (got ${count})`);
  });

  it('answer-resume.ts and followup-wiring.ts stamp tenantId on their lines', () => {
    assert.ok(read('projects/voice-inbox/src/answer-resume.ts').includes('tenantId: task.tenant_id'),
      'answer-resume stamps the task row tenant');
    const wiring = read('projects/voice-inbox/src/followup-wiring.ts');
    const idx = wiring.indexOf('appendRouteEntry(');
    assert.ok(idx >= 0, 'followup-wiring appends a route line');
    assert.ok(/tenantId/.test(wiring.slice(idx, idx + 600)), 'followup-wiring stamps tenantId');
  });

  it('LaneDispatch (the job the executor stamps) carries task_ids for the env stamp', () => {
    // The PA_VOICE_INBOX_TASK_IDS csv is job.task_ids — pin the job shape
    // the executor reads stays id-bearing.
    const src = read('projects/voice-inbox/src/lane-executor.ts');
    assert.ok(/export interface LaneDispatch \{[\s\S]*?task_ids: string\[\]/.test(src), 'LaneDispatch.task_ids present');
  });
});

// --- member gates (2026-11-23): secrets allowlist, member-vs-member, PA_META gates, rules fail-closed ---
const MEMBER_B_TENANT = 't-1700000000002';
const MEMBER_B_STORE_KEY = `${INBOX}.${MEMBER_B_TENANT}`;

const SECRETS_FIXTURE: Record<string, string> = {
  ZHIPU_API_KEY: 'zhipu-fixture', TAVILY_API_KEY: 'tavily-fixture', CLAUDE_CODE_GIT_BASH_PATH: 'C:/bash.exe', OPENAI_API_KEY: 'openai-fixture',
  CREDIT_CARD_PASSWORDS: 'cc-fixture', PA_BACKUP_PASSPHRASE: 'bk-fixture', COROS_PASSWORD: 'coros-fixture', STRAVA_REFRESH_TOKEN: 'strava-fixture',
  PA_USER_NAME: 'operator-name-fixture', PORTFOLIO_CONTEXT_OWNER: 'owner-fixture', GEMINI_OAUTH_CLIENT_SECRET: 'gem-fixture',
};
const PERSONAL_KEYS = ['CREDIT_CARD_PASSWORDS', 'PA_BACKUP_PASSPHRASE', 'COROS_PASSWORD', 'STRAVA_REFRESH_TOKEN', 'PA_USER_NAME', 'PORTFOLIO_CONTEXT_OWNER', 'GEMINI_OAUTH_CLIENT_SECRET'];

function seedSecondMember(): string {
  const db = openLedger(join(viDir, 'ledger.sqlite'));
  try {
    upsertTenant(db, { telegramUserId: 1700000000002, telegramChatId: 1700000000002, displayName: 'Vikram' });
    db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(MEMBER_B_TENANT);
    const t = createTask(db, MEMBER_B_TENANT, { source: 'text', requestText: 'plan a birthday trip itinerary for next month' });
    db.prepare(`UPDATE tasks SET device_os = 'Android', device_install = 'app', device_timezone = 'Asia/Kolkata', device_locale = 'en-IN' WHERE task_id = ?`).run(t.task_id);
    return t.task_id;
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

describe('member gates item 1 - a member dispatch carries only the AI-CLI keys (vi seam, REAL pa/dist allowlist)', () => {
  it('MEMBER: options.env is the allowlisted subset; member stamps still ride getEnv', async () => {
    writeRegistry();
    const ids = seedLedger();
    await seedOperatorStore();
    const prevTs = process.env.TYPESAFE_API_KEY;
    process.env.TYPESAFE_API_KEY = 'ambient-typesafe-fixture';
    try {
      await enqueueRouteRecord(routeTask(ids.memberTask) as unknown as ExecutorRouteEntry, makeThreadDeps(false, { secrets: SECRETS_FIXTURE, memberEnv: true }));
      await engine._waitForThreadExecutionsForTest();
    } finally {
      if (prevTs === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = prevTs;
    }
    assert.equal(captured.length, 1);
    assert.equal(captured[0].env.TYPESAFE_API_KEY, '', 'the ambient TypeSafe key the server copies into its own env is blanked for the member worker');
    assert.deepEqual(captured[0].optEnv, {
      ZHIPU_API_KEY: 'zhipu-fixture', TAVILY_API_KEY: 'tavily-fixture', CLAUDE_CODE_GIT_BASH_PATH: 'C:/bash.exe',
    });
    for (const k of PERSONAL_KEYS) assert.equal(k in (captured[0].optEnv ?? {}), false, `${k} must not reach the member worker`);
    assert.equal(captured[0].env.PA_WORKER_TENANT_ROLE, 'member');
  });

  it('MEMBER with the filter seam ABSENT: fails closed to NO secrets, never the operator map', async () => {
    writeRegistry();
    const ids = seedLedger();
    await seedOperatorStore();
    await enqueueRouteRecord(routeTask(ids.memberTask) as unknown as ExecutorRouteEntry, makeThreadDeps(false, { secrets: SECRETS_FIXTURE, memberEnv: false }));
    await engine._waitForThreadExecutionsForTest();
    assert.deepEqual(captured[0].optEnv, {});
  });

  it('OPERATOR control: the full secrets bag, no blanks', async () => {
    writeRegistry();
    const ids = seedLedger();
    await seedOperatorStore();
    await enqueueRouteRecord(routeTask(ids.operatorTask) as unknown as ExecutorRouteEntry, makeThreadDeps(false, { secrets: SECRETS_FIXTURE, memberEnv: true }));
    await engine._waitForThreadExecutionsForTest();
    assert.deepEqual(captured[0].optEnv, SECRETS_FIXTURE);
    assert.equal(captured[0].env.COROS_PASSWORD, undefined);
  });
});

describe('member gates item 4 - member-vs-member isolation', () => {
  it('member B never reads or creates member A store, brain dir or resource, and the B prompt carries none of the A rows', async () => {
    writeRegistry();
    const ids = seedLedger();
    const bTask = seedSecondMember();
    await seedOperatorStore();

    // Member A goes first and leaves a store row + a brain file behind.
    await enqueueRouteRecord(routeTask(ids.memberTask) as unknown as ExecutorRouteEntry, makeThreadDeps(false, { secrets: SECRETS_FIXTURE, memberEnv: true }));
    await engine._waitForThreadExecutionsForTest();
    const aBrain = join(paHomeDir, 'topic-brains', MEMBER_STORE_KEY);
    writeFileSync(join(aBrain, 'BRAIN.md'), 'MEMBER-A-PRIVATE-BRAIN: her shopping habits and addresses', 'utf8');
    const aStoreFile = join(laneThreadsDir, `${MEMBER_STORE_KEY}.json`);
    const aStoreBefore = readFileSync(aStoreFile, 'utf8');
    const aBrainBefore = readFileSync(join(aBrain, 'BRAIN.md'), 'utf8');
    const operatorStoreBefore = readFileSync(join(laneThreadsDir, `${INBOX}.json`), 'utf8');
    assert.equal(captured.length, 1);

    // Reset the route queue so B's producer line is the only line, then route B for real.
    rmSync(join(viDir, 'route-queue-pwa.jsonl'), { force: true });
    await enqueueRouteRecord(routeTask(bTask) as unknown as ExecutorRouteEntry, makeThreadDeps(false, { secrets: SECRETS_FIXTURE, memberEnv: true }));
    await engine._waitForThreadExecutionsForTest();
    assert.equal(captured.length, 2, 'B dispatched once');
    const b = captured[1];

    assert.equal(b.resource, `pwa-${MEMBER_B_STORE_KEY}-th1`, 'B has her own resource namespace');
    assert.equal(b.env.PA_VOICE_INBOX_TENANT, MEMBER_B_TENANT);
    assert.equal(b.env.PA_VOICE_INBOX_TASK_IDS, bTask);
    assert.ok(existsSync(join(laneThreadsDir, `${MEMBER_B_STORE_KEY}.json`)), 'B got her own suffixed store');
    assert.ok(existsSync(join(paHomeDir, 'topic-brains', MEMBER_B_STORE_KEY)), 'B got her own brain dir');
    assert.equal(readFileSync(aStoreFile, 'utf8'), aStoreBefore, 'A store untouched');
    assert.equal(readFileSync(join(aBrain, 'BRAIN.md'), 'utf8'), aBrainBefore, 'A brain untouched');
    assert.equal(readFileSync(join(laneThreadsDir, `${INBOX}.json`), 'utf8'), operatorStoreBefore, 'operator store untouched');
    assert.equal((await store.listThreads(MEMBER_STORE_KEY)).length, 1, 'A still holds exactly her one record');
    assert.equal((await store.listThreads(MEMBER_B_STORE_KEY)).length, 1, 'B holds exactly hers');
    for (const leak of ['add milk to my shopping list', 'MEMBER-A-PRIVATE-BRAIN', MEMBER_STORE_KEY, MEMBER_TENANT, 'GitHub billing plan', 'summarize my running plan']) {
      assert.equal(b.prompt.includes(leak), false, `B prompt must not contain: ${leak}`);
    }
    assert.ok(b.prompt.includes('plan a birthday trip itinerary'), 'her own request is in her prompt');
    assert.ok(b.prompt.includes(MEMBER_B_STORE_KEY), 'her own lane key is named');
  });
});

describe('member gates item 2 - PA_META skill/KB refusals and the rules fail-closed (vi executor)', () => {
  function metaDeps(spawnCalls: string[][], kbCalls: string[]): LaneExecutorDeps {
    const pa = {
      parsePaMeta: (out: string) => ({ cleaned: out, meta: { actions: [
        { type: 'kb_note', domain: 'health', note: 'a personal note' },
        { type: 'run_skill', skill: 'commit' },
      ] } }),
      PA_META_PROTECTED_SKILLS: new Set<string>(),
      appendKbNote: async (d: string, n: string) => { kbCalls.push(`${d}:${n}`); return true; },
      // WP-5 (W4): the REAL member writer (pa/dist kb-note), injected exactly
      // as loadEnginePa whitelists it — her note lands in HER space.
      appendMemberKbNote: kbNoteMod.appendMemberKbNote,
      isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey,
      routingKeyOfStoreKey: laneKey.routingKeyOfStoreKey,
    } as unknown as LaneExecutorPa;
    const spawnFn = ((cmd: string, args: string[]) => {
      spawnCalls.push([cmd, ...args]);
      return { on() { return this; }, unref() { /* detached stub */ } };
    }) as unknown as LaneExecutorDeps['spawnFn'];
    return { pa, paHomeDir, repoRoot: REPO, spawnFn } as LaneExecutorDeps;
  }
  const jobFor = (key: string): LaneDispatch => ({ key, th: 1, resource: `pwa-${key}-th1`, task_ids: [], text: 't', q_id: 'q', started_at: new Date().toISOString() });
  /** Poll until a fire-and-forget kb_note write lands (the write cycle is
   *  async by contract — never breaks the reply that carried it). */
  async function waitForFileContent(path: string, needle: string, ms = 4000): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (!(existsSync(path) && readFileSync(path, 'utf8').includes(needle))) {
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 25));
    }
    return true;
  }

  it('a MEMBER lane lands kb_note in her space and refuses run_skill (account-isolation re-anchor (WP-5): nothing spawned, the operator writer untouched)', async () => {
    const spawnCalls: string[][] = [];
    const kbCalls: string[] = [];
    const notices = await runPwaMetaActions(jobFor(MEMBER_STORE_KEY), 'reply', metaDeps(spawnCalls, kbCalls), (l, m, c) => { logs.push({ level: l, msg: m, ctx: c }); });
    // kb_note lands in HER space via the REAL appendMemberKbNote (temp
    // PA_HOME) — never the operator Ecosystem KB (the kbCalls recorder).
    const herSources = join(paHomeDir, 'spaces', 'members', MEMBER_TENANT, 'Sources.md');
    assert.ok(await waitForFileContent(herSources, 'a personal note'), 'her Sources.md was written with the note');
    assert.ok(readFileSync(herSources, 'utf8').includes('a personal note'), 'the note landed in her own space');
    assert.deepEqual(kbCalls, [], 'the operator appendKbNote writer is never called on a member lane');
    assert.deepEqual(spawnCalls, []);
    assert.deepEqual(notices, [MEMBER_LANE_REFUSAL_NOTICE], 'one plain member refusal (run_skill only), no action names');
    // Text twin of pa's member-facing refusal (wording rule 2026-11-23).
    assert.equal(MEMBER_LANE_REFUSAL_NOTICE, `_(${memberGateMod.MEMBER_REFUSAL_TEXT})_`);
    assert.ok(logs.some((l) => /run_skill refused: member lane/.test(l.msg)), 'the run_skill refusal line logged');
  });

  it('OPERATOR control: the same envelope writes the note and fires the skill', async () => {
    const spawnCalls: string[][] = [];
    const kbCalls: string[] = [];
    await runPwaMetaActions(jobFor(INBOX), 'reply', metaDeps(spawnCalls, kbCalls), () => {});
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(kbCalls, ['health:a personal note']);
    assert.deepEqual(spawnCalls.map((c) => c.slice(0, 3)), [['pa', 'run', 'commit']]);
  });

  // Verifier 2026-11-23: `question` takes its task_id from worker output and
  // task_input.py resolves the tenant from the task row itself; `watch_job`
  // reads any absolute path server-side and reports to the operator surfaces.
  function actionDeps(actions: unknown[], spawnCalls: string[][], watchCalls: unknown[]): LaneExecutorDeps {
    const pa = {
      parsePaMeta: (out: string) => ({ cleaned: out, meta: { actions } }),
      PA_META_PROTECTED_SKILLS: new Set<string>(),
      validateWatchInput: () => ({ ok: true }),
      addWatchJob: async (c: unknown) => { watchCalls.push(c); return { ok: true, watch: { id: 'w-1' } }; },
      isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey,
      routingKeyOfStoreKey: laneKey.routingKeyOfStoreKey,
    } as unknown as LaneExecutorPa;
    const spawnFn = ((cmd: string, args: string[]) => {
      spawnCalls.push([cmd, ...args]);
      const child = {
        stderr: { on() { /* no stderr */ } },
        on(ev: string, cb: (c: number) => void) { if (ev === 'close') setImmediate(() => cb(0)); return child; },
      };
      return child;
    }) as unknown as LaneExecutorDeps['spawnFn'];
    return { pa, paHomeDir, repoRoot: REPO, spawnFn } as LaneExecutorDeps;
  }
  const OWN_TASK = 'vi-aaaaaaaaaaa1';
  const FOREIGN_TASK = 'vi-bbbbbbbbbbb2';
  const ask = (taskId: string) => ({ type: 'question', task_id: taskId, text: 'Which one?', options: ['A', 'B'] });
  const watch = { type: 'watch_job', description: 'watch a file', check: { type: 'file_contains', path: 'C:/x/secrets.env', pattern: 'KEY=a' } };
  const jobWith = (key: string): LaneDispatch => ({ ...jobFor(key), task_ids: [OWN_TASK] });

  it('a MEMBER lane may ask only on its own tasks: a foreign task_id is refused (nothing spawned), its own task still asks', async () => {
    const spawnCalls: string[][] = [];
    const notices = await runPwaMetaActions(jobWith(MEMBER_STORE_KEY), 'reply', actionDeps([ask(FOREIGN_TASK), ask(OWN_TASK)], spawnCalls, []), () => {});
    assert.equal(spawnCalls.length, 1, 'exactly one ask reached task_input.py');
    assert.equal(spawnCalls[0][spawnCalls[0].indexOf('--task') + 1], OWN_TASK);
    assert.deepEqual(notices, [MEMBER_LANE_REFUSAL_NOTICE], 'the foreign ask is rejected visibly, in the plain member wording');
  });

  it('OPERATOR control: the operator lane still asks on any named task (byte-identical behavior)', async () => {
    const spawnCalls: string[][] = [];
    await runPwaMetaActions(jobWith(INBOX), 'reply', actionDeps([ask(FOREIGN_TASK)], spawnCalls, []), () => {});
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0][spawnCalls[0].indexOf('--task') + 1], FOREIGN_TASK);
  });

  it('a MEMBER lane refuses watch_job (no watch registered); the OPERATOR lane still registers it', async () => {
    const memberWatches: unknown[] = [];
    const notices = await runPwaMetaActions(jobWith(MEMBER_STORE_KEY), 'reply', actionDeps([watch], [], memberWatches), () => {});
    assert.deepEqual(memberWatches, []);
    assert.deepEqual(notices, [MEMBER_LANE_REFUSAL_NOTICE], 'one plain refusal notice');
    const operatorWatches: unknown[] = [];
    await runPwaMetaActions(jobWith(INBOX), 'reply', actionDeps([watch], [], operatorWatches), () => {});
    assert.equal(operatorWatches.length, 1);
  });

  it('a member lane FAILS CLOSED when the member rules seam is absent (never dispatches with the operator rules)', async () => {
    const pa = { isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey, PWA_WORKER_RULES: rulesMod.PWA_WORKER_RULES } as unknown as LaneExecutorPa;
    const deps = { pa, paHomeDir, repoRoot: REPO } as LaneExecutorDeps;
    await assert.rejects(() => prepareLaneDispatch(jobFor(MEMBER_STORE_KEY), deps, () => {}), /member rules are not loaded/);
  });
});
