/**
 * Operator model select (schema v24, 2026-11-13) — WP-E, end-to-end through
 * the real router: PUT /api/v1/conversations/:id/model-select (the ONLY
 * writer of conversation_meta.manual_select), the manual_select field on the
 * conversation-detail payload, the share drop of BOTH new v24 task columns
 * (manual_select, router_operator_select — the explicit destructure leaks
 * unlisted fields, so the drop list must name them), and the `efforts`
 * field the Settings→Models snapshot gains for the picker's level 3.
 *
 * Every roster/catalog/prefs/effort-projection read is seeded through a temp
 * PA_HOME (the settings-models-api.test.ts harness), so no case validates
 * against a hardcoded id list — the endpoint validates against the SAME
 * reads the Settings→Models page uses.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  getConversationMeta,
  getTask,
  mintConversationShare,
  openLedger,
  setConversationMeta,
  upsertTenant,
} from '../ledger.js';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import { buildSettingsModelsSnapshot, readEffortProjection, __setManualSelectModuleForTests } from '../settings-models.js';
import type { SettingsModelsSnapshot } from '../settings-models.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-model-select-endpoint';

const TENANT = 't-424242';

type Row = Record<string, unknown>;

// The PA_HOME fixture: roster (declared efforts on agy), a cli-model-catalog
// for claude (sonnet/opus live — anything else is retired), prefs seeds, and
// a model_router.effort_projection block (kilocode projection case, a
// tunable:none worker, claude riding the DEFAULT projection via absence).
const CONFIG_YAML = `workers:
  - name: agy
    command: agy.cmd
    priority: 1
    args:
      - --model
      - gemini-3.8-flash-high
      - -p
      - "{prompt}"
    tunables:
      model:
        values:
          - gemini-3.8-flash-high
          - gemini-3.8-flash-medium
      effort:
        values:
          - low
          - medium
          - high
  - name: claude
    command: claude.exe
    priority: 4
    args:
      - -p
      - --model
      - sonnet
    tunables:
      model:
        values:
          - sonnet
  - name: kilocode
    command: kilo
    priority: 9
    args:
      - run
  - name: none-worker
    command: nw.cmd
    priority: 10
    args:
      - run
  - name: handw
    command: hand.cmd
    priority: 11
    manual_only: true
    args:
      - run
model_router:
  effort_projection:
    kilocode:
      tunable: effort
      map:
        "1": low
        "3": medium
        "5": high
    none-worker:
      tunable: none
`;

function makeHome(opts: { prefs?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'vi-model-select-home-'));
  writeFileSync(join(dir, 'config.yaml'), CONFIG_YAML, 'utf8');
  writeFileSync(
    join(dir, 'model-catalog.json'),
    JSON.stringify({
      version: 1,
      generatedAt: new Date().toISOString(),
      workers: {
        claude: { live: ['sonnet', 'opus'], source: 'test static catalog (2026-11-13)', probed: false },
      },
      deprecated: {},
    }),
    'utf8',
  );
  if (opts.prefs !== undefined) writeFileSync(join(dir, 'model-prefs.json'), opts.prefs, 'utf8');
  return dir;
}

function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.PA_HOME;
  process.env.PA_HOME = home;
  return fn().finally(() => {
    if (prev === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = prev;
  });
}

interface Fixture {
  dir: string;
  home: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  cleanup: () => void;
}

function makeFixture(home: string): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-model-select-db-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
  };
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
  };
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const { token } = createSession(db, tenant.tenant_id, 168);
  return {
    dir,
    home,
    db,
    deps,
    handle: createRouter(deps),
    auth: `Bearer ${token}`,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A SECOND tenant's Bearer in the SAME ledger — cross-tenant ids are
 *  indistinguishable from missing ones only inside one store. */
function secondTenantAuth(fx: Fixture): string {
  const tenant = upsertTenant(fx.db, { telegramUserId: 777, telegramChatId: -100777, displayName: 'B' });
  const { token } = createSession(fx.db, tenant.tenant_id, 168);
  return `Bearer ${token}`;
}

