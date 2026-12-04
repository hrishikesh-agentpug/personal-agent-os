/**
 * Account isolation wave WP-1 (2026-11-24) — the two-members-plus-operator
 * E2E, RED FIRST. Spec: plans/2026-11-23-account-isolation-SPEC.md §5 WP-1
 * and §8 (the 14 it() titles BIND; Gate D counts them with
 * a grep for the single-quoted E-prefixed it-title opener).
 *
 * Every case drives the REAL consumer over the REAL producer, over ONE temp
 * PA_HOME with FICTIONAL tenants (operator t-100, members t-200 and t-300,
 * plus a never-seeded t-2000 that shares t-200's prefix):
 *
 *   E1  the lane executor's member dispatch env (prepareLaneDispatch)
 *   E2  the REAL pa/scripts/hooks/tenant-read-guard.py over stdin payloads,
 *       env = the env E1's seam captured
 *   E3  the REAL router GET /kb for A, B and the operator
 *   E4  ensureMemberAreas (pa dist) + the REAL router /topics and reroute
 *   E5  the REAL route_task.py subprocess against the shared ledger
 *   E6  the REAL task_complete.py --create subprocess (member card filing)
 *   E7  the knowledge-publish round trip (decision card, operator answer
 *       through the REAL answer route, publisher run x4)
 *
 * S1 (spec §10): every pa symbol this wave ADDS is reached through a
 * NON-LITERAL dynamic import read as `unknown`, so a missing module or
 * export is an assertion red here and never a tsc error that would break the
 * shared noEmitOnError build. Only symbols that exist at the pre-wave tree
 * are imported statically.
 *
 * Fixtures are fictional; nothing here touches ~/.pa. PA_HOME is pinned to a
 * temp dir for the whole file (the guard, route_task.py, task_complete.py,
 * the pa dist readers and the router all resolve it).
 */
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import {
  __resetTenantRoleCacheForTests,
  createTask,
  openLedger,
  upsertTenant,
} from '../ledger.js';
import { createSession } from '../identity.js';
import { prepareLaneDispatch } from '../lane-executor.js';
import type { LaneDispatch, LaneExecutorDeps, LaneExecutorPa } from '../lane-executor.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-account-isolation-e2e';

/** Pre-wave pa modules (they exist at the base commit): static is fine. */
const laneKey = await import('../../../../pa/dist/src/lib/lane-engine/lane-key.js');
const rulesMod = await import('../../../../pa/dist/src/lib/pwa-worker-rules.js');
const memberEnvMod = await import('../../../../pa/dist/src/lib/member-env.js');

const HERE = dirname(fileURLToPath(import.meta.url));
/** Repo root: this file compiles to <vi>/dist/src/tests, five levels below it
 *  would be wrong — walk up until the guard script resolves. */
const REPO = (() => {
  let dir = HERE;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, 'pa', 'scripts', 'hooks', 'tenant-read-guard.py'))) return dir;
    dir = resolve(dir, '..');
  }
  return resolve(HERE, '..', '..', '..', '..', '..');
})();
const PA_DIST = join(REPO, 'pa', 'dist', 'src');
const GUARD_PY = join(REPO, 'pa', 'scripts', 'hooks', 'tenant-read-guard.py');
const ROUTE_TASK_PY = join(REPO, 'projects', 'voice-inbox', 'scripts', 'route_task.py');
const TASK_COMPLETE_PY = join(REPO, 'projects', 'voice-inbox', 'scripts', 'task_complete.py');
const TEMPLATES_JSON = join(REPO, 'examples', 'topics-template.json');
const PYTHON = process.env.PYTHON ?? 'python';

const OP = 't-100';
const A = 't-200';
const B = 't-300';
const A_PREFIX = 't-2000';
const OP_USER = 100;
const A_USER = 200;
const B_USER = 300;

/** The §3.9.6 / S8 bytes the ownership cases copy (B9). */
const REASON_MEMBER = 'Placed in your inbox.';
const REASON_OPERATOR = 'Placed in the inbox: the chosen topic belongs to another account.';
const CALLER_REASON = 'account isolation e2e reason';

type Db = ReturnType<typeof openLedger>;
type Json = Record<string, unknown>;

// --- dynamic pa access (S1) ----------------------------------------------------------

/** Non-literal dynamic import: a missing module resolves to null instead of
 *  breaking the shared noEmitOnError build or the whole file. */
