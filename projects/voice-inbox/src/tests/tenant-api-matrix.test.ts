/**
 * Tenant API matrix (member-tenant leak-fence WP-11, spec §3.5).
 *
 * The §3.5 disposition table as a REGRESSION PIN, not a one-time audit: a
 * member-role session drives the REAL router (real ledger, real session JWTs,
 * real subscription file, real topic-names file) against every audited
 * endpoint and asserts the settled disposition:
 *
 *   | Endpoint                       | Member disposition                       |
 *   |--------------------------------|------------------------------------------|
 *   | GET /system/status             | canned empty/degraded shape, no collector |
 *   | GET /system/attention|activity| canned empty lists                      |
 *   | GET /system/failure?id=        | canned empty (404) — see the branch-reachability finding in that test |
 *   | GET /topics                    | empty list                                |
 *   | GET /settings/models           | 403 (mirrors the PATCH gate)              |
 *   | POST /doctor/run, GET /doctor/status | 403 both                            |
 *   | POST /push/unsubscribe         | ownership-scoped (tenant match)           |
 *   | POST /push/test                | 403                                       |
 *   | GET /kb                        | own lane brains only; no KB files (2026-11-23) |
 *
 * Plus the audited-clean 404-cloak id routes (task detail, conversation
 * detail, audio, list-empty) so the whole matrix stays pinned.
 *
 * Red-first: every disposition row was RED against the pre-fence router
 * (member saw the rich operator status/topics/models/failure payloads and
 * could delete a foreign push subscription) before the WP-11 gates landed.
 *
 * Operator rows: the operator leg of each contrast proves the fixture works
 * AND that the operator path keeps its pre-wave behavior (byte-identity is
 * additionally pinned by the untouched routes.test.ts / system-view.test.ts /
 * settings-models-api.test.ts suites). POST /push/test has NO operator leg
 * here — it shells out to the real pa CLI (routes.test.ts precedent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { SystemStatus } from '../system-status.js';
import type { KbRoots } from '../kb.js';
import {
  __resetTenantRoleCacheForTests,
  createTask,
  openLedger,
  upsertTenant,
} from '../ledger.js';
import { createSession } from '../identity.js';
import type { VoiceInboxConfig } from '../config.js';
import type { SystemLaneRow, SystemSurfaceDeps } from '../system-surface.js';
import { createScreencastInputStore, type ScreencastInputStore } from '../screencast-input-store.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-tenant-api-matrix';

const OPERATOR_USER = 424242;
const MEMBER_USER = 700100;
const SECRET_TASK_TITLE = 'Operator Private Task vi-opsecret';
const SECRET_BRIEF = 'operator failure brief vi-opbrief';
const SECRET_LAST_ERROR = 'OPERATOR LAST ERROR vi-operror';

// --- fixtures -----------------------------------------------------------------------

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  operatorAuth: string;
  memberAuth: string;
  memberTenantId: string;
  statusCounter: { n: number };
  surfaceCounter: { kinds: string[] };
  cleanup: () => void;
}

function richStatus(): SystemStatus {
  return {
    generated_at: 1700000000000,
    threads: {
      running_count: 1,
      queued_count: 2,
      running: [{ topic: '0_0', id: 'vi-opsecrettask', title: SECRET_TASK_TITLE, updatedAt: '2026-11-18T00:00:00Z' }],
      queued: [{ topic: '0_0', id: 'vi-opqueu', title: 'Queued operator errand', updatedAt: '2026-11-18T00:00:00Z' }],
      by_status: { done: 3, running: 1 },
      active_topic_count: 2,
      total_topic_count: 7,
    },
    workers: {
      processes: [{ pid: 4321, alive: true, worker: 'pa-secret', skill: 'secret-skill', startedAt: '2026-11-18T00:00:00Z', rss_bytes: 999999 }],
      alive_count: 1,
      slot_used: 1,
      slot_ceiling: 4,
      slot_ceiling_derived: false,
    },
    health: { catchup_pid: 99, catchup_alive: true },
    system: {
      cpu_percent: 42.5,
      cpu_count: 8,
      mem_total: 16_000_000_000,
      mem_used: 8_000_000_000,
      mem_percent: 50,
      disks: { 'C:': { total: 1, used: 1, free: 0, percent: 100 } },
      boot_time: 1690000000,
      uptime_secs: 123456,
    },
    assistant_mem_bytes: 777_777_777,
    pa_dir_size: { bytes: 123_456_789, files: 33_000, computed_at: 1700000000000 },
  };
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-tenant-api-matrix-'));
  const priorPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir; // settings-models + doctor reads stay inside the fixture
  __resetTenantRoleCacheForTests();

  const db = openLedger(join(dir, 'ledger.sqlite'));
  mkdirSync(join(dir, 'push-storage'), { recursive: true });
  mkdirSync(join(dir, 'answers'), { recursive: true });
  mkdirSync(join(dir, 'files'), { recursive: true });
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({
      '-1001234567890': {
        0: { name: 'General', description: '' },
        1040: { name: 'Inbox', description: '' },
        2002: { name: 'Errands', description: 'personal errands topic' },
      },
    }),
    'utf8'
  );
  // Operator-side paHome fixtures the member leg must never surface: one
  // failing maintenance job + one failed lane + one infra alert.
  const paHomeDir = join(dir, 'pahome-fixture');
  mkdirSync(paHomeDir, { recursive: true });
  writeFileSync(
    join(paHomeDir, 'maintenance-state.json'),
    JSON.stringify({
      jobs: {
        'failing-job': {
          firstSeenAt: '2026-11-18T00:00:00Z',
          lastAttemptAt: '2026-11-18T01:00:00Z',
          lastRunAt: '2026-11-18T01:00:00Z',
          lastOutcome: 'failed',
          lastSkipReason: null,
          consecutiveFailures: 2,
          lastError: SECRET_LAST_ERROR,
        },
      },
    }),
    'utf8'
  );
  writeFileSync(
    join(paHomeDir, 'infra-alerts.json'),
    JSON.stringify({
      'alert-secret': {
        subject: 'Operator infra subject vi-opalert',
        body: SECRET_LAST_ERROR,
        refId: 's-opsecretabc123',
        laneId: null,
        brief: null,
        taskId: 'vi-opsecrettask',
        at: new Date().toISOString(),
      },
    }),
    'utf8'
  );

  const statusCounter = { n: 0 };
  const surfaceCounter = { kinds: [] as string[] };
  const surfaceDeps: SystemSurfaceDeps = {
    paHomeDir,
    readAsyncWorkFn: async (): Promise<SystemLaneRow[]> => [
      {
        laneId: 'lane-opsecret',
        taskId: 'vi-opsecrettask',
        brief: SECRET_BRIEF,
        state: 'failed',
        startedAt: '2026-11-18T00:00:00Z',
        lastTransitionAt: '2026-11-18T00:05:00Z',
        live: false,
        note: SECRET_LAST_ERROR,
      },
    ],
    doctorStatusFn: () => null,
  };

  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 100,
  };
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: dir, // no pa/scripts/doctor/doctor.sh and no pa/dist here: the doctor/run and push/test shells fail fast, never fork
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    pushStorageDir: join(dir, 'push-storage'),
    systemStatusFn: async () => {
      statusCounter.n += 1;
      return richStatus();
    },
    systemSurfaceFn: async (kind: 'attention' | 'activity') => {
      surfaceCounter.kinds.push(kind);
      return kind === 'attention'
        ? { ok: true as const, attention: [{ id: 'job-failing-job', kind: 'job-failing', title: 'Job failing-job keeps failing', detail: SECRET_LAST_ERROR, at: '2026-11-18T01:00:00Z', taskId: null }] }
        : { ok: true as const, activity: [{ id: 'job-failing-job', kind: 'maintenance', title: 'Job failing-job', detail: SECRET_LAST_ERROR, at: '2026-11-18T01:00:00Z', state: 'failed' }] };
    },
    systemSurfaceDeps: surfaceDeps,
  };

  const operatorTenant = upsertTenant(db, {
    telegramUserId: OPERATOR_USER,
    telegramChatId: -1001234567890,
    displayName: 'Operator',
  });
  db.prepare(`UPDATE tenants SET role = 'operator' WHERE tenant_id = ?`).run(operatorTenant.tenant_id);
  const memberTenant = upsertTenant(db, {
    telegramUserId: MEMBER_USER,
    telegramChatId: -100700100,
    displayName: 'Family Member',
  });
  db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(memberTenant.tenant_id);

  const operatorToken = createSession(db, operatorTenant.tenant_id, 168).token;
  const memberToken = createSession(db, memberTenant.tenant_id, 168).token;

  return {
    dir,
    db,
    deps,
    handle: createRouter(deps),
    operatorAuth: `Bearer ${operatorToken}`,
    memberAuth: `Bearer ${memberToken}`,
    memberTenantId: memberTenant.tenant_id,
    statusCounter,
    surfaceCounter,
    cleanup: () => {
      process.env.PA_HOME = priorPaHome;
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface ReqOptions {
  auth?: string;
  json?: unknown;
  body?: Buffer;
  contentType?: string;
}

function makeReq(fx: Fixture, method: string, path: string, opts: ReqOptions = {}): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (opts.auth) headers['authorization'] = opts.auth;
  let body = opts.body;
  if (opts.json !== undefined) {
    body = Buffer.from(JSON.stringify(opts.json), 'utf8');
    headers['content-type'] = 'application/json';
  }
  if (opts.contentType) headers['content-type'] = opts.contentType;
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers,
    body: body ?? Buffer.alloc(0),
    remoteAddress: '203.0.113.9',
  };
}

function subscriptionsFile(fx: Fixture): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(join(fx.dir, 'push-storage', 'push-subscriptions.json'), 'utf8')) as
    Array<Record<string, unknown>>;
}

function seedSubscriptions(fx: Fixture): { memberEndpoint: string; operatorEndpoint: string; legacyEndpoint: string } {
  const memberEndpoint = 'https://push.example/member-device';
  const operatorEndpoint = 'https://push.example/operator-device';
  const legacyEndpoint = 'https://push.example/legacy-device';
  writeFileSync(
    join(fx.dir, 'push-storage', 'push-subscriptions.json'),
    JSON.stringify([
      { endpoint: memberEndpoint, keys: { p256dh: 'k-m', auth: 'a-m' }, tenantId: fx.memberTenantId },
      { endpoint: operatorEndpoint, keys: { p256dh: 'k-o', auth: 'a-o' }, tenantId: 't-424242' },
      // A pre-tenant-stamping legacy row: no owner on file.
      { endpoint: legacyEndpoint, keys: { p256dh: 'k-l', auth: 'a-l' } },
    ]),
    'utf8'
  );
  return { memberEndpoint, operatorEndpoint, legacyEndpoint };
}

function endpointOf(subs: Array<Record<string, unknown>>, name: string): Record<string, unknown> | undefined {
  return subs.find((s) => String(s['endpoint']).includes(name));
}

function multipart(body: Buffer): { body: Buffer; contentType: string } {
  const boundary = 'matrixboundary7351';
  const chunks: Buffer[] = [];
  chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="clip.m4a"\r\nContent-Type: audio/mp4\r\n\r\n`, 'utf8'));
  chunks.push(body);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

// --- the §3.5 matrix ----------------------------------------------------------------

describe('member disposition matrix (WP-11 §3.5)', () => {
  it('GET /system/status — canned empty/degraded shape, the collector seam is never consulted', async () => {
    const fx = makeFixture();
    try {
      const res = await fx.handle(makeReq(fx, 'GET', '/api/v1/system/status', { auth: fx.memberAuth }));
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; status: SystemStatus };
      assert.equal(body.ok, true);
      const s = body.status;
      assert.equal(s.threads.running_count, 0);
      assert.equal(s.threads.queued_count, 0);
      assert.deepEqual(s.threads.running, []);
      assert.deepEqual(s.threads.queued, []);
      assert.deepEqual(s.threads.by_status, {});
      assert.deepEqual(s.workers.processes, []);
      assert.equal(s.workers.alive_count, 0);
      assert.equal(s.health.catchup_alive, false);
      assert.equal(s.health.catchup_pid, null);
      assert.deepEqual(s.system.disks, {});
      assert.equal(s.system.mem_total, 0);
      assert.equal(s.pa_dir_size.bytes, 0);
      // None of the operator payload's identifying strings may leak through.
      const raw = JSON.stringify(body);
      assert.ok(!raw.includes('vi-opsecret'), 'member /system/status must not carry operator task ids');
      assert.ok(!raw.includes('pa-secret'), 'member /system/status must not carry operator worker rows');
      assert.ok(!raw.includes('4321'), 'member /system/status must not carry operator pids');
      // The short-circuit never consults the collector seam (the spy backs the
      // operator route in the operator suites; a call here means the fence is gone).
      const memberCalls = fx.statusCounter.n;
      const op = await fx.handle(makeReq(fx, 'GET', '/api/v1/system/status', { auth: fx.operatorAuth }));
      assert.equal(op.status, 200);
      const opBody = op.body as { status: SystemStatus };
      assert.equal(opBody.status.threads.running_count, 1, 'operator contrast: rich status still served');
      assert.ok(JSON.stringify(opBody).includes(SECRET_TASK_TITLE), 'operator contrast: fixture proved live');
      assert.equal(fx.statusCounter.n - memberCalls, 1, 'operator request hit the collector exactly once; member hit it zero times');
    } finally {
      fx.cleanup();
    }
  });

  it('GET /system/attention and /system/activity — canned empty lists, surface never consulted', async () => {
    const fx = makeFixture();
    try {
      const attention = await fx.handle(makeReq(fx, 'GET', '/api/v1/system/attention', { auth: fx.memberAuth }));
      assert.equal(attention.status, 200);
      assert.deepEqual(attention.body, { ok: true, attention: [] });
      const activity = await fx.handle(makeReq(fx, 'GET', '/api/v1/system/activity', { auth: fx.memberAuth }));
      assert.equal(activity.status, 200);
      assert.deepEqual(activity.body, { ok: true, activity: [] });
      assert.equal(fx.surfaceCounter.kinds.filter((k) => k === 'attention').length, 0, 'member must not reach the attention derivation');
      assert.equal(fx.surfaceCounter.kinds.filter((k) => k === 'activity').length, 0, 'member must not reach the activity derivation');

      const opAttention = await fx.handle(makeReq(fx, 'GET', '/api/v1/system/attention', { auth: fx.operatorAuth }));
      assert.equal(opAttention.status, 200);
      const opBody = opAttention.body as { attention: Array<{ detail: string }> };
      assert.equal(opBody.attention.length, 1, 'operator contrast: failing job still surfaces');
      assert.equal(opBody.attention[0].detail, SECRET_LAST_ERROR);
      assert.equal(fx.surfaceCounter.kinds.filter((k) => k === 'attention').length, 1, 'operator request hit the surface exactly once');
    } finally {
      fx.cleanup();
    }
  });

  it('GET /system/failure?id= — canned empty (404) for member (WP-11 §3.5)', async () => {
    const fx = makeFixture();
    try {
      const res = await fx.handle(
        makeReq(fx, 'GET', '/api/v1/system/failure?id=job-failing-job', { auth: fx.memberAuth })
      );
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { ok: false, error: 'not found' });

      // WP-11 FINDING (reported, out of scope): the branch this disposition
      // gates on matches `rest.length === 3`, but the wire path the client
      // fetches (`app.js api('/system/failure?id=…')` → `/api/v1` prefix)
      // carries only TWO segments after v1 — so the /system/failure branch is
      // UNREACHABLE and EVERY session (operator included) answers the plain
      // fall-through 404 today. That is a PRE-EXISTING operator-surface
      // defect, not a WP-11 disposition: fixing it changes operator behavior
      // and is outside this WP's operator-byte-identity mandate. The member
      // gate sits ARMED inside the branch (`tenant.role !== 'operator'` →
      // 404), so the disposition holds both before and after a reachability
      // fix. WHEN that fix lands, flip this operator leg to a 200 assertion
      // against the fixture's `failing-job` lastError (the maintenance-state
      // fixture below is already seeded for it).
      const op = await fx.handle(
        makeReq(fx, 'GET', '/api/v1/system/failure?id=job-failing-job', { auth: fx.operatorAuth })
      );
      assert.equal(op.status, 404, 'pre-existing reachability defect: the branch never matches a 2-segment path');
      assert.deepEqual(op.body, { ok: false, error: 'not found' });
    } finally {
      fx.cleanup();
    }
  });

  it('GET /topics — empty list for member, full registry for operator', async () => {
    const fx = makeFixture();
    try {
      const res = await fx.handle(makeReq(fx, 'GET', '/api/v1/topics', { auth: fx.memberAuth }));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, topics: [] });

      const op = await fx.handle(makeReq(fx, 'GET', '/api/v1/topics', { auth: fx.operatorAuth }));
      assert.equal(op.status, 200);
      const opBody = op.body as { topics: Array<{ label: string }> };
      assert.ok(opBody.topics.length >= 3, 'operator contrast: registry still served');
      assert.ok(opBody.topics.some((t) => t.label === 'Errands'), 'operator contrast: personal topic names still served');
    } finally {
      fx.cleanup();
    }
  });

  it('GET /settings/models — 403 mirroring the PATCH gate; PATCH stays 403', async () => {
    const fx = makeFixture();
    try {
      const get = await fx.handle(makeReq(fx, 'GET', '/api/v1/settings/models', { auth: fx.memberAuth }));
      assert.equal(get.status, 403);
      assert.deepEqual(get.body, { ok: false, error: 'operator role required' });
      const patch = await fx.handle(
        makeReq(fx, 'PATCH', '/api/v1/settings/models', { auth: fx.memberAuth, json: { cli: {} } })
      );
      assert.equal(patch.status, 403);

      // Operator contrast: fail-open empty snapshot under the temp PA_HOME,
      // still 200 — the GET gate is member-only.
      const op = await fx.handle(makeReq(fx, 'GET', '/api/v1/settings/models', { auth: fx.operatorAuth }));
      assert.equal(op.status, 200);
      assert.equal((op.body as { ok: boolean }).ok, true);
    } finally {
      fx.cleanup();
    }
  });

  it('POST /doctor/run and GET /doctor/status — 403 both for member', async () => {
    const fx = makeFixture();
    try {
      const run = await fx.handle(makeReq(fx, 'POST', '/api/v1/doctor/run', { auth: fx.memberAuth, json: {} }));
      assert.equal(run.status, 403);
      assert.deepEqual(run.body, { ok: false, error: 'operator role required' });
      const status = await fx.handle(makeReq(fx, 'GET', '/api/v1/doctor/status', { auth: fx.memberAuth }));
      assert.equal(status.status, 403);
      assert.deepEqual(status.body, { ok: false, error: 'operator role required' });

      // Operator contrast: doctor/run answers its normal non-403 flow (this
      // fixture's repoRoot has no doctor.sh — the handler's own
      // doctor-not-installed answer, reached without any fork) and
      // doctor/status reads its lock/report state normally.
      const opRun = await fx.handle(makeReq(fx, 'POST', '/api/v1/doctor/run', { auth: fx.operatorAuth, json: {} }));
      assert.equal(opRun.status, 503);
      assert.deepEqual(opRun.body, { error: 'doctor-not-installed' });
      const opStatus = await fx.handle(makeReq(fx, 'GET', '/api/v1/doctor/status', { auth: fx.operatorAuth }));
      assert.equal(opStatus.status, 200);
    } finally {
      fx.cleanup();
    }
  });

  it('POST /push/unsubscribe — ownership-scoped: a member cannot delete another tenant\'s subscription', async () => {
    const fx = makeFixture();
    try {
      const { memberEndpoint, operatorEndpoint, legacyEndpoint } = seedSubscriptions(fx);

      // Member vs the OPERATOR's device: answered, but nothing deleted.
      const res = await fx.handle(
        makeReq(fx, 'POST', '/api/v1/push/unsubscribe', { auth: fx.memberAuth, json: { endpoint: operatorEndpoint } })
      );
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true });
      assert.ok(endpointOf(subscriptionsFile(fx), 'operator-device'), 'operator subscription must survive a member unsubscribe');

      // Member vs an UNOWNED legacy row: same answer, untouched.
      const resLegacy = await fx.handle(
        makeReq(fx, 'POST', '/api/v1/push/unsubscribe', { auth: fx.memberAuth, json: { endpoint: legacyEndpoint } })
      );
      assert.equal(resLegacy.status, 200);
      assert.ok(endpointOf(subscriptionsFile(fx), 'legacy-device'), 'unowned legacy row must survive a member unsubscribe');

      // Member vs HER OWN device: removed (ownership scoping, not a member block).
      const resOwn = await fx.handle(
        makeReq(fx, 'POST', '/api/v1/push/unsubscribe', { auth: fx.memberAuth, json: { endpoint: memberEndpoint } })
      );
      assert.equal(resOwn.status, 200);
      assert.deepEqual(resOwn.body, { ok: true });
      assert.ok(!endpointOf(subscriptionsFile(fx), 'member-device'), 'own subscription is removable');
      assert.ok(endpointOf(subscriptionsFile(fx), 'operator-device') && endpointOf(subscriptionsFile(fx), 'legacy-device'));

      // Operator byte-pin: unsubscribing his OWN device still answers {ok:true}
      // and removes it — the pre-wave behavior, unchanged.
      const op = await fx.handle(
        makeReq(fx, 'POST', '/api/v1/push/unsubscribe', { auth: fx.operatorAuth, json: { endpoint: operatorEndpoint } })
      );
      assert.equal(op.status, 200);
      assert.deepEqual(op.body, { ok: true });
      assert.ok(!endpointOf(subscriptionsFile(fx), 'operator-device'), 'operator own-device removal unchanged');
      assert.ok(endpointOf(subscriptionsFile(fx), 'legacy-device'), 'operator cannot remove the unowned row either');
    } finally {
      fx.cleanup();
    }
  });

  it('POST /push/test — 403 for member (operator leg not exercised: it shells out)', async () => {
    const fx = makeFixture();
    try {
      const res = await fx.handle(makeReq(fx, 'POST', '/api/v1/push/test', { auth: fx.memberAuth, json: {} }));
      assert.equal(res.status, 403);
      assert.deepEqual(res.body, { ok: false, error: 'operator role required' });
    } finally {
      fx.cleanup();
    }
  });

  // Re-anchored 2026-11-23 (operator directive: other users never access
  // each other's space or the operator's; account-isolation §1 row 1). The
  // old pin asserted the member READ the shared KB — that served the whole
  // Ecosystem KB (Financial/Health/People & Contacts) and every lane brain
  // to any signed-in account.
  it('GET /kb — a member sees ONLY her own lane brains: no Ecosystem KB file, no operator brain, no other member\'s brain; operator unchanged', async () => {
    const fx = makeFixture();
    try {
      const topicsDir = join(fx.dir, 'kb', 'topics');
      const domainsDir = join(fx.dir, 'kb', 'domains');
      mkdirSync(domainsDir, { recursive: true });
      const brain = (dir: string, title: string): void => {
        mkdirSync(join(topicsDir, dir), { recursive: true });
        writeFileSync(join(topicsDir, dir, 'BRAIN.md'), `# ${title}\n\n## Notes\n- ${title} body`, 'utf8');
      };
      brain('0_0', 'OPERATOR LANE BRAIN');
      brain('-1001234567890_2002', 'OPERATOR TOPIC BRAIN');
      brain(`0_0.${fx.memberTenantId}`, 'HER OWN LANE BRAIN');
      brain(`0_5.${fx.memberTenantId}`, 'HER SECOND LANE BRAIN');
      // A second member (member-vs-member isolation): an id sharing her id
      // as a PREFIX must not match by substring.
      brain(`0_0.${fx.memberTenantId}1`, 'OTHER MEMBER BRAIN');
      brain('0_0.t-9999999999999', 'ANOTHER MEMBER BRAIN');
      writeFileSync(join(domainsDir, 'People & Contacts.md'), '# People & Contacts\n\nPAN AAAAA0000', 'utf8');
      writeFileSync(join(domainsDir, 'Financial.md'), '# Financial\n\nAccount 0000111122223333', 'utf8');
      const kbRoots: KbRoots = { topicsDir, domainsDir };
      fx.deps.kbRoots = kbRoots;

      const res = await fx.handle(makeReq(fx, 'GET', '/api/v1/kb', { auth: fx.memberAuth }));
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; kb: { topics: Array<{ id: string }>; domains: unknown[] } };
      assert.equal(body.ok, true);
      const text = JSON.stringify(body.kb);
      for (const banned of ['OPERATOR LANE BRAIN', 'OPERATOR TOPIC BRAIN', 'OTHER MEMBER BRAIN', 'ANOTHER MEMBER BRAIN',
        'People & Contacts', 'Financial', 'AAAAA0000', '0000111122223333']) {
        assert.ok(!text.includes(banned), `member /kb must not carry "${banned}": ${text}`);
      }
      assert.deepEqual(body.kb.domains, [], 'no Ecosystem KB file for a member');
      assert.deepEqual(body.kb.topics.map((t) => t.id).sort(),
        [`0_0.${fx.memberTenantId}`, `0_5.${fx.memberTenantId}`].sort(), 'only her own lane brains');

      const op = await fx.handle(makeReq(fx, 'GET', '/api/v1/kb', { auth: fx.operatorAuth }));
      const opText = JSON.stringify((op.body as { kb: unknown }).kb);
      for (const kept of ['OPERATOR LANE BRAIN', 'OPERATOR TOPIC BRAIN', 'People & Contacts', 'Financial']) {
        assert.ok(opText.includes(kept), `operator /kb unchanged — still carries "${kept}"`);
      }
    } finally {
      fx.cleanup();
    }
  });

  // WP-11 §3.7 (2026-11-26): the member domain view grows the common + own
  // halves under spacesRoot. Red-first: pre-edit the member domains arm was
  // a bare [] — the domains assertions below were RED against it.
  it('GET /kb — member domains become common + own halves; the other member and operator spaces never appear', async () => {
    const fx = makeFixture();
    try {
      const topicsDir = join(fx.dir, 'kb', 'topics');
      const domainsDir = join(fx.dir, 'kb', 'domains');
      mkdirSync(domainsDir, { recursive: true });
      const brain = (id: string, title: string): void => {
        mkdirSync(join(topicsDir, id), { recursive: true });
        writeFileSync(join(topicsDir, id, 'BRAIN.md'), `# ${title}\n\n## Notes\n- ${title} body`, 'utf8');
      };
      brain(`0_9.${fx.memberTenantId}`, 'MEMBER-B-LANE');
      brain('0_9.t-499999', 'MEMBER-A-LANE');
      brain('0_1', 'OPERATOR-LANE');
      const spacesRoot = join(fx.dir, 'spaces');
      mkdirSync(join(spacesRoot, 'common'), { recursive: true });
      mkdirSync(join(spacesRoot, 'members', fx.memberTenantId), { recursive: true });
      mkdirSync(join(spacesRoot, 'members', 't-499999'), { recursive: true });
      writeFileSync(join(spacesRoot, 'common', 'COMMON-FAMILY-PHONE.md'), '# COMMON-FAMILY-PHONE\n\nShared family landline.', 'utf8');
      writeFileSync(join(spacesRoot, 'members', fx.memberTenantId, 'MEMBER-B-NOTE.md'), '# MEMBER-B-NOTE\n\nHer private note.', 'utf8');
      writeFileSync(join(spacesRoot, 'members', 't-499999', 'MEMBER-A-NOTE.md'), '# MEMBER-A-NOTE\n\nOther member secret.', 'utf8');
      fx.deps.kbRoots = { topicsDir, domainsDir, spacesRoot } as KbRoots;

      const res = await fx.handle(makeReq(fx, 'GET', '/api/v1/kb', { auth: fx.memberAuth }));
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; kb: { topics: Array<{ id: string }>; domains: Array<{ id: string; title: string }> } };
      assert.equal(body.ok, true);
      assert.deepEqual(body.kb.topics.map((d) => d.id), [`0_9.${fx.memberTenantId}`], 'her lane brains only (arm unchanged)');
      assert.deepEqual(
        body.kb.domains.map((d) => d.id),
        ['common/COMMON-FAMILY-PHONE', 'own/MEMBER-B-NOTE'],
        'common half first, then her own half'
      );
      assert.deepEqual(
        body.kb.domains.map((d) => d.title),
        ['COMMON-FAMILY-PHONE', 'Your notes: MEMBER-B-NOTE'],
        'own-half titles read "Your notes: …"; common titles pass through'
      );
      const raw = JSON.stringify(body);
      for (const banned of ['MEMBER-A', 'OPERATOR-', 't-499999']) {
        assert.ok(!raw.includes(banned), `member /kb must not carry "${banned}"`);
      }

      // Operator contrast: the spaces tree never rides the operator domains
      // arm, and non-operator-shaped brain dirs stay filtered out.
      const op = await fx.handle(makeReq(fx, 'GET', '/api/v1/kb', { auth: fx.operatorAuth }));
      const opBody = op.body as { kb: { topics: Array<{ id: string }>; domains: unknown[] } };
      assert.deepEqual(opBody.kb.topics.map((d) => d.id), ['0_1'], 'operator topics filtered to the operator grammar');
      assert.deepEqual(opBody.kb.domains, [], 'operator domains unchanged (spaces halves are member-view only)');
    } finally {
      fx.cleanup();
    }
  });

  // WP-11 §3.9.8 (2026-11-26): /topics becomes a per-viewer view. Red-first:
  // pre-edit the member arm answered a bare [] and the operator arm the whole
  // registry — both halves of this test were RED against that.
  it('GET /topics — member sees her own rows with label suffixes stripped; a second member sees only hers', async () => {
    const fx = makeFixture();
    try {
      const secondTenant = upsertTenant(fx.db, {
        telegramUserId: 700200,
        telegramChatId: -100700200,
        displayName: 'Second Member',
      });
      fx.db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(secondTenant.tenant_id);
      __resetTenantRoleCacheForTests();
      const secondAuth = `Bearer ${createSession(fx.db, secondTenant.tenant_id, 168).token}`;

      writeFileSync(
        join(fx.dir, 'telegram-topic-names.json'),
        JSON.stringify({
          '-1001234567890': {
            0: { name: 'General', description: '' },
            1040: { name: 'Inbox', description: '' },
            2002: { name: 'Errands', description: 'personal errands topic' },
          },
          0: {
            3001: { name: `Her area (${fx.memberTenantId})`, description: 'her own notes', tenant: fx.memberTenantId },
            3002: { name: `Other area (${secondTenant.tenant_id})`, tenant: secondTenant.tenant_id },
            3003: { name: 'Broken row', tenant: 42 },
          },
        }),
        'utf8'
      );

      const res = await fx.handle(makeReq(fx, 'GET', '/api/v1/topics', { auth: fx.memberAuth }));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        ok: true,
        topics: [{ key: '0_3001', label: 'Her area', description: 'her own notes' }],
      }, 'her rows only; the (t-<id>) suffix stripped; no tenant id leaked');
      const resRaw = JSON.stringify(res.body);
      for (const banned of [' (t-', 'Other area', 'Broken row', '3002', '3003']) {
        assert.ok(!resRaw.includes(banned), `member /topics must not carry "${banned}"`);
      }

      const second = await fx.handle(makeReq(fx, 'GET', '/api/v1/topics', { auth: secondAuth }));
      assert.equal(second.status, 200);
      assert.deepEqual(second.body, {
        ok: true,
        topics: [{ key: '0_3002', label: 'Other area' }],
      }, 'second member sees only her own rows');

      const op = await fx.handle(makeReq(fx, 'GET', '/api/v1/topics', { auth: fx.operatorAuth }));
      assert.equal(op.status, 200);
      const opBody = op.body as { topics: Array<{ key: string; label: string }> };
      assert.deepEqual(
        opBody.topics.map((t) => t.key),
        ['-1001234567890_0', '-1001234567890_1040', '-1001234567890_2002'],
        'operator sees only the operator-owned rows (member and invalid-tenant rows excluded)'
      );
    } finally {
      fx.cleanup();
    }
  });

  // Regression pins (green at HEAD by design — they are X44's can-fail
  // proof targets): each gate answers before any vault/TOTP read.
  it('member /settings/passwords (GET + reveal POST) and /settings/totp stay 403 (regression pins)', async () => {
    const fx = makeFixture();
    try {
      const get = await fx.handle(makeReq(fx, 'GET', '/api/v1/settings/passwords', { auth: fx.memberAuth }));
      assert.equal(get.status, 403);
      assert.deepEqual(get.body, { ok: false, error: 'operator role required' });
      const reveal = await fx.handle(
        makeReq(fx, 'POST', '/api/v1/settings/passwords/vault-entry-1/reveal', { auth: fx.memberAuth, json: {} })
      );
      assert.equal(reveal.status, 403);
      assert.deepEqual(reveal.body, { ok: false, error: 'operator role required' });
      const totp = await fx.handle(makeReq(fx, 'GET', '/api/v1/settings/totp', { auth: fx.memberAuth }));
      assert.equal(totp.status, 403);
      assert.deepEqual(totp.body, { ok: false, error: 'operator role required' });
    } finally {
      fx.cleanup();
    }
  });

  it('member POST /live/<id>/input: her OWN task is accepted (200, store reached); an operator task is 404 with the store untouched (take-over 2026-11-30)', async () => {
    const fx = makeFixture();
    try {
      // (a) her own task: accepted, and the store really is reached.
      const own = createTask(fx.db, fx.memberTenantId, { source: 'text', requestText: 'member errand' });
      fx.deps.screencastInputStore = createScreencastInputStore({
        maxQueuePerTask: 64,
        maxTextLen: 4096,
        maxUrlLen: 2048,
        rateLimitPerSec: 100,
      });
      const ok = await fx.handle(
        makeReq(fx, 'POST', `/api/v1/live/${own.task_id}/input`, { auth: fx.memberAuth, json: { type: 'key', key: 'Enter' } })
      );
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.body, { ok: true, seq: 1 });
      assert.notEqual(fx.deps.screencastInputStore.lastInputAt(own.task_id), null, 'input store reached by her own request');

      // (b) the operator's task: tenant-scoped getTask cloaks it as 404 BEFORE
      // any store method. A booby-trapped store explodes loudly on a regression.
      const created = await fx.handle(
        makeReq(fx, 'POST', '/api/v1/tasks', { auth: fx.operatorAuth, json: { text: 'Operator private business' } })
      );
      assert.equal(created.status, 200);
      const opTaskId = (created.body as { task_id: string }).task_id;
      fx.deps.screencastInputStore = {
        enqueue: () => { throw new Error('input store reached by a member request'); },
        drainSince: () => { throw new Error('input store reached by a member request'); },
        drainSinceWait: async () => { throw new Error('input store reached by a member request'); },
        lastInputAt: () => { throw new Error('input store reached by a member request'); },
        clear: () => { throw new Error('input store reached by a member request'); },
        stop: () => {},
      } satisfies ScreencastInputStore;
      const res = await fx.handle(
        makeReq(fx, 'POST', `/api/v1/live/${opTaskId}/input`, { auth: fx.memberAuth, json: { type: 'key', key: 'Enter' } })
      );
      assert.equal(res.status, 404);
    } finally {
      fx.cleanup();
    }
  });
});

// --- audited-clean 404-cloak id routes (regression pins) ----------------------------

describe('audited-clean id routes stay 404-cloaked for member (WP-11)', () => {
  it('task detail, conversation detail and audio answer the same 404 for another tenant\'s ids', async () => {
    const fx = makeFixture();
    try {
      const created = await fx.handle(
        makeReq(fx, 'POST', '/api/v1/tasks', { auth: fx.operatorAuth, json: { text: 'Operator private business' } })
      );
      assert.equal(created.status, 200);
      const taskId = (created.body as { task_id: string }).task_id;

      // A REAL operator voice task with a real audio file on disk — the
      // producer side of the audio route.
      const audio = multipart(Buffer.alloc(2048, 7));
      const voice = await fx.handle(
        makeReq(fx, 'POST', '/api/v1/tasks', { auth: fx.operatorAuth, body: audio.body, contentType: audio.contentType })
      );
      assert.equal(voice.status, 200, 'voice task create is the real producer for the audio row');
      const voiceTaskId = (voice.body as { task_id: string }).task_id;

      const opAudio = await fx.handle(makeReq(fx, 'GET', `/api/v1/tasks/${voiceTaskId}/audio`, { auth: fx.operatorAuth }));
      assert.equal(opAudio.status, 200, 'operator contrast: the operator can stream his own audio');

      const detail = await fx.handle(makeReq(fx, 'GET', `/api/v1/tasks/${taskId}`, { auth: fx.memberAuth }));
      assert.equal(detail.status, 404);
      assert.deepEqual(detail.body, { ok: false, error: 'not found' });

      const conversation = await fx.handle(
        makeReq(fx, 'GET', `/api/v1/conversations/${taskId}`, { auth: fx.memberAuth })
      );
      assert.equal(conversation.status, 404);
      assert.deepEqual(conversation.body, { ok: false, error: 'not found' });

      const audioRes = await fx.handle(makeReq(fx, 'GET', `/api/v1/tasks/${voiceTaskId}/audio`, { auth: fx.memberAuth }));
      assert.equal(audioRes.status, 404);
      assert.deepEqual(audioRes.body, { ok: false, error: 'not found' });
    } finally {
      fx.cleanup();
    }
  });

  it('list endpoints are tenant-scoped empty for a member with no tasks', async () => {
    const fx = makeFixture();
    try {
      await fx.handle(
        makeReq(fx, 'POST', '/api/v1/tasks', { auth: fx.operatorAuth, json: { text: 'Operator only conversation' } })
      );

      const conversations = await fx.handle(
        makeReq(fx, 'GET', '/api/v1/conversations', { auth: fx.memberAuth })
      );
      assert.equal(conversations.status, 200);
      const convBody = conversations.body as { conversations: unknown[]; total: number };
      assert.deepEqual(convBody.conversations, []);
      assert.equal(convBody.total, 0);

      const tasks = await fx.handle(makeReq(fx, 'GET', '/api/v1/tasks', { auth: fx.memberAuth }));
      assert.equal(tasks.status, 200);
      assert.deepEqual((tasks.body as { tasks: unknown[] }).tasks, []);

      const op = await fx.handle(makeReq(fx, 'GET', '/api/v1/conversations', { auth: fx.operatorAuth }));
      const opBody = op.body as { total: number };
      assert.equal(opBody.total, 1, 'operator contrast: his conversation is still listed for him');
    } finally {
      fx.cleanup();
    }
  });
});