function req(
  fx: Fixture,
  method: string,
  path: string,
  opts: { json?: unknown; rawBody?: string; auth?: string | null } = {},
): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  const auth = opts.auth === undefined ? fx.auth : opts.auth;
  if (auth !== null) headers['authorization'] = auth;
  let buf = Buffer.alloc(0);
  if (opts.rawBody !== undefined) {
    buf = Buffer.from(opts.rawBody, 'utf8');
    headers['content-type'] = 'application/json';
  } else if (opts.json !== undefined) {
    buf = Buffer.from(JSON.stringify(opts.json), 'utf8');
    headers['content-type'] = 'application/json';
  }
  return { method, pathname: url.pathname, query: url.searchParams, headers, body: buf };
}

async function detail(fx: Fixture, conversationId: string, auth?: string): Promise<Row> {
  const res = await fx.handle(req(fx, 'GET', `/api/v1/conversations/${conversationId}`, auth ? { auth } : {}));
  assert.equal(res.status, 200);
  return (res.body as { conversation: Row }).conversation;
}

/** The stored RAW pick (JSON-TEXT) — the endpoint writes it verbatim. */
function storedRaw(fx: Fixture, conversationId: string): string | null {
  return getConversationMeta(fx.db, TENANT, conversationId)?.manual_select ?? null;
}

describe('PUT /api/v1/conversations/:id/model-select — happy paths', () => {
  it('stores a full envelope raw, answers the parsed envelope, and the detail payload carries it', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const id = createTask(fx.db, TENANT, { source: 'text', requestText: 'pick a model for me' }).task_id;
        const res = await fx.handle(
          req(fx, 'PUT', `/api/v1/conversations/${id}/model-select`, {
            json: { manual_select: { cli: 'agy', model: 'gemini-3.8-flash-medium', effort: 'medium' } },
          }),
        );
        assert.equal(res.status, 200);
        assert.deepEqual(res.body, {
          ok: true,
          manual_select: { cli: 'agy', model: 'gemini-3.8-flash-medium', effort: 'medium' },
        });
        assert.equal(
          storedRaw(fx, id),
          JSON.stringify({ cli: 'agy', model: 'gemini-3.8-flash-medium', effort: 'medium' }),
          'the RAW JSON-TEXT is stored verbatim — the ledger never parses a pick',
        );
        assert.deepEqual((await detail(fx, id)).manual_select, {
          cli: 'agy',
          model: 'gemini-3.8-flash-medium',
          effort: 'medium',
        });
      });
    } finally {
      fx.cleanup();
    }
  });

  it('accepts cli-only and cli+model envelopes, catalog-backed models included', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const a = createTask(fx.db, TENANT, { source: 'text', requestText: 'one' }).task_id;
        const b = createTask(fx.db, TENANT, { source: 'text', requestText: 'two' }).task_id;
        const resA = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${a}/model-select`, { json: { manual_select: { cli: 'claude' } } }));
        assert.equal(resA.status, 200);
        assert.deepEqual(resA.body, { ok: true, manual_select: { cli: 'claude' } });
        // claude/opus is a live catalog id (readModelCatalog's live list).
        const resB = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${b}/model-select`, { json: { manual_select: { cli: 'claude', model: 'opus' } } }));
        assert.equal(resB.status, 200);
        assert.deepEqual(resB.body, { ok: true, manual_select: { cli: 'claude', model: 'opus' } });
        // agy has NO catalog entry — the model check has nothing to validate
        // against and stays unwritable-proof (the settings-PATCH precedent).
        const c = createTask(fx.db, TENANT, { source: 'text', requestText: 'three' }).task_id;
        const resC = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${c}/model-select`, { json: { manual_select: { cli: 'agy', model: 'gemini-3.8-flash-medium' } } }));
        assert.equal(resC.status, 200);
        assert.deepEqual(resC.body, { ok: true, manual_select: { cli: 'agy', model: 'gemini-3.8-flash-medium' } });
      });
    } finally {
      fx.cleanup();
    }
  });

  it('an empty body, an empty object, and an explicit null all clear to Auto (null)', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const id = createTask(fx.db, TENANT, { source: 'text', requestText: 'clear me' }).task_id;
        const set = await fx.handle(
          req(fx, 'PUT', `/api/v1/conversations/${id}/model-select`, {
            json: { manual_select: { cli: 'agy', model: 'gemini-3.8-flash-medium', effort: 'medium' } },
          }),
        );
        assert.equal(set.status, 200);
        const empty = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${id}/model-select`));
        assert.equal(empty.status, 200);
        assert.deepEqual(empty.body, { ok: true, manual_select: null });
        assert.equal(storedRaw(fx, id), null);

        const set2 = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${id}/model-select`, { json: { manual_select: { cli: 'agy' } } }));
        assert.equal(set2.status, 200);
        const braces = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${id}/model-select`, { json: {} }));
        assert.deepEqual(braces.body, { ok: true, manual_select: null });
        assert.equal(storedRaw(fx, id), null);

        const set3 = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${id}/model-select`, { json: { manual_select: { cli: 'agy' } } }));
        assert.equal(set3.status, 200);
        const explicit = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${id}/model-select`, { json: { manual_select: null } }));
        assert.deepEqual(explicit.body, { ok: true, manual_select: null });
        assert.equal(storedRaw(fx, id), null);
        assert.deepEqual((await detail(fx, id)).manual_select, null);
      });
    } finally {
      fx.cleanup();
    }
  });
});