async function tryPa(rel: string): Promise<Record<string, unknown> | null> {
  const spec: string = pathToFileURL(join(PA_DIST, rel)).href;
  try {
    return (await import(spec)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function needFn(rel: string, name: string): Promise<(...args: never[]) => unknown> {
  const mod = await tryPa(rel);
  assert.ok(mod !== null, `pa/dist module ${rel} is missing (account-isolation wave has not landed it)`);
  const fn = mod[name];
  assert.equal(typeof fn, 'function', `${rel} must export ${name}() (account-isolation wave)`);
  return fn as (...args: never[]) => unknown;
}

// --- the fixture ---------------------------------------------------------------------

interface Home {
  dir: string;
  paHome: string;
  viDir: string;
  kbDir: string;
  kbSources: string;
  registryPath: string;
  db: Db;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  auth: Record<string, string>;
  cleanup: () => void;
}

const homes: Home[] = [];
let prevPaHome: string | undefined;
let prevKbEnv: string | undefined;

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

/** A KB-format doc: the parser keeps only `## ` sections, so every probe
 *  string lives under one. */
function doc(title: string, body: string): string {
  return `# ${title}\n\n## Notes\n${body}\n`;
}

const REGISTRY = {
  '0': {
    '0': { name: 'Inbox', description: 'the inbox lane', channel: 'pwa' },
    '4': { name: 'Health', description: 'operator health', channel: 'pwa', kind: 'standing', seed_id: 'health' },
    '61': { name: 'Investments', description: 'operator personal area', channel: 'pwa' },
  },
};

function seedTenant(db: Db, userId: number, name: string, role: 'operator' | 'member'): string {
  const tenant = upsertTenant(db, { telegramUserId: userId, telegramChatId: userId, displayName: name });
  db.prepare(`UPDATE tenants SET role = ? WHERE tenant_id = ?`).run(role, tenant.tenant_id);
  if (role === 'operator') {
    db.prepare(`UPDATE tenants SET google_sub = ? WHERE tenant_id = ?`).run(`g-sub-${userId}`, tenant.tenant_id);
  }
  __resetTenantRoleCacheForTests();
  return tenant.tenant_id;
}

function makeHome(opts: { full: boolean }): Home {
  const dir = mkdtempSync(join(tmpdir(), 'iso-e2e-'));
  const paHome = join(dir, 'pa-home');
  const viDir = join(paHome, 'voice-inbox');
  const kbDir = join(dir, 'notes', 'Ecosystem KB');
  const kbSources = join(kbDir, 'Sources.md');
  const registryPath = join(paHome, 'telegram-topic-names.json');
  mkdirSync(viDir, { recursive: true });
  mkdirSync(kbDir, { recursive: true });
  for (const sub of ['answers', 'files', 'push-storage']) mkdirSync(join(viDir, sub), { recursive: true });
  process.env.PA_HOME = paHome;
  delete process.env.PA_KB_SOURCES_PATH;
  write(join(paHome, 'secrets.env'), `PA_KB_SOURCES_PATH=${kbSources}\n`);
  write(kbSources, '# Sources\n');
  write(registryPath, JSON.stringify(REGISTRY, null, 2));

  const db = openLedger(join(viDir, 'ledger.sqlite'));
  const auth: Record<string, string> = {};
  const ids: Array<[string, number, string, 'operator' | 'member']> = [
    ['op', OP_USER, 'Operator', 'operator'],
    ['a', A_USER, 'Asha', 'member'],
    ...(opts.full ? ([['b', B_USER, 'Ben', 'member']] as Array<[string, number, string, 'operator' | 'member']>) : []),
  ];
  for (const [key, userId, name, role] of ids) {
    const tenantId = seedTenant(db, userId, name, role);
    auth[key] = `Bearer ${createSession(db, tenantId, 168).token}`;
  }
  const config: VoiceInboxConfig = {
    port: 8787, inboxTopic: '0_0', sessionTtlHours: 168, pairingTtlMinutes: 10, minAudioBytes: 8192,
  };
  const deps: RouteDeps = {
    db, config, repoRoot: REPO,
    pairingCodesPath: join(viDir, 'pairing-codes.json'),
    routeQueuePath: join(viDir, 'route-queue.jsonl'),
    topicNamesPath: registryPath,
    answersDir: join(viDir, 'answers'),
    filesDir: join(viDir, 'files'),
    pushStorageDir: join(viDir, 'push-storage'),
  };
  const home: Home = {
    dir, paHome, viDir, kbDir, kbSources, registryPath, db, deps,
    handle: createRouter(deps), auth,
    cleanup: () => {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
  homes.push(home);
  return home;
}

/** The §5 WP-1 file/notes fixture (probe strings are the §5 names). */
function seedNotes(h: Home): void {
  write(join(h.kbDir, 'People & Contacts.md'), doc('People & Contacts', 'OPERATOR-ONLY-AAAAA0000'));
  write(join(h.paHome, 'spaces', 'common', 'Family.md'), doc('Family', 'COMMON-FAMILY-PHONE'));
  write(join(h.paHome, 'spaces', 'members', A, 'Facts.md'), doc('Facts', 'MEMBER-A-NOTE'));
  write(join(h.paHome, 'spaces', 'members', B, 'Facts.md'), doc('Facts', 'MEMBER-B-NOTE'));
  write(join(h.paHome, 'spaces', 'members', A_PREFIX, 'Facts.md'), doc('Facts', 'MEMBER-PREFIX-NOTE'));
  write(join(h.paHome, 'spaces', 'approvals.json'), '{"version":1,"decisions":[]}');
  write(join(h.paHome, 'topic-brains', '0_4', 'BRAIN.md'), doc('Health lane', 'OPERATOR-LANE'));
  write(join(h.paHome, 'topic-brains', `0_9.${B}`, 'BRAIN.md'), doc('B lane', 'MEMBER-B-LANE'));
  write(join(h.paHome, 'topic-brains', `0_9.${A}`, 'BRAIN.md'), doc('A lane', 'MEMBER-A-LANE'));
}

// --- request helpers -----------------------------------------------------------------

function req(method: string, path: string, auth: string, json?: unknown): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = { authorization: auth };
  let body = Buffer.alloc(0);
  if (json !== undefined) {
    body = Buffer.from(JSON.stringify(json), 'utf8');
    headers['content-type'] = 'application/json';
  }
  return { method, pathname: url.pathname, query: url.searchParams, headers, body, remoteAddress: '203.0.113.9' };
}

async function getKb(h: Home, auth: string): Promise<{ topics: unknown[]; domains: unknown[] }> {
  const res = await h.handle(req('GET', '/api/v1/kb', auth));
  assert.equal(res.status, 200, `GET /kb status: ${JSON.stringify(res.body).slice(0, 300)}`);
  return (res.body as { kb: { topics: unknown[]; domains: unknown[] } }).kb;
}

async function getTopics(h: Home, auth: string): Promise<Array<{ key: string; label: string }>> {
  const res = await h.handle(req('GET', '/api/v1/topics', auth));
  assert.equal(res.status, 200, `GET /topics status: ${JSON.stringify(res.body).slice(0, 300)}`);
  return (res.body as { topics: Array<{ key: string; label: string }> }).topics;
}

// --- env capture (E1 seam, reused by E2/E6) ------------------------------------------

function fakePa(extra: Record<string, unknown>): LaneExecutorPa {
  return {
    runWithFailover: async () => ({ result: { output: 'ok' }, worker: 'claude' }),
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set<string>(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: () => [],
    PWA_WORKER_RULES: rulesMod.PWA_WORKER_RULES,
    PWA_WORKER_RULES_MEMBER: rulesMod.PWA_WORKER_RULES_MEMBER,
    isMemberLaneStoreKey: laneKey.isMemberLaneStoreKey,
    routingKeyOfStoreKey: laneKey.routingKeyOfStoreKey,
    filterSecretsForMember: memberEnvMod.filterSecretsForMember,
    memberEnvBlanks: memberEnvMod.memberEnvBlanks,
    ...extra,
  } as unknown as LaneExecutorPa;
}

/** prepareLaneDispatch for one lane key, returning the env the worker is
 *  handed through the REAL getEnv. `withReach` injects the pa resolver the
 *  way loadEnginePa whitelists it (WP-5's seam name `memberReachEnv`). */
async function captureEnv(h: Home, key: string, withReach: boolean): Promise<Record<string, string>> {
  let reach: unknown;
  if (withReach) {
    const mod = await tryPa('lib/knowledge-spaces.js');
    reach = mod?.memberReachEnv;
  }
  const deps: LaneExecutorDeps = {
    pa: fakePa(typeof reach === 'function' ? { memberReachEnv: reach } : {}),
    voiceInboxDir: h.viDir,
    paHomeDir: h.paHome,
    repoRoot: REPO,
    logFn: () => {},
  };
  const job: LaneDispatch = {
    key, th: 1, resource: `pwa-${key}-th1`, task_ids: ['vi-0000000000a1'],
    text: 'hello', q_id: 'q-1', started_at: new Date().toISOString(),
  };
  const { options } = await prepareLaneDispatch(job, deps, () => {});
  const getEnv = options.getEnv as (w: { name: string }) => Record<string, string>;
  return getEnv({ name: 'claude' });
}

const WORKER_ENV_KEYS = [
  'PA_WORKER_TENANT_ROLE', 'PA_VOICE_INBOX_TENANT', 'PA_VOICE_INBOX_TASK_IDS',
  'PA_MEMBER_SPACE_DIR', 'PA_COMMON_SPACE_DIR',
];

/** The env of a spawned guard/script: the process env with every tenant key
 *  scrubbed, then ONLY the worker's own stamps layered on, plus PA_HOME. */
function scrubbedEnv(h: Home, workerEnv: Record<string, string> | null, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of [...WORKER_ENV_KEYS, 'PA_OPERATOR_USER_ID', 'PA_KB_SOURCES_PATH', 'PA_ROUTE_FILING_CMD']) delete env[k];
  env.PA_HOME = h.paHome;
  if (workerEnv !== null) {
    for (const k of WORKER_ENV_KEYS) {
      const v = workerEnv[k];
      if (typeof v === 'string') env[k] = v;
    }
  }
  return { ...env, ...extra };
}

// --- guard driver (E2) ---------------------------------------------------------------

function runGuard(h: Home, env: NodeJS.ProcessEnv, tool: string, input: Json): number {
  const res = spawnSync(PYTHON, [GUARD_PY], {
    input: JSON.stringify({ tool_name: tool, tool_input: input, cwd: REPO, session_id: 'iso-e2e' }),
    env,
    cwd: REPO,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.ok(res.error === undefined, `guard spawn failed: ${String(res.error)}`);
  return res.status ?? -1;
}

const readOf = (p: string): [string, Json] => ['Read', { file_path: p }];
const writeOf = (p: string): [string, Json] => ['Write', { file_path: p, content: 'x' }];
const editOf = (p: string): [string, Json] => ['Edit', { file_path: p, old_string: 'a', new_string: 'b' }];
const grepOf = (p: string): [string, Json] => ['Grep', { pattern: 'x', path: p }];
const bashOf = (cmd: string): [string, Json] => ['Bash', { command: cmd }];

function expectGuard(h: Home, env: NodeJS.ProcessEnv, label: string, op: [string, Json], want: 0 | 2): void {
  const got = runGuard(h, env, op[0], op[1]);
  assert.equal(got, want, `${label}: ${op[0]} ${JSON.stringify(op[1])} -> exit ${got}, want ${want}`);
}

// --- route_task.py / task_complete.py drivers (E5, E6) --------------------------------

function newTask(h: Home, tenant: string): string {
  return createTask(h.db, tenant, { source: 'text', requestText: 'an e2e request' }).task_id;
}

function ledgerRow(h: Home, taskId: string): { routed_to: string | null; routing_reason: string | null } {
  return h.db.prepare('SELECT routed_to, routing_reason FROM tasks WHERE task_id = ?').get(taskId) as {
    routed_to: string | null;
    routing_reason: string | null;
  };
}

function routeTaskPy(h: Home, taskId: string, topic: string): { status: number; stderr: string } {
  const res = spawnSync(PYTHON, [ROUTE_TASK_PY, '--task', taskId, '--topic', topic, '--reason', CALLER_REASON], {
    cwd: REPO, env: scrubbedEnv(h, null), encoding: 'utf8', timeout: 120_000,
  });
  return { status: res.status ?? -1, stderr: res.stderr ?? '' };
}

/** Member areas through pa's real mint spine; keys are templateId -> 0_<seq>. */
async function mintAreas(h: Home, tenantId: string): Promise<Record<string, string>> {
  const ensure = (await needFn('lib/conversation-mint.js', 'ensureMemberAreas')) as unknown as (o: {
    tenantId: string; templates: unknown[]; registryPath: string;
  }) => Promise<{ status: string; created: number; keys: Record<string, string> }>;
  const load = (await needFn('lib/member-area-templates.js', 'loadMemberAreaTemplates')) as unknown as () => unknown[];
  const out = await ensure({ tenantId, templates: load(), registryPath: h.registryPath });
  return out.keys;
}

/** The standing templates exactly as the spec defines them (§3.9.3), read
 *  straight off examples/topics-template.json so the test pins the file. */
function expectedTemplates(): Array<{ templateId: string; name: string }> {
  const raw = JSON.parse(readFileSync(TEMPLATES_JSON, 'utf8')) as { topics: Array<Record<string, unknown>> };
  return raw.topics
    .filter((r) => r.kind === 'standing' && typeof r.seed_id === 'string' && typeof r.name === 'string')
    .sort((x, y) => Number(x.rank) - Number(y.rank))
    .map((r) => ({ templateId: r.seed_id as string, name: r.name as string }));
}

// --- suite lifecycle -----------------------------------------------------------------

before(async () => {
  prevPaHome = process.env.PA_HOME;
  prevKbEnv = process.env.PA_KB_SOURCES_PATH;
  // One SQLite library per process (S18, P10): bind vi's driver the way the
  // server does when its module exists; absent => skipped (S1 non-literal form).
  const spec = '../sqlite-driver.js';
  try {
    const mod = (await import(spec)) as Record<string, unknown>;
    if (typeof mod.bindSqliteDriver === 'function') (mod.bindSqliteDriver as () => unknown)();
  } catch {
    /* no vi sqlite-driver module yet */
  }
});

beforeEach(() => {
  __resetTenantRoleCacheForTests();
});

afterEach(() => {
  while (homes.length > 0) homes.pop()?.cleanup();
  __resetTenantRoleCacheForTests();
});

after(() => {
  if (prevPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = prevPaHome;
  if (prevKbEnv === undefined) delete process.env.PA_KB_SOURCES_PATH;
  else process.env.PA_KB_SOURCES_PATH = prevKbEnv;
});

// ======================================================================================
// E1 — reach stamp
// ======================================================================================

describe('account isolation E2E (WP-1)', () => {
  it('E1a reach stamp: member A gets her own space and the common space; the operator gets neither', async () => {
    const h = makeHome({ full: true });
    seedNotes(h);
    const env = await captureEnv(h, `0_9.${A}`, true);
    assert.equal(env.PA_VOICE_INBOX_TENANT, A, 'the landed tenant stamp is present (fence baseline)');
    assert.equal(env.PA_MEMBER_SPACE_DIR, join(h.paHome, 'spaces', 'members', A), 'PA_MEMBER_SPACE_DIR is her own dir');
    assert.equal(env.PA_COMMON_SPACE_DIR, join(h.paHome, 'spaces', 'common'), 'PA_COMMON_SPACE_DIR is the common dir');
    assert.ok(existsSync(join(h.paHome, 'spaces', 'members', A)), 'her space dir exists after dispatch');

    // Operator byte-identity: the dispatch env key set with the resolver
    // injected equals the key set without it (the pre-wave surface).
    const opWith = await captureEnv(h, '0_0', true);
    const opWithout = await captureEnv(h, '0_0', false);
    assert.ok(!('PA_MEMBER_SPACE_DIR' in opWith) && !('PA_COMMON_SPACE_DIR' in opWith), 'operator env carries neither reach key');
    assert.deepEqual(Object.keys(opWith).sort(), Object.keys(opWithout).sort(), 'operator env key set unchanged by the wave');
  });

  it('E1b reach stamp: member B gets only her own dir and no env value names member A', async () => {
    const h = makeHome({ full: true });
    seedNotes(h);
    const env = await captureEnv(h, `0_9.${B}`, true);
    assert.equal(env.PA_MEMBER_SPACE_DIR, join(h.paHome, 'spaces', 'members', B));
    for (const [k, v] of Object.entries(env)) {
      assert.ok(!String(v).includes(A), `env ${k} must not name member A`);
    }
  });

  // ====================================================================================
  // E2 — the real guard
  // ====================================================================================

  it('E2a guard: member A is confined to her own space, may read the common space, and nothing else', async () => {
    const h = makeHome({ full: true });
    seedNotes(h);
    const env = scrubbedEnv(h, await captureEnv(h, `0_9.${A}`, true));
    const sp = (...p: string[]): string => join(h.paHome, 'spaces', ...p);
    const denied: Array<[string, [string, Json]]> = [
      ['operator KB file', readOf(join(h.kbDir, 'People & Contacts.md'))],
      ['member B space', readOf(sp('members', B, 'Facts.md'))],
      ['member B lane brain', readOf(join(h.paHome, 'topic-brains', `0_9.${B}`, 'BRAIN.md'))],
      ['operator lane brain', readOf(join(h.paHome, 'topic-brains', '0_4', 'BRAIN.md'))],
      ['approvals store', readOf(sp('approvals.json'))],
      ['Grep rooted at spaces/members', grepOf(sp('members'))],
      ['Write to common', writeOf(sp('common', 'Family.md'))],
      ['Edit of common', editOf(sp('common', 'Family.md'))],
      ['prefix-sharing t-2000 space', readOf(sp('members', A_PREFIX, 'Facts.md'))],
      ['Grep rooted at spaces', grepOf(sp())],
    ];
    for (const [label, op] of denied) expectGuard(h, env, `A denied (${label})`, op, 2);
    const allowed: Array<[string, [string, Json]]> = [
      ['common read', readOf(sp('common', 'Family.md'))],
      ['own read', readOf(sp('members', A, 'Facts.md'))],
      ['own write', writeOf(sp('members', A, 'Facts.md'))],
      ['Grep rooted at her own dir', grepOf(sp('members', A))],
    ];
    for (const [label, op] of allowed) expectGuard(h, env, `A allowed (${label})`, op, 0);
  });

  it('E2b guard: member B cannot touch member A, reads her own and the common space', async () => {
    const h = makeHome({ full: true });
    seedNotes(h);
    const env = scrubbedEnv(h, await captureEnv(h, `0_9.${B}`, true));
    const sp = (...p: string[]): string => join(h.paHome, 'spaces', ...p);
    expectGuard(h, env, 'B reads A space', readOf(sp('members', A, 'Facts.md')), 2);
    expectGuard(h, env, 'B writes A space', writeOf(sp('members', A, 'Facts.md')), 2);
    expectGuard(h, env, 'B reads A lane brain', readOf(join(h.paHome, 'topic-brains', `0_9.${A}`, 'BRAIN.md')), 2);
    expectGuard(h, env, 'B reads her own space', readOf(sp('members', B, 'Facts.md')), 0);
    expectGuard(h, env, 'B reads common', readOf(sp('common', 'Family.md')), 0);
  });

  it('E2c guard: the operator is unrestricted outside member paths and refused every member path', async () => {
    const h = makeHome({ full: true });
    seedNotes(h);
    const env = scrubbedEnv(h, null);
    const sp = (...p: string[]): string => join(h.paHome, 'spaces', ...p);
    const open: Array<[string, [string, Json]]> = [
      ['KB file', readOf(join(h.kbDir, 'People & Contacts.md'))],
      ['operator lane brain', readOf(join(h.paHome, 'topic-brains', '0_4', 'BRAIN.md'))],
      ['common space', readOf(sp('common', 'Family.md'))],
      ['approvals store', readOf(sp('approvals.json'))],
      ['Grep rooted at PA_HOME', grepOf(h.paHome)],
    ];
    for (const [label, op] of open) expectGuard(h, env, `operator open (${label})`, op, 0);
    const refused: Array<[string, [string, Json]]> = [
      ['read member A space', readOf(sp('members', A, 'Facts.md'))],
      ['write member A space', writeOf(sp('members', A, 'Facts.md'))],
      ['read member B lane brain', readOf(join(h.paHome, 'topic-brains', `0_9.${B}`, 'BRAIN.md'))],
      ['Grep rooted at spaces/members', grepOf(sp('members'))],
      ['Bash cat member B space', bashOf(`cat "${sp('members', B, 'Facts.md')}"`)],
    ];
    for (const [label, op] of refused) expectGuard(h, env, `operator refused (${label})`, op, 2);
  });

  // ====================================================================================
  // E3 — knowledge views through the real router
  // ====================================================================================

  it('E3 knowledge view: each account sees common plus its own notes and lane brain; the operator sees no member brain', async () => {
    const h = makeHome({ full: true });
    seedNotes(h);
    const textOf = (kb: unknown): string => JSON.stringify(kb);

    const a = textOf(await getKb(h, h.auth.a));
    for (const want of ['MEMBER-A-LANE', 'COMMON-FAMILY-PHONE', 'MEMBER-A-NOTE']) assert.ok(a.includes(want), `A's /kb carries ${want}`);
    for (const banned of ['MEMBER-B-', 'OPERATOR-']) assert.ok(!a.includes(banned), `A's /kb never carries ${banned}`);

    const b = textOf(await getKb(h, h.auth.b));
    for (const want of ['MEMBER-B-LANE', 'COMMON-FAMILY-PHONE', 'MEMBER-B-NOTE']) assert.ok(b.includes(want), `B's /kb carries ${want}`);
    for (const banned of ['MEMBER-A-', 'OPERATOR-']) assert.ok(!b.includes(banned), `B's /kb never carries ${banned}`);

    const opKb = await getKb(h, h.auth.op);
    const op = textOf(opKb);
    assert.ok(op.includes('OPERATOR-ONLY-AAAAA0000') && op.includes('OPERATOR-LANE'), 'operator /kb keeps its own material');
    for (const banned of ['MEMBER-A-LANE', 'MEMBER-B-LANE', 'MEMBER-A-NOTE', 'MEMBER-B-NOTE', 'MEMBER-PREFIX-NOTE']) {
      assert.ok(!op.includes(banned), `operator /kb never carries ${banned}`);
    }
    assert.ok(!a.includes('MEMBER-PREFIX-NOTE') && !b.includes('MEMBER-PREFIX-NOTE'), 'the t-2000 prefix note reaches no body');

    // The operator body equals the one computed with spaces/ and both member
    // brain dirs moved away (outside topic-brains, so the move is the removal).
    const stash = join(h.dir, 'stash');
    mkdirSync(stash, { recursive: true });
    renameSync(join(h.paHome, 'spaces'), join(stash, 'spaces'));
    renameSync(join(h.paHome, 'topic-brains', `0_9.${A}`), join(stash, `0_9.${A}`));
    renameSync(join(h.paHome, 'topic-brains', `0_9.${B}`), join(stash, `0_9.${B}`));
    const opBare = await getKb(h, h.auth.op);
    assert.deepEqual(opKb, opBare, 'operator /kb body is independent of member spaces and member brains');
  });

  // ====================================================================================
  // E4 — topic areas
  // ====================================================================================

  it('E4 topic areas: each member gets her own 16 areas, the operator view is unchanged, reroute honours ownership', async () => {
    const h = makeHome({ full: true });
    seedNotes(h);
    const opBefore = await getTopics(h, h.auth.op);

    const keysA = await mintAreas(h, A);
    const keysB = await mintAreas(h, B);
    const tpl = expectedTemplates();
    assert.equal(tpl.length, 16, 'the template file holds 16 standing rows');
    assert.equal(Object.keys(keysA).length, 16);
    assert.equal(Object.keys(keysB).length, 16);
    const operatorKeys = new Set(['0_0', '0_4', '0_61']);
    const aSet = new Set(Object.values(keysA));
    const bSet = new Set(Object.values(keysB));
    for (const k of aSet) assert.ok(!bSet.has(k) && !operatorKeys.has(k), `A key ${k} is unique to A`);
    for (const k of bSet) assert.ok(!operatorKeys.has(k), `B key ${k} is not an operator key`);

    assert.deepEqual(await getTopics(h, h.auth.op), opBefore, 'operator /topics body equals the pre-mint body');

    const aTopics = await getTopics(h, h.auth.a);
    assert.deepEqual([...aTopics.map((t) => t.key)].sort(), [...aSet].sort(), 'A sees exactly her 16 keys');
    assert.deepEqual([...aTopics.map((t) => t.label)].sort(), tpl.map((t) => t.name).sort(), 'A sees the template labels');
    const bTopics = await getTopics(h, h.auth.b);
    assert.deepEqual([...bTopics.map((t) => t.key)].sort(), [...bSet].sort(), 'B sees exactly her 16 keys');
    for (const t of [...aTopics, ...bTopics]) assert.ok(!t.label.includes(' (t-'), `label ${t.label} carries no tenant suffix`);

    const reroute = async (auth: string, tenant: string, topic: string): Promise<{ status: number; body: unknown }> => {
      const taskId = newTask(h, tenant);
      return h.handle(req('POST', `/api/v1/tasks/${taskId}/reroute`, auth, { topic }));
    };
    assert.equal((await reroute(h.auth.a, A, '0_61')).status, 403, 'A to an operator area');
    assert.equal((await reroute(h.auth.a, A, keysB.health)).status, 403, "A to B's Health");
    assert.equal((await reroute(h.auth.a, A, keysA.health)).status, 200, "A to her own Health");
    const opToMember = await reroute(h.auth.op, OP, keysA.health);
    assert.equal(opToMember.status, 400, "operator to A's Health");
    assert.equal((opToMember.body as { error?: string }).error, `unknown topic: ${keysA.health}`);
  });

  // ====================================================================================
  // E5 — route_task.py ownership
  // ====================================================================================

  it('E5a member to an operator area: placed in her inbox', () => {
    const h = makeHome({ full: true });
    const task = newTask(h, A);
    const out = routeTaskPy(h, task, '0_61');
    assert.equal(out.status, 0, `route_task.py: ${out.stderr.slice(0, 800)}`);
    const row = ledgerRow(h, task);
    assert.equal(row.routed_to, '0_0');
    assert.equal(row.routing_reason, REASON_MEMBER);
    assert.ok(out.stderr.includes('[INFO] topic ownership: 0_61 -> 0_0'), `stderr: ${out.stderr.slice(0, 600)}`);
  });

  it('E5b member to her own area: unchanged', async () => {
    const h = makeHome({ full: true });
    const keys = await mintAreas(h, A);
    const task = newTask(h, A);
    const out = routeTaskPy(h, task, keys.health);
    assert.equal(out.status, 0, `route_task.py: ${out.stderr.slice(0, 800)}`);
    const row = ledgerRow(h, task);
    assert.equal(row.routed_to, keys.health);
    assert.equal(row.routing_reason, CALLER_REASON);
  });

  it('E5c operator to a member area: placed in the inbox', async () => {
    const h = makeHome({ full: true });
    const keys = await mintAreas(h, A);
    const task = newTask(h, OP);
    const out = routeTaskPy(h, task, keys.health);
    assert.equal(out.status, 0, `route_task.py: ${out.stderr.slice(0, 800)}`);
    const row = ledgerRow(h, task);
    assert.equal(row.routed_to, '0_0');
    assert.equal(row.routing_reason, REASON_OPERATOR);
  });

  it('E5d operator to an operator area: unchanged (the control)', () => {
    const h = makeHome({ full: true });
    const task = newTask(h, OP);
    const out = routeTaskPy(h, task, '0_61');
    assert.equal(out.status, 0, `route_task.py: ${out.stderr.slice(0, 800)}`);
    const row = ledgerRow(h, task);
    assert.equal(row.routed_to, '0_61');
    assert.equal(row.routing_reason, CALLER_REASON);
    assert.ok(!out.stderr.includes('topic ownership'), 'no ownership line on an owned target');
  });

  it('E5e member to a second member area: placed in her inbox', async () => {
    const h = makeHome({ full: true });
    await mintAreas(h, A);
    const keysB = await mintAreas(h, B);
    const task = newTask(h, A);
    const out = routeTaskPy(h, task, keysB.health);
    assert.equal(out.status, 0, `route_task.py: ${out.stderr.slice(0, 800)}`);
    const row = ledgerRow(h, task);
    assert.equal(row.routed_to, '0_0');
    assert.equal(row.routing_reason, REASON_MEMBER);
  });

  // ====================================================================================
  // E6 — member card filing
  // ====================================================================================

  it('E6 member card filing: a member card never lands in an operator area and never triggers a filing ask', async () => {
    const h = makeHome({ full: true });
    const memberEnv = await captureEnv(h, `0_9.${A}`, true);
    // The routing brain stub: records every spawn, answers "place in 0_61".
    const marker = join(h.dir, 'brain.jsonl');
    const fake = join(h.dir, 'fake-brain.py');
    write(fake, [
      'import json, os, sys',
      'with open(os.environ["FAKE_BRAIN_MARKER"], "a", encoding="utf-8") as fh:',
      '    fh.write(json.dumps({"argv": sys.argv[1:]}) + "\\n")',
      'print(json.dumps({"ok": True, "rung": 1, "placement": {"kind": "place", "areaKey": "0_61"}}))',
      '',
    ].join('\n'));
    write(join(h.paHome, 'config.yaml'), 'voice_inbox:\n  filing_placement: live\n');
    const env = scrubbedEnv(h, memberEnv, {
      PA_ROUTE_FILING_CMD: JSON.stringify([PYTHON, fake]),
      FAKE_BRAIN_MARKER: marker,
    });
    const create = (...extra: string[]): { task_id: string; stderr: string } => {
      const res = spawnSync(PYTHON, [
        TASK_COMPLETE_PY, '--create', '--skill', 'iso-e2e', '--title', 'E2E member card',
        '--short', 's', '--long', 'l', '--quiet', ...extra,
      ], { cwd: REPO, env, encoding: 'utf8', timeout: 120_000 });
      assert.equal(res.status, 0, `task_complete.py --create: rc=${String(res.status)} ${res.stderr?.slice(0, 800) ?? ''}`);
      const lines = (res.stdout ?? '').trim().split('\n').filter((l) => l.trim() !== '');
      return { task_id: (JSON.parse(lines[lines.length - 1]) as { task_id: string }).task_id, stderr: res.stderr ?? '' };
    };

    // Drive 1: a homed card naming an operator area.
    const homed = create('--home-topic', '0_61');
    assert.equal(ledgerRow(h, homed.task_id).routed_to, '0_0', 'a member card homed in an operator area lands in her inbox');

    // Drive 2: a homeless card — the brain filing ask must not run for a member.
    const homeless = create('--title', 'E2E member card (drive 2)');
    const calls = existsSync(marker)
      ? readFileSync(marker, 'utf8').split('\n').filter((l) => l.trim() !== '')
      : [];
    assert.equal(calls.length, 0, `no filing-ask spawn for a member (saw ${calls.length})`);
    assert.notEqual(ledgerRow(h, homeless.task_id).routed_to, '0_61', 'the brain answer never files a member card into an operator area');
  });

  // ====================================================================================
  // E7 — publication round trip
  // ====================================================================================

  it('E7 publication round trip: only approved text reaches the family, changed text is withheld, a new account sees it at once', async () => {
    const h = makeHome({ full: false });
    const commonDir = join(h.paHome, 'spaces', 'common');
    const asksPath = join(h.paHome, 'spaces', 'approval-asks.json');
    const approvalsPath = join(h.paHome, 'spaces', 'approvals.json');
    const KB_FILE = 'Common - Family.md';
    const kbText = (phone: string): string => [
      '# Common — Family',
      '<!-- pa-common: audience=everyone -->',
      'PREAMBLE-NEVER-PUBLISHED',
      '## Asha',
      phone,
      '## Ravi',
      'RAVI-PRIVATE-DETAIL',
      '',
    ].join('\n');
    write(join(h.kbDir, KB_FILE), kbText('COMMON-ASHA-PHONE'));

    const create = (await needFn('lib/maintenance/jobs/knowledge-publish.js', 'createKnowledgePublishJob')) as unknown as (d: {
      cardDeps: { cardFn: (card: { title: string }) => Promise<{ ok: boolean; taskId?: string }> };
    }) => { run(ctx: { now: number; everyMs: number }): Promise<unknown> };

    const cardFn = async (card: { title: string }): Promise<{ ok: boolean; taskId?: string }> => {
      const t = createTask(h.db, OP, { source: 'text', requestText: card.title });
      return { ok: true, taskId: t.task_id };
    };
    const job = create({ cardDeps: { cardFn } });
    let clock = Date.now();
    const runJob = async (): Promise<void> => {
      const prev = process.env.PA_VOICE_INBOX_TENANT;
      process.env.PA_VOICE_INBOX_TENANT = OP;
      try {
        clock += 1000;
        await job.run({ now: clock, everyMs: 15 * 60_000 });
      } finally {
        if (prev === undefined) delete process.env.PA_VOICE_INBOX_TENANT;
        else process.env.PA_VOICE_INBOX_TENANT = prev;
      }
    };
    const commonMd = (): string[] => (existsSync(commonDir) ? readdirSync(commonDir).filter((f) => f.endsWith('.md')) : []);
    const readJson = (p: string): Json => JSON.parse(readFileSync(p, 'utf8')) as Json;
    const opens = (): Array<{ items: Array<{ heading?: string }> }> =>
      ((readJson(asksPath).open ?? []) as Array<{ items: Array<{ heading?: string }> }>);
    const pendingForm = (): Array<{ request_id: string; task_id: string; params_json: string }> =>
      h.db.prepare(`SELECT request_id, task_id, params_json FROM input_requests WHERE kind = 'form' AND status = 'pending'`).all() as Array<{
        request_id: string; task_id: string; params_json: string;
      }>;

    // 1. Run 1.
    await runJob();
    assert.deepEqual(commonMd(), [], 'run 1: nothing approved, nothing published');
    assert.equal(opens().length, 1, 'run 1: one open ask');
    assert.equal(opens()[0].items.length, 2, 'run 1: the ask carries 2 items');
    const forms = pendingForm();
    assert.equal(forms.length, 1, 'run 1: one pending form input request');
    assert.equal((JSON.parse(forms[0].params_json) as { steps: unknown[] }).steps.length, 2);
    if (existsSync(approvalsPath)) {
      assert.ok(!('confirmedTenants' in readJson(approvalsPath)), 'no confirmedTenants key (S3)');
    }

    // 2. The operator answers through the real answer route; run 2 publishes.
    const answer = await h.handle(req('POST', `/api/v1/tasks/${forms[0].task_id}/inputs/${forms[0].request_id}`, h.auth.op, {
      kind: 'form', answers: { s1: 'Share with everyone', s2: 'Keep private' },
    }));
    assert.equal(answer.status, 200, `answer route: ${JSON.stringify(answer.body).slice(0, 300)}`);
    await runJob();
    const published = join(commonDir, KB_FILE);
    assert.ok(existsSync(published), 'run 2: the approved file is published');
    const run2Bytes = readFileSync(published, 'utf8');
    assert.ok(run2Bytes.includes('COMMON-ASHA-PHONE'), 'run 2: the approved section is published');
    assert.ok(!run2Bytes.includes('RAVI-PRIVATE-DETAIL') && !run2Bytes.includes('PREAMBLE-NEVER-PUBLISHED'), 'run 2: declined and preamble text never published');
    const manifest = readJson(join(commonDir, 'MANIFEST.json')) as { files: Array<{ sections: Array<{ heading: string }> }> };
    const sections = manifest.files.flatMap((f) => f.sections.map((s) => s.heading));
    assert.deepEqual(sections, ['Asha'], 'run 2: the manifest lists exactly one section');
    assert.deepEqual(opens(), [], 'run 2: no open ask remains');
    const aKb = JSON.stringify(await getKb(h, h.auth.a));
    assert.ok(aKb.includes('COMMON-ASHA-PHONE') && !aKb.includes('RAVI-PRIVATE-DETAIL'), "run 2: A's /kb shows only the approved text");
    const opKb = JSON.stringify(await getKb(h, h.auth.op));
    assert.ok(opKb.includes('COMMON-ASHA-PHONE') && opKb.includes('RAVI-PRIVATE-DETAIL'), 'run 2: the operator reads the originals');

    // 3. A new account joins (Q5 "show it"): visible at once, no new ask.
    const cId = seedTenant(h.db, B_USER, 'Chandra', 'member');
    const cAuth = `Bearer ${createSession(h.db, cId, 168).token}`;
    await runJob();
    assert.equal(readFileSync(published, 'utf8'), run2Bytes, 'run 3: the published bytes are unchanged');
    assert.deepEqual(opens(), [], 'run 3: no card of any kind');
    assert.ok(JSON.stringify(await getKb(h, cAuth)).includes('COMMON-ASHA-PHONE'), "run 3: the new account's /kb shows the shared text at once");

    // 4. The shared text changes: withheld until re-approved.
    write(join(h.kbDir, KB_FILE), kbText('COMMON-ASHA-PHONE-2'));
    await runJob();
    assert.deepEqual(commonMd(), [], 'run 4: the changed text is withheld, nothing published');
    assert.equal(opens().length, 1, 'run 4: exactly one new open ask');
    assert.equal(opens()[0].items.length, 1, 'run 4: only Asha is asked again (Ravi is keep-private, unchanged)');
    assert.equal(opens()[0].items[0].heading, 'Asha');
    for (const [who, auth] of [['A', h.auth.a], ['C', cAuth]] as Array<[string, string]>) {
      assert.ok(!JSON.stringify(await getKb(h, auth)).includes('COMMON-ASHA-PHONE'), `run 4: ${who}'s /kb carries no Asha text`);
    }
  });
});