describe('PUT /api/v1/conversations/:id/model-select — 400 rejections', () => {
  const FULL: Row = { manual_select: { cli: 'agy', model: 'gemini-3.8-flash-medium', effort: 'medium' } };

  async function expect400(fx: Fixture, id: string, opts: { json?: unknown; rawBody?: string }, why: string): Promise<void> {
    const res = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${id}/model-select`, opts));
    assert.equal(res.status, 400, `${why}: expected 400, got ${res.status} ${JSON.stringify(res.body)}`);
    assert.equal((res.body as { ok: boolean }).ok, false, why);
  }

  it('rejects unknown keys, effort-without-model, unknown cli, disabled cli, retired and prefs-disabled models, effort vocabulary misses and junk bodies', async () => {
    const home = makeHome({ prefs: JSON.stringify({ cli: { kilocode: false }, model: { 'claude/opus': false } }) });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const id = createTask(fx.db, TENANT, { source: 'text', requestText: 'reject me' }).task_id;
        await expect400(fx, id, { json: { manual_select: { cli: 'agy', bogus: 1 } } }, 'unknown key');
        await expect400(fx, id, { json: { manual_select: { cli: 'agy', effort: 'low' } } }, 'effort without model (prefix rule)');
        await expect400(fx, id, { json: { manual_select: { cli: 'nope' } } }, 'unknown cli');
        await expect400(fx, id, { json: { manual_select: { cli: 'kilocode' } } }, 'cli-disabled cli');
        await expect400(fx, id, { json: { manual_select: { cli: 'claude', model: 'glm-5.3' } } }, 'retired model (not in the live catalog list)');
        await expect400(fx, id, { json: { manual_select: { cli: 'claude', model: 'opus' } } }, 'prefs-disabled model');
        await expect400(fx, id, { json: { manual_select: { cli: 'none-worker', model: 'nw-1', effort: 'low' } } }, 'effort with an empty vocabulary (tunable:none worker)');
        await expect400(fx, id, { json: { manual_select: { cli: 'agy', model: 'gemini-3.8-flash-high', effort: 'max' } } }, 'effort out of the declared vocabulary');
        await expect400(fx, id, { json: { manual_select: 'claude' } }, 'manual_select is a string, not an object');
        await expect400(fx, id, { json: { manual_select: { cli: 7 } } }, 'non-string cli');
        await expect400(fx, id, { rawBody: '{"manual_select":' }, 'junk JSON');
        await expect400(fx, id, { rawBody: '[1,2]' }, 'a JSON array body');
        // Nothing was written by any rejected case.
        assert.equal(storedRaw(fx, id), null, 'a rejected body never writes');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('keeps the stored pick when a later PUT is rejected', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const id = createTask(fx.db, TENANT, { source: 'text', requestText: 'keep mine' }).task_id;
        const ok = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${id}/model-select`, { json: FULL }));
        assert.equal(ok.status, 200);
        await expect400(fx, id, { json: { manual_select: { cli: 'agy', bogus: 1 } } }, 'later rejection');
        assert.equal(storedRaw(fx, id), JSON.stringify(FULL.manual_select), 'the earlier pick survives');
      });
    } finally {
      fx.cleanup();
    }
  });
});

describe('PUT /api/v1/conversations/:id/model-select — scoping', () => {
  it('404s an unknown conversation, 405s non-PUT methods, 401s without a session', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const unknown = await fx.handle(req(fx, 'PUT', '/api/v1/conversations/vi-000000000000/model-select', { json: { manual_select: { cli: 'agy' } } }));
        assert.equal(unknown.status, 404);
        assert.deepEqual(unknown.body, { ok: false, error: 'not found' });
        const get = await fx.handle(req(fx, 'GET', `/api/v1/conversations/vi-000000000000/model-select`, { json: {} }));
        assert.equal(get.status, 405);
        const post = await fx.handle(req(fx, 'POST', `/api/v1/conversations/vi-000000000000/model-select`, { json: {} }));
        assert.equal(post.status, 405);
        const unauth = await fx.handle(req(fx, 'PUT', '/api/v1/conversations/vi-000000000000/model-select', { json: {}, auth: null }));
        assert.equal(unauth.status, 401);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('tenant B cannot read or write tenant A conversation (indistinguishable from missing)', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const id = createTask(fx.db, TENANT, { source: 'text', requestText: 'tenant A' }).task_id;
        const authB = secondTenantAuth(fx);
        const put = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${id}/model-select`, { json: { manual_select: { cli: 'agy' } }, auth: authB }));
        assert.equal(put.status, 404);
        const get = await fx.handle(req(fx, 'GET', `/api/v1/conversations/${id}`, { auth: authB }));
        assert.equal(get.status, 404);
        assert.equal(storedRaw(fx, id), null, 'nothing was written across tenants');
      });
    } finally {
      fx.cleanup();
    }
  });
});

describe('detail and share payloads (v24 fields)', () => {
  it('detail carries manual_select set and null; an unreadable raw pick fails open to null', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const withPick = createTask(fx.db, TENANT, { source: 'text', requestText: 'picked' }).task_id;
        const set = await fx.handle(
          req(fx, 'PUT', `/api/v1/conversations/${withPick}/model-select`, {
            json: { manual_select: { cli: 'claude', model: 'sonnet' } },
          }),
        );
        assert.equal(set.status, 200);
        assert.deepEqual((await detail(fx, withPick)).manual_select, { cli: 'claude', model: 'sonnet' });

        const noPick = createTask(fx.db, TENANT, { source: 'text', requestText: 'not picked' }).task_id;
        assert.deepEqual((await detail(fx, noPick)).manual_select, null);

        // Fail-open: junk raw text parses to null on read, never throws.
        fx.db.prepare('UPDATE conversation_meta SET manual_select = ? WHERE conversation_id = ?')
          .run('not-json', withPick);
        assert.deepEqual((await detail(fx, withPick)).manual_select, null, 'an unreadable pick reads as Auto');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('a no-pick detail payload is otherwise the pre-wave shape — manual_select:null plus nothing else new', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const id = createTask(fx.db, TENANT, { source: 'text', requestText: 'shape pin' }).task_id;
        const conv = await detail(fx, id);
        assert.equal(conv.manual_select, null);
        // The ONE added key over the pre-wave detail conversation shape.
        // (too_short is a LIST-payload field — publicConversationSummary —
        // never on the detail conversation; the detail handler spreads
        // summarizeConversationById's row directly.)
        const PRE_WAVE_KEYS = [
          'answer_landed_at', 'band', 'created_at', 'failed_unresolved', 'feedback',
          'feedback_about', 'latest_request_text', 'latest_step', 'latest_task_id',
          'next_action', 'next_action_suppressed', 'orchestration_active', 'pending_input_count',
          'queued_count', 'recap', 'request_text', 'result_summary', 'routed_to',
          'share', 'skill', 'source', 'status', 'status_detail', 'status_rank',
          'task_count', 'tasks', 'title', 'updated_at', 'pinned_at', // v29 pinned conversations: every summary row carries pinned_at
          'viewed_at', 'state', 'conversation_id',
        ].sort();
        assert.deepEqual(
          Object.keys(conv).filter((k) => k !== 'manual_select').sort(),
          PRE_WAVE_KEYS,
          'the detail conversation shape gains exactly manual_select',
        );
        // And the task entries keep their pre-wave keys too (the v24 snapshot
        // columns ride publicTask's spread — the drop lives ONLY on share).
        const task = (conv.tasks as Row[])[0];
        assert.equal('manual_select' in task, true, 'the per-turn snapshot rides the authenticated detail');
        assert.equal(task.manual_select, null);
        assert.equal(task.router_operator_select, null);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('share drops BOTH new columns; the authenticated detail task entry keeps them', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const id = createTask(fx.db, TENANT, { source: 'text', requestText: 'share me' }).task_id;
        fx.db.prepare('UPDATE tasks SET manual_select = ?, router_operator_select = ?, router_model_source = ? WHERE task_id = ?')
          .run(JSON.stringify({ cli: 'agy', model: 'gemini-3.8-flash-medium', effort: 'medium' }), 'operator', 'worker-default', id);

        // Authenticated detail: both v24 columns ride the task entry.
        const conv = await detail(fx, id);
        const task = (conv.tasks as Row[])[0];
        assert.equal(task.manual_select, JSON.stringify({ cli: 'agy', model: 'gemini-3.8-flash-medium', effort: 'medium' }));
        assert.equal(task.router_operator_select, 'operator');
        assert.equal(task.router_model_source, 'worker-default', 'the v31 word rides the authenticated detail');

        // Public share: none of the pick/provenance columns may leak (the
        // explicit destructure drops only LISTED fields).
        const share = mintConversationShare(fx.db, TENANT, id);
        const res = await fx.handle(req(fx, 'GET', `/api/v1/share/${share.token}`, { auth: null }));
        assert.equal(res.status, 200);
        const turns = (res.body as { conversation: { turns: Row[] } }).conversation.turns;
        assert.equal(turns.length, 1);
        assert.equal('manual_select' in turns[0], false, 'manual_select must not reach the public share page');
        assert.equal('router_operator_select' in turns[0], false, 'router_operator_select must not reach the public share page');
        assert.equal('router_model_source' in turns[0], false, 'router_model_source must not reach the public share page');
        const summary = (res.body as { conversation: { summary: Row } }).conversation.summary;
        assert.equal('manual_select' in summary, false, 'the share summary carries no pick');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('a fresh task reads router_model_source NULL (the v31 column is additive, no backfill)', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const id = createTask(fx.db, TENANT, { source: 'text', requestText: 'null source' }).task_id;
        const conv = await detail(fx, id);
        const task = (conv.tasks as Row[])[0];
        assert.equal(task.router_model_source, null);
      });
    } finally {
      fx.cleanup();
    }
  });
});

describe('settings-models snapshot gains efforts (the picker level-3 vocabulary)', () => {
  it('declared efforts first; config projection next; the DEFAULT projection fills a roster worker with no declared list; tunable:none is empty', async () => {
    const home = makeHome();
    try {
      await withHome(home, async () => {
        const snap: SettingsModelsSnapshot = await buildSettingsModelsSnapshot({ home });
        const worker = (id: string): SettingsModelsSnapshot['workers'][number] => {
          const w = snap.workers.find((x) => x.id === id);
          assert.ok(w, `worker ${id} missing`);
          return w;
        };
        // Declared config order is the rank.
        assert.deepEqual(worker('agy').efforts, ['low', 'medium', 'high']);
        // kilocode: no declared efforts — the config projection entry's values,
        // deduped and ordered by EFFORT_RANK.
        assert.deepEqual(worker('kilocode').efforts, ['low', 'medium', 'high']);
        // claude: no declared efforts and no config projection entry — the
        // DEFAULT projection (low/low/medium/high/max → low, medium, high, max).
        assert.deepEqual(worker('claude').efforts, ['low', 'medium', 'high', 'max']);
        // none-worker: tunable 'none' — only Auto exists there.
        assert.deepEqual(worker('none-worker').efforts, []);
        // The model rows are unchanged — Ruling 9: display metadata already
        // rides SettingsModelRow; the wave adds ONLY the efforts field.
        assert.deepEqual(worker('agy').models.map((m) => m.id), ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium']);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('an absent pa/dist manual-select build degrades to Auto-only ([]), and the readEffortProjection read is tolerant', async () => {
    const home = makeHome();
    try {
      await withHome(home, async () => {
        __setManualSelectModuleForTests(null);
        try {
          const snap = await buildSettingsModelsSnapshot({ home });
          for (const w of snap.workers) assert.deepEqual(w.efforts, [], `${w.id} degrades to Auto-only without pa's resolver`);
        } finally {
          __setManualSelectModuleForTests(undefined);
        }
        // Restored: the real module answers again.
        const restored = await buildSettingsModelsSnapshot({ home });
        const agy = restored.workers.find((w) => w.id === 'agy');
        assert.deepEqual(agy?.efforts, ['low', 'medium', 'high']);
        // Tolerant reads: missing and malformed config never throw.
        assert.deepEqual(readEffortProjection(join(home, 'missing.yaml')), {});
        assert.deepEqual(readEffortProjection(join(home, 'model-catalog.json')), {}, 'a non-yaml-shaped file reads as empty');
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('PUT /model-select accepts manual_only workers (prompt-model-steering WP2 edit 2, verify-first pin)', () => {
  it('a manual_only roster worker is pickable cli-only and with a live catalog model; prefs-disabled still rejects', async () => {
    const home = makeHome({ prefs: JSON.stringify({ cli: { kilocode: false }, model: { 'claude/opus': false } }) });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        // handw carries manual_only: true in the fixture roster. Ruling 6 /
        // WP2 edit 2: the pick is what RELEASES a manual_only worker, so the
        // endpoint never gated it — this pins that (no code change landed).
        const a = createTask(fx.db, TENANT, { source: 'text', requestText: 'pick handw' }).task_id;
        const res = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${a}/model-select`, { json: { manual_select: { cli: 'handw' } } }));
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.deepEqual(res.body, { ok: true, manual_select: { cli: 'handw' } });
        // A prefs-DISABLED cli still rejects (the gate the endpoint keeps).
        const b = createTask(fx.db, TENANT, { source: 'text', requestText: 'disabled cli' }).task_id;
        const resB = await fx.handle(req(fx, 'PUT', `/api/v1/conversations/${b}/model-select`, { json: { manual_select: { cli: 'kilocode' } } }));
        assert.equal(resB.status, 400, 'a prefs-disabled cli still rejects');
      });
    } finally {
      fx.cleanup();
    }
  });
});

describe('POST /tasks model_select — the per-prompt pick (prompt-model-steering WP2 edit 1)', () => {
  async function postTask(fx: Fixture, body: Row): Promise<{ status: number; body: Row }> {
    const res = await fx.handle(req(fx, 'POST', '/api/v1/tasks', { json: body }));
    return { status: res.status, body: res.body as Row };
  }

  it('a valid pick rides the new task RAW and — on a NEW conversation — writes the meta default through the ONE writer', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const pick = { cli: 'agy', model: 'gemini-3.8-flash-medium' };
        const res = await postTask(fx, { text: 'first turn with a pick', model_select: pick });
        assert.equal(res.status, 200);
        const taskId = res.body.task_id as string;
        assert.equal(getTask(fx.db, TENANT, taskId)?.manual_select, JSON.stringify(pick),
          'the RAW pick overrides the (absent) meta snapshot on the creating turn');
        // Creation flow: the conversation default is written through
        // setConversationMeta (the PUT endpoint's ONE writer).
        assert.equal(
          getConversationMeta(fx.db, TENANT, taskId)?.manual_select,
          JSON.stringify(pick),
          'a new-conversation pick lands as the conversation default too',
        );
        // And the default governs the NEXT turn's snapshot (continues, no
        // payload pick): the meta write is a real writer, not a dead letter.
        const second = await postTask(fx, { text: 'second turn', continues: taskId });
        assert.equal(second.status, 200);
        assert.equal(
          getTask(fx.db, TENANT, second.body.task_id as string)?.manual_select,
          JSON.stringify(pick),
          'the conversation default snapshots onto the next turn',
        );
      });
    } finally {
      fx.cleanup();
    }
  });

  it('a per-prompt pick with `continues` overrides the snapshot for THIS turn and leaves the conversation default untouched', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const parent = createTask(fx.db, TENANT, { source: 'text', requestText: 'root' }).task_id;
        setConversationMeta(fx.db, TENANT, parent, { manualSelect: JSON.stringify({ cli: 'claude' }) }, '2026-12-06T00:00:00.000Z');
        const res = await postTask(fx, { text: 'one-off pick', continues: parent, model_select: { cli: 'agy' } });
        assert.equal(res.status, 200);
        const task = getTask(fx.db, TENANT, res.body.task_id as string);
        assert.equal(task?.manual_select, JSON.stringify({ cli: 'agy' }), 'the per-prompt pick wins for this turn');
        assert.equal(
          getConversationMeta(fx.db, TENANT, parent)?.manual_select,
          JSON.stringify({ cli: 'claude' }),
          'the conversation default is untouched (next-send-only semantics)',
        );
      });
    } finally {
      fx.cleanup();
    }
  });

  it('invalid payloads degrade to today\'s behavior: 200, snapshot only, no pick stored', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        for (const bad of ['not-json', '', 'claude', 5, { cli: 'agy', bogus: 1 }, { effort: 'low' }]) {
          const res = await postTask(fx, { text: `bad pick ${JSON.stringify(bad)}`, model_select: bad });
          assert.equal(res.status, 200, `case ${JSON.stringify(bad)} must degrade, not 400`);
          const taskId = res.body.task_id as string;
          assert.equal(getTask(fx.db, TENANT, taskId)?.manual_select, null, `case ${JSON.stringify(bad)} stores no pick`);
          assert.equal(getConversationMeta(fx.db, TENANT, taskId), undefined, `case ${JSON.stringify(bad)} writes no meta default`);
        }
      });
    } finally {
      fx.cleanup();
    }
  });

  it('a pick naming an unknown cli still stores (transport-only validation; dispatch stamps unavailable)', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const res = await postTask(fx, { text: 'bare unknown pick', model_select: { cli: 'qwen4' } });
        assert.equal(res.status, 200);
        const taskId = res.body.task_id as string;
        assert.equal(getTask(fx.db, TENANT, taskId)?.manual_select, JSON.stringify({ cli: 'qwen4' }),
          'the per-prompt field is parse-validated only — roster/catalog checks are the dispatch resolver\'s job');
      });
    } finally {
      fx.cleanup();
    }
  });
});
